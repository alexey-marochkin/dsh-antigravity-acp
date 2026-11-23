/**
 * Точка входа плагина Cordis: регистрирует в ctx.llm провайдер antigravity-acp (LlmAdapter).
 *
 * Внедряет 'llm' (реестр adapter) и 'subprocess' (сервис управляемых подпроцессов
 * жизненного цикла).
 * Подпроцессы всегда создаются через ctx.subprocess; import child_process запрещён.
 *
 * Замыкание жизненного цикла: при dispose завершаются управляемые процессы и
 * закрывается AgentLink, после подтверждения выхода освобождается рабочий
 * каталог, и в конце закрывается приватный loopback MCP-мост внутри процесса
 * плагина.
 */
import { createReadStream, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LlmError } from '@deepseek-ai/dsh-llm'
import { llmError } from './runtime/llm-error.js'
import type {} from '@deepseek-ai/dsh-llm'
import type { ClientCapabilities } from '@agentclientprotocol/sdk'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { AntigravityAcpAdapter, AGY_PROVIDER_ID } from './adapter/antigravity-adapter.js'
import type { AdapterMetadata } from './adapter/antigravity-adapter.js'
import { PooledAcpAdapter } from './pool/pooled-adapter.js'
import { AgentLink, agentStreamFromSubprocess, AGY_CLIENT_INFO, AGY_LINK_ERROR, launchAcpAgent } from './protocol/agent-link.js'
import type { AgentLinkHandlers } from './protocol/agent-link.js'
import {
  AGY_BINARY_ERROR,
  cleanupStaleRuntimeDirectories,
  cleanupStaleStagingDirs,
  DEFAULT_ACP_SERVER_VERSION,
  ensureAgentBinary,
  resolveCacheDir,
  resolveInstallRoot,
  createRuntimeDirectory,
  releaseRuntimeDirectory,
  defaultAgentArgs,
} from './runtime/binary.js'
import type { RuntimeDirectoryLease } from './runtime/binary.js'
import { ProxyConfigError, resolveHttpsProxy, resolveProxy } from './runtime/proxy-env.js'
import { createLiveProxiedFetch, createProxiedFetch } from './runtime/proxied-fetch.js'
import type { ResolvedProxy } from './runtime/proxy-env.js'
import { ensureAcpCredentials } from './runtime/credentials.js'
import type { AcpCredentialResult } from './runtime/credentials.js'
import { describeLowIntegrity, isLowIntegrityTarget } from './runtime/integrity.js'
import { describeAuthWait, redactSensitiveText } from './runtime/redact.js'
import { readCachedCatalog, writeCachedCatalog } from './runtime/catalog-cache.js'
import { createFileSessionMapStore } from './runtime/session-map.js'
import { agyCliCandidates, createSubprocessCliRun, fetchAgyModels } from './runtime/agy-cli.js'
import { AgYQuotaService, registerAgYQuotaRemote } from './quota/quota-remote.js'
import { SettingsControl } from './quota/control.js'
import { AcpLifecycle } from './runtime/lifecycle.js'
import { liveHostConfig } from './settings.js'
import type { AntigravityHostConfig, AntigravityPluginConfig } from './settings.js'
import { ProxyAccountService } from './proxy/account-service.js'
import { AgYProxyAccountService } from './proxy/account-remote.js'
import { createProxyModeBus } from './proxy/mode-bus.js'
import type { ProxyModeBus } from './proxy/mode-bus.js'
import { fetchProxyQuotaSnapshot } from './proxy/quota-source.js'
import { createProxyTransport } from './proxy/transport.js'
import type { ProxyModelCatalog } from './proxy/adapter.js'

export { AGY_PROVIDER_ID } from './adapter/antigravity-adapter.js'
export { Config } from './settings.js'
export type { AntigravityHostConfig } from './settings.js'

// Loader is optional in headless compositions; its live-update event is scoped
// to the owning plugin fiber, so unrelated settings never invalidate our catalog.
declare module '@deepseek-ai/cordis' {
  interface Events {
    'loader/volatile-update'(paths: string[][]): void
  }
}

export const name = 'llm-antigravity-acp'
export const inject = ['llm', 'subprocess']

/**
 * Возможности клиента, которые этот плагин объявляет агенту: **все выключены**.
 *
 * Принцип работы без человека: инструменты всегда отдаются агенту через
 * приватный loopback MCP-мост, и агент не касается файловой системы и терминала
 * хоста напрямую. Поэтому fs-чтение/запись и terminal — все false; если агент всё
 * же пришлёт такие нативные запросы, adapter зафиксирует «непредусмотренную
 * нативную активность» и завершит раунд (см. adapter/prompt-turn.ts). elicitation
 * тоже выключен: без человека собирать ответы нельзя.
 */
export const AGY_CLIENT_CAPABILITIES: ClientCapabilities = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  // elicitation целиком опущен: по ACP d.ts пропуск и null означают, что
  // возможность не объявлена, поэтому агент не вызовет session/create_elicitation.
}

/** Активные ACP-ресурсы, которыми владеет плагин и которые нужно очистить при dispose. */
export interface ActiveAcpRuntime {
  directory?: RuntimeDirectoryLease
  lifecycle?: AcpLifecycle
  link?: AgentLink
  handle?: SubprocessHandle
  /**
   * Идущий процесс запуска. Между проверкой дубликата в `ensureAcpRuntime` и
   * записью `link` проходит несколько await (`ensureAgentBinary` / `mkdir` /
   * spawn), поэтому одна синхронная проверка `active.link` не мешает двум
   * параллельным первым раундам запустить по официальному процессу (осиротевший
   * handle, двойной OAuth). Этот promise сводит параллельные вызовы к одному
   * запуску.
   */
  inflight?: Promise<AgentLink>
  /** Плагин выгружен. После установки флага новые цепочки не запускаются, dispose дожидается завершения текущего запуска и лишь потом убирает. */
  disposed?: boolean
  /** Отменяет идущую загрузку бинарника при выгрузке (иначе выгрузке пришлось бы ждать загрузку длиной в несколько минут). */
  abort?: AbortController
  /** Хук закрытия приватного loopback MCP-моста внутри процесса плагина (регистрирует adapter). */
  bridgeTeardown?: () => Promise<void>
}

/**
 * Порядок очистки (dispose из apply и тесты используют один и тот же путь):
 *
 * 1. Ставим `disposed`, чтобы последующие `ensureAcpRuntime` сразу падали, а не
 *    запускали ещё один процесс;
 * 2. **сначала рвём цепочку**: `link?.close()` + `handle?.terminate()`. Это нужно
 *    сделать до ожидания in-flight — иначе запуск, застрявший в `authenticate`
 *    (до `authTimeoutMs`, по умолчанию 5 минут), затянет выгрузку до тех пор,
 *    пока пользователь не закончит вход, а вызывающий получит только что
 *    прошедшую аутентификацию и тут же закрытую ссылку (ложный успех);
 * 3. ждём завершения запуска в полёте. К этому моменту он упадёт из-за разрыва
 *    цепочки, ошибка проглатывается; всё же закрываем один крайний случай:
 *    in-flight уже прошёл spawn, но ещё не успел terminate собственный handle.
 * 4. Закрываем приватный MCP-мост.
 */
export async function disposeAcpRuntime(active: ActiveAcpRuntime): Promise<void> {
  active.disposed = true
  // Сначала синхронно останавливаем производителя adapter и таймеры, затем рвём цепочку; очистку моста не ждём, чтобы завершить подпроцесс.
  const bridgeCleanup = active.bridgeTeardown?.()
  void bridgeCleanup?.catch(() => undefined)
  active.abort?.abort(new Error('Плагин выгружен'))
  active.handle?.terminate()
  await active.link?.close().catch(() => undefined)
  await active.inflight?.catch(() => undefined)
  const handle = active.handle
  handle?.terminate()
  if (active.directory && (!handle || await handle.waitForExit(AbortSignal.timeout(10_000)).catch(() => false))) {
    await releaseRuntimeDirectory(active.directory).catch(() => undefined)
    active.directory = undefined
  }
  await bridgeCleanup
  active.lifecycle?.stopped('disposed')
}

export type { AgentLinkHandlers }

/** Утилизирует неудавшееся/отменённое соединение и его управляемые процессы, не выгружая плагин; старое соединение не может остановить более новое. */
export async function recycleAcpRuntime(active: ActiveAcpRuntime, link: AgentLink): Promise<void> {
  const handle = active.link === link ? active.handle : undefined
  if (active.link === link) active.lifecycle?.recycling()
  handle?.terminate()
  await link.close()
  if (handle && !await handle.waitForExit(AbortSignal.timeout(10_000))) {
    throw llmError('Управляемый процесс Antigravity ACP не завершился в срок утилизации; новый раунд открыть нельзя', AGY_LINK_ERROR.LINK_CLOSED)
  }
  if (active.link === link && active.directory) {
    await releaseRuntimeDirectory(active.directory).catch(() => undefined)
    active.directory = undefined
  }
  if (active.link === link) { active.link = undefined; active.lifecycle?.stopped() }
  if (handle && active.handle === handle) active.handle = undefined
}

/**
 * Внедряемые внешние зависимости на пути запуска.
 *
 * Обе — действия, которые «трогают реальную среду» (чтение/запись профиля
 * пользователя, запуск системных команд); в проде используются реализации по
 * умолчанию, в тестах — подделки, иначе юнит-тесты трогали бы реальное состояние
 * входа, а поддельный subprocess получил бы процесс icacls, которого не знает.
 */
export interface AcpRuntimeDeps {
  /** Прогрев использует только существующее состояние входа и не запускает вход в браузере. */
  allowInteractiveAuth?: boolean
  /** Сигнал отмены текущего запроса запуска; права хоста он не меняет. */
  signal?: AbortSignal
  /** fetch для собственных HTTPS-запросов плагина (загрузка, перевыпуск); по умолчанию строится по настроенному прокси. */
  fetchImpl?: typeof fetch
  /** Готовит официальное состояние входа (acp_token.json + settings.json); по умолчанию импортируются учётные данные локального официального CLI. */
  ensureCredentials?: () => Promise<AcpCredentialResult>
  /** Проверка низкой целостности Windows; по умолчанию один разовый вызов icacls только на чтение через ctx.subprocess. */
  probeLowIntegrity?: (executablePath: string, subprocess: SubprocessRuntime) => Promise<boolean>
}

/**
 * Создаёт и запускает ACP-среду (разбор бинарника → spawn через ctx.subprocess →
 * initialize → authenticate).
 *
 * **single-flight**: параллельные вызовы делят один promise запуска, запускается
 * один официальный процесс и выполняется одна authenticate.
 *
 * Порядок трёх проверок имеет значение и **меняться не должен**:
 * 1. `disposed` первый — после выгрузки плагина никакой запуск не принимается;
 * 2. `inflight` должен идти перед `link`: `authenticate` может ждать ручного
 *    завершения авторизации в браузере (по умолчанию 5 минут), и пришедшие в это
 *    время вызовы обязаны сходиться к одному запуску, а **не** получать ещё не
 *    аутентифицированную ссылку для `session/new`;
 * 3. `link` записывается только после успеха initialize + authenticate (см.
 *    `startAcpRuntime`), поэтому его пригодность к переиспользованию означает,
 *    что цепочка аутентифицирована.
 *
 * Сбой не оставляет остатков: любой сбой initialize / authenticate (исключение
 * или таймаут) закрывает старый link, завершает старый handle, очищает inflight
 * и лишь затем бросает исходную ошибку, чтобы следующий вызов мог начать заново,
 * а не переиспользовать мёртвую цепочку или закэшированный rejected promise.
 */
export async function ensureAcpRuntime(
  ctx: Context,
  config: AntigravityHostConfig,
  handlers: AgentLinkHandlers,
  active: ActiveAcpRuntime,
  deps: AcpRuntimeDeps = {},
): Promise<AgentLink> {
  if (active.disposed) {
    throw llmError('Плагин Antigravity ACP выгружен, запустить цепочку ACP нельзя', AGY_LINK_ERROR.LINK_CLOSED)
  }
  if (active.inflight) return active.inflight
  if (active.link) {
    if (!active.link.closed) { active.lifecycle?.reused(); return active.link }
    // Цепочка закрылась сама (обрыв потока / сбой чтения / сбой посреди
    // утилизации), но подпроцесс может быть ещё жив, а handle.done не сработает:
    // нельзя навсегда отдавать эту мёртвую цепочку вызывающему, иначе каждый
    // следующий раунд будет сообщать «ACP-цепочка закрыта» на session/new до
    // перезапуска. Завершаем старый процесс и запускаем заново.
  }
  // Синхронное присваивание: до первого await внутри startAcpRuntime другой вызывающий не вклинится.
  active.lifecycle?.starting()
  const inflight = startAcpRuntime(ctx, config, handlers, active, deps)
  active.inflight = inflight
  try {
    return await inflight
  } catch (error) {
    if (!active.disposed) {
      active.lifecycle?.stopped()
      if (!deps.signal?.aborted) active.lifecycle?.failed(error)
    }
    throw error
  } finally {
    // На успешном пути link уже на месте; на пути сбоя здесь очищается inflight,
    // чтобы следующая попытка началась заново. Чистим только если это всё ещё
    // тот же promise, чтобы не удалить чужой.
    if (active.inflight === inflight) active.inflight = undefined
  }
}

/** Внутренняя реализация одного запуска; сведение к single-flight делает вызывающий. */
async function startAcpRuntime(
  ctx: Context,
  config: AntigravityHostConfig,
  handlers: AgentLinkHandlers,
  active: ActiveAcpRuntime,
  deps: AcpRuntimeDeps,
): Promise<AgentLink> {
  // Recovery belongs to the same single-flight operation as creation.
  if (active.link) await recycleAcpRuntime(active, active.link)
  if (active.handle) {
    active.handle.terminate()
    if (!await active.handle.waitForExit(AbortSignal.timeout(10_000)).catch(() => false)) {
      throw llmError('Предыдущий процесс ACP ещё не подтвердил выход; безопасно запустить новое соединение нельзя', AGY_LINK_ERROR.LINK_CLOSED)
    }
    active.handle = undefined
    if (active.directory) {
      await releaseRuntimeDirectory(active.directory).catch(() => undefined)
      active.directory = undefined
    }
  }
  const subprocess: SubprocessRuntime = ctx.subprocess
  active.abort ??= new AbortController()
  // Некорректный прокси на этом слое превращается в LlmError с префиксом AGY_:
  // и текст остаётся действенным, и он не попадает в стандартный словарь
  // повторяемых ошибок хоста (иначе повтор шага заново запускал бы spawn и OAuth).
  const downloadProxy = (() => {
    try {
      return resolveProxy({ url: config.proxyUrl, bypass: config.proxyBypass })
    } catch (error) {
      if (!(error instanceof ProxyConfigError)) throw error
      throw llmError(`Некорректная конфигурация прокси, запустить ACP нельзя: ${error.message}`, 'AGY_INVALID_PROXY')
    }
  })()
  const startupSignal = AbortSignal.any([active.abort.signal, ...(deps.signal ? [deps.signal] : [])])
  startupSignal.throwIfAborted()
  const ownedFetch = deps.fetchImpl ? undefined : createProxiedFetch(downloadProxy)
  const baseFetch = deps.fetchImpl ?? ownedFetch!
  const pluginFetch: typeof fetch = (input, init) => baseFetch(input, {
    ...init,
    signal: AbortSignal.any([startupSignal, ...(init?.signal ? [init.signal] : [])]),
  })
  try {
    const resolution = await ensureAgentBinary({
      binaryPath: config.binaryPath,
      autoDownload: config.autoDownload,
      version: config.acpVersion,
      signal: startupSignal,
      // Загрузка разрешена только с dl.google.com и без следования редиректам: обёртка меняет только транспорт, эти два условия не ослабляются.
      fetchImpl: (url, init) => pluginFetch(url, init) as Promise<Response>,
    })
    // Windows: если образ несёт метку обязательной целостности Low (например,
    // установлен в DSH home с такой меткой), официальный процесс понижается до
    // LOW и, ограниченный MIC «запись вверх запрещена», не может писать в
    // ~/.gemini/antigravity-acp — это выглядит как вечное зависание session/new.
    // Здесь один разовый вызов только на чтение с явной ошибкой, чтобы не
    // оставлять пользователю зависание.
    const probeLowIntegrity =
      deps.probeLowIntegrity ?? ((path: string, sp: SubprocessRuntime) => isLowIntegrityTarget(path, (target) => runIcacls(sp, target)))
    if (await probeLowIntegrity(resolution.executablePath, subprocess)) {
      throw llmError(describeLowIntegrity(resolution.executablePath), AGY_BINARY_ERROR.LOW_INTEGRITY)
    }
    // Загрузка может длиться минуты, и плагин за это время могут выгрузить:
    // тогда spawn не делаем, чтобы не появился процесс, родившийся после dispose
    // и никем не завершаемый.
    if (active.disposed) {
      throw llmError('Плагин Antigravity ACP выгружен, запуск цепочки ACP отменён', AGY_LINK_ERROR.LINK_CLOSED)
    }
    startupSignal.throwIfAborted()
    // Состояние входа готовится до spawn: сначала импортируются уже выполненные
    // учётные данные локального официального CLI (пользователь просил не
    // открывать страницу входа в браузере). Когда acp_token.json + settings.json
    // готовы, официальный server сам проходит аутентификацию при старте, поэтому
    // можно пропустить authenticate — без интерактивного браузера такой запрос
    // будет висеть бесконечно. Передаём acpVersion: метаданные OAuth client
    // извлекаются из кэшированного бинарника соответствующей версии.
    active.lifecycle?.startupPhase('credentials')
    const credentials = await (deps.ensureCredentials
      ?? (() => ensureAcpCredentials({ acpVersion: config.acpVersion, cliPath: config.agyCliPath, fetchImpl: pluginFetch })))()
    startupSignal.throwIfAborted()
    if (!credentials.ready && deps.allowInteractiveAuth === false) {
      throw llmError('Не найдено доступного состояния входа ACP: сначала нажмите «Подключиться / войти в ACP», затем выполните прогрев', 'AGY_AUTH_REQUIRED')
    }
    const proxy = downloadProxy
    active.lifecycle?.startupPhase('spawn')
    const directory = await createRuntimeDirectory()
    active.directory = directory
    let handle: SubprocessHandle
    try {
      startupSignal.throwIfAborted()
      if (await probeLowIntegrity(directory.path, subprocess)) {
        throw llmError(describeLowIntegrity(directory.path), AGY_BINARY_ERROR.LOW_INTEGRITY)
      }
      startupSignal.throwIfAborted()
      handle = launchAcpAgent(subprocess, {
        executable: resolution.executablePath,
        extraArgs: [...defaultAgentArgs(), ...(config.extraArgs ?? [])],
        tmpDir: directory.path,
        proxy,
      })
    } catch (error) {
      await releaseRuntimeDirectory(directory).catch(() => undefined)
      active.directory = undefined
      throw error
    }
    active.handle = handle
    active.lifecycle?.spawned()
    let link: AgentLink | undefined
    const cancelStartup = (): void => {
      handle.terminate()
      void link?.close().catch(() => undefined)
    }
    try {
      link = new AgentLink({
        stream: agentStreamFromSubprocess(handle),
        clientInfo: AGY_CLIENT_INFO,
        handlers,
        requestTimeoutMs: config.requestTimeoutMs,
        handshakeTimeoutMs: config.handshakeTimeoutMs ?? 120_000,
        // Аутентификация требует ручного подтверждения авторизации в браузере, поэтому идёт отдельным более длинным таймаутом (по умолчанию 5 минут).
        authTimeoutMs: config.authTimeoutMs,
        // Сбой session/new (например, вспомогательному файлу не хватает бита
        // выполнения) отдаётся как Internal error с обезличенным хвостом stderr.
        diagnostics: () => readStderr(handle) || undefined,
      })
      startupSignal.addEventListener('abort', cancelStartup, { once: true })
      link.start()
      startupSignal.throwIfAborted()
      // initialize заявляет clientCapabilities с отключёнными локальными
      // возможностями (по ACP v1 ClientCapabilities относится к запросу
      // initialize, в session/new такого поля нет).
      active.lifecycle?.startupPhase('initialize')
      await link.initialize({ clientCapabilities: AGY_CLIENT_CAPABILITIES })
      // Когда состояние входа готово (acp_token.json + settings.json на месте),
      // authenticate пропускается: официальный server уже вывел oauth-personal
      // из settings.json и прошёл аутентификацию сам, а authenticate без
      // интерактивного браузера висит (прежнее поведение давало пустые 5 минут).
      if (!credentials.ready) {
        active.lifecycle?.startupPhase('authenticate')
        await link.authenticate()
      }
      startupSignal.throwIfAborted()
    } catch (error) {
      // active.link ещё не записан (пишется только при успешной аутентификации), здесь достаточно убрать указание на handle.
      handle.terminate()
      await link?.close().catch(() => undefined)
      if (await handle.waitForExit(AbortSignal.timeout(10_000)).catch(() => false)) {
        await releaseRuntimeDirectory(directory).catch(() => undefined)
        if (active.directory === directory) active.directory = undefined
        if (active.handle === handle) active.handle = undefined
      }
      throw toLaunchError(error, readStderr(handle), credentials.ready ? undefined : credentials.note)
    } finally {
      startupSignal.removeEventListener('abort', cancelStartup)
    }
    // Ссылка регистрируется только после успешной аутентификации: пригодность
    // `active.link` к переиспользованию означает «цепочка аутентифицирована»,
    // поэтому использующий её вызывающий не должен и не может видеть
    // промежуточное состояние внутри окна аутентификации.
    active.link = link
    const readyLink = link
    active.lifecycle?.ready()
    const startup = active.lifecycle?.read().startup
    if (startup) ctx.logger?.info?.(`antigravity-acp: ACP-соединение готово startupMs=${Math.round(startup.elapsedMs)} timings=${JSON.stringify(startup.timings)}`)
    // Подпроцесс завершился неожиданно: убираем указание в active, иначе
    // следующий ensureAcpRuntime из-за `if (active.link) return active.link`
    // навсегда переиспользовал бы мёртвую цепочку (родственный сценарий S2).
    void handle.done
      .catch(() => undefined)
      .then(async () => {
        const exited = await handle.waitForExit(AbortSignal.timeout(10_000)).catch(() => false)
        if (exited) {
          await releaseRuntimeDirectory(directory).catch(() => undefined)
          if (active.directory === directory) active.directory = undefined
        }
        if (active.link === readyLink && exited) { active.link = undefined; active.lifecycle?.stopped() }
        if (active.handle === handle && exited) active.handle = undefined
        await readyLink.close().catch(() => undefined)
      })
    return link
  } finally {
    await ownedFetch?.close().catch(() => undefined)
  }
}

/**
 * Читает и обезличивает хвост stderr официального процесса. Официальный сервер
 * печатает в stderr полный URL авторизации OAuth (со state, code_challenge), и
 * необезличенный текст не должен попадать в сообщения об ошибках.
 */
function readStderr(handle: SubprocessHandle): string {
  const raw = handle.collected.stderr?.readFrom(0).text.trim() ?? ''
  return redactSensitiveText(raw).slice(-1500)
}

/**
 * Один разовый вызов `icacls <цель>` только на чтение метки обязательной целостности.
 *
 * Выполняется через сервис subprocess хоста (плагин не импортирует
 * child_process); любая ошибка даёт undefined, и вызывающий действует fail-open —
 * недоступность проверки не должна ломать нормальную конфигурацию.
 */
async function runIcacls(subprocess: SubprocessRuntime, target: string): Promise<string | undefined> {
  try {
    const handle = subprocess.spawn({
      argv: ['icacls', target],
      cwd: dirname(target),
      env: { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows' },
      stdio: { stdin: 'ignore', stdout: { maxBytes: 32 * 1024 }, stderr: { maxBytes: 8 * 1024 } },
      graceMs: 3_000,
      signal: AbortSignal.timeout(10_000),
    })
    await handle.done.catch(() => undefined)
    return handle.collected.stdout?.readFrom(0).text
  } catch {
    return undefined
  }
}

/**
 * Оборачивает сбой запуска/рукопожатия в `LlmError`.
 *
 * Три особых случая:
 * - таймаут ожидания аутентификации: официальный сервер печатает
 *   `Launching browser login flow...`, и пользователю нужна подсказка «завершите
 *   авторизацию в браузере», а не строка URL с фрагментами учётных данных;
 * - сбой подготовки состояния входа (`note` не пуст): объясняет, почему плагин
 *   не смог запуститься без входа;
 * - всё остальное: добавляется обезличенный хвост stderr как диагностическая нить.
 */
function toLaunchError(error: unknown, stderr: string, credentialsNote?: string): LlmError {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'AGY_LINK_CLOSED'
  const message = error instanceof Error ? error.message : String(error)
  const waitingForLogin = describeAuthWait(stderr) !== undefined
  const detail = waitingForLogin ? describeAuthWait(stderr) : stderr || undefined
  const parts = [detail, credentialsNote].filter((part): part is string => Boolean(part))
  return llmError(
    parts.length > 0 ? `${message} (диагностика: ${parts.join('; ')})` : message,
    code,
    { cause: error },
  )
}

/** Явное подключение со страницы настроек: в отдельной среде создаёт только пустую сессию инструментов для проверки аутентификации и не отправляет prompt модели. */
export async function connectAcpAccount(ctx: Context, config: AntigravityHostConfig, signal: AbortSignal, deps: AcpRuntimeDeps = {}) {
  const runtime: ActiveAcpRuntime = {}
  try {
    const link = await ensureAcpRuntime(ctx, config, {
      onRequestPermission: () => ({ outcome: { outcome: 'cancelled' } }),
    }, runtime, { ...deps, signal })
    return await link.newSession({ cwd: process.cwd(), mcpServers: [] }, { signal })
  } finally {
    await disposeAcpRuntime(runtime)
  }
}

export function apply(ctx: Context, input: AntigravityPluginConfig): void {
  const config = liveHostConfig(input)
  const cacheDir = resolveCacheDir()
  const acpVersion = config.acpVersion ?? DEFAULT_ACP_SERVER_VERSION

  // Утилизируются только рабочие каталоги, принадлежащие этому плагину и уже подтвердившие выход; неизвестные / активные каталоги по возрасту не удаляются.
  void cleanupStaleRuntimeDirectories().catch(() => 0)
  void cleanupStaleStagingDirs(resolveInstallRoot()).catch(() => 0)

  // Канал чтения официального agy CLI (квота /usage и список моделей models).
  // 2026-10-16 пользователь разрешил «не wrap agy CLI» **только для целей
  // чтения данных**: запускаются только эти две команды чтения, диалог не
  // ведётся, файлы не пишутся. Подпроцессы всегда через ctx.subprocess.
  //
  // Правила прокси как у официального процесса ACP: **сначала настроенный
  // proxyUrl, затем прокси, экспортированные окружением хоста**. CLI при каждом
  // запуске обновляет вход/конфигурацию и без прокси бесконечно висит в сети
  // (проверено), что выглядит как вечная остановка «пилюли» квоты на «квота…».
  // Некорректный адрес даёт явный сбой AGY_INVALID_PROXY.
  // Некорректный адрес прокси не должен ломать загрузку всего плагина: карточку
  // настроек даёт сам этот плагин, и при сбое загрузки у пользователя не было бы
  // интерфейса исправить значение — только правка конфигурации хоста. Здесь лишь
  // предупреждение и след в логах, а настоящий некорректный адрес даёт сбой в
  // каждой операции, использующей прокси (нет соединения / ProxyConfigError), и
  // остаётся редактируемым на странице настроек. Адрес с userinfo не выводится
  // обратно — сообщается только действенная причина.
  const validateInitialProxy = (): void => {
    try {
      resolveProxy({ url: config.proxyUrl, bypass: config.proxyBypass })
    } catch (error) {
      if (!(error instanceof ProxyConfigError)) throw error
      ctx.logger?.warn?.(
        `antigravity-acp: некорректная конфигурация прокси; плагин загружен, но этот прокси использоваться не будет (исправьте на странице настроек и перезагрузите хост): ${error.message}`,
      )
    }
  }
  validateInitialProxy()
  const readProxy = () => resolveProxy({ url: config.proxyUrl, bypass: config.proxyBypass })
  const pluginFetch = createLiveProxiedFetch(readProxy)
  // Адрес прокси могли только что испортить: по контракту Promise возвращается
  // rejected, чтобы сработали собственные пути вызывающих «сбой получения
  // сворачивается в читаемую ошибку», а не синхронный бросок в планировщик.
  const cliRun: ReturnType<typeof createSubprocessCliRun> = (request) => {
    let proxy: ResolvedProxy | undefined
    try {
      proxy = readProxy()
    } catch (error) {
      return Promise.reject(error)
    }
    return createSubprocessCliRun(ctx.subprocess, proxy)(request)
  }
  const findCli = () => agyCliCandidates(process.env, undefined, config.agyCliPath).find((candidate) => existsSync(candidate))
  let modelCatalogRevision = 0
  const catalogChanged = (): void => {
    modelCatalogRevision++
    // The host model picker subscribes to this existing registry notification.
    try { ctx.emit('llm/adapters-updated') } catch { /* Observers cannot veto catalog updates. */ }
  }
  ctx.on('loader/volatile-update', (paths) => {
    // Переключатели показа моделей, уровень по умолчанию и сопоставления меняют выбор и маршрут, поэтому нужно уведомить хост об обновлении каталога.
    if (paths.some(([key]) => key === 'modelOverrides')) catalogChanged()
  })
  let attachmentStore: AttachmentStore | undefined

  /**
   * Официальный список моделей: сначала кэш (выбор моделей сразу доступен), затем
   * **фоновая** перезагрузка, чтобы изменения применились со следующего раза.
   *
   * И без кэша **не блокируем**: холодный старт CLI обновляет вход/конфигурацию
   * (по замерам — десятки секунд), и ожидание модели заблокировало бы весь GUI.
   * Здесь фоновая загрузка и немедленный пустой ответ, а после получения
   * работает кэш в процессе (сбой обновления не повторяется, ждёт перезапуска).
   */
  let cliModelRows: readonly { id: string; name: string }[] | undefined
  let cliDiskRead = false
  let cliRefresh: Promise<void> | undefined
  let cliRefreshDone = false
  const loadCliModels = async (force = false): Promise<readonly { id: string; name: string }[]> => {
    const cliPath = findCli()
    if (force && !cliPath) throw new Error('Официальный agy CLI не найден, получить модели нельзя; сначала установите и войдите в официальный CLI')
    if (!cliDiskRead) {
      cliDiskRead = true
      const cached = await readCachedCatalog({ cacheDir, acpVersion, fileName: 'cli-models.json' })
      if (cached) cliModelRows = cached.map((row) => ({ id: row.id, name: row.name }))
    }
    if (cliPath && cliRefresh === undefined && (force || !cliRefreshDone)) {
      cliRefresh = (async () => {
        const models = await fetchAgyModels(cliRun, cliPath)
        if (models.length === 0) return
        await writeCachedCatalog({ cacheDir, acpVersion, fileName: 'cli-models.json', models })
        cliModelRows = models
        catalogChanged()
      })().finally(() => {
        cliRefresh = undefined
        cliRefreshDone = true
      })
      void cliRefresh.catch(() => ctx.logger?.warn?.('antigravity-acp: не удалось обновить каталог моделей, сохраняем существующий каталог'))
    }
    if (force) await cliRefresh
    return cliModelRows ?? []
  }

  // The store is lazy: no lock or file is opened until recovery is enabled and used.
  const sessionStore = createFileSessionMapStore(cacheDir,
    () => ctx.logger?.warn?.('antigravity-acp: сопоставление сессий недоступно или занято другим Host, межпроцессное восстановление ограничено; на локальный чат это не влияет'),
  )
  const workers: AntigravityAcpAdapter[] = []
  let metadata: AdapterMetadata | undefined
  // Serialize startup/credential preparation, not inference. This avoids competing OAuth imports.
  let startupBarrier: Promise<unknown> = Promise.resolve()
  const adapter = new PooledAcpAdapter(() => {
    const lifecycle = new AcpLifecycle()
    const active: ActiveAcpRuntime = { lifecycle }
    const workerIndex = workers.length
    const worker = new AntigravityAcpAdapter({
      lifecycle,
      // Объект handler создаётся при конструировании adapter и стабилен по
      // идентичности: AgentLink берёт handlers один раз при конструировании,
      // а дальнейшие раунды меняют только текущий раунд внутри adapter.
      getLink: (handlers, signal, purpose) => {
        const launch = startupBarrier.catch(() => undefined).then(() => {
          signal?.throwIfAborted()
          return ensureAcpRuntime(ctx, { ...config }, handlers, active, { signal, fetchImpl: pluginFetch, allowInteractiveAuth: purpose !== 'warmup' && workerIndex === 0 })
        })
        startupBarrier = launch.then(() => undefined, () => undefined)
        return launch
      },
      recycleLink: (link) => recycleAcpRuntime(active, link),
      registerBridgeTeardown: (teardown) => {
        active.bridgeTeardown = teardown
      },
      promptTimeoutMs: config.promptTimeoutMs,
      parkSettleMs: config.bridgeParkSettleMs,
      modelOverrides: config.modelOverrides,
      readSettings: () => ({ ...config, sessionStore: config.resumeSessions ? sessionStore : undefined }),
      // Переиспользование ACP-сессии: последующие раунды того же диалога DSH отправляют только приращение; восстановление после перезапуска по умолчанию выключено.
      reuseSessions: config.reuseSessions,
      resumeSessions: config.resumeSessions,
      keepProcessAfterCancel: config.keepProcessAfterCancel,
      cancelGraceMs: config.cancelGraceMs,
      idleRecycleMs: config.idleRecycleMs,
      sessionStore: config.resumeSessions ? sessionStore : undefined,
      canReadImages: () => attachmentStore !== undefined,
      readImage: (ref, signal) => {
        if (!attachmentStore) throw llmError('Сервис вложений хоста недоступен, прочитать изображение нельзя', 'AGY_IMAGE_UNAVAILABLE')
        return attachmentStore.readImage(ref, signal)
      },
      onMetadataChanged: (snapshot) => {
        metadata = snapshot
        for (const peer of workers) if (peer !== worker) peer.importMetadata(snapshot)
        catalogChanged()
      },
      // Каталог на холодном старте: настоящий каталог появится только после наблюдения, поэтому выбор моделей пока держится на дисковом кэше.
      loadCachedCatalog: () => readCachedCatalog({ cacheDir, acpVersion }),
      saveCatalog: (models) => writeCachedCatalog({ cacheDir, acpVersion, models }),
      // Официальный список дополняет модели, которых нет в наблюдении сессии (Opus 5.5 / Sonnet 5.5 / Argon и др.).
      loadCliCatalog: () => loadCliModels(),
      // Самодиагностика: сбои маршрутизации моделей и set_config_option пишутся
      // в лог хоста (хост для typert / внутренностей adapter ничего не пишет, и
      // при проблеме это единственная доступная картина).
      log: {
        info: (message: string) => ctx.logger?.info?.(message),
        warn: (message: string, error?: unknown) => ctx.logger?.warn?.(redactSensitiveText(`${message}${error ? `: ${error instanceof Error ? error.message : String(error)}` : ''}`)),
      },
    })
    if (metadata) worker.importMetadata(metadata)
    workers.push(worker)
    return {
      adapter: worker,
      ensureImages: (signal) => worker.prepareImages(signal),
      read: () => lifecycle.read(),
      dispose: () => disposeAcpRuntime(active),
    }
  }, {
    capacity: config.maxConcurrentSessions,
    queueTimeoutMs: config.queueTimeoutMs,
    // При переиспользовании сессии один диалог должен держаться на одном worker; без переиспользования — чистая балансировка нагрузки.
    sessionAffinity: () => config.reuseSessions !== false,
  })
  ctx.inject(['attachments'], (scope) => {
    const store = scope.attachments
    attachmentStore = store
    adapter.invalidatePreparation()
    catalogChanged()
    scope.effect(() => () => {
      if (attachmentStore === store) {
        attachmentStore = undefined
        adapter.invalidatePreparation()
        catalogChanged()
      }
    })
  })
  const modeBus = createProxyModeBus({
    mode: () => config.proxyMode === true,
    proxySettings: () => ({ url: config.proxyUrl, bypass: config.proxyBypass }),
    modelSettings: () => ({ modelOverrides: config.modelOverrides }),
  })
  const control = new SettingsControl({
    runtime: () => ({ ...adapter.read(), modelCatalogRevision }),
    warmup: (signal) => adapter.warmup(signal),
    connect: async (signal) => {
      await adapter.discoverModels(signal)
    },
    // Кэш каталога изолирован одновременно по режиму и поколению аккаунта прокси; сбой после выхода или смены аккаунта не должен переиспользовать каталог старого аккаунта.
    modelSource: () => modeBus.current() ? `proxy:${proxyAccount.revision()}` : 'acp',
    generationMode: () => ({ requested: modeBus.requested() ? 'proxy' : 'acp', active: modeBus.current() ? 'proxy' : 'acp', proxyRouterReady: modeBus.routerReady() }),
    acpEnabled: () => !modeBus.requested(),
    models: async (force) => {
      if (modeBus.current()) {
        const catalog = ctx.get('antigravityProxyCatalog') as ProxyModelCatalog | undefined
        if (!catalog) throw llmError('Каталог моделей прокси ещё не готов; включите компонент маршрута прокси и повторите', 'AGY_PROXY_UNAVAILABLE')
        return catalog.models(force)
      }
      if (force) {
        if (findCli()) await loadCliModels(true)
        // Очередь, рукопожатие запуска и session/new уже имеют собственные таймауты; обычный бюджет запроса больше не обрезает весь холодный старт.
        else await adapter.discoverModels(undefined, false)
      }
      return adapter.listModels(AGY_PROVIDER_ID)
    },
  })

  // ------------------------------------------------------------- режим прокси
  // Шина режима: текущее значение proxyMode читается только из volatile-конфигурации; оба компонента подписываются на неё сами.
  const unprovideMode = ctx.provide('antigravityProxyMode', modeBus)
  const readProxyModeProxy = () => resolveHttpsProxy({ url: config.proxyUrl, bypass: config.proxyBypass })
  const proxyQuotaTransport = createProxyTransport({ resolveProxy: readProxyModeProxy })
  const proxyAccountFetch = createLiveProxiedFetch(readProxyModeProxy)
  // Сервис аккаунта прокси: копия состояния входа, импорт из CLI и loopback-вход
  // хранятся в строке хоста (нужны cacheDir и fetch, осведомлённый о прокси);
  // строка прокси потребляет их через inject.
  const proxyAccount = new ProxyAccountService({
    cacheDir,
    fetchImpl: proxyAccountFetch,
    projectTransport: proxyQuotaTransport,
    log: {
      info: (message) => ctx.logger?.info?.(message),
      warn: (message, error) => ctx.logger?.warn?.(redactSensitiveText(`${message}${error ? `: ${error instanceof Error ? error.message : String(error)}` : ''}`)),
    },
  })
  const unprovideAuth = ctx.provide('antigravityProxyAuth', proxyAccount)
  const unsubscribeAccount = proxyAccount.subscribe(catalogChanged)
  ctx.plugin(AgYProxyAccountService, proxyAccount)

  const registration = ctx.llm.registerAdapter([AGY_PROVIDER_ID], adapter)
  // Взаимоисключающее переключение: при включении режима прокси маршрут ACP
  // атомарно заменяется пустым набором (registration сохраняется, при выключении
  // replace возвращает его); регистрацию и снятие маршрута прокси выполняет
  // строка прокси, подписанная на ту же шину.
  let acpRoutesHeld = true
  const syncModeRoutes = (proxyMode: boolean): void => {
    if (proxyMode && acpRoutesHeld) {
      registration.replace([])
      acpRoutesHeld = false
      ctx.logger?.info?.('antigravity-acp: режим прокси включён, официальный маршрут ACP снят с регистрации')
    } else if (!proxyMode && !acpRoutesHeld) {
      registration.replace([AGY_PROVIDER_ID])
      acpRoutesHeld = true
      ctx.logger?.info?.('antigravity-acp: выполнен возврат в режим ACP, официальный маршрут ACP восстановлен')
    }
    try { ctx.emit('llm/adapters-updated') } catch { /* наблюдатель не может отменить обновление каталога */ }
  }
  syncModeRoutes(modeBus.current())
  const unsubscribeModeBus = modeBus.subscribe((mode) => { syncModeRoutes(mode); catalogChanged() })
  const unsubscribeMode = ctx.on('loader/volatile-update', (paths) => {
    if (!paths.some(([key]) => key === 'proxyMode')) return
    if (config.proxyMode === true) control.account('cancel')
    modeBus.notify()
    catalogChanged()
  })

  // Мониторинг квоты: сервис получения квоты тарифа + Typert remote (для чтения
  // «пилюлей» на стороне браузера). По умолчанию локальный agy не вызывается:
  // режим ACP идёт через Cloud Code Assist HTTP, режим прокси — через аккаунт
  // прокси. `agy -p /usage` и `/credits` запускаются только при явно включённом
  // cliQuotaEnabled (только так читаются AI Credits). Получение только для
  // чтения: учётные данные не пишутся обратно и не попадают в логи.
  registerAgYQuotaRemote(ctx)
  ctx.plugin(AgYQuotaService, {
    control,
    // Путь HTTP-фолбэка извлекает метаданные OAuth client из кэшированного бинарника соответствующей версии.
    deps: { cacheDir, acpVersion, cliPath: config.agyCliPath, fetchImpl: pluginFetch },
    cliQuotaEnabled: () => config.cliQuotaEnabled === true,
    resolveCli: () => { const cliPath = findCli(); return cliPath ? { run: cliRun, cliPath } : undefined },
    // Получение квоты следует текущему режиму генерации: режим прокси использует аккаунт прокси + транспорт agy.
    mode: () => (modeBus.current() ? 'proxy' : 'acp'),
    modelTarget: (model) => config.modelOverrides?.[model]?.target?.trim() || model,
    proxyQuota: { credential: proxyAccount, transport: proxyQuotaTransport },
    proxyIdentity: () => proxyAccount.quotaIdentity(),
    snapshotDirectory: cacheDir,
    background: true,
    onScopeChange: (tick) => {
      const offMode = modeBus.subscribe(tick)
      const offAccount = proxyAccount.subscribe(() => { if (modeBus.current()) tick() })
      const offSettings = ctx.on('loader/volatile-update', paths => { if (paths.some(([key]) => key === 'cliQuotaEnabled' || key === 'agyCliPath' || key === 'proxyUrl')) tick() })
      return () => { offMode(); offAccount(); offSettings() }
    },
    // Точка замера получения: браузер не может писать в лог хоста, и это единственное место, где видно, слала ли «пилюля» реальный запрос и с каким результатом.
    log: {
      info: (message: string) => ctx.logger?.info?.(message),
      warn: (message: string, error?: unknown) => ctx.logger?.warn?.(redactSensitiveText(`${message}${error ? `: ${error instanceof Error ? error.message : String(error)}` : ''}`)),
    },
  })

  // Мгновенные поля Config проецируются из settings; используется своя карточка, страница не генерируется повторно.
  // settings — слабая зависимость: профиль без Web всё равно загружается.
  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.get('settings') as {
      configure: (opts: { auto: boolean }, fiber: unknown) => () => void
    }
    settingsCtx.effect(
      () => settings.configure({ auto: false }, ctx.fiber),
      'antigravity-acp: schema settings form',
    )
  })

  // Канонический хук dispose в cordis 4.x: generator effect, при выгрузке выполняется в обратном порядке.
  ctx.effect(function* () {
    yield () => { unsubscribeMode(); unsubscribeModeBus(); unsubscribeAccount(); unprovideMode(); unprovideAuth() }
    yield () => registration()
    yield async () => control.dispose()
    yield async () => {
      try { await adapter.dispose() }
      finally {
        try { await sessionStore?.close() }
        finally {
          try { await proxyAccount.dispose() }
          finally { try { await proxyAccountFetch.close() } finally { await pluginFetch.close() } }
        }
      }
    }
  }, 'очистка жизненного цикла antigravity-acp')
  if (config.autoWarmup === true && config.proxyMode !== true) control.account('warmup')
  else if (config.autoWarmup === false && config.proxyMode !== true) void prefetchAgentBinary(config, ctx)
}

/**
 * Предварительно читает кэшированный официальный exe (около 200MB) в системный
 * файловый кэш: при холодном старте первое чтение с диска может занимать десятки
 * секунд (замер — 52 секунды, горячий старт около 10). Только чтение, без
 * загрузки и spawn, ошибки молча игнорируются.
 */
async function prefetchAgentBinary(config: AntigravityHostConfig, ctx: Context): Promise<void> {
  try {
    const resolution = await ensureAgentBinary({ binaryPath: config.binaryPath, autoDownload: false, version: config.acpVersion })
    const started = Date.now()
    let bytes = 0
    for await (const chunk of createReadStream(resolution.executablePath)) bytes += (chunk as Buffer).length
    ctx.logger?.info?.(`antigravity-acp: официальный бинарник предварительно прочитан ${Math.round(bytes / 1048576)}MB за ${Date.now() - started}ms`)
  } catch {
    // Если не загружен или не читается, предварительное чтение не нужно; при реальном запуске будет явная ошибка.
  }
}
