/**
 * Конечный автомат одного хода prompt ACP: отображение session/update → DSH StreamChunk,
 * определение границы хода, агрегация park инструментов и выдача finish (собственная реализация).
 *
 * Границы хода (решение этого пакета: спецификация ACP не задаёт точку разделения на стороне
 * DSH):
 * 1. `session/prompt` ответил (stopReason);
 * 2. в мосте появился park-вызов MCP `tools/call`, и в течение `parkSettleMs` новых park нет
 *    (это позволяет собрать в один ход несколько вызовов, одновременно выданных одной порцией
 *    одного agent);
 * 3. вызывающий код прервал работу; либо в ходе произошёл сбой (отказ в правах / неожиданная
 *    нативная активность).
 * Срабатывает то, что наступило первым, и вызывает `finishRound`; вызов идемпотентен.
 *
 * Ключевое свойство: **после finish в очередь не добавляется ни одного chunk**, поэтому когда
 * `nextChunk()` возвращает undefined, потребитель уже получил всё содержимое хода (включая
 * usage и финальный finish).
 */
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { LlmFailure, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type {
  ConfigOptionUpdate,
  ContentBlock,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
  SessionUpdate,
  StopReason,
  Usage,
} from '@agentclientprotocol/sdk'
import type { AgentLink } from '../protocol/agent-link.js'
import type { BridgeParkedCall, BridgeToolResult, McpToolBridge } from '../bridge/mcp-bridge.js'
import { BRIDGE_MCP_SERVER_NAME } from '../bridge/mcp-bridge.js'
import { describePermissionRequest } from './permission-diagnostic.js'
import { parsePermissionHandoff } from './permission-handoff.js'
import type { PermissionDiagnostic } from './permission-diagnostic.js'
import { inspectToolArguments, normalizeToolArguments, safeKeyNames } from './tool-args.js'

/** Собственные коды ошибок этого файла (семейство AGY_*, то же, что в agent-link / mcp-bridge). */
export const AGY_TURN_ERROR = {
  /** Запрос прав на инструмент ACP отклонён; по этому нельзя утверждать, что запрос был на нативную возможность. */
  PERMISSION_DENIED: 'AGY_PERMISSION_DENIED',
  /** agent запросил нативную возможность, отключённую в clientCapabilities (fs/terminal/…). */
  NATIVE_ACTIVITY_REFUSED: 'AGY_NATIVE_ACTIVITY_REFUSED',
  /** Ход прерван из-за abort со стороны вызывающего кода. */
  ABORTED: 'AGY_ABORTED',
  /** agent завершил ход отказом (refusal). */
  REFUSED: 'AGY_AGENT_REFUSED',
  /** В ходе нет park-вызова, ожидающего обратной передачи, но пришёл запрос обратной передачи продолжения. */
  NO_PENDING_TOOL_CALL: 'AGY_NO_PENDING_TOOL_CALL',
  /** Официальная сторона объявила end_turn, но нет ни видимого текста, ни вызовов инструментов; выдавать это за успех нельзя. */
  EMPTY_RESPONSE: 'AGY_EMPTY_RESPONSE',
} as const

/** Некатегоризированные неожиданные состояния (закрытие link, аварийная отмена agent и т.п.) сводятся к этому коду. */
export const AGY_TURN_UNEXPECTED = 'AGY_UNEXPECTED'

type FinishChunk = Extract<StreamChunk, { type: 'finish' }>

type OpenBlock = {
  index: number
  blockType: 'text' | 'reasoning'
  messageId: string | undefined
  parts: string[]
}

/** Форма content для prompt ACP (соответствует `PromptRequest.prompt` из SDK). */
export type PromptContent = ContentBlock[]

export interface PromptTurnOptions {
  /** Соединение ACP, прошедшее рукопожатие и аутентификацию. */
  link: AgentLink
  /** Мост инструментов MCP, используемый в этом ходе. */
  bridge: McpToolBridge
  /** Предел ожидания session/prompt (мс). */
  promptTimeoutMs: number
  /** Окно агрегации одновременных park (мс). */
  parkSettleMs: number
  /**
   * Разовый запрос (генерация заголовка, компактификация): вызывающий код только читает chunk
   * и не возвращает результаты инструментов. Вызовы инструментов в таком ходе должны сразу
   * завершаться ошибкой — park в ожидании обратной передачи, которая никогда не придёт, держал
   * бы воркер в busy: ни возврата в простой, ни освобождения места в пуле.
   */
  oneShot?: boolean
  /** Наблюдатель config_option_update (для обновления каталога моделей). */
  onConfigOptions?(options: readonly SessionConfigOption[]): void
  /**
   * Сбой или отмена хода, не завершившегося естественно: adapter пересоздаёт управляемый
   * рантайм и не полагается на отмену у другой стороны. `info.clean === true` означает «чистый»
   * сбой, при котором prompt **нормально ответил** (refusal / пустой ответ / неизвестный
   * stopReason): состояние agent согласовано, вызывающий код может переиспользовать соединение
   * без пересоздания.
   */
  onTerminate(reason: string, info?: { clean?: boolean; aborted?: boolean }): void
  /** Обратный вызов при ответе prompt (включая ответ об отмене); adapter по нему проверяет, действительно ли сработала отмена. */
  onPromptSettled?(turn: PromptTurn, response?: PromptResponse): void
  /** Очередной отказ без завершения хода; permission не равно нативным fs/terminal, и по нему нельзя судить об идентичности. */
  onNativeRefusal?(info: { kind: 'permission' | 'request'; detail: string; count: number }): void
  /** Краткая структура прав по фиксированному словарю; только диагностика, не основание для разрешения. */
  onPermissionDiagnostic?(diagnostic: PermissionDiagnostic): void
  /** Разрешает войти в мост только частному запросу MCP; это не означает, что DSH одобрил исполнение. */
  onBridgePermission?(tool: string): void
  /**
   * Аргументы в запросе прав MCP не совпадают со схемой каталога (нет обязательных ключей или
   * появились необъявленные). Только диагностика: псевдонимы исправляются и предварительная
   * проверка выполняется при фактическом входе в мост, итоговую проверку делает DSH; здесь
   * только имена ключей, безопасные для вывода.
   */
  onArgumentIssues?(info: { tool: string; missing: string[]; unknown: string[]; unknownCount: number }): void
}

export class PromptTurn {
  /** Идентификатор сессии ACP. */
  readonly sessionId: string
  readonly #link: AgentLink
  readonly #bridge: McpToolBridge
  readonly #promptTimeoutMs: number
  readonly #parkSettleMs: number
  /** Разовый запрос: park не принимается, при вызове инструмента сразу сбой вместо ожидания обратной передачи, которая не придёт. */
  readonly #oneShot: boolean
  readonly #queue: StreamChunk[] = []
  #waiters: Array<() => void> = []
  readonly #parked: BridgeParkedCall[] = []
  #settledWaiters: Array<() => void> = []
  #onConfigOptions: ((options: readonly SessionConfigOption[]) => void) | undefined
  /** Число отклонённых запросов нативных возможностей в этом ходе; только для диагностики. */
  #nativeRefusals = 0
  #onNativeRefusal: PromptTurnOptions['onNativeRefusal']
  readonly #onPermissionDiagnostic: PromptTurnOptions['onPermissionDiagnostic']
  #nextIndex = 0
  #open: OpenBlock | undefined
  #producerDone = false
  #roundEnded = false
  #promptSettled = false
  #promptStarted = false
  #failure: LlmFailure | undefined
  #aborted = false
  #truncated = false
  #parkTimer: ReturnType<typeof setTimeout> | undefined
  #abortCleanup: (() => void) | undefined
  #terminated = false
  #hasOutput = false
  readonly #permissionIds = new Set<string>()
  readonly #onBridgePermission: PromptTurnOptions['onBridgePermission']
  readonly #onArgumentIssues: PromptTurnOptions['onArgumentIssues']
  readonly #onTerminate: PromptTurnOptions['onTerminate']
  readonly #onPromptSettled: PromptTurnOptions['onPromptSettled']
  /** Закрытие хода не равно завершению prompt ACP; события после закрытия остаются для следующего чтения stream. */
  #deferred: Array<{ kind: 'call'; call: BridgeParkedCall } | { kind: 'update'; update: SessionUpdate }> = []

  constructor(sessionId: string, options: PromptTurnOptions) {
    this.sessionId = sessionId
    this.#link = options.link
    this.#bridge = options.bridge
    this.#promptTimeoutMs = options.promptTimeoutMs
    this.#parkSettleMs = options.parkSettleMs
    this.#oneShot = options.oneShot === true
    this.#onConfigOptions = options.onConfigOptions
    this.#onNativeRefusal = options.onNativeRefusal
    this.#onPermissionDiagnostic = options.onPermissionDiagnostic
    this.#onTerminate = options.onTerminate
    this.#onPromptSettled = options.onPromptSettled
    this.#onBridgePermission = options.onBridgePermission
    this.#onArgumentIssues = options.onArgumentIssues
  }

  /** Ответил ли prompt ACP этого хода; после ответа «продолжить в том же prompt» уже нельзя. */
  get promptSettled(): boolean {
    return this.#promptSettled
  }

  get promptStarted(): boolean { return this.#promptStarted }

  /** Локально уже завершено, продолжение запрещено; пересоздание у другой стороны обеспечивает барьер adapter. */
  get terminated(): boolean {
    return this.#terminated
  }

  /** Вызовы инструментов, уже переданные DSH в этом ходе (запоздавшие добавляются только после resume). */
  get parkedCalls(): readonly BridgeParkedCall[] {
    return this.#parked
  }

  /** Находится ли ход в состоянии продолжения «ожидание результатов инструментов от DSH». */
  get awaitingToolResults(): boolean {
    return !this.#terminated && this.#roundEnded && this.#parked.some((call) => this.#bridge.hasPending(call.callId))
  }

  /** Передаёт session/update текущему ходу (пересылает стабильный handler adapter). */
  handleSessionUpdate(notification: SessionNotification): void {
    if (notification.sessionId !== this.sessionId || this.#terminated || this.#promptSettled) return
    if (this.#roundEnded) {
      this.#deferred.push({ kind: 'update', update: notification.update })
      return
    }
    this.#applyUpdate(notification.update)
  }

  /**
   * Только для частного маршрута MCP выбирается allow_once, чтобы фактический tools/call встал
   * на park в мосте; из запроса прав не синтезируется второе исполнение инструмента, и здесь же
   * не закрывается ход и не пересоздаётся процесс.
   * Предпосылка: session/new уже убрал встроенные инструменты AGY, а клиентские fs/terminal
   * отключены. eager-инструменты сопоставляются с каталогом по официальному фиксированному
   * заголовку; allow_always не выбирается никогда.
   */
  handleRequestPermission(request: RequestPermissionRequest): RequestPermissionResponse {
    // Запоздавший запрос или запрос из чужой сессии не должен тратить бюджет отказов текущего хода и не может получить разрешение продолжить.
    if (request.sessionId !== this.sessionId || this.#terminated || this.#promptSettled) {
      this.#reportPermissionDiagnostic(request)
      return { outcome: { outcome: 'cancelled' } }
    }
    const rejection = request.options.find((option) => option.kind === 'reject_once')
      ?? request.options.find((option) => option.kind === 'reject_always')
    const handoff = parsePermissionHandoff(request, {
      sessionId: this.sessionId, serverName: BRIDGE_MCP_SERVER_NAME, tools: this.#bridge.toolSchemas(),
    })
    const allowance = request.options.find((option) => option.kind === 'allow_once')
    if (handoff && allowance) {
      if (this.#permissionIds.has(request.toolCall.toolCallId)) return { outcome: { outcome: 'cancelled' } }
      this.#permissionIds.add(request.toolCall.toolCallId)
      this.#reportArgumentIssues(handoff)
      this.#onBridgePermission?.(handoff.name)
      return { outcome: { outcome: 'selected', optionId: allowance.optionId } }
    }
    this.#reportPermissionDiagnostic(request)
    // Идентификатор вызова — тоже недоверенная строка, в журнал и текст ошибки он не попадает.
    this.#recordNativeRefusal('permission', 'session/request_permission')
    return rejection
      ? { outcome: { outcome: 'selected', optionId: rejection.optionId } }
      : { outcome: { outcome: 'cancelled' } }
  }

  #reportPermissionDiagnostic(request: RequestPermissionRequest): void {
    this.#onPermissionDiagnostic?.(describePermissionRequest(request, {
      sessionId: this.sessionId,
      serverName: BRIDGE_MCP_SERVER_NAME,
      toolNames: this.#bridge.toolNames(),
    }))
  }

  /** Сверяет ключи аргументов переданного вызова со схемой текущего каталога (только диагностика, без изменений и блокировок). */
  #reportArgumentIssues(handoff: { name: string; arguments: string }): void {
    if (!this.#onArgumentIssues) return
    const tool = this.#bridge.toolSchemas().find((item) => item.name === handoff.name)
    if (!tool) return
    let args: unknown
    try {
      args = JSON.parse(handoff.arguments)
    } catch {
      return
    }
    const { missing, unknown } = inspectToolArguments(tool, normalizeToolArguments(tool, args).arguments)
    if (missing.length === 0 && unknown.length === 0) return
    this.#onArgumentIssues({
      tool: tool.name,
      missing: safeKeyNames(missing),
      unknown: safeKeyNames(unknown),
      unknownCount: unknown.length,
    })
  }

  /**
   * clientCapabilities закрыты полностью, поэтому любой запрос agent→client здесь неожидан.
   * Обработка та же, что для запроса прав: ответ, как и раньше, даёт AgentLink
   * (method-not-found), а ход пока продолжается.
   */
  handleUnexpectedAgentRequest(method: string): void {
    this.#recordNativeRefusal('request', method)
  }

  /** Операция отклоняется как обычно и фиксируется; число отказов не превращается в сбой всего диалога. */
  #recordNativeRefusal(kind: 'permission' | 'request', detail: string): void {
    this.#nativeRefusals += 1
    this.#onNativeRefusal?.({ kind, detail, count: this.#nativeRefusals })
  }

  /**
   * Запускает session/prompt и ведёт ход к завершению (не блокируя вызывающий код).
   * Если на момент вызова сигнал уже aborted, prompt вообще не отправляется: ход, который
   * никто не ответит, бесполезен, и оставлять на стороне ACP невостребованный prompt тоже
   * не следует.
   */
  startPrompt(content: PromptContent, signal?: AbortSignal): void {
    if (signal?.aborted) {
      this.#aborted = true
      this.#fail({ code: AGY_TURN_ERROR.ABORTED, message: `Antigravity ACP ход прерван вызывающим кодом до отправки: ${String(signal.reason ?? 'aborted')}` })
      return
    }
    this.#promptStarted = true
    const prompt = this.#link.prompt({ sessionId: this.sessionId, prompt: content }, { timeoutMs: this.#promptTimeoutMs })
    void this.#drive(prompt)
    if (signal) this.#attachAbort(signal)
  }

  /** Получен сигнал abort: текущий ход сессии ACP отменяется и завершается как aborted. */
  abort(reason: string): void {
    if (this.#terminated || this.#promptSettled) return
    this.#aborted = true
    this.#fail({ code: AGY_TURN_ERROR.ABORTED, message: `Antigravity ACP ход прерван вызывающим кодом: ${reason}` })
  }

  /** Мост поставил новый вызов на park: он входит в текущий ход. */
  handleParked(call: BridgeParkedCall): void {
    if (this.#terminated) return
    if (this.#oneShot) {
      // Вызывающий код разового запроса (заголовок, компактификация) не вернёт результаты
      // инструментов: вызов сразу завершается ошибкой, чтобы agent немедленно получил сбой
      // инструмента, а воркер не остался занятым навсегда.
      this.#bridge.resetPending('Этот ход — разовый запрос (заголовок/компактификация), вызовы инструментов не принимаются')
      return
    }
    if (this.#roundEnded) {
      this.#deferred.push({ kind: 'call', call })
      return
    }
    this.#parked.push(call)
    this.#emitToolCallBlock(call)
    // Сбрасываем окно агрегации, чтобы одновременные вызовы, пришедшие следом из той же порции, вошли в тот же ход.
    if (this.#parkTimer) clearTimeout(this.#parkTimer)
    const timer = setTimeout(() => {
      this.#parkTimer = undefined
      this.finishRound()
    }, this.#parkSettleMs)
    timer.unref?.()
    this.#parkTimer = timer
  }

  /**
   * Сброс для продолжения: после закрытия прошлого хода через finish(tool-calls) источник
   * остановился. Продолжение должно принимать следующие session/update в **том же prompt ACP**,
   * поэтому очередь и граница хода открываются заново, а при наличии signal снова навешивается
   * слушатель abort.
   *
   * Уже выданные chunk прошлого хода (включая finish) не повторяются — продолжение доставляет
   * только новое содержимое.
   */
  resume(signal?: AbortSignal): void {
    this.#queue.length = 0
    this.#producerDone = false
    this.#roundEnded = false
    this.#failure = undefined
    this.#aborted = false
    this.#truncated = false
    this.#abortCleanup?.()
    this.#abortCleanup = undefined
    if (signal) this.#attachAbort(signal)
    const deferred = this.#deferred
    this.#deferred = []
    for (const event of deferred) {
      if (this.#terminated) break
      if (event.kind === 'call') this.handleParked(event.call)
      else this.#applyUpdate(event.update)
    }
  }

  /** Обратная передача продолжения: результат инструмента от DSH передаётся мосту для resolve соответствующего вызова MCP. */
  async deliverToolResults(results: readonly BridgeToolResult[]): Promise<void> {
    for (const result of results) {
      if (!this.#bridge.hasPending(result.callId)) {
        throw new Error(`${AGY_TURN_ERROR.NO_PENDING_TOOL_CALL}: в этом ходе нет вызова инструмента, ожидающего обратной передачи ${result.callId}`)
      }
    }
    await this.#bridge.deliverResults(results)
  }

  /** Сторона потребителя: берёт следующий chunk; undefined означает, что ход (включая finish) исчерпан. */
  async nextChunk(): Promise<StreamChunk | undefined> {
    for (;;) {
      const chunk = this.#queue.shift()
      if (chunk !== undefined) return chunk
      if (this.#producerDone) return undefined
      await new Promise<void>((resolve) => this.#waiters.push(resolve))
    }
  }

  /** Ожидает ответа prompt ACP (используется в тестах и диагностике). */
  async settled(): Promise<void> {
    if (this.#promptSettled) return
    await new Promise<void>((resolve) => this.#settledWaiters.push(resolve))
  }

  /** Освобождает таймеры и слушатель abort (вызывается при завершении хода или при отказе от него). */
  dispose(): void {
    if (this.#parkTimer) {
      clearTimeout(this.#parkTimer)
      this.#parkTimer = undefined
    }
    this.#abortCleanup?.()
    this.#abortCleanup = undefined
  }

  async #drive(prompt: Promise<PromptResponse>): Promise<void> {
    try {
      const response = await prompt
      this.#markPromptSettled(response)
      this.#finishWith(response)
    } catch (error) {
      this.#markPromptSettled()
      this.#fail({
        code: readErrorCode(error),
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  #markPromptSettled(response?: PromptResponse): void {
    this.#promptSettled = true
    this.dispose()
    const waiters = this.#settledWaiters
    this.#settledWaiters = []
    for (const resolve of waiters) resolve()
    this.#onPromptSettled?.(this, response)
  }

  #finishWith(response: PromptResponse): void {
    const reason = this.#mapStopReason(response.stopReason)
    if (reason) {
      // stopReason пришёл вместе с ответом (refusal / cancelled / неизвестный): prompt ответил
      // нормально, это «чистый» сбой, соединение можно переиспользовать.
      this.#fail(reason, true)
      return
    }
    if (response.stopReason === 'end_turn' && !this.#hasOutput) {
      // end_turn получен, но видимого результата нет: это тоже «чистый» сбой.
      this.#fail({
        code: AGY_TURN_ERROR.EMPTY_RESPONSE,
        message: 'Antigravity ACP завершил ход, но не вернул ни видимого текста, ни вызова инструментов; это не успешный ответ',
      }, true)
      return
    }
    this.finishRound(mapUsage(response.usage))
  }

  #mapStopReason(stopReason: StopReason): LlmFailure | undefined {
    if (this.#failure) return this.#failure
    switch (stopReason) {
      case 'end_turn':
        return undefined
      case 'refusal':
        return { code: AGY_TURN_ERROR.REFUSED, message: 'Antigravity ACP agent отклонил запрос этого хода (stopReason=refusal)' }
      case 'cancelled':
        return { code: AGY_TURN_UNEXPECTED, message: 'Antigravity ACP agent отменил этот ход без abort от вызывающего кода (stopReason=cancelled)' }
      case 'max_tokens':
      case 'max_turn_requests':
        // У отсечения по лимиту в словаре StreamChunk есть отдельный kind, сбоем оно не считается.
        this.#truncated = true
        return undefined
      default:
        return { code: AGY_TURN_UNEXPECTED, message: `Antigravity ACP вернул неизвестный stopReason: ${String(stopReason)}` }
    }
  }

  /**
   * Завершает ход, закрывая его сбоем. `clean = true` передаётся только при сбое, когда prompt
   * уже нормально ответил (refusal / пустой ответ / неизвестный stopReason): в этом случае
   * состояние agent согласовано, onTerminate получает `info.clean`, и вызывающий код может
   * переиспользовать соединение без пересоздания.
   */
  #fail(failure: LlmFailure, clean = false): void {
    if (this.#failure) return
    this.#failure = failure
    this.finishRound()
    this.dispose()
    this.#deferred = []
    // Кооперативный cancel отправляется по мере возможности; локальный finish не доказывает,
    // что другая сторона остановилась.
    // Соединение пересоздаётся даже при уже истёкшем или отклонённом prompt, чтобы не
    // переиспользовать остаточное состояние исполнения.
    this.#terminated = true
    if (!this.#promptSettled) void this.#link.cancel(this.sessionId).catch(() => undefined)
    this.#onTerminate(failure.message, {
      ...(clean ? { clean: true } : {}),
      ...(this.#aborted ? { aborted: true } : {}),
    })
  }

  /**
   * Завершает ход и закрывает очередь: сначала usage, затем finish; после постановки finish
   * источник останавливается, поэтому потребитель не увидит ни одного chunk после finish.
   * Идемпотентно.
   */
  finishRound(usage?: TokenUsage): void {
    if (this.#roundEnded) return
    this.#roundEnded = true
    this.closeOpenBlock()
    if (usage) this.#push({ type: 'usage', usage })
    this.#push({ type: 'finish', reason: this.#resolveFinish() })
    this.#producerDone = true
    this.#wake()
    if (this.#parkTimer) clearTimeout(this.#parkTimer)
    this.#parkTimer = undefined
    // Во время исполнения инструментов отмена всё ещё должна обрабатываться; слушатель abort снимается только при фактическом завершении prompt ACP.
    if (this.#promptSettled) this.dispose()
  }

  #resolveFinish(): FinishChunk['reason'] {
    if (this.#failure) {
      return this.#aborted
        ? { kind: 'aborted', failure: this.#failure }
        : { kind: 'error', failure: this.#failure }
    }
    // Результат tool-calls бывает только при **ещё не переданных park**: после доставки
    // результатов в продолжении та же порция park уже рассчитана, и причина завершения
    // хода снова stop/max-tokens.
    if (this.#parked.some((call) => this.#bridge.hasPending(call.callId))) return { kind: 'tool-calls' }
    if (this.#truncated) return { kind: 'max-tokens' }
    return { kind: 'stop' }
  }

  #applyUpdate(update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        this.#appendText('text', update.messageId ?? undefined, update.content)
        return
      case 'agent_thought_chunk':
        this.#appendText('reasoning', update.messageId ?? undefined, update.content)
        return
      case 'config_option_update': {
        const configUpdate: ConfigOptionUpdate = update
        this.#onConfigOptions?.(configUpdate.configOptions)
        return
      }
      default:
        // Остальные update (plan / tool_call / usage_update / mode / compaction …) — это
        // сведения о прогрессе или телеметрия, которым нет соответствия в словаре
        // DSH StreamChunk; содержимое приходит только в двух ветках *_chunk выше, поэтому
        // здесь отбрасывается лишь информация о прогрессе.
        return
    }
  }

  #appendText(blockType: 'text' | 'reasoning', messageId: string | undefined, content: unknown): void {
    if (content && typeof content === 'object' && 'type' in content && content.type !== 'text') {
      this.#fail({ code: 'AGY_UNSUPPORTED_CONTENT', message: 'ACP вернул нетекстовое содержимое, которое текущий канал вывода DSH ещё не умеет сохранять; двоичные данные не показаны как текст' })
      return
    }
    const text = renderContentText(content)
    if (text === undefined) return
    if (blockType === 'text' && text.trim().length > 0) this.#hasOutput = true
    if (this.#open && (this.#open.blockType !== blockType || this.#open.messageId !== messageId)) {
      this.closeOpenBlock()
    }
    if (!this.#open) {
      this.#open = { index: this.#nextIndex++, blockType, messageId, parts: [] }
      this.#push({ type: 'block-start', index: this.#open.index, blockType })
    }
    this.#open.parts.push(text)
    this.#push(blockType === 'text'
      ? { type: 'text-delta', index: this.#open.index, text }
      : { type: 'reasoning-delta', index: this.#open.index, text })
  }

  #emitToolCallBlock(call: BridgeParkedCall): void {
    this.#hasOutput = true
    this.closeOpenBlock()
    const index = this.#nextIndex++
    this.#push({ type: 'block-start', index, blockType: 'tool-call' })
    this.#push({
      type: 'block-end',
      index,
      block: { type: 'tool-call', id: ToolCallId(call.callId), name: call.name, arguments: call.arguments },
    })
  }

  /** Закрывает текущий открытый block text/reasoning (идемпотентно). */
  closeOpenBlock(): void {
    const open = this.#open
    if (!open) return
    this.#open = undefined
    this.#push({ type: 'block-end', index: open.index, block: { type: open.blockType, text: open.parts.join('') } })
  }

  #push(chunk: StreamChunk): void {
    if (this.#producerDone) return
    this.#queue.push(chunk)
    this.#wake()
  }

  #wake(): void {
    // Нужно заменять массив целиком: если только обнулить длину, захваченная локальная
    // переменная и поле останутся одним объектом, и последующий for…of пройдёт по пустому
    // массиву — ожидающие никогда не проснутся.
    const waiters = this.#waiters
    this.#waiters = []
    for (const resolve of waiters) resolve()
  }

  #attachAbort(signal: AbortSignal): void {
    if (signal.aborted) {
      this.abort(String(signal.reason ?? 'aborted'))
      return
    }
    const onAbort = (): void => this.abort(String(signal.reason ?? 'aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    this.#abortCleanup = () => signal.removeEventListener('abort', onAbort)
  }
}

function readErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') return error.code
  return AGY_TURN_UNEXPECTED
}

/**
 * Отрисовывает один ACP ContentBlock в простой текст.
 * Входные изображения передаются через службу вложений; на выходе пока только текстовый
 * канал, а нетекстовый вывод явно отклоняется вызывающим кодом.
 */
function renderContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (content && typeof content === 'object' && 'type' in content) {
    const block = content as { type: string; text?: unknown }
    if (block.type === 'text' && typeof block.text === 'string') return block.text
    return undefined
  }
  return undefined
}

/**
 * ACP Usage → DSH TokenUsage.
 *
 * Протокол помечает `PromptResponse.usage` как «расход текущего хода» (UNSTABLE), но
 * официальный agy_acp_server 1.4.0 по результатам проверки это поле не возвращает, поэтому
 * adapter обычно не сообщает usage; если поле пришло, оно передаётся как есть, без оценок и
 * пересчёта накопленных значений.
 */
export function mapUsage(usage: Usage | null | undefined): TokenUsage | undefined {
  if (!usage) return undefined
  let mapped: TokenUsage = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }
  if (usage.totalTokens !== undefined) mapped = { ...mapped, totalTokens: usage.totalTokens }
  if (usage.cachedReadTokens != null) mapped = { ...mapped, cacheReadTokens: usage.cachedReadTokens }
  if (usage.cachedWriteTokens != null) mapped = { ...mapped, cacheWriteTokens: usage.cachedWriteTokens }
  if (usage.thoughtTokens != null) mapped = { ...mapped, reasoningTokens: usage.thoughtTokens }
  return mapped
}

