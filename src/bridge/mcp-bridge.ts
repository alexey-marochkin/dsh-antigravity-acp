/**
 * Приватный loopback MCP-мост (собственная реализация).
 *
 * Назначение: инструменты остаются и исполняются на стороне DSH. ACP-агент не
 * владеет инструментами DSH напрямую, а видит внутрипроцессный MCP-сервер
 * (`@modelcontextprotocol/sdk`, Streamable HTTP), который слушает только
 * 127.0.0.1 на случайном порту со случайным токеном при каждом запуске и
 * регистрируется через `mcpServers: [{ type: "http", url, headers }]` в
 * `session/new` (форма `McpServerHttp` из ACP v1 1.4.0, см. SDK types.gen.d.ts).
 * Никаких дочерних процессов не запускает (child_process не используется).
 *
 * **Механизм park**: `tools/call` не возвращается сразу при поступлении. Мост
 * регистрирует вызов как pending (`BridgeParkedCall`), adapter отдаёт блок DSH
 * `tool-call`, и текущий stream завершается `finish{kind:'tool-calls'}`; когда
 * в следующем раунде `stream` DSH приносит tool result, `deliverResults`
 * резолвит соответствующий ответ MCP, и агент продолжает в том же ACP prompt.
 *
 * **Многосессионность**: каждая MCP-сессия (= каждое соединение, зарегистрированное
 * ACP `session/new`) имеет собственные transport Streamable HTTP и экземпляр
 * McpServer, запросы распределяются по `mcp-session-id` (см. комментарий
 * BridgeChannel); набор инструментов и таблица park общие для всего моста.
 *
 * Удобство тестирования: `attach(transport)` принимает любой MCP Transport,
 * поэтому тесты используют `InMemoryTransport.createLinkedPair()` из SDK —
 * прямое соединение внутри процесса, порт не занимается.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { inspectToolArguments, normalizeToolArguments, renderToolSignature, safeKeyNames } from '../adapter/tool-args.js'

/** Собственные коды ошибок модуля (AGY_BRIDGE_*). */
export const AGY_BRIDGE_ERROR = {
  /** У моста запросили регистрацию MCP до start/attach. */
  NOT_LISTENING: 'AGY_BRIDGE_NOT_LISTENING',
  /** В HTTP-запросе нет случайного токена моста или он не совпадает. */
  UNAUTHORIZED: 'AGY_BRIDGE_UNAUTHORIZED',
  /** tools/call указывает на инструмент, который мост сейчас не публикует. */
  UNKNOWN_TOOL: 'AGY_BRIDGE_UNKNOWN_TOOL',
  /** Попытка отдать tool result после закрытия моста. */
  CLOSED: 'AGY_BRIDGE_CLOSED',
  /** Присланный mcp-session-id не принадлежит ни одной живой сессии моста. */
  UNKNOWN_SESSION: 'AGY_BRIDGE_UNKNOWN_SESSION',
  /** Повторный attach, когда мост уже привязан к одной transport. */
  ALREADY_ATTACHED: 'AGY_BRIDGE_ALREADY_ATTACHED',
  /** В tools/call нет обязательных параметров из схемы; без park сразу возвращаем модели исправимую ошибку. */
  INVALID_ARGUMENTS: 'AGY_BRIDGE_INVALID_ARGUMENTS',
} as const

/** Имя MCP-сервера, которое мост показывает агенту (имя регистрации на стороне ACP). */
export const BRIDGE_MCP_SERVER_NAME = 'dsh-tools'
/** Имя заголовка авторизации при регистрации; значение — `Bearer <token>`. */
export const BRIDGE_AUTH_HEADER = 'authorization'
/** Имя заголовка сессии по спецификации MCP Streamable HTTP (клиент обязан присылать его после initialize). */
export const BRIDGE_SESSION_HEADER = 'mcp-session-id'

/**
 * Сравнение заголовка Bearer с токеном моста за постоянное время.
 *
 * Мост слушает loopback, токен — 32 случайных байта, поэтому риск обычного
 * сравнения строк крайне низок; всё же `timingSafeEqual` используется как
 * эшелонированная защита ценой одной аллокации Buffer. При разной длине сразу
 * возвращаем false (`timingSafeEqual` бросает на неравных длинах), а сама
 * разница длин не даёт полезной информации — длина токена фиксирована и открыта.
 */
export function matchesBridgeToken(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== 'string') return false
  const expected = Buffer.from(`Bearer ${token}`, 'utf8')
  const actual = Buffer.from(header, 'utf8')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

/** Один припаркованный `tools/call`. */
export interface BridgeParkedCall {
  /** id запроса, созданный слоем MCP; DSH возвращает его как tool-call id при ответе. */
  callId: string
  /** Имя MCP-инструмента. */
  name: string
  /** JSON-текст исходного объекта аргументов (блоку DSH tool-call нужна сырая JSON-строка). */
  arguments: string
}

/** Результат, возвращаемый припаркованному вызову. */
export interface BridgeToolResult {
  /** Соответствует `BridgeParkedCall.callId`. */
  callId: string
  /** Текст результата (MCP text content). */
  text: string
  /** Native image and text blocks, prepared through the host attachment service. */
  content?: CallToolResult['content']
  /** Признак сбоя инструмента (переходит в MCP `isError`; повтор или отказ агент решает сам). */
  isError: boolean
}

interface PendingEntry {
  call: BridgeParkedCall
  settle: (result: CallToolResult) => void
}

/**
 * Один MCP-канал = один transport + привязанный к нему экземпляр McpServer.
 *
 * Почему строго один к одному и с изоляцией по сессиям: `Protocol.connect()` из
 * SDK 1.32.1 при уже занятом transport бросает "Already connected to a
 * transport", а stateful transport Streamable HTTP на повторный initialize того
 * же экземпляра отвечает 400 "Invalid Request: Server already initialized".
 * Каждый ACP `session/new` заставляет агента открыть новое MCP-соединение,
 * поэтому один transport/server уронил бы вторую сессию. Режим без состояния
 * (sessionIdGenerator: undefined) SDK явно запрещает переиспользовать между
 * запросами, поэтому выбран вариант «новый transport + новый server на каждый
 * initialize», а дальнейшие запросы маршрутизируются по mcp-session-id.
 */
interface BridgeChannel {
  server: McpServer
  transport: Transport
}

/** HTTP-канал сессии: transport реализован на Streamable HTTP, нужна диспетчеризация по запросам. */
interface HttpChannel extends BridgeChannel {
  transport: StreamableHTTPServerTransport
}

export interface McpToolBridgeOptions {
  /** Фиксированный порт прослушивания; по умолчанию 0 (ядро выдаёт случайный). */
  port?: number
  /** Фиксированный token (только для тестов); по умолчанию случайные 32 байта в hex. */
  token?: string
  /** Содержит только имена инструментов каталога и фиксированные псевдонимы, без значений аргументов. */
  onArgumentsNormalized?(tool: string, renamed: Array<{ from: string; to: string }>): void
}

/**
 * Внутрипроцессный мост инструментов MCP. Экземпляр adapter держит один мост и
 * переиспользует его между ACP-раундами и ACP-сессиями; каждый раунд обновляет
 * список через `publishTools`, а `resetPending` очищает неотвеченные park.
 * Набор инструментов читается **в момент запроса**, поэтому все MCP-сессии
 * видят один и тот же актуальный набор.
 */
export class McpToolBridge {
  #token: string
  #generation = 0
  /** Ключ ACP-сессии текущего поколения авторизации; после перехвата моста другим диалогом старая сессия непригодна. */
  #owner: string | undefined
  readonly #requestedPort: number
  readonly #pending = new Map<string, PendingEntry>()
  readonly #listeners = new Set<(call: BridgeParkedCall) => void>()
  /** Каналы сессий по индексу mcp-session-id в HTTP-режиме (по одному на MCP/ACP-сессию). */
  readonly #sessions = new Map<string, HttpChannel>()
  /** Не-HTTP канал, внедрённый через attach() (in-memory пара в тестах). */
  #attached: BridgeChannel | undefined
  #tools: readonly ToolSchema[] = []
  #http: Server | undefined
  #bound = false
  #closed = false
  #address: string | undefined
  #callSeq = 0
  /** Последняя ошибка HTTP-слушателя во время работы (для диагностики; ошибки этапа listen уходят в reject spawn). */
  #httpError: Error | undefined
  readonly #onArgumentsNormalized: McpToolBridgeOptions['onArgumentsNormalized']

  constructor(options: McpToolBridgeOptions = {}) {
    this.#token = options.token ?? randomBytes(32).toString('hex')
    this.#requestedPort = options.port ?? 0
    this.#onArgumentsNormalized = options.onArgumentsNormalized
  }

  /** Случайный токен доступа этого моста (значение заголовка при регистрации в ACP mcpServers — `Bearer ${token}`). */
  get token(): string {
    return this.#token
  }

  /** Фактическая MCP-точка моста; undefined, пока не вызван listen. */
  get url(): string | undefined {
    return this.#address
  }

  /** Привязан ли мост к MCP Transport (listen или attach завершён). */
  get listening(): boolean {
    return this.#bound
  }

  /** Последняя ошибка HTTP-слушателя во время работы; undefined при нормальной работе. */
  get lastHttpError(): Error | undefined {
    return this.#httpError
  }

  /** Подписка на события park; возвращает функцию отписки. */
  onParked(listener: (call: BridgeParkedCall) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  /** Публикует инструменты, которые DSH передаёт агенту в этом раунде (источник данных tools/list). */
  publishTools(tools: readonly ToolSchema[]): void {
    this.#tools = [...tools]
  }

  /** Ключ сессии текущего поколения авторизации моста (undefined, пока не перехвачено). */
  get owner(): string | undefined {
    return this.#owner
  }

  /**
   * Новый ACP-раунд получает собственное поколение авторизации, и старое
   * соединение не может доставить вызов в новый раунд.
   *
   * `owner` фиксирует, какому диалогу DSH принадлежит поколение: после перехвата
   * моста другим диалогом ACP-сессия предыдущего уже непригодна (её MCP-соединение
   * держит старый token).
   */
  beginRound(tools: readonly ToolSchema[], owner?: string): void {
    this.invalidateRound('Переключён ACP-раунд')
    this.publishTools(tools)
    this.#owner = owner
    // Каналы MCP-сессий прошлого раунда больше не нужны (новый раунд создаёт
    // новую ACP-сессию и соединения), закрываем здесь, чтобы они не копились по
    // раундам. **Нельзя** переносить в invalidateRound: при сбое/отмене раунда
    // resetPending только что отдал агенту результат с ошибкой, и немедленное
    // закрытие transport оборвёт этот ответ — MCP-клиент будет ждать его вечно.
    this.#closeSessionChannels()
  }

  /** Отзывает каталог, полномочия и все незавершённые вызовы раунда; сам server остаётся годен для следующего раунда. */
  invalidateRound(reason: string): void {
    this.#generation += 1
    this.#token = randomBytes(32).toString('hex')
    this.#tools = []
    this.#owner = undefined
    this.resetPending(reason)
  }

  /** Закрывает все MCP-каналы сессий, прошедших рукопожатие (с зарегистрированным mcp-session-id). */
  #closeSessionChannels(): void {
    for (const [sessionId, channel] of this.#sessions) {
      this.#sessions.delete(sessionId)
      void channel.transport.close().catch(() => undefined)
      void channel.server.close().catch(() => undefined)
    }
  }

  /** Набор имён инструментов, опубликованных сейчас. */
  toolNames(): readonly string[] {
    return this.#tools.map((tool) => tool.name)
  }

  /** Снимок каталога только для чтения: сверка схемы инструмента при передаче запроса прав в DSH. */
  toolSchemas(): readonly ToolSchema[] {
    return [...this.#tools]
  }

  /** Запись mcpServers для ACP `session/new`; только loopback 127.0.0.1. */
  acpRegistration(): AcpMcpServer[] {
    if (!this.#address) return []
    return [
      {
        type: 'http',
        name: BRIDGE_MCP_SERVER_NAME,
        url: this.#address,
        headers: [{ name: BRIDGE_AUTH_HEADER, value: `Bearer ${this.#token}` }],
      },
    ]
  }

  /** id припаркованных вызовов без ответа (в порядке park). */
  pendingCallIds(): string[] {
    return [...this.#pending.keys()]
  }

  /** Ждёт ли конкретный tool-call id ответа. */
  hasPending(callId: string): boolean {
    return this.#pending.has(callId)
  }

  /**
   * Возврат tool result: по callId резолвит соответствующий ответ MCP tools/call.
   * Незарегистрированный callId — ошибка (сопоставление проверяет вызывающий
   * до доставки).
   */
  async deliverResults(results: readonly BridgeToolResult[]): Promise<void> {
    if (this.#closed) throw new Error(`${AGY_BRIDGE_ERROR.CLOSED}: MCP-мост закрыт, вернуть результат инструмента нельзя`)
    for (const result of results) {
      const entry = this.#pending.get(result.callId)
      if (!entry) throw new Error(`${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: незарегистрированный park-вызов ${result.callId}`)
      this.#pending.delete(result.callId)
      entry.settle({
        content: result.content ?? [{ type: 'text', text: result.text }],
        isError: result.isError,
      })
    }
  }

  /**
   * Отбрасывает все неотвеченные park: settle с ошибкой, чтобы ожидающие
   * запросы MCP-клиентов падали сразу, а не висели (агент увидит сбой вызова
   * инструмента).
   */
  resetPending(reason: string): void {
    for (const [, entry] of this.#pending) {
      entry.settle({ content: [{ type: 'text', text: reason }], isError: true })
    }
    this.#pending.clear()
  }

  /** Привязка к произвольному MCP Transport (in-memory пара в тестах; listen в проде). */
  async attach(transport: Transport): Promise<void> {
    if (this.#attached) {
      throw new Error(`${AGY_BRIDGE_ERROR.ALREADY_ATTACHED}: мост уже привязан к MCP transport; сначала close(), затем повторный attach`)
    }
    const server = this.#createServer()
    const channel: BridgeChannel = { server, transport }
    this.#attached = channel
    transport.onclose = () => {
      if (this.#attached === channel) this.#attached = undefined
      void server.close().catch(() => undefined)
    }
    await server.connect(transport)
    this.#bound = true
  }

  /** Streamable HTTP MCP server на 127.0.0.1 со случайным портом. */
  async start(): Promise<void> {
    if (this.#bound) return
    // Режим с состоянием (семантика SDK): один transport на MCP-сессию; при
    // initialize выдаётся mcp-session-id, и #handleHttp распределяет по нему
    // последующие запросы. **Режим без состояния** SDK запрещает использовать
    // один transport между запросами ("Stateless transport cannot be reused
    // across requests"), поэтому переиспользования без состояния не делаем.
    const http = createServer((req: IncomingMessage, res: ServerResponse) => {
      // Исключения путей вроде #createHttpChannel не в try внутри #handleHttp:
      // ловим здесь, иначе они станут unhandledRejection и завершат хост-процесс.
      this.#handleHttp(req, res).catch(() => {
        if (!res.headersSent) res.statusCode = 500
        if (!res.writableEnded) res.end()
      })
    })
    // Ошибку времени работы нужно перехватывать: без слушателя 'error' http.Server
    // в Node бросает необработанное исключение и завершает хост-процесс. Здесь
    // только записываем её для диагностики.
    http.on('error', (error: Error) => {
      this.#httpError = error
    })
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject)
      http.listen(this.#requestedPort, '127.0.0.1', () => {
        http.removeListener('error', reject)
        resolve()
      })
    })
    this.#http = http
    const address = http.address() as AddressInfo | null
    this.#address = `http://127.0.0.1:${address?.port ?? this.#requestedPort}/mcp`
    this.#bound = true
  }

  /** Останавливает HTTP-слушатель, отклоняет неотвеченные park и закрывает все каналы сессий. Идемпотентно. */
  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.resetPending(`${AGY_BRIDGE_ERROR.CLOSED}: MCP-мост закрыт, невыполненные вызовы инструментов аннулированы`)
    const http = this.#http
    this.#http = undefined
    if (http) {
      // Сначала close, затем принудительное отключение: у MCP-клиента может
      // висеть долгий GET SSE, и один close() будет ждать его отключения.
      await new Promise<void>((resolve) => {
        http.close(() => resolve())
        http.closeIdleConnections?.()
        http.closeAllConnections?.()
      })
    }
    // Все каналы сессий (по одному на MCP-сессию) закрываются вместе, чтобы не
    // оставалось полуоткрытых server.
    const channels: BridgeChannel[] = [...this.#sessions.values()]
    this.#sessions.clear()
    if (this.#attached) {
      channels.push(this.#attached)
      this.#attached = undefined
    }
    await Promise.all(channels.map((channel) => channel.transport.close().catch(() => undefined)))
    await Promise.all(channels.map((channel) => channel.server.close().catch(() => undefined)))
    this.#address = undefined
    this.#bound = false
  }

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Авторизация раньше любой обработки MCP: случайный token — единственный мандат, а адрес открыт только для loopback.
    if (!matchesBridgeToken(req.headers[BRIDGE_AUTH_HEADER], this.#token)) {
      res.statusCode = 401
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: AGY_BRIDGE_ERROR.UNAUTHORIZED }, id: null }))
      return
    }
    let channel: HttpChannel | undefined
    const sessionId = req.headers[BRIDGE_SESSION_HEADER]
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      channel = this.#sessions.get(sessionId)
      if (!channel) {
        // Сессия может принадлежать прошлому экземпляру моста или быть убрана через DELETE/close; по семантике SDK отвечаем 404.
        res.statusCode = 404
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32001, message: `${AGY_BRIDGE_ERROR.UNKNOWN_SESSION}: неизвестная MCP-сессия` },
          id: null,
        }))
        return
      }
    } else {
      // Нет заголовка сессии = новый клиент делает initialize (остальные запросы
      // без заголовка transport сам отвечает 400): открываем отдельный канал,
      // чтобы MCP Client каждой ACP-сессии мог подключиться к мосту.
      channel = await this.#createHttpChannel()
    }
    try {
      await channel.transport.handleRequest(req, res)
    } catch {
      // Сбой транспортного слоя: если заголовки ответа уже отправлены — завершает
      // он, иначе добавляем 500.
      if (!res.headersSent) {
        res.statusCode = 500
        res.end()
      }
    } finally {
      // Запросы без заголовка session, не завершившие initialize (битый JSON,
      // провалившееся рукопожатие), transport не регистрирует в #sessions; здесь
      // закрываем их сами, чтобы каждый такой запрос не порождал утечку канала.
      // Сессии с уже выданным sessionId сохраняются: по ним идут следующие запросы.
      if (!channel.transport.sessionId) {
        await channel.transport.close().catch(() => undefined)
      }
    }
  }

  /** Создаёт изолированный по сессиям HTTP-канал на 127.0.0.1 (id сессии регистрируется при initialize). */
  async #createHttpChannel(): Promise<HttpChannel> {
    const server = this.#createServer()
    let channel: HttpChannel | undefined
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        if (channel) this.#sessions.set(sessionId, channel)
      },
    })
    channel = { server, transport }
    // Protocol.connect привяжет существующий onclose к своему обработчику, поэтому
    // очистку навешиваем до connect: при закрытии сессии убираем её из таблицы
    // маршрутов и закрываем её собственный server.
    transport.onclose = () => {
      const closedId = transport.sessionId
      if (closedId && this.#sessions.get(closedId) === channel) this.#sessions.delete(closedId)
      void server.close().catch(() => undefined)
    }
    await server.connect(transport)
    return channel
  }

  /**
   * Создаёт MCP server уровня сессии. Низкоуровневый handler читает опубликованные
   * инструменты **в момент запроса** (набор меняется каждый раунд), поэтому
   * McpServer.registerTool сознательно не используется: это статическая
   * регистрация per-tool, а одинаковые имена конфликтуют.
   */
  #createServer(): McpServer {
    const generation = this.#generation
    const server = new McpServer({ name: BRIDGE_MCP_SERVER_NAME, version: '0.1.0' }, { capabilities: { tools: {} } })
    server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: generation === this.#generation ? this.#mcpTools() : [] }))
    server.server.setRequestHandler(CallToolRequestSchema, (request) => this.#parkCall(request.params.name, request.params.arguments, generation))
    return server
  }

  #mcpTools(): Tool[] {
    return this.#tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters as Tool['inputSchema'],
    }))
  }

  #parkCall(name: string, args: Record<string, unknown> | undefined, generation: number): Promise<CallToolResult> {
    // tools/list не является мандатом; при каждом вызове заново проверяем текущий каталог и отвергаем отозванные/неизвестные инструменты.
    if (this.#closed || generation !== this.#generation || !this.#tools.some((tool) => tool.name === name)) {
      return Promise.resolve({
        content: [{ type: 'text', text: `${this.#closed ? AGY_BRIDGE_ERROR.CLOSED : AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${name}` }],
        isError: true,
      })
    }
    // Сначала чиним однозначные частые псевдонимы, затем предпроверка. Вызовы
    // без обязательных параметров не попадают в очередь DSH: здесь проверяем
    // только наличие ключей required (не строже DSH) и возвращаем ожидаемую
    // сигнатуру, чтобы модель исправилась и повторила в том же ACP prompt.
    const tool = this.#tools.find((item) => item.name === name)
    const normalized = tool ? normalizeToolArguments(tool, args) : { arguments: args ?? {}, renamed: [] }
    if (normalized.renamed.length > 0) this.#onArgumentsNormalized?.(name, normalized.renamed)
    const { missing } = tool ? inspectToolArguments(tool, normalized.arguments) : { missing: [] }
    if (tool && missing.length > 0) {
      return Promise.resolve({
        content: [{
          type: 'text',
          text: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${name} — не хватает обязательных параметров ${safeKeyNames(missing).join(', ')}. Правильная сигнатура: ${renderToolSignature(tool)}. Заполните их и вызовите снова.`,
        }],
        isError: true,
      })
    }
    const callId = `${BRIDGE_MCP_SERVER_NAME}-${++this.#callSeq}`
    const call: BridgeParkedCall = { callId, name, arguments: JSON.stringify(normalized.arguments) }
    return new Promise<CallToolResult>((resolve) => {
      this.#pending.set(callId, { call, settle: resolve })
      for (const listener of this.#listeners) listener(call)
    })
  }
}
