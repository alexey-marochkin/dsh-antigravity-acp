/**
 * Регрессия удобства использования (вторая серия аудита плагина): проксируемый fetch, тайм-аут и отмена загрузки, резервное обновление учётных данных и атомарная запись,
 * сохранение прошлого значения при сбое квоты, заранее прерванные запросы, версия клиента.
 */
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { AnyMessage, Stream } from '@agentclientprotocol/sdk'
import { AgentLink, AGY_CLIENT_INFO, AGY_LINK_ERROR } from '../src/protocol/agent-link.js'
import { downloadBinary } from '../src/runtime/binary.js'
import { ensureAcpCredentials } from '../src/runtime/credentials.js'
import { createProxiedFetch, matchesBypass } from '../src/runtime/proxied-fetch.js'
import type { UndiciLike } from '../src/runtime/proxied-fetch.js'
import { AgYQuotaService, AGY_QUOTA_SERVICE } from '../src/quota/quota-remote.js'
import type { CliRun } from '../src/runtime/agy-cli.js'
import type { QuotaTokenState } from '../src/runtime/quota.js'

describe('createProxiedFetch', () => {
  const proxy = { url: 'http://127.0.0.1:7890', bypass: 'localhost,127.0.0.1,::1' }

  function fakeUndici(): { undici: UndiciLike; calls: Array<{ url: string; dispatcher: unknown }>; agents: string[] } {
    const calls: Array<{ url: string; dispatcher: unknown }> = []
    const agents: string[] = []
    class ProxyAgent {
      constructor(options: { uri: string }) {
        agents.push(options.uri)
      }
    }
    return {
      calls,
      agents,
      undici: {
        ProxyAgent: ProxyAgent as unknown as UndiciLike['ProxyAgent'],
        fetch: async (url, init) => {
          calls.push({ url, dispatcher: init?.dispatcher })
          return new Response('via-proxy')
        },
      },
    }
  }

  it('При настроенном http-прокси запрос идёт через undici ProxyAgent, и agent создаётся только один раз', async () => {
    const fake = fakeUndici()
    const direct: string[] = []
    const doFetch = createProxiedFetch(proxy, {
      loadUndici: async () => fake.undici,
      fallback: async (input) => { direct.push(String(input)); return new Response('direct') },
    })
    expect(await (await doFetch('https://oauth2.googleapis.com/token')).text()).toBe('via-proxy')
    await doFetch('https://dl.google.com/x')
    expect(fake.agents).toEqual(['http://127.0.0.1:7890/'])
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[0]!.dispatcher).toBeDefined()
    expect(direct).toEqual([])
  })

  it('Выход хоста используется только без прокси или при явном исключении; при сбое зависимости прямое подключение недопустимо', async () => {
    const direct: string[] = []
    const fallback = async (input: string | URL | Request): Promise<Response> => { direct.push(String(input)); return new Response('direct') }
    const fake = fakeUndici()
    await createProxiedFetch(undefined, { fallback })('https://a.test/')
    await createProxiedFetch(proxy, { loadUndici: async () => fake.undici, fallback })('http://127.0.0.1:9/mcp')
    await expect(createProxiedFetch(proxy, { loadUndici: async () => undefined, fallback })('https://c.test/')).rejects.toThrow(/undici/)
    expect(direct).toEqual(['https://a.test/', 'http://127.0.0.1:9/mcp'])
    expect(fake.calls).toEqual([])
  })

  it('SOCKS5 и SOCKS5H идут через прокси с сохранением имени и пароля SOCKS', async () => {
    const fake = fakeUndici()
    const doFetch = createProxiedFetch({ url: 'socks5h://alice:pass@127.0.0.1:1080', bypass: '' }, { loadUndici: async () => fake.undici, fallback: async () => { throw new Error('must not connect directly') } })
    await doFetch('https://example.com')
    expect(fake.agents).toEqual(['socks5://alice:pass@127.0.0.1:1080'])
    expect(fake.calls).toHaveLength(1)
    await doFetch.close()
    await expect(doFetch('https://example.com')).rejects.toThrow(/Передача через прокси закрыта/)
  })

  it('Неподдерживаемый SOCKS4 даёт сбой до любого запроса', () => {
    expect(() => createProxiedFetch({ url: 'socks4://localhost:1080', bypass: '' })).toThrow(/SOCKS4/)
  })

  it('Сопоставление списка исключений: точный хост и шаблонный суффикс', () => {
    expect(matchesBypass('localhost', 'localhost,127.0.0.1')).toBe(true)
    expect(matchesBypass('localhost', 'localhost:8080,127.0.0.1:7890')).toBe(true)
    expect(matchesBypass('127.0.0.1', '127.0.0.1:7890')).toBe(true)
    expect(matchesBypass('a.internal', '*.internal')).toBe(true)
    expect(matchesBypass('a.internal', '.internal')).toBe(true)
    expect(matchesBypass('example.com', '*.internal,localhost')).toBe(false)
    expect(matchesBypass('::1', '::1')).toBe(true)
    expect(matchesBypass('::1', '[::1]:8080')).toBe(true)
  })
})

describe('Тайм-аут и отмена downloadBinary', () => {
  const hang = (_url: string, init: { signal?: AbortSignal }): Promise<never> =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })

  it('При зависании сети запрос прерывается по тайм-ауту, а не ждёт вечно', async () => {
    await expect(downloadBinary('https://dl.google.com/x.zip', { fetchImpl: hang, timeoutMs: 30 })).rejects.toBeDefined()
  })

  it('Signal вызывающей стороны (выгрузка плагина) сразу отменяет загрузку', async () => {
    const controller = new AbortController()
    const pending = downloadBinary('https://dl.google.com/x.zip', { fetchImpl: hang, signal: controller.signal, timeoutMs: 60_000 })
    controller.abort(new Error('Плагин выгружен'))
    await expect(pending).rejects.toThrow('Плагин выгружен')
  })
})

const HOME = '/home/tester'
const ACP_DIR = join(HOME, '.gemini', 'antigravity-acp')
const TOKEN_PATH = join(ACP_DIR, 'acp_token.json')
const CLI_TOKEN_PATH = join(HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
const CLIENT = { clientId: '1-a.apps.googleusercontent.com', clientSecret: 'GOCSPX-x' }
const STALE_DOC = JSON.stringify({
  client_id: CLIENT.clientId,
  client_secret: CLIENT.clientSecret,
  refresh_token: 'revoked-token',
  token_uri: 'https://oauth2.googleapis.com/token',
  scopes: [],
  token: 'old',
  expiry: '2020-01-01T00:00:00.000Z',
})

describe('Резервное обновление в ensureAcpCredentials', () => {
  function setup() {
    const files = new Map<string, string>([
      [TOKEN_PATH, STALE_DOC],
      [CLI_TOKEN_PATH, JSON.stringify({ token: { refresh_token: 'fresh-cli-token' } })],
    ])
    const tried: string[] = []
    return {
      files,
      tried,
      deps: {
        homedir: () => HOME,
        env: {},
        readFileImpl: async (path: string) => {
          const value = files.get(path)
          if (value === undefined) throw new Error('ENOENT')
          return value
        },
        writeFileImpl: async (path: string, data: string) => { files.set(path, data) },
        mkdirImpl: async () => undefined,
        resolveClient: async () => CLIENT,
        now: () => Date.parse('2026-10-20T00:00:00.000Z'),
      },
    }
  }

  it('Если refresh_token в acp_token.json отозван, обновление выполняется по текущему состоянию входа CLI', async () => {
    const { files, tried, deps } = setup()
    const result = await ensureAcpCredentials({
      ...deps,
      refresh: async (state: QuotaTokenState) => {
        tried.push(state.refreshToken ?? '')
        if (state.refreshToken === 'revoked-token') throw new Error('invalid_grant')
        return { accessToken: 'new-access', refreshToken: state.refreshToken, expiry: '2099-01-01T00:00:00.000Z' }
      },
    })
    expect(tried).toEqual(['revoked-token', 'fresh-cli-token'])
    expect(result).toMatchObject({ ready: true, status: 'imported' })
    expect(JSON.parse(files.get(TOKEN_PATH)!)).toMatchObject({ refresh_token: 'fresh-cli-token', token: 'new-access' })
  })

  it('При сбое обоих путей действует прежняя деградация: пригодные учётные данные на диске означают ready', async () => {
    const { deps } = setup()
    const result = await ensureAcpCredentials({ ...deps, refresh: async () => { throw new Error('invalid_grant') } })
    expect(result.ready).toBe(true)
    expect(result.status).toBe('existing')
    expect(result.note).toMatch(/Не удалось обновить access token/)
  })
})

describe('Сбой квоты сохраняет прошлое значение', () => {
  const CREDITS = JSON.stringify({ status: 'SUCCESS', num_turns: 0, command: { name: 'credits', data: { remaining_credits: 100 } } })
  const USAGE = JSON.stringify({
    status: 'SUCCESS',
    command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [{ name: '5h', window: '5h', remaining_fraction: 0.62 }] }] } },
  })

  it('Сначала успех, затем сбой: чтение сохраняет устаревший снимок, а отдельное обновление сразу восстанавливает', async () => {
    let call = 0
    const run: CliRun = async (request) => {
      if (request.argv.includes('/credits')) return { exitCode: 0, stdout: CREDITS, stderr: '' }
      call += 1
      if (call === 1) return { exitCode: 0, stdout: USAGE, stderr: '' }
      if (call === 2) return { exitCode: 1, stdout: '', stderr: 'network down' }
      return { exitCode: 0, stdout: USAGE, stderr: '' }
    }
    const ctx = new Context()
    ctx.plugin(AgYQuotaService, { cli: { run, cliPath: '/fake/agy' }, cliQuotaEnabled: () => true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const service = ctx.get(AGY_QUOTA_SERVICE) as AgYQuotaService
    expect((await service.refresh()).stale).toBeUndefined()
    const failed = await service.refresh()
    expect(failed).toMatchObject({ status: 'ok', stale: true })
    expect(failed.staleReason).toMatch(/network down|код выхода/)
    expect(failed.groups).toHaveLength(1)
    expect((await service.read()).stale).toBe(true)
    expect(call).toBe(2)
    const recovered = await service.refresh()
    expect(call).toBe(3)
    expect(recovered.stale).toBeUndefined()
  })

  it('Резервный путь HTTP тоже сохраняет прошлые успешные данные: сбой обновления не превращается в «не удалось прочитать квоту»', async () => {
    let healthy = true
    const SUMMARY = { groups: [{ displayName: 'Модель Gemini', buckets: [{ bucketId: '5h', displayName: '5 часов', window: '5h', remainingFraction: 0.625 }] }] }
    const json = (value: unknown): Response => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith(':loadCodeAssist')) {
        if (!healthy) return new Response('internal error', { status: 500 })
        return json({ cloudaicompanionProject: 'proj-1' })
      }
      if (url.endsWith(':retrieveUserQuotaSummary')) return json(SUMMARY)
      return new Response('{}', { status: 404 })
    }
    const deps = {
      homedir: () => HOME,
      // Предоставляется только состояние входа CLI (token свежий, обновление не нужно); все прочие пути дают ENOENT,
      // реальные файлы не затрагиваются (включая реально существующий на машине agy.exe).
      readFileImpl: async (path: string) => {
        if (path.endsWith('antigravity-oauth-token')) {
          return JSON.stringify({ token: { access_token: 'A', expiry: '2099-01-01T00:00:00Z' } })
        }
        throw new Error('ENOENT')
      },
      fetchImpl,
      baseUrl: 'https://fake.example/v1internal',
    }
    const ctx = new Context()
    ctx.plugin(AgYQuotaService, { deps })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const service = ctx.get(AGY_QUOTA_SERVICE) as AgYQuotaService
    const first = await service.refresh()
    expect(first).toMatchObject({ status: 'ok' })
    expect(first.groups).toHaveLength(1)
    healthy = false
    const failed = await service.refresh()
    // Та же семантика сохранения stale, что и на основном пути CLI: показываются старые данные с меткой stale, а не ошибка на всю панель.
    expect(failed).toMatchObject({ status: 'ok', stale: true })
    expect(failed.staleReason).toMatch(/HTTP 500|ошибка/)
    expect(failed.groups).toHaveLength(1)
  })

  it('Чтение снимка в том же tick не блокирует настоящее обновление вышестоящей стороны', async () => {
    let call = 0
    const run: CliRun = async (request) => {
      if (request.argv.includes('/credits')) return { exitCode: 0, stdout: CREDITS, stderr: '' }
      call += 1
      return { exitCode: 0, stdout: USAGE, stderr: '' }
    }
    const ctx = new Context()
    ctx.plugin(AgYQuotaService, { cli: { run, cliPath: '/fake/agy' }, cliQuotaEnabled: () => true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const service = ctx.get(AGY_QUOTA_SERVICE) as AgYQuotaService
    await service.refresh()
    const before = call
    // Снимок и вышестоящая сторона работают через read / refresh, и оба могут выполняться одновременно.
    const cached = service.read()
    const forced = service.refresh()
    const [a, b] = await Promise.all([cached, forced])
    expect(a.groups).toHaveLength(1)
    expect(b.groups).toHaveLength(1)
    // force должен вызвать реальное получение данных через CLI, а не вернуть результат незавершённого чтения из кэша.
    expect(call).toBe(before + 1)
  })
})

describe('Детали AgentLink', () => {
  it('При уже прерванном signal запрос не отправляется', async () => {
    const written: AnyMessage[] = []
    const stream: Stream = {
      readable: new ReadableStream<AnyMessage>(),
      writable: new WritableStream<AnyMessage>({ write: (message) => { written.push(message) } }),
    }
    const link = new AgentLink({ stream })
    const controller = new AbortController()
    controller.abort(new Error('Отменено пользователем'))
    await expect(link.request('session/prompt', {}, { signal: controller.signal })).rejects.toMatchObject({
      code: AGY_LINK_ERROR.REQUEST_TIMEOUT,
    })
    expect(written).toEqual([])
  })

  it('Версия clientInfo берётся из package.json, а не хардкодится как 0.1.0', async () => {
    const { readFileSync } = await import('node:fs')
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    expect(AGY_CLIENT_INFO.version).toBe(pkg.version)
  })
})
