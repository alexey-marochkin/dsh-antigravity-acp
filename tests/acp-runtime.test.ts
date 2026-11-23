/**
 * Регрессионные тесты жизненного цикла ensureAcpRuntime (оригинальные).
 *
 * S2: после сбоя initialize / authenticate (исключение или тайм-аут) в active не должно оставаться недоделанных
 * link/handle — иначе следующий вызов из-за `if (active.link) return active.link` переиспользует
 * мёртвое соединение и навсегда потеряет возможность повтора; кроме того, authenticate должен использовать отдельный более длинный тайм-аут и не обрезаться тайм-аутом обычных запросов
 * (порядка 30s).
 *
 * Дочерние процессы всегда предоставляет внедрённый фальшивый ctx.subprocess (tests/helpers/fake-subprocess.ts),
 * реальный официальный бинарник не запускается, child_process не затрагивается.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { connectAcpAccount, disposeAcpRuntime, recycleAcpRuntime, ensureAcpRuntime as startAcpRuntimeRaw } from '../src/index.js'
import type { ActiveAcpRuntime, AcpRuntimeDeps } from '../src/index.js'
import { AGY_LINK_ERROR } from '../src/protocol/agent-link.js'
import { AGY_BINARY_ERROR } from '../src/runtime/binary.js'
import type { AgentLinkHandlers } from '../src/protocol/agent-link.js'
import type { AntigravityHostConfig } from '../src/settings.js'
import { FakeAcpAgent } from './helpers/fake-acp-agent.js'
import { AcpLifecycle } from '../src/runtime/lifecycle.js'
import { createFakeSubprocessRuntime } from './helpers/fake-subprocess.js'
import type { FakeAgentProcess } from './helpers/fake-subprocess.js'

/** Базовая конфигурация: binaryPath указывает на реально существующий временный файл, чтобы исключить любой путь загрузки. */
function baseConfig(binaryPath: string): AntigravityHostConfig {
  return { binaryPath, autoDownload: false, acpVersion: '1.4.0' }
}

const handlers: AgentLinkHandlers = {}

interface RuntimeHarness {
  ctx: Context
  active: ActiveAcpRuntime
  agents: FakeAcpAgent[]
  spawns: FakeAgentProcess[]
  config: AntigravityHostConfig
  dispose: () => Promise<void>
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

/**
 * Фальшивые зависимости на пути запуска.
 *
 * `ready: false` сохраняет прежнее поведение (authenticate всё равно выполняется), поэтому семантика существующих случаев «ожидание аутентификации» не меняется;
 * `probeLowIntegrity` зафиксирован в false, чтобы фальшивый subprocess не получал незнакомый ему процесс icacls.
 */
const TEST_DEPS: AcpRuntimeDeps = {
  ensureCredentials: async () => ({
    ready: false,
    status: 'unavailable',
    authType: 'oauth-personal',
    tokenPath: '',
    settingsPath: '',
    settingsWritten: false,
    note: 'Тестовый двойник: нет доступного состояния входа',
  }),
  probeLowIntegrity: async () => false,
}

/** Внедряемая точка входа запуска для тестов (сигнатура в месте вызова совпадает с производственной). */
function ensureAcpRuntime(
  ctx: Context,
  config: AntigravityHostConfig,
  handlers: AgentLinkHandlers,
  active: ActiveAcpRuntime,
) {
  return startAcpRuntimeRaw(ctx, config, handlers, active, TEST_DEPS)
}

/** Собирает рантайм «фальшивый ctx.subprocess + один фальшивый agent на каждый spawn». */
async function createRuntimeHarness(
  configure: (agent: FakeAcpAgent, spawnIndex: number, process: FakeAgentProcess) => void,
): Promise<RuntimeHarness> {
  const dir = await mkdtemp(join(tmpdir(), 'agy-runtime-'))
  const binaryPath = join(dir, 'agy-acp-server.exe')
  await writeFile(binaryPath, 'MZ fake acp server')
  const agents: FakeAcpAgent[] = []
  const subprocess = createFakeSubprocessRuntime((process) => {
    const agent = new FakeAcpAgent(process.stream)
    configure(agent, agents.length, process)
    agents.push(agent)
  })
  const active: ActiveAcpRuntime = {}
  const harness: RuntimeHarness = {
    ctx: { subprocess: subprocess.runtime } as unknown as Context,
    active,
    agents,
    spawns: subprocess.spawns,
    config: baseConfig(binaryPath),
    dispose: async () => {
      await disposeAcpRuntime(active)
      await rm(dir, { recursive: true, force: true })
    },
  }
  cleanups.push(harness.dispose)
  return harness
}

/** Ожидание условия опросом. Цепочка запуска включает реальные операции fs, и одних микрозадач недостаточно для продвижения. */
async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Тайм-аут условия ожидания')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** Фальшивый официальный agent с нормальными ответами (initialize + authenticate + session/new). */
function acceptHandshake(agent: FakeAcpAgent): void {
  agent.on('initialize', () => ({ protocolVersion: 1, agentCapabilities: {} }))
  agent.on('authenticate', () => ({}))
  agent.on('session/new', () => ({ sessionId: 'acp-session-1', configOptions: [] }))
}

describe('Отдельное ACP-подключение страницы настроек', () => {
  it('Без состояния входа прогрев не открывает браузер и не запускает процесс; состояние можно повторить', async () => {
    const harness = await createRuntimeHarness(acceptHandshake)
    harness.active.lifecycle = new AcpLifecycle()
    await expect(startAcpRuntimeRaw(harness.ctx, harness.config, handlers, harness.active, {
      ...TEST_DEPS, allowInteractiveAuth: false,
    })).rejects.toMatchObject({ code: 'AGY_AUTH_REQUIRED' })
    expect(harness.spawns).toHaveLength(0)
    expect(harness.active.lifecycle.read()).toMatchObject({ phase: 'error', processRunning: false, starts: 1 })
  })

  it('Прогрев при выполненном входе сохраняет процесс, дальнейшее переиспользование не повторяет рукопожатие, после выхода признак жизни сбрасывается', async () => {
    const harness = await createRuntimeHarness(acceptHandshake)
    harness.active.lifecycle = new AcpLifecycle()
    const deps = { ...TEST_DEPS, allowInteractiveAuth: false, ensureCredentials: async () => ({
      ...await TEST_DEPS.ensureCredentials!(), ready: true,
    }) }
    const link = await startAcpRuntimeRaw(harness.ctx, harness.config, handlers, harness.active, deps)
    expect(harness.active.lifecycle.read()).toMatchObject({ phase: 'ready', processRunning: true, starts: 1 })
    expect(harness.agents[0]!.requestsFor('session/prompt')).toHaveLength(0)
    expect(harness.agents[0]!.requestsFor('authenticate')).toHaveLength(0)
    expect(await startAcpRuntimeRaw(harness.ctx, harness.config, handlers, harness.active, deps)).toBe(link)
    expect(harness.active.lifecycle.read().reuses).toBe(1)
    harness.spawns[0]!.crash()
    await waitFor(() => !harness.active.lifecycle!.read().processRunning)
    expect(harness.active.lifecycle.read().phase).toBe('stopped')
  })
  it('Только аутентификация и пустая сессия инструментов, без prompt, с последующим освобождением отдельного процесса', async () => {
    const harness = await createRuntimeHarness(acceptHandshake)
    const session = await connectAcpAccount(harness.ctx, harness.config, new AbortController().signal, TEST_DEPS)
    expect(session.sessionId).toBe('acp-session-1')
    const agent = harness.agents[0]!
    expect(agent.requestsFor('authenticate')).toHaveLength(1)
    expect(agent.requestsFor('session/new')[0]?.params.mcpServers).toEqual([])
    expect(agent.requestsFor('session/prompt')).toHaveLength(0)
    expect(harness.active.link).toBeUndefined()
    expect(harness.spawns[0]?.terminated()).toBe(true)
  })

  it('Отмена входа в GUI не оставляет зависший официальный процесс аутентификации', async () => {
    const harness = await createRuntimeHarness((agent) => {
      agent.on('initialize', () => ({ protocolVersion: 1, agentCapabilities: {} }))
    })
    const controller = new AbortController()
    const pending = connectAcpAccount(harness.ctx, harness.config, controller.signal, TEST_DEPS)
    await waitFor(() => Boolean(harness.agents[0]?.requestsFor('authenticate').length))
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(harness.spawns[0]?.terminated()).toBe(true)
  })
})

describe('Регрессия отмены запуска', () => {
  it('Отмена запуска при зависшей аутентификации завершает процесс, после чего запуск возможен снова', async () => {
    const harness = await createRuntimeHarness((agent, index) => {
      agent.on('initialize', () => ({ protocolVersion: 1, agentCapabilities: {} }))
      if (index > 0) agent.on('authenticate', () => ({}))
    })
    const controller = new AbortController()
    const pending = startAcpRuntimeRaw(harness.ctx, harness.config, handlers, harness.active, {
      ...TEST_DEPS, signal: controller.signal,
    })
    const rejected = expect(pending).rejects.toBeDefined()
    await waitFor(() => (harness.agents[0]?.requestsFor('authenticate').length ?? 0) === 1)
    controller.abort()
    await rejected
    expect(harness.spawns[0]?.terminated()).toBe(true)
    expect(harness.active.inflight).toBeUndefined()
    const link = await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    expect(link.closed).toBe(false)
    expect(harness.spawns).toHaveLength(2)
  })

  it('После отмены на этапе подготовки учётных данных spawn не продолжается', async () => {
    const harness = await createRuntimeHarness(acceptHandshake)
    let release!: () => void
    let entered = false
    const gate = new Promise<void>((resolve) => { release = resolve })
    const controller = new AbortController()
    const pending = startAcpRuntimeRaw(harness.ctx, harness.config, handlers, harness.active, {
      ...TEST_DEPS, signal: controller.signal,
      ensureCredentials: async () => {
        entered = true
        await gate
        return TEST_DEPS.ensureCredentials!()
      },
    })
    const rejected = expect(pending).rejects.toBeDefined()
    await waitFor(() => entered)
    controller.abort()
    release()
    await rejected
    expect(harness.spawns).toHaveLength(0)
  })
})

describe('Очистка после сбоя ensureAcpRuntime (S2)', () => {
  it('Если после spawn отсутствуют каналы и поток не создаётся, процесс всё равно завершается и каталог освобождается', async () => {
    const harness = await createRuntimeHarness((_agent, _index, process) => {
      Object.defineProperty(process.handle, 'stdout', { value: undefined })
    })
    await expect(ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)).rejects.toThrow()
    expect(harness.spawns).toHaveLength(1)
    expect(harness.spawns[0]!.terminated()).toBe(true)
    expect(harness.active.handle).toBeUndefined()
    expect(harness.active.directory).toBeUndefined()
  })

  it('Пересоздание текущего соединения завершает управляемый процесс без выгрузки плагина; следующий вызов создаёт новый процесс', async () => {
    const harness = await createRuntimeHarness((agent) => acceptHandshake(agent))
    const first = await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    await recycleAcpRuntime(harness.active, first)
    expect(harness.spawns[0]?.terminated()).toBe(true)
    expect(harness.active.link).toBeUndefined()
    expect(harness.active.handle).toBeUndefined()
    expect(harness.active.disposed).not.toBe(true)
    const second = await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    expect(second).not.toBe(first)
    expect(harness.spawns).toHaveLength(2)
    // Запоздалая очистка старого хода не должна снимать или завершать новое соединение.
    await recycleAcpRuntime(harness.active, first)
    expect(harness.active.link).toBe(second)
    expect(harness.spawns[1]?.terminated()).toBe(false)
  })

  it('После сбоя initialize в active нет остаточных link/handle, старый процесс завершён, второй вызов пробует заново с нуля', async () => {
    const harness = await createRuntimeHarness((agent, index) => {
      if (index === 0) {
        // У первого процесса рукопожатие падает (ответ JSON-RPC error, эквивалент ошибки дочернего процесса).
        agent.on('initialize', () => Promise.reject(new Error('Сбой рукопожатия')))
        return
      }
      acceptHandshake(agent)
    })

    await expect(ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active))
      .rejects.toMatchObject({
        code: AGY_LINK_ERROR.AGENT_REFUSED,
        message: expect.stringContaining('Сбой рукопожатия'),
      })

    // Ключевой инвариант: не остаётся полусостояния, иначе следующий вызов переиспользует мёртвое соединение.
    expect(harness.active.link).toBeUndefined()
    expect(harness.active.handle).toBeUndefined()
    expect(harness.spawns).toHaveLength(1)
    expect(harness.spawns[0]?.terminated()).toBe(true)

    // Второй вызов заново делает рукопожатие через **новый** spawn и завершается успешно.
    const link = await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    expect(harness.spawns).toHaveLength(2)
    expect(harness.spawns[1]?.terminated()).toBe(false)
    expect(harness.active.link).toBe(link)
    expect(harness.active.handle).toBe(harness.spawns[1]?.handle as never)
    expect(link.initialized).toBe(true)
    // Каждый процесс получил initialize по одному разу; во второй раз первое мёртвое соединение не переиспользовалось.
    expect(harness.agents[0]?.requestsFor('initialize')).toHaveLength(1)
    expect(harness.agents[1]?.requestsFor('initialize')).toHaveLength(1)
    expect(harness.agents[1]?.requestsFor('authenticate')).toHaveLength(1)
    // Путь переиспользования: при наличии активного соединения spawn не выполняется.
    expect(await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)).toBe(link)
    expect(harness.spawns).toHaveLength(2)
  })

  it('После сбоя authenticate active так же очищается, и повтор с нуля возможен', async () => {
    const harness = await createRuntimeHarness((agent, index) => {
      acceptHandshake(agent)
      if (index === 0) agent.on('authenticate', () => Promise.reject(new Error('Сбой аутентификации')))
    })

    await expect(ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active))
      .rejects.toMatchObject({
        code: AGY_LINK_ERROR.AGENT_REFUSED,
        message: expect.stringContaining('Сбой аутентификации'),
      })
    expect(harness.active.link).toBeUndefined()
    expect(harness.active.handle).toBeUndefined()
    expect(harness.spawns[0]?.terminated()).toBe(true)

    const link = await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    expect(harness.spawns).toHaveLength(2)
    expect(link.initialized).toBe(true)
    expect(harness.active.link).toBe(link)
  })

  it('Тайм-аут authenticate задаётся отдельным authTimeoutMs и не обрезается коротким тайм-аутом обычных запросов', async () => {
    const harness = await createRuntimeHarness((agent) => {
      agent.on('initialize', () => ({ protocolVersion: 1, agentCapabilities: {} }))
      // authenticate намеренно не отвечает: сработает только authTimeoutMs.
    })
    const config: AntigravityHostConfig = { ...harness.config, requestTimeoutMs: 20, authTimeoutMs: 400 }

    const started = Date.now()
    await expect(ensureAcpRuntime(harness.ctx, config, handlers, harness.active)).rejects.toMatchObject({
      code: AGY_LINK_ERROR.AUTH_TIMEOUT,
      message: expect.stringContaining('400 мс'),
    })
    // Ожидание аутентификации длится дольше тайм-аута обычного запроса (20ms), значит действительно используется authTimeoutMs.
    expect(Date.now() - started).toBeGreaterThanOrEqual(350)
    expect(harness.active.link).toBeUndefined()
    expect(harness.active.handle).toBeUndefined()
    expect(harness.spawns[0]?.terminated()).toBe(true)
  })
})

describe('Неожиданный выход дочернего процесса после успешного ensureAcpRuntime (R1)', () => {
  it('После done дочернего процесса active очищается: следующий вызов делает новый spawn, а не переиспользует мёртвое соединение', async () => {
    const harness = await createRuntimeHarness((agent) => acceptHandshake(agent))
    const first = await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    expect(harness.spawns).toHaveLength(1)
    expect(harness.active.link).toBe(first)

    harness.spawns[0]?.crash()
    await waitFor(() => harness.active.link === undefined && harness.active.handle === undefined)

    expect(harness.active.link).toBeUndefined()
    expect(harness.active.handle).toBeUndefined()

    const second = await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    expect(harness.spawns).toHaveLength(2)
    expect(second).not.toBe(first)
    expect(harness.active.link).toBe(second)
    expect(harness.agents[1]?.requestsFor('initialize')).toHaveLength(1)
  })
})

describe('Параллельный single-flight ensureAcpRuntime', () => {
  it('Пересоздание мёртвого соединения тоже входит в single-flight: параллельное восстановление даёт только один новый процесс', async () => {
    const harness = await createRuntimeHarness(acceptHandshake)
    const first = await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    let releaseExit!: () => void
    const exited = new Promise<boolean>((resolve) => { releaseExit = () => resolve(true) })
    harness.spawns[0]!.handle.waitForExit = () => exited
    await first.close()
    const second = ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    const third = ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    releaseExit()
    const [a, b] = await Promise.all([second, third])
    expect(a).toBe(b)
    expect(a).not.toBe(first)
    expect(harness.spawns).toHaveLength(2)
    expect(harness.active.handle).toBe(harness.spawns[1]!.handle)
  })

  it('Параллельные вызовы дают один процесс и одно рукопожатие без осиротевших handle', async () => {
    const harness = await createRuntimeHarness((agent) => acceptHandshake(agent))

    const [first, second, third] = await Promise.all([
      ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active),
      ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active),
      ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active),
    ])

    // Процесс только один: параллельные вызовы не создают осиротевший handle (dispose может завершить только active.handle).
    expect(harness.spawns).toHaveLength(1)
    expect(harness.spawns[0]?.terminated()).toBe(false)
    // Все три стороны получают одно соединение; рукопожатие происходит один раз, OAuth повторно не открывается.
    expect(first).toBe(second)
    expect(second).toBe(third)
    expect(harness.agents[0]?.requestsFor('initialize')).toHaveLength(1)
    expect(harness.agents[0]?.requestsFor('authenticate')).toHaveLength(1)
    // После завершения запуска inflight очищен (на успешном пути переиспользование берёт на себя active.link).
    expect(harness.active.inflight).toBeUndefined()
  })

  it('Запросы, пришедшие позже в окне аутентификации, присоединяются к тому же запуску и получают уже аутентифицированное соединение, а не промежуточное состояние', async () => {
    let releaseAuth!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseAuth = resolve
    })
    const harness = await createRuntimeHarness((agent) => {
      agent.on('initialize', () => ({ protocolVersion: 1, agentCapabilities: {} }))
      // authenticate зависает, имитируя «официальная сторона ждёт, пока человек подтвердит авторизацию в браузере».
      agent.on('authenticate', async () => {
        await gate
        return {}
      })
    })

    const first = ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    // Ждём фактической отправки authenticate (initialize завершён, аутентификация ждёт ручного подтверждения).
    await waitFor(() => (harness.agents[0]?.requestsFor('authenticate').length ?? 0) === 1)
    // Ключевой инвариант: до завершения аутентификации active.link не может быть переиспользован.
    expect(harness.active.link).toBeUndefined()

    // Вызовы, пришедшие в окне аутентификации, не обходят inflight и не получают неаутентифицированное соединение.
    const late = ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    expect(harness.spawns).toHaveLength(1)
    expect(harness.agents[0]?.requestsFor('authenticate')).toHaveLength(1)

    releaseAuth()
    const [resolvedFirst, resolvedLate] = await Promise.all([first, late])
    expect(resolvedLate).toBe(resolvedFirst)
    expect(harness.spawns).toHaveLength(1)
    expect(harness.active.link).toBe(resolvedFirst)
  })

  it('При параллельном сбое inflight очищается, следующий вызов повторяет с нуля', async () => {    const harness = await createRuntimeHarness((agent, index) => {
      if (index === 0) {
        agent.on('initialize', () => Promise.reject(new Error('Сбой рукопожатия')))
        return
      }
      acceptHandshake(agent)
    })

    const results = await Promise.allSettled([
      ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active),
      ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active),
    ])
    expect(results.every((entry) => entry.status === 'rejected')).toBe(true)
    expect(harness.spawns).toHaveLength(1)
    expect(harness.spawns[0]?.terminated()).toBe(true)
    // Сбой не должен превращать rejected promise в вечно неповторяемое состояние.
    expect(harness.active.inflight).toBeUndefined()
    expect(harness.active.link).toBeUndefined()

    const link = await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    expect(harness.spawns).toHaveLength(2)
    expect(link.initialized).toBe(true)
  })
})

describe('Пересечение dispose с запуском в процессе', () => {
  it('Выгрузка во время разбора/загрузки бинарника: запуск сразу отменяется, дочерний процесс не создаётся', async () => {
    const harness = await createRuntimeHarness((agent) => acceptHandshake(agent))

    const inflight = ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    // Выгрузка без ожидания разбора/рукопожатия: именно эта последовательность порождает осиротевшие процессы.
    await disposeAcpRuntime(harness.active)

    await expect(inflight).rejects.toMatchObject({ code: AGY_LINK_ERROR.LINK_CLOSED })
    expect(harness.spawns).toHaveLength(0)
    expect(harness.active.disposed).toBe(true)
    await expect(ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active))
      .rejects.toMatchObject({ code: AGY_LINK_ERROR.LINK_CLOSED })
  })

  it('Выгрузка при выполненном spawn и зависшей аутентификации: процесс завершается сразу, без ожидания завершения входа', async () => {
    const harness = await createRuntimeHarness((agent) => {
      agent.on('initialize', () => ({ protocolVersion: 1, agentCapabilities: {} }))
      // authenticate не отвечает никогда: пользователь ещё не подтвердил авторизацию в браузере.
    })

    const inflight = ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    await waitFor(() => (harness.agents[0]?.requestsFor('authenticate').length ?? 0) === 1)
    expect(harness.spawns).toHaveLength(1)
    expect(harness.spawns[0]?.terminated()).toBe(false)

    const started = Date.now()
    await disposeAcpRuntime(harness.active)
    // Важно: выгрузка не ждёт authTimeoutMs (по умолчанию 5 минут), а сразу обрывает соединение.
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(harness.spawns).toHaveLength(1)
    expect(harness.spawns[0]?.terminated()).toBe(true)
    await expect(inflight).rejects.toMatchObject({ code: AGY_LINK_ERROR.LINK_CLOSED })
  })

  it('После dispose новые запросы на запуск не принимаются', async () => {
    const harness = await createRuntimeHarness((agent) => acceptHandshake(agent))
    await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    await disposeAcpRuntime(harness.active)

    expect(harness.spawns[0]?.terminated()).toBe(true)
    await expect(ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active))
      .rejects.toMatchObject({ code: AGY_LINK_ERROR.LINK_CLOSED })
    expect(harness.spawns).toHaveLength(1)
  })
})

describe('Обезличивание диагностического текста при сбое запуска', () => {
  const OAUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=SECRETSTATE'
    + '&code_challenge=SECRETCHALLENGE&code_challenge_method=S256&scope=email'
  const LOGIN_LINE = 'I1015 credential_manager.py:561] Credentials missing or invalid. Launching browser login flow...'

  it('При сбое рукопожатия сообщение об ошибке не содержит исходных state / code_challenge', async () => {
    const harness = await createRuntimeHarness((agent, index, process) => {
      if (index === 0) {
        agent.on('initialize', () => {
          process.writeStderr(`Open the following link to authenticate the ACP server: ${OAUTH_URL}\n`)
          return Promise.reject(new Error('Сбой рукопожатия'))
        })
        return
      }
      acceptHandshake(agent)
    })

    const failure = await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
      .then(() => undefined, (error: unknown) => error)

    const message = failure instanceof Error ? failure.message : String(failure)
    expect(message).toContain('Сбой рукопожатия')
    expect(message).not.toContain('SECRETSTATE')
    expect(message).not.toContain('SECRETCHALLENGE')
    // Контекст, не связанный с учётными данными, сохраняется, и диагностика не обнуляется.
    expect(message).toContain('client_id=abc')
  })

  it('При тайм-ауте ожидания входа выдаётся действенная подсказка без показа URL авторизации', async () => {
    const harness = await createRuntimeHarness((agent, _index, process) => {
      agent.on('initialize', () => ({ protocolVersion: 1, agentCapabilities: {} }))
      process.writeStderr(`${LOGIN_LINE}\nOpen the following link: ${OAUTH_URL}\n`)
      // authenticate не отвечает → срабатывает authTimeoutMs.
    })
    const config: AntigravityHostConfig = { ...harness.config, requestTimeoutMs: 20, authTimeoutMs: 300 }

    const failure = await ensureAcpRuntime(harness.ctx, config, handlers, harness.active)
      .then(() => undefined, (error: unknown) => error)

    const message = failure instanceof Error ? failure.message : String(failure)
    expect(message).toContain('Завершите авторизацию в браузере')
    expect(message).not.toContain('SECRETSTATE')
    expect(message).not.toContain('SECRETCHALLENGE')
    expect(message).not.toContain('accounts.google.com')
  })

  it('Пароль userinfo прокси из stderr не попадает в сообщение об ошибке', async () => {
    const harness = await createRuntimeHarness((agent, index, process) => {
      if (index === 0) {
        agent.on('initialize', () => {
          process.writeStderr('proxy dial failed via http://alice:hunter2@127.0.0.1:7890\n')
          return Promise.reject(new Error('Сбой рукопожатия'))
        })
        return
      }
      acceptHandshake(agent)
    })
    const config: AntigravityHostConfig = { ...harness.config, proxyUrl: 'http://alice:hunter2@127.0.0.1:7890' }

    const failure = await ensureAcpRuntime(harness.ctx, config, handlers, harness.active)
      .then(() => undefined, (error: unknown) => error)

    const message = failure instanceof Error ? failure.message : String(failure)
    expect(message).toContain('Сбой рукопожатия')
    expect(message).toContain('proxy dial failed')
    expect(message).not.toContain('hunter2')
  })
})

describe('Новые предварительные проверки на пути запуска', () => {
  it('Рабочий каталог тоже проходит проверку целостности: из каталога Low официальный процесс не запускается', async () => {
    const harness = await createRuntimeHarness(acceptHandshake)
    let runtimePath: string | undefined
    await expect(startAcpRuntimeRaw(harness.ctx, harness.config, handlers, harness.active, {
      ...TEST_DEPS,
      probeLowIntegrity: async (path) => {
        if (path.includes('instance-')) { runtimePath = path; return true }
        return false
      },
    })).rejects.toMatchObject({ code: AGY_BINARY_ERROR.LOW_INTEGRITY })
    expect(runtimePath).toBeDefined()
    expect(harness.spawns).toHaveLength(0)
    expect(existsSync(runtimePath!)).toBe(false)
    expect(harness.active.directory).toBeUndefined()
  })

  it('Отмена во время проверки рабочего каталога: неиспользованный каталог освобождается, spawn не выполняется', async () => {
    const harness = await createRuntimeHarness(acceptHandshake)
    const controller = new AbortController()
    let runtimePath: string | undefined
    let releaseCheck!: () => void
    const checked = new Promise<void>((resolve) => { releaseCheck = resolve })
    const pending = startAcpRuntimeRaw(harness.ctx, harness.config, handlers, harness.active, {
      ...TEST_DEPS, signal: controller.signal,
      probeLowIntegrity: async (path) => {
        if (path.includes('instance-')) { runtimePath = path; await checked }
        return false
      },
    })
    const rejected = expect(pending).rejects.toBeDefined()
    await waitFor(() => runtimePath !== undefined)
    controller.abort()
    releaseCheck()
    await rejected
    expect(harness.spawns).toHaveLength(0)
    expect(existsSync(runtimePath!)).toBe(false)
    expect(harness.active.directory).toBeUndefined()
  })

  it('При сбое рукопожатия без доказательства выхода управляемого процесса каталог и handle сохраняются, новые запуски блокируются', async () => {
    let canConfirmExit = false
    const harness = await createRuntimeHarness((agent, index, process) => {
      if (index === 0) {
        process.handle.waitForExit = async () => canConfirmExit
        agent.on('initialize', () => Promise.reject(new Error('Сбой рукопожатия')))
      } else acceptHandshake(agent)
    })
    try {
      await expect(ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)).rejects.toThrow()
      const directory = harness.active.directory
      expect(directory).toBeDefined()
      expect(existsSync(directory!.path)).toBe(true)
      expect(harness.active.handle).toBe(harness.spawns[0]!.handle)
      await expect(ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)).rejects.toMatchObject({ code: AGY_LINK_ERROR.LINK_CLOSED })
      expect(harness.spawns).toHaveLength(1)
      expect(existsSync(directory!.path)).toBe(true)
      canConfirmExit = true
      await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
      expect(harness.spawns).toHaveLength(2)
      expect(existsSync(directory!.path)).toBe(false)
    } finally {
      canConfirmExit = true
    }
  })

  it('При готовом состоянии входа authenticate пропускается (иначе без интерактивного браузера пришлось бы ждать 5 минут впустую)', async () => {
    const harness = await createRuntimeHarness((agent) => {
      agent.on('initialize', () => ({ protocolVersion: 1, agentCapabilities: {} }))
      // Обработчик authenticate регистрируется намеренно: если его вызовут, останется запись.
      agent.on('authenticate', () => ({}))
    })
    try {
      const link = await startAcpRuntimeRaw(harness.ctx, harness.config, handlers, harness.active, {
        ensureCredentials: async () => ({
          ready: true,
          status: 'imported',
          authType: 'oauth-personal',
          tokenPath: '',
          settingsPath: '',
          settingsWritten: true,
        }),
        probeLowIntegrity: async () => false,
      })
      expect(link).toBeDefined()
      expect(harness.agents[0]!.requestsFor('authenticate')).toHaveLength(0)
      expect(harness.agents[0]!.requestsFor('initialize')).toHaveLength(1)
    } finally {
      await harness.dispose()
    }
  })

  it('Бинарник в каталоге низкой целостности сразу даёт ошибку без spawn (иначе это выглядит как зависание без объяснения)', async () => {
    const harness = await createRuntimeHarness(() => undefined)
    try {
      await expect(
        startAcpRuntimeRaw(harness.ctx, harness.config, handlers, harness.active, {
          ensureCredentials: async () => ({
            ready: true,
            status: 'existing',
            authType: 'oauth-personal',
            tokenPath: '',
            settingsPath: '',
            settingsWritten: false,
          }),
          probeLowIntegrity: async () => true,
        }),
      ).rejects.toMatchObject({ code: AGY_BINARY_ERROR.LOW_INTEGRITY })
      expect(harness.spawns).toHaveLength(0)
    } finally {
      await harness.dispose()
    }
  })

  it('Закрытое мёртвое соединение не переиспользуется: следующий вызов завершает старый процесс и запускает новый', async () => {
    // Нарушение протокола или сбой чтения потока закрывают AgentLink, но дочерний процесс жив, а handle.done не срабатывает,
    // раньше `if (active.link) return active.link` навсегда отдавал это мёртвое соединение вызывающей стороне.
    const harness = await createRuntimeHarness((agent) => acceptHandshake(agent))
    const first = await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    await first.close()
    expect(first.closed).toBe(true)
    expect(harness.spawns[0]?.terminated()).toBe(false)
    const second = await ensureAcpRuntime(harness.ctx, harness.config, handlers, harness.active)
    expect(second).not.toBe(first)
    expect(second.closed).toBe(false)
    expect(harness.spawns).toHaveLength(2)
    expect(harness.spawns[0]?.terminated()).toBe(true)
    expect(harness.active.link).toBe(second)
  })

  it('При неготовом состоянии входа authenticate всё равно выполняется, а причина попадает в сообщение об ошибке', async () => {
    // Официальный authenticate не отвечает без интерактивного браузера: ожидание воспроизводится очень коротким authTimeoutMs.
    const harness = await createRuntimeHarness((agent) => {
      agent.on('initialize', () => ({ protocolVersion: 1, agentCapabilities: {} }))
    })
    const config: AntigravityHostConfig = { ...harness.config, authTimeoutMs: 30 }
    try {
      await expect(
        startAcpRuntimeRaw(harness.ctx, config, handlers, harness.active, {
          ensureCredentials: async () => ({
            ready: false,
            status: 'unavailable',
            authType: 'oauth-personal',
            tokenPath: '',
            settingsPath: '',
            settingsWritten: false,
            note: 'Не найдено импортируемое официальное состояние входа',
          }),
          probeLowIntegrity: async () => false,
        }),
      ).rejects.toThrow(/Не найдено импортируемое официальное состояние входа/)
      expect(harness.agents[0]!.requestsFor('authenticate')).toHaveLength(1)
    } finally {
      await harness.dispose()
    }
  })
})
