/**
 * Слой клиентского соединения ACP v1 по stdio (собственная реализация).
 *
 * На транспортных примитивах официального `@agentclientprotocol/sdk` (`ndJsonStream`,
 * `Stream`, типы сообщений JSON-RPC и типы schema) самостоятельно написаны мультиплексирование
 * клиентских запросов, таймауты и отмена, доставка уведомлений и обёртки методов протокола.
 * Высокоуровневый `ClientApp` из SDK 1.4.0 рассчитан на одноразовый сценарий `connectWith`
 * и не подходит для долгоживущего adapter, поэтому его оркестрация соединения не переиспользуется,
 * берутся только примитивы кадрового протокола и типы.
 *
 * Запуск процесса этот файл не выполняет и child_process не трогает: канал stdio внедряет
 * вызывающий код (в рабочем пути — внедрённый хостом ctx.subprocess, в тестах — подставной
 * двунаправленный поток).
 */
import { readFileSync } from 'node:fs'
import { dirname, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Writable, Readable } from 'node:stream'
import { PROTOCOL_VERSION, ndJsonStream } from '@agentclientprotocol/sdk'
import type {
  AnyMessage,
  AnyNotification,
  AnyRequest,
  AnyResponse,
  AuthMethodId,
  AuthenticateResponse,
  CancelNotification,
  Implementation,
  InitializeRequest,
  InitializeResponse,
  JsonRpcId,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  Stream,
} from '@agentclientprotocol/sdk'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { ambientProxyEnv, buildProxyEnv } from '../runtime/proxy-env.js'
import type { ProxySettings } from '../runtime/proxy-env.js'

/** Собственные коды ошибок протокольного слоя этого пакета (префикс AGY_*). */
export const AGY_LINK_ERROR = {
  /** Не удалось запустить подпроцесс или форма stdio не соответствует ожидаемой. */
  LAUNCH_FAILED: 'AGY_LAUNCH_FAILED',
  /** Истёк таймаут рукопожатия initialize. */
  HANDSHAKE_TIMEOUT: 'AGY_HANDSHAKE_TIMEOUT',
  /** Истёк таймаут ожидания ответа на обычный запрос. */
  REQUEST_TIMEOUT: 'AGY_REQUEST_TIMEOUT',
  /** Истёк таймаут ожидания ручной авторизации authenticate (отделён от таймаута обычного запроса ради диагностики и стратегии повторов). */
  AUTH_TIMEOUT: 'AGY_AUTH_TIMEOUT',
  /** Запрос после закрытия соединения либо обрыв соединения на другой стороне. */
  LINK_CLOSED: 'AGY_LINK_CLOSED',
  /**
   * Получено сообщение, которое нельзя маршрутизировать, или с недопустимой структурой.
   *
   * Один испорченный кадр только отбрасывается и фиксируется через `onProtocolViolation`;
   * соединение по этому коду больше не закрывается. Код сохранён для диагностики и чтобы
   * существующие вызывающие стороны узнавали семантику.
   */
  PROTOCOL_VIOLATION: 'AGY_PROTOCOL_VIOLATION',
  /** Другая сторона явно отказала через ошибку JSON-RPC. */
  AGENT_REFUSED: 'AGY_AGENT_REFUSED',
  /** Метод сессии вызван до завершения initialize. */
  NOT_INITIALIZED: 'AGY_NOT_INITIALIZED',
  INCOMPATIBLE_PROTOCOL: 'AGY_INCOMPATIBLE_PROTOCOL',
  UNSUPPORTED_CAPABILITY: 'AGY_UNSUPPORTED_CAPABILITY',
} as const

export class AgentLinkError extends Error {
  /** Машинный код ошибки AGY_*. */
  public readonly code: string
  /** Детали ошибки JSON-RPC от другой стороны (присутствуют при AGY_AGENT_REFUSED). */
  public readonly jsonRpc?: { code: number; message: string; data?: unknown }

  constructor(code: string, message: string, options?: { cause?: unknown; jsonRpc?: { code: number; message: string; data?: unknown } }) {
    super(message, options)
    this.name = 'AgentLinkError'
    this.code = code
    this.jsonRpc = options?.jsonRpc
  }
}

export interface AgentLinkHandlers {
  /**
   * Обратный вызов уведомления `session/update` (потоковые chunk, вызовы инструментов, планы
   * и т.п.). На этой точке worker2 отображает обновления ACP в DSH StreamChunk.
   */
  onSessionUpdate?(notification: SessionNotification): void | Promise<void>
  /**
   * Обработка входящего запроса `session/request_permission` (agent просит пользователя
   * разрешить вызов инструмента). Возвращаемое значение отправляется agent как ответ.
   */
  onRequestPermission?(request: RequestPermissionRequest): Promise<RequestPermissionResponse> | RequestPermissionResponse
  /**
   * Патч worker2: точка наблюдения за остальными методами agent→client (`fs/*`, `terminal/*`,
   * `session/create_elicitation` и т.п., то есть за нативными возможностями, поддержка которых
   * не объявлена в clientCapabilities). Существующий поток управления не меняется: если обратный
   * вызов не зарегистрирован, как и раньше возвращается method-not-found; после регистрации
   * сначала вызывается он, а затем всё так же отправляется ответ с ошибкой — чтобы верхний
   * уровень в том же взаимодействии зафиксировал «неожиданную нативную активность» и завершил ход.
   */
  onUnexpectedAgentRequest?(method: string, request: AnyRequest): void | Promise<void>
  /**
   * Получено сообщение JSON-RPC, которое нельзя маршрутизировать (ошибка в другой стороне или
   * расхождение версий).
   *
   * Кадр отбрасывается, соединение и запросы в полёте не затрагиваются; обратный вызов служит
   * только для фиксации.
   */
  onProtocolViolation?(detail: string): void
}

export interface AgentLinkOptions {
  /** Подключённый двунаправленный поток JSON-RPC (может быть stdio подпроцесса или подставной в тестах). */
  stream: Stream
  /** Сведения о клиенте, передаваемые в initialize. */
  clientInfo?: Implementation
  /** Таймаут одного запроса по умолчанию (мс). */
  requestTimeoutMs?: number
  /** Отдельный таймаут рукопожатия initialize (мс). */
  handshakeTimeoutMs?: number
  /**
   * Отдельный таймаут authenticate (мс). Официальная аутентификация personal OAuth требует
   * ручного подтверждения в браузере, и обычный таймаут запроса (30 с по умолчанию) сразу
   * признал бы нормальный вход неудачным, поэтому он вынесен в отдельную настройку.
   */
  authTimeoutMs?: number
  handlers?: AgentLinkHandlers
  /** Закрытие ждёт лишь ограниченное время; пересозданием процесса по-прежнему занимается хост. */
  closeTimeoutMs?: number
  /**
   * Диагностический текст, прилагаемый при сбое session/new (например, хвост stderr
   * официального процесса); обезличивание — обязанность вызывающего кода.
   * Официальная сторона поднимает вспомогательную программу только при создании сессии, и при
   * сбое JSON-RPC возвращает лишь `Internal error`.
   * Пустое значение не прилагается; при активном прерывании со стороны вызывающего кода — тоже.
   */
  diagnostics?: () => string | undefined
}

export interface AgentLinkRequestOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

interface PendingEntry {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout>
  method: string
}

/** Идентификатор официального метода аутентификации personal OAuth (фиксированное значение по спецификации ACP v1). */
export const OAUTH_PERSONAL_AUTH_METHOD: AuthMethodId = 'oauth-personal'

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000
/** Предел аутентификации по умолчанию: масштаб времени на ручное подтверждение в браузере, отделён от таймаута обычного запроса. */
const DEFAULT_AUTH_TIMEOUT_MS = 5 * 60_000

/**
 * Диагностический предпросмотр испорченного кадра: только для поиска причины, в контекст модели
 * не попадает.
 *
 * Длина обрезается, содержимое сводится к одной строке, чтобы огромное или многострочное плохое
 * сообщение не писалось в журнал целиком. Здесь же перехватываются исключения сериализации вроде
 * циклических ссылок.
 */
function safeMessagePreview(message: unknown): string {
  try {
    return JSON.stringify(message).slice(0, 200)
  } catch {
    return '<сообщение, которое не удалось сериализовать>'
  }
}

/** Сведения о реализации официального client (передаются в initialize). */
export const AGY_CLIENT_INFO: Implementation = { name: 'dsh-bundle-antigravity-host', version: readPackageVersion() }

/** Читает версию из package.json пакета (относительный путь из src и dist одинаков); при неудаче запуск не страдает. */
function readPackageVersion(): string {
  try {
    const file = fileURLToPath(new URL('../../package.json', import.meta.url))
    const version = (JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }).version
    return typeof version === 'string' && version.length > 0 ? version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/**
 * Клиентское соединение ACP v1. Жизненный цикл: new AgentLink({ stream }) → start() →
 * initialize() → authenticate() → методы сессии … → close().
 */
export class AgentLink {
  #stream: Stream
  #clientInfo?: Implementation
  #requestTimeoutMs: number
  #handshakeTimeoutMs: number
  #authTimeoutMs: number
  #handlers: AgentLinkHandlers
  #closeTimeoutMs: number
  readonly #diagnostics: (() => string | undefined) | undefined
  /** Немаршрутизируемый испорченный кадр только фиксируется и отбрасывается, соединение по нему не закрывается (см. #route). */
  readonly #onProtocolViolation: ((detail: string) => void) | undefined
  #closePromise?: Promise<void>

  #pending = new Map<JsonRpcId, PendingEntry>()
  #nextId = 1
  #closed = false
  #pumpPromise?: Promise<void>
  #initialized = false
  #initializeResponse?: InitializeResponse
  #boundSessionId: string | undefined
  /** Единственный writer на исходящий поток: параллельные #write переиспользуют его, чтобы повторный getWriter не упирался в блокировку. */
  #writer?: WritableStreamDefaultWriter<AnyMessage>
  /** Единственный reader на входящий поток; при close отменяется, чтобы pump завершился и close смог закончиться. */
  #reader?: ReadableStreamDefaultReader<AnyMessage>

  constructor(options: AgentLinkOptions) {
    this.#stream = options.stream
    this.#clientInfo = options.clientInfo
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.#authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS
    this.#handlers = options.handlers ?? {}
    this.#closeTimeoutMs = options.closeTimeoutMs ?? 250
    this.#diagnostics = options.diagnostics
    this.#onProtocolViolation = options.handlers?.onProtocolViolation
  }

  /** Закрыто ли соединение (устанавливается при close или обрыве на другой стороне); закрытое соединение не переиспользуется. */
  get closed(): boolean {
    return this.#closed
  }

  /** Завершён ли initialize. */
  get initialized(): boolean {
    return this.#initialized
  }

  /** Идентификатор сессии, сохранённый последним session/new; до создания — undefined. */
  get sessionId(): string | undefined {
    return this.#boundSessionId
  }

  /**
   * Патч worker2: сохранённый ответ initialize. Для наблюдения за каталогом и возможностями
   * нужны версия протокола и agentCapabilities, а повторно отправлять initialize ради этого нельзя.
   */
  get initializeResponse(): InitializeResponse | undefined {
    return this.#initializeResponse
  }

  /** Запускает насос входящих сообщений. Повторный вызов без побочных эффектов. */
  start(): void {
    this.#pumpPromise ??= this.#pump()
  }

  async #pump(): Promise<void> {
    const reader = this.#stream.readable.getReader()
    this.#reader = reader
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        this.#route(value)
      }
    } catch (error) {
      // Протокольные ошибки, которые бросил сам модуль (например превышение размера кадра),
      // сохраняют свой код и описание: показывать «другая сторона выдала кадр больше 64 MiB»
      // как общее «соединение закрыто» значит потерять диагностику.
      this.#rejectAllPending(error instanceof AgentLinkError
        ? error
        : new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'Не удалось прочитать поток ACP, соединение закрыто', { cause: error }))
    } finally {
      reader.releaseLock()
      this.#closed = true
      this.#rejectAllPending(new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'Соединение ACP закрыто'))
    }
  }

  #route(message: AnyMessage): void {
    if ('method' in message) {
      if ('id' in message && message.id !== undefined) {
        void this.#routeInboundRequest(message as AnyRequest)
      } else {
        this.#routeNotification(message as AnyNotification)
      }
      return
    }
    if ('id' in message && ('result' in message || 'error' in message)) {
      this.#routeResponse(message as AnyResponse)
      return
    }
    // Есть id, но нет result/error: это «ответ с недопустимой формой», а не посторонний мусор.
    // Если он совпал с запросом в полёте, его нужно сразу отклонить как нарушение протокола —
    // иначе запрос будет ждать requestTimeoutMs (30 с по умолчанию) и лишь затем сообщит о таймауте.
    // Две ветки выше сузили объединение AnyMessage до never, поэтому значение берётся по исходной форме.
    // Кадры с method выше отнесены к запросам и уведомлениям, значит здесь method быть не может;
    // если при этом id есть в наших pending, это может быть только ответ на тот запрос (просто
    // форма испорчена). Проверять остальные поля ответа не нужно — это пропустило бы самый частый
    // вид порчи: «только id».
    const malformedId = (message as { id?: JsonRpcId | null }).id
    if (malformedId !== undefined && malformedId !== null) {
      const entry = this.#pending.get(malformedId)
      if (entry) {
        this.#pending.delete(malformedId)
        clearTimeout(entry.timer)
        entry.reject(new AgentLinkError(
          AGY_LINK_ERROR.PROTOCOL_VIOLATION,
          `В ответе ACP нет result/error (${entry.method}): ${safeMessagePreview(message)}`,
        ))
        return
      }
    }
    // Одно испорченное сообщение не доказывает отказ всего соединения: брошенная ошибка по #pump
    // закрыла бы соединение и завалила все запросы в полёте с LINK_CLOSED. Здесь кадр только
    // фиксируется (с обрезкой, без материалов помимо тела) и отбрасывается, а настоящий обрыв
    // по-прежнему обрабатывается ветками done и исключения в `reader.read()`.
    // Обратный вызов относится к логике верхнего уровня (adapter) и требует изоляции, как и
    // в #routeNotification: брошенная в нём ошибка через #pump снова приговорила бы соединение,
    // сведя эту правку на нет.
    try {
      this.#onProtocolViolation?.(`Немаршрутизируемое сообщение JSON-RPC: ${safeMessagePreview(message)}`)
    } catch {
      // Сбой фиксации не мешает отбросить кадр.
    }
  }

  async #routeInboundRequest(request: AnyRequest): Promise<void> {
    if (request.method === 'session/request_permission') {
      const handler = this.#handlers.onRequestPermission
      if (!handler) {
        await this.#write({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32601, message: `В этом клиенте не зарегистрирован обработчик session/request_permission (${AGY_LINK_ERROR.NOT_INITIALIZED})` },
        }).catch(() => undefined)
        return
      }
      try {
        const outcome = await handler(request.params as RequestPermissionRequest)
        await this.#write({ jsonrpc: '2.0', id: request.id, result: outcome })
      } catch (cause) {
        await this.#write({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32000, message: cause instanceof Error ? cause.message : String(cause) },
        }).catch(() => undefined)
      }
      return
    }
    // Остальные методы agent→client на этом этапе не реализованы, возвращается стандартный
    // method-not-found. Сначала даётся шанс необязательному обратному вызову наблюдения
    // (патч worker2): он только фиксирует в стороне и не меняет ответ.
    // Ошибка обратного вызова наблюдения не должна оставить запрос agent без ответа и не должна
    // превратиться в unhandledRejection.
    try {
      await this.#handlers.onUnexpectedAgentRequest?.(request.method, request)
    } catch {
      // Только наблюдение в стороне; ответ остаётся method-not-found.
    }
    await this.#write({
      jsonrpc: '2.0',
      id: request.id,
      error: { code: -32601, message: `Нереализованный входящий метод запроса: ${request.method}` },
    }).catch(() => undefined)
  }

  #routeNotification(notification: AnyNotification): void {
    if (notification.method !== 'session/update') return
    const handler = this.#handlers.onSessionUpdate
    if (!handler) return
    // Обратный вызов относится к логике верхнего уровня (adapter): синхронно брошенная ошибка
    // через #route → #pump приговорила бы соединение, а необработанный асинхронный reject стал бы
    // unhandledRejection и завершил процесс хоста. И то, и другое изолируется здесь.
    try {
      const outcome = handler(notification.params as SessionNotification)
      if (outcome) void Promise.resolve(outcome).catch(() => undefined)
    } catch {
      // Сбой обработки одного уведомления не влияет на следующие сообщения и запросы в полёте.
    }
  }

  #routeResponse(response: AnyResponse): void {
    const entry = this.#pending.get(response.id)
    if (!entry) return
    this.#pending.delete(response.id)
    clearTimeout(entry.timer)
    const failure = (response as { error?: { code: number; message: string; data?: unknown } }).error
    if (failure) {
      entry.reject(
        new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, `Запрос ACP отклонён (${entry.method}): ${failure.message}`, {
          jsonRpc: { code: failure.code, message: failure.message, data: failure.data },
        }),
      )
      return
    }
    entry.resolve((response as { result?: unknown }).result)
  }

  #rejectAllPending(error: AgentLinkError): void {
    for (const [, entry] of this.#pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.#pending.clear()
  }

  async #write(message: AnyMessage): Promise<void> {
    if (this.#closed) {
      throw new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'Соединение ACP закрыто, сообщение записать нельзя')
    }
    // Единственный writer: WritableStream допускает только один writer, поэтому параллельные записи обязаны его переиспользовать.
    this.#writer ??= this.#stream.writable.getWriter()
    await this.#writer.write(message)
  }

  /** Отправляет один запрос и ждёт связанный ответ; при таймауте также отправляет кооперативное уведомление об отмене. */
  async request<Response = unknown>(method: string, params: unknown, options: AgentLinkRequestOptions = {}): Promise<Response> {
    if (this.#closed) {
      throw new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, `Соединение ACP закрыто, запрос ${method} отправить нельзя`)
    }
    // signal прерван ещё до отправки: запрос не отправляется (иначе в полёте остался бы никому не нужный запрос).
    if (options.signal?.aborted) {
      throw new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, `Запрос ACP прерван: ${method}`, { cause: options.signal.reason })
    }
    const id: JsonRpcId = this.#nextId++
    const timeoutMs = options.timeoutMs ?? this.#requestTimeoutMs
    const pending = new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        // Кооперативная отмена: стандартное для JSON-RPC уведомление $/cancel_request (по возможности).
        void this.#write({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: id } }).catch(() => undefined)
        reject(new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, `Таймаут запроса ACP (${timeoutMs} мс): ${method}`))
      }, timeoutMs)
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer, method })
    })
    // Путь сбоя записи не ждёт этот promise: сначала навешивается no-op обработчик, чтобы при
    // любом порядке его rejection не стал unhandledRejection (это завершило бы процесс хоста).
    // Обычный путь по-прежнему получает тот же rejection через `await pending`, семантика та же.
    void pending.catch(() => undefined)
    const abortHandler = () => {
      const entry = this.#pending.get(id)
      if (!entry) return
      this.#pending.delete(id)
      clearTimeout(entry.timer)
      void this.#write({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: id } }).catch(() => undefined)
      entry.reject(new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, `Запрос ACP прерван: ${method}`, { cause: options.signal?.reason }))
    }
    options.signal?.addEventListener('abort', abortHandler, { once: true })
    let writeCompleted = false
    try {
      const sent = this.#write({ jsonrpc: '2.0', id, method, params }).then(() => {
        writeCompleted = true
        return pending
      })
      // Дедлайн ответа покрывает и backpressure канала; бесконечно ждать write нельзя.
      return await Promise.race([sent, pending])
    } catch (error) {
      // Если нельзя подтвердить, что запись доставлена полностью, переиспользовать это соединение
      // нельзя. Но «другая сторона уже прислала кадр» само по себе доказывает доставку:
      // AGENT_REFUSED и PROTOCOL_VIOLATION возможны только из полученного ответа (даже если форма
      // испорчена). Без такого исключения испорченный ответ в момент, когда write ещё не завершился,
      // ошибочно закрыл бы соединение, снова отменив эту правку.
      const answeredByPeer = error instanceof AgentLinkError
        && (error.code === AGY_LINK_ERROR.AGENT_REFUSED || error.code === AGY_LINK_ERROR.PROTOCOL_VIOLATION)
      if (!writeCompleted && !answeredByPeer) void this.close()
      // При сбое записи (обрыв на другой стороне, закрытие соединения) элемент pending никто не
      // заберёт: его нужно сразу удалить и снять таймаут, иначе он останется в таблице, после
      // срабатывания таймера отправит лишний $/cancel_request и отклонит promise, которого никто
      // не ждёт.
      const entry = this.#pending.get(id)
      if (entry) {
        this.#pending.delete(id)
        clearTimeout(entry.timer)
      }
      throw error
    } finally {
      options.signal?.removeEventListener('abort', abortHandler)
    }
  }

  /** Отправляет уведомление (без id и без ответа). */
  async notify(method: string, params: unknown): Promise<void> {
    await this.#write({ jsonrpc: '2.0', method, params })
  }

  /**
   * Рукопожатие: initialize. Запрос несёт версию протокола и сведения о клиенте; при превышении
   * отдельного таймаута рукопожатия выдаётся AGY_HANDSHAKE_TIMEOUT (отличается от кода таймаута
   * обычного запроса).
   */
  async initialize(params: Partial<InitializeRequest> = {}): Promise<InitializeResponse> {
    try {
      const response = await this.request<InitializeResponse>(
        'initialize',
        {
          protocolVersion: params.protocolVersion ?? PROTOCOL_VERSION,
          clientInfo: params.clientInfo ?? this.#clientInfo,
          ...params,
        },
        { timeoutMs: this.#handshakeTimeoutMs },
      )
      if (!response || response.protocolVersion !== PROTOCOL_VERSION) {
        void this.close()
        throw new AgentLinkError(AGY_LINK_ERROR.INCOMPATIBLE_PROTOCOL,
          `Версия протокола ACP несовместима: клиент поддерживает только ${PROTOCOL_VERSION}, сервер не вернул ту же версию`)
      }
      this.#initialized = true
      this.#initializeResponse = response
      return response
    } catch (error) {
      if (error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.REQUEST_TIMEOUT) {
        throw new AgentLinkError(AGY_LINK_ERROR.HANDSHAKE_TIMEOUT, `Таймаут рукопожатия ACP initialize (${this.#handshakeTimeoutMs} мс)`, { cause: error })
      }
      throw error
    }
  }

  /**
   * Аутентификация; по умолчанию используется официальный метод personal OAuth.
   *
   * Работает по **отдельному** `authTimeoutMs` (5 минут по умолчанию): этот процесс требует
   * ручного подтверждения в браузере, и таймаут обычного запроса в 30 с признал бы его неудачным
   * раньше, чем пользователь успеет нажать кнопку.
   *
   * Таймаут переписывается в `AGY_AUTH_TIMEOUT`, а не в общий `AGY_REQUEST_TIMEOUT`: повтор
   * запроса после таймаута аутентификации означает новый spawn официального процесса и новое
   * окно входа, то есть **повтор невозможен**, поэтому код ошибки обязан отличаться от таймаута
   * обычного запроса.
   */
  async authenticate(methodId: AuthMethodId = OAUTH_PERSONAL_AUTH_METHOD): Promise<AuthenticateResponse> {
    this.#requireInitialized('authenticate')
    try {
      return await this.request<AuthenticateResponse>('authenticate', { methodId }, { timeoutMs: this.#authTimeoutMs })
    } catch (error) {
      if (error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.REQUEST_TIMEOUT) {
        throw new AgentLinkError(
          AGY_LINK_ERROR.AUTH_TIMEOUT,
          `Таймаут ACP authenticate (${this.#authTimeoutMs} мс): ручное подтверждение авторизации не завершено`,
          { cause: error },
        )
      }
      throw error
    }
  }

  /** Создаёт сессию и сохраняет её идентификатор. */
  async newSession(request: NewSessionRequest, options?: AgentLinkRequestOptions): Promise<NewSessionResponse> {
    this.#requireInitialized('session/new')
    /*
     * Отказ только по **явному отрицанию**. ACP v1 не требует, чтобы agent объявлял
     * `mcpCapabilities`, и официальный `agy acp` (Antigravity CLI 1.5.x) — именно такой случай:
     * его initialize не содержит этого поля, но в session/new он нормально принимает http
     * mcpServers — по результатам проверки сразу после регистрации он выполняет к мосту
     * server/discover → initialize → tools/list.
     * Считать «не объявлено» за «не поддерживается» сделало бы этот путь официального CLI
     * полностью непригодным (официальная документация рекомендует подключать редакторы через
     * `agy acp`, а самостоятельный ACP server отстаёт от CLI по темпу и версиям).
     * Проверка здесь всё же остаётся: как только сервер **объявит** http:false, session/new
     * больше не отправляется.
     */
    const mcpCapabilities = this.#initializeResponse?.agentCapabilities?.mcpCapabilities
    for (const server of request.mcpServers) {
      if ('type' in server && server.type === 'http' && mcpCapabilities?.http === false) {
        throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY, 'Сервер ACP объявил отсутствие поддержки HTTP MCP, безопасно подключить инструменты DSH невозможно')
      }
      if ('type' in server && server.type === 'sse' && mcpCapabilities?.sse === false) {
        throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY, 'Сервер ACP объявил отсутствие поддержки SSE MCP')
      }
    }
    let response: NewSessionResponse
    try {
      response = await this.request<NewSessionResponse>('session/new', request, options)
    } catch (error) {
      throw this.#withDiagnostics(error, options?.signal)
    }
    this.#boundSessionId = response.sessionId
    return response
  }

  /** Прилагает диагностический текст к ошибке соединения; код, детали JSON-RPC и исходный cause сохраняются. */
  #withDiagnostics(error: unknown, signal: AbortSignal | undefined): unknown {
    if (!(error instanceof AgentLinkError) || signal?.aborted || !this.#diagnostics) return error
    let detail: string | undefined
    try {
      detail = this.#diagnostics()?.trim()
    } catch {
      return error
    }
    if (!detail) return error
    return new AgentLinkError(error.code, `${error.message} (диагностика: ${detail})`, { cause: error, jsonRpc: error.jsonRpc })
  }

  /** Задаёт пункт конфигурации сессии (форма configId/value по schema ACP v1). */
  async setConfigOption(params: SetSessionConfigOptionRequest, options?: AgentLinkRequestOptions): Promise<SetSessionConfigOptionResponse> {
    this.#requireInitialized('session/set_config_option')
    return this.request<SetSessionConfigOptionResponse>('session/set_config_option', params, options)
  }

  /**
   * Загружает существующую сессию, чтобы восстановить прошлый диалог (доступно, только если
   * agent объявил `loadSession`).
   *
   * Замечание: по спецификации ACP agent переигрывает **всю историю** через `session/update`;
   * вызывающий код обязан на это время подавить обработку уведомлений, иначе переигранное
   * содержимое будет принято за новый вывод. `LoadSessionResponse` не содержит sessionId,
   * поэтому после восстановления используется id из запроса.
   */
  async loadSession(request: LoadSessionRequest, options?: AgentLinkRequestOptions): Promise<LoadSessionResponse> {
    this.#requireInitialized('session/load')
    if (this.#initializeResponse?.agentCapabilities?.loadSession !== true) {
      throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY, 'Сервер ACP не объявил loadSession, восстановить существующую сессию нельзя')
    }
    const response = await this.request<LoadSessionResponse>('session/load', request, options)
    this.#boundSessionId = request.sessionId
    return response
  }

  /** Закрывает сессию и освобождает состояние на стороне agent; ошибка отдаётся вызывающему коду, который решает, игнорировать ли её. */
  async closeSession(sessionId: string = this.#boundSessionId ?? '', options?: AgentLinkRequestOptions): Promise<void> {
    this.#requireInitialized('session/close')
    if (!sessionId) return
    await this.request('session/close', { sessionId }, options)
    if (this.#boundSessionId === sessionId) this.#boundSessionId = undefined
  }

  /** Отправляет ход пользовательского prompt; ответ содержит только stopReason, потоковое содержимое идёт через session/update. */
  async prompt(params: PromptRequest, options?: AgentLinkRequestOptions): Promise<PromptResponse> {
    this.#requireInitialized('session/prompt')
    const capabilities = this.#initializeResponse?.agentCapabilities?.promptCapabilities
    for (const content of params.prompt) {
      const unsupported = content.type === 'image' ? capabilities?.image !== true
        : content.type === 'audio' ? capabilities?.audio !== true
          : content.type === 'resource' ? capabilities?.embeddedContext !== true : false
      if (unsupported) throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY,
        `Сервер ACP не объявил поддержку входных данных ${content.type}`)
    }
    return this.request<PromptResponse>('session/prompt', params, options)
  }

  /** Запрос прав в режиме запрос-ответ (используется, когда клиент отвечает за пользователя). */
  async requestPermission(params: RequestPermissionRequest, options?: AgentLinkRequestOptions): Promise<RequestPermissionResponse> {
    this.#requireInitialized('session/request_permission')
    return this.request<RequestPermissionResponse>('session/request_permission', params, options)
  }

  /** Отменяет текущий ход сессии (уведомление, без ответа). */
  async cancel(sessionId: string = this.#boundSessionId ?? ''): Promise<void> {
    const payload: CancelNotification = { sessionId }
    await this.notify('session/cancel', payload)
  }

  #requireInitialized(operation: string): void {
    if (!this.#initialized) {
      throw new AgentLinkError(AGY_LINK_ERROR.NOT_INITIALIZED, `Перед вызовом ${operation} нужно завершить initialize`)
    }
  }

  /**
   * Закрывает соединение: отклоняет все запросы в полёте, закрывает исходящий поток и ждёт
   * завершения насоса входящих сообщений. Идемпотентно.
   */
  async close(): Promise<void> {
    this.#closePromise ??= this.#closeBounded()
    return this.#closePromise
  }

  async #closeBounded(): Promise<void> {
    this.#closed = true
    this.#rejectAllPending(new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'Соединение ACP закрыто'))
    const closing = Promise.allSettled([
      this.#reader?.cancel(),
      this.#writer ? this.#writer.close() : this.#stream.writable.close(),
      this.#pumpPromise,
    ])
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([closing, new Promise<void>((resolve) => { timer = setTimeout(resolve, this.#closeTimeoutMs) })])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

/**
 * Предел одного кадра ACP (в байтах).
 *
 * Если другая сторона выдаст бесконечно длинную строку без перевода строки (испорченный вывод,
 * двоичный мусор, перехваченный stdout), буфер строк SDK ничем не ограничен и память будет расти,
 * пока хост не убьют. Здесь задан предел, многократно превышающий любое допустимое сообщение
 * (ориентир 64 MiB, принятый в сообществе magpie / agy bridge); при превышении соединение падает
 * по нарушению протокола — ограниченно и диагностируемо, а не молчаливым безграничным ростом.
 */
export const ACP_MAX_FRAME_BYTES = 64 * 1024 * 1024

/**
 * Считает по `\n` накопленную длину незавершённого кадра и при превышении заставляет поток выдать
 * ошибку (вызывающий код по ней закрывает соединение).
 * `limitBytes` можно внедрить: в работе используется {@link ACP_MAX_FRAME_BYTES}, в тестах —
 * малый предел для проверки границы.
 */
export function boundedFrameStream(source: ReadableStream<Uint8Array>, limitBytes: number = ACP_MAX_FRAME_BYTES): ReadableStream<Uint8Array> {
  let pending = 0
  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      let frameStart = 0
      for (let index = 0; index < chunk.byteLength; index += 1) {
        if (chunk[index] !== 0x0a) continue
        frameStart = index + 1
        pending = 0
      }
      pending += chunk.byteLength - frameStart
      if (pending > limitBytes) {
        controller.error(new AgentLinkError(
          AGY_LINK_ERROR.PROTOCOL_VIOLATION,
          `Кадр ACP превысил предел (>${String(limitBytes)} байт), зафиксировано нарушение протокола и соединение закрыто`,
        ))
        return
      }
      controller.enqueue(chunk)
    },
  }))
}

/** Оборачивает stdio подпроцесса, запущенного через ctx.subprocess, в двунаправленный поток ACP JSON-RPC. */
export function agentStreamFromSubprocess(handle: SubprocessHandle): Stream {
  if (!handle.stdin || !handle.stdout) {
    throw new AgentLinkError(AGY_LINK_ERROR.LAUNCH_FAILED, 'stdio подпроцесса неполон (нужны pipe для stdin и stdout), установить соединение ACP нельзя')
  }
  const stdinWeb = Writable.toWeb(handle.stdin) as WritableStream<Uint8Array>
  const stdoutWeb = boundedFrameStream(Readable.toWeb(handle.stdout) as ReadableStream<Uint8Array>)
  return ndJsonStream(stdinWeb, stdoutWeb)
}

/**
 * Официальному exe, замороженному PyInstaller, нужен записываемый TEMP. DSH subprocess очищает
 * родительское окружение, и остаются только явно переданные ключи; если не передать TMP/TEMP,
 * bootloader выдаёт `[PYI-…:ERROR] Could not create temporary directory!` и сразу завершается.
 */
export function officialAgentEnv(options: {
  binaryDir: string
  tmpDir: string
  /** Прокси для выхода в сеть; пустое значение означает, что переменные прокси не внедряются (официальный процесс подключается напрямую). */
  proxy?: ProxySettings | undefined
  parent?: NodeJS.ProcessEnv
}): NodeJS.ProcessEnv {
  const parent = options.parent ?? process.env
  const pathPrefix = `${options.binaryDir}${delimiter}`
  const parentPath = parent.PATH ?? ''
  const env: NodeJS.ProcessEnv = {
    PATH: parentPath.startsWith(pathPrefix) ? parentPath : `${pathPrefix}${parentPath}`,
    TEMP: options.tmpDir,
    TMP: options.tmpDir,
    TMPDIR: options.tmpDir,
  }
  const forward = [
    'USERPROFILE',
    'HOME',
    'HOMEDRIVE',
    'HOMEPATH',
    'LOCALAPPDATA',
    'APPDATA',
    'USERNAME',
    'USERDOMAIN',
    'SystemRoot',
    'SYSTEMROOT',
    'windir',
    'WINDIR',
    'ComSpec',
    'COMSPEC',
    'PATHEXT',
    'SystemDrive',
  ] as const
  for (const key of forward) {
    const value = parent[key]
    if (value) env[key] = value
  }
  if (!env.SystemRoot && process.platform === 'win32') env.SystemRoot = 'C:\\Windows'
  // Прокси объединяется последним: настройки пользователя в приоритете; без них передаётся
  // прокси-окружение самого хоста, чтобы не возникло расщепления маршрута «хост через прокси,
  // официальный процесс напрямую» (с этой машины прямое подключение к Google не работает).
  Object.assign(env, options.proxy ? buildProxyEnv(options.proxy) : ambientProxyEnv(parent))
  return env
}

/** Запускает официальный ACP server через ctx.subprocess (этот файл child_process не трогает). */
export function launchAcpAgent(
  subprocess: SubprocessRuntime,
  options: {
    executable: string
    extraArgs?: readonly string[]
    cwd?: string
    tmpDir: string
    proxy?: ProxySettings | undefined
    signal?: AbortSignal
  },
): SubprocessHandle {
  const executable = options.executable
  const binaryDir = dirname(executable)
  // В официальном zip есть соседние файлы (например localharness_external.exe). cwd должен быть
  // каталогом бинарника, иначе в Windows процесс сразу завершается, stdout даёт EOF, и верхний
  // уровень видит только «Соединение ACP закрыто».
  const cwd = options.cwd ?? binaryDir
  return subprocess.spawn({
    argv: [executable, ...(options.extraArgs ?? [])],
    cwd,
    env: officialAgentEnv({ binaryDir, tmpDir: options.tmpDir, proxy: options.proxy }),
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 } },
    graceMs: 5_000,
    signal: options.signal,
  })
}
