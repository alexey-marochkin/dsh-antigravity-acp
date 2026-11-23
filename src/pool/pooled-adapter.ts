import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { LlmError } from '@deepseek-ai/dsh-llm'
import { llmError } from '../runtime/llm-error.js'
import type { LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AdapterPreparedCall, AdapterRequestOptions, AdapterRequestOwner } from '../adapter/request-options.js'
import type { AcpLifecycleSnapshot } from '../runtime/lifecycle.js'
import type { AntigravityAcpAdapter } from '../adapter/antigravity-adapter.js'
import { AGY_TURN_ERROR } from '../adapter/prompt-turn.js'

/** Workers own independent transports, bridges and prompt state. No tool execution lives here. */
export interface AcpWorker {
  adapter: Pick<AntigravityAcpAdapter, 'busy' | 'stream' | 'listModels' | 'resolveModel' | 'warmup' | 'discoverModels'> & Partial<Pick<AntigravityAcpAdapter, 'prepareCall'>>
  ensureImages?: (signal?: AbortSignal) => Promise<void>
  read(): AcpLifecycleSnapshot
  dispose(): Promise<void>
}
interface Slot {
  worker: AcpWorker
  leased: boolean
  owner?: AdapterRequestOwner
  /** DSH-диалог, который обслуживался последним: новый диалог предпочитает другого воркера, чтобы не забрать чужую переиспользуемую сессию. */
  lastOwner?: string
}
interface Waiter {
  options?: AdapterRequestOptions
  resolve(slot: Slot): void
  reject(error: unknown): void
  cleanup(): void
}

export class PooledAcpAdapter extends LlmAdapter {
  private readonly slots: Slot[] = []
  private readonly waiters: Waiter[] = []
  /** DSH-диалог → индекс воркера, который его обслуживает: запись переиспользования сессии живёт внутри воркера и при смене воркера теряется. */
  private readonly affinity = new Map<string, number>()
  private closed = false
  private poll?: ReturnType<typeof setInterval>
  private readonly capacity: number
  private readonly queueTimeoutMs: number
  private readonly readSessionAffinity: () => boolean
  private get sessionAffinity(): boolean { return this.readSessionAffinity() }
  private preparation?: Promise<void>
  private preparationAbort?: AbortController
  private preparationWaiters = 0
  private prepared = false
  private preparationGeneration = 0
  private disposal?: Promise<void>

  constructor(private readonly create: () => AcpWorker, options: { capacity?: number; queueTimeoutMs?: number; sessionAffinity?: boolean | (() => boolean) } = {}) {
    super()
    this.capacity = Math.max(1, Math.min(4, Math.floor(options.capacity ?? 2)))
    this.queueTimeoutMs = Math.max(1_000, options.queueTimeoutMs ?? 120_000)
    const affinity = options.sessionAffinity ?? true
    this.readSessionAffinity = typeof affinity === 'function' ? affinity : () => affinity
    this.addSlot()
  }

  get busy(): boolean { return this.slots.some(s => s.leased || s.worker.adapter.busy) }
  override providerInfo(provider: string) { return { id: provider, name: 'Antigravity (ACP)' } }
  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const lists = await Promise.all(this.slots.map(s => s.worker.adapter.listModels(provider)))
    return [...new Map(lists.flat().map(m => [m.id, m])).values()]
  }
  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const models = await Promise.all(this.slots.map(s => s.worker.adapter.resolveModel(provider, model, signal)))
    const first = models[0]
    if (!first) throw llmError('ACP не предоставляет доступных метаданных модели', 'AGY_MODEL_UNAVAILABLE')
    const known = models.find(m => m.name !== m.id)
    const reasoning = mergeReasoning(models)
    const modalities = models.every(m => m.inputModalities !== undefined)
      ? models.map(m => m.inputModalities!).reduce((supported, entries) => supported.filter(entry => entries.includes(entry)))
      : undefined
    return {
      ...first,
      inputModalities: undefined,
      ...(modalities === undefined ? {} : { inputModalities: modalities }),
      ...(known ? { name: known.name, ...(known.description === undefined ? {} : { description: known.description }) } : {}),
      ...(models.some(m => m.context !== undefined) ? { context: models.find(m => m.context !== undefined)!.context } : {}),
      ...(reasoning ? { reasoning } : {}),
    }
  }

  /** Recheck capabilities when host services change, without interrupting active callers. */
  invalidatePreparation(): void {
    this.preparationGeneration++
    this.prepared = false
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<AdapterPreparedCall> {
    if (this.closed) throw llmError('Плагин ACP выгружен', 'AGY_LINK_CLOSED')
    if (signal?.aborted) throw llmError('Запрос ACP отменён', AGY_TURN_ERROR.ABORTED)
    // Discover input capabilities before DSH projects attachments into a text-only request.
    while (!this.prepared) {
      if (this.closed) throw llmError('Плагин ACP выгружен', 'AGY_LINK_CLOSED')
      if (signal?.aborted) throw llmError('Запрос ACP отменён', AGY_TURN_ERROR.ABORTED)
      if (!this.preparation) {
        const controller = new AbortController()
        const generation = this.preparationGeneration
        this.preparationAbort = controller
        const preparation = (async () => {
          const slot = await this.acquire(undefined, controller.signal)
          try {
            await slot.worker.adapter.prepareCall?.(provider, model, controller.signal)
            if (!controller.signal.aborted && !this.closed && generation === this.preparationGeneration) this.prepared = true
          } finally { slot.leased = false; this.dispatch() }
        })().finally(() => {
          if (this.preparation === preparation) { this.preparation = undefined; this.preparationAbort = undefined }
        })
        this.preparation = preparation
      }
      this.preparationWaiters++
      try { await waitWithSignal(this.preparation, signal) }
      finally {
        this.preparationWaiters--
        if (!this.preparationWaiters && !this.prepared) this.preparationAbort?.abort()
      }
    }
    if (this.closed) throw llmError('Плагин ACP выгружен', 'AGY_LINK_CLOSED')
    return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream(options) }
  }
  override async *stream(options: AdapterRequestOptions): AsyncGenerator<StreamChunk> {
    const slot = await this.acquire(options, options.signal)
    try {
      // Слот нужно вернуть и при сбое рукопожатия или отмене: одна ошибка подготовки изображения не должна истощить пул.
      if (slot.worker.ensureImages && hasImageInput(options)) await slot.worker.ensureImages(options.signal)
      slot.owner = { sessionId: options.sessionId, purpose: options.purpose }
      // Закрепляем воркера, обслуживающего этот диалог: запись переиспользования сессии ACP живёт внутри воркера.
      const affinityKey = this.affinityKey(options)
      if (affinityKey !== undefined) this.rememberAffinity(affinityKey, this.slots.indexOf(slot))
      yield* slot.worker.adapter.stream(options)
    } finally {
      slot.leased = false
      if (!slot.worker.adapter.busy) slot.owner = undefined
      if (this.sessionAffinity && options.sessionId !== undefined && options.purpose === undefined) slot.lastOwner = options.sessionId
      this.dispatch()
    }
  }

  async warmup(signal?: AbortSignal): Promise<void> {
    // An active worker already has a connection; warming a second worker is unnecessary.
    if (this.busy) return
    const slot = await this.acquire(undefined, signal)
    try { await slot.worker.adapter.warmup(signal) }
    finally { slot.leased = false; this.dispatch() }
  }

  async discoverModels(signal?: AbortSignal, interactive = true): Promise<readonly LlmModelInfo[]> {
    const slot = await this.acquire(undefined, signal)
    try { return await slot.worker.adapter.discoverModels(signal, interactive) }
    finally { slot.leased = false; this.dispatch() }
  }

  read(): AcpLifecycleSnapshot {
    const rows = this.slots.map(s => s.worker.read())
    const index = this.slots.findIndex(s => s.leased || s.worker.adapter.busy)
    const current = rows[index >= 0 ? index : rows.findIndex(r => r.processRunning)] ?? rows[0]!
    return {
      ...current,
      starts: rows.reduce((n, r) => n + r.starts, 0),
      reuses: rows.reduce((n, r) => n + r.reuses, 0),
      recycles: rows.reduce((n, r) => n + r.recycles, 0),
      processRunning: rows.some(r => r.processRunning),
      queue: {
        active: this.slots.filter(s => s.leased).length,
        waiting: this.waiters.length,
        capacity: this.capacity,
        workers: rows.filter(r => r.processRunning).length,
        parked: this.slots.filter(s => !s.leased && s.worker.adapter.busy).length,
      },
    }
  }

  dispose(): Promise<void> {
    this.disposal ??= this.disposeWorkers()
    return this.disposal
  }

  private async disposeWorkers(): Promise<void> {
    this.closed = true
    this.preparationAbort?.abort()
    if (this.poll) clearInterval(this.poll)
    this.poll = undefined
    for (const waiter of this.waiters.splice(0)) {
      waiter.cleanup()
      waiter.reject(llmError('Плагин ACP выгружен', 'AGY_LINK_CLOSED'))
    }
    const results = await Promise.allSettled(this.slots.map(s => s.worker.dispose()))
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failed) throw failed.reason
  }

  private addSlot(): Slot {
    const slot = { worker: this.create(), leased: false }
    this.slots.push(slot)
    return slot
  }

  /** Привязку получают только обычные чат-ходы; разовые запросы (заголовок, компактификация) не занимают привязку сессии. */
  private affinityKey(options?: AdapterRequestOptions): string | undefined {
    if (!this.sessionAffinity || !options?.sessionId || options.purpose !== undefined) return undefined
    return options.sessionId
  }

  private rememberAffinity(key: string, index: number): void {
    if (index < 0) return
    this.affinity.delete(key)
    this.affinity.set(key, index)
    while (this.affinity.size > 64) {
      const oldest = this.affinity.keys().next().value
      if (oldest === undefined) break
      this.affinity.delete(oldest)
    }
  }

  private select(options?: AdapterRequestOptions): Slot | undefined {
    // Preserve ownership across tool-result calls, including synchronous compaction.
    const owner = options && this.slots.find(s => s.owner
      && (s.leased || s.worker.adapter.busy)
      && s.owner.sessionId === options.sessionId
      && (s.owner.purpose === options.purpose || options.purpose === 'compaction'))
    if (owner) return owner.leased ? undefined : owner
    // DSH-диалог с закреплённым воркером ждёт только его: смена воркера теряет запись
    // переиспользования сессии ACP, и сессия пересоздаётся каждый ход. Без привязки
    // (или при вытесненной записи) планирование идёт как обычно.
    const affinityKey = this.affinityKey(options)
    if (affinityKey !== undefined) {
      const pinned = this.slots[this.affinity.get(affinityKey) ?? -1]
      // Свободен — берём свой воркер (сохраняем переиспользование сессии ACP); занят другим
      // диалогом — не ждём принудительно: лучше пересоздать сессию на другом воркере в этом
      // ходе, чем показать пользователю «нет реакции». Свои параллельные запросы одного
      // диалога стоят в очереди ветки owner выше и сюда не доходят.
      if (pinned && !pinned.leased && !pinned.worker.adapter.busy) return pinned
    }
    const free = this.slots.filter(s => !s.leased && !s.worker.adapter.busy)
    if (free.length > 0) {
      // При включённой привязке новый диалог предпочитает воркер, не обслуживавший ни одного
      // диалога; если все уже обслуживали и позволяет ёмкость, пул сначала расширяется — чтобы
      // переиспользуемую сессию существующего диалога не забрал другой. При выключенной
      // привязке остаётся прежнее планирование по нагрузке (без лишних spawn).
      if (affinityKey !== undefined) {
        const unbound = free.find(s => s.lastOwner === undefined)
        if (unbound) return unbound
        if (this.slots.length < this.capacity) return this.addSlot()
      }
      return free[0]
    }
    if (this.slots.length < this.capacity) return this.addSlot()
    return undefined
  }

  private acquire(options: AdapterRequestOptions | undefined, signal?: AbortSignal): Promise<Slot> {
    if (this.closed) return Promise.reject(llmError('Плагин ACP выгружен', 'AGY_LINK_CLOSED'))
    if (signal?.aborted) return Promise.reject(llmError('Запрос ACP отменён до постановки в очередь', AGY_TURN_ERROR.ABORTED))
    // Tool results release parked work and must never be refused by an unrelated full queue.
    const owner = options && this.slots.find(s => !s.leased && s.worker.adapter.busy && s.owner
      && s.owner.sessionId === options.sessionId
      && (s.owner.purpose === options.purpose || options.purpose === 'compaction'))
    if (owner) { owner.leased = true; return Promise.resolve(owner) }
    if (this.waiters.length >= 64) return Promise.reject(llmError('Очередь ожидания ACP заполнена, повторите попытку позже', 'AGY_QUEUE_FULL'))
    return new Promise((resolve, reject) => {
      const remove = (error: LlmError): void => {
        const index = this.waiters.indexOf(waiter)
        if (index < 0) return
        this.waiters.splice(index, 1)
        waiter.cleanup()
        reject(error)
        this.dispatch()
      }
      const abort = (): void => remove(llmError('Запрос ACP отменён во время ожидания подключения', AGY_TURN_ERROR.ABORTED))
      const timer = setTimeout(() => remove(llmError('Подключение ACP занято, время ожидания истекло; завершите подтверждение инструментов в других диалогах или повторите попытку позже', 'AGY_QUEUE_TIMEOUT')), this.queueTimeoutMs)
      const waiter: Waiter = { options, resolve, reject, cleanup: () => { clearTimeout(timer); signal?.removeEventListener('abort', abort) } }
      signal?.addEventListener('abort', abort, { once: true })
      this.waiters.push(waiter)
      if (signal?.aborted) abort()
      this.dispatch()
    })
  }

  private dispatch(): void {
    if (this.closed) return
    // Stable sort keeps FIFO within a priority. A blocked owner does not block other sessions.
    this.waiters.sort((a, b) => Number(a.options?.purpose === 'session-title') - Number(b.options?.purpose === 'session-title'))
    for (const waiter of [...this.waiters]) {
      let slot: Slot | undefined
      try { slot = this.select(waiter.options) }
      catch (error) {
        this.waiters.splice(this.waiters.indexOf(waiter), 1)
        waiter.cleanup(); waiter.reject(error)
        continue
      }
      if (!slot) continue
      slot.leased = true
      // Set the owner synchronously, before a second request can acquire another worker.
      if (waiter.options) slot.owner = { sessionId: waiter.options.sessionId, purpose: waiter.options.purpose }
      else slot.owner = undefined
      this.waiters.splice(this.waiters.indexOf(waiter), 1)
      waiter.cleanup(); waiter.resolve(slot)
    }
    // Parked prompts can be aborted by their existing signal while no stream is running.
    if (this.waiters.length && !this.poll) { this.poll = setInterval(() => this.dispatch(), 100); this.poll.unref() }
    if (!this.waiters.length && this.poll) { clearInterval(this.poll); this.poll = undefined }
  }
}

function hasImageInput(options: AdapterRequestOptions): boolean {
  return options.messages.some(message => message.role === 'tool'
    ? message.content.some(block => block.type === 'image')
    : Array.isArray(message.content) && message.content.some(block => block.type === 'image'))
}

const effortOrder: Record<string, number> = { low: 0, medium: 1, high: 2 }
function mergeReasoning(models: readonly LlmResolvedModelInfo[]): LlmResolvedModelInfo['reasoning'] {
  const known = models.filter(model => model.reasoning !== undefined)
  if (known.length === 0) return undefined
  const efforts = [...new Map(known.flatMap(model => model.reasoning!.efforts).map(entry => [entry.id.toString(), entry])).values()]
    .sort((a, b) => (effortOrder[a.id.toString()] ?? 99) - (effortOrder[b.id.toString()] ?? 99))
  const preferred = known.map(model => model.reasoning!.defaultEffort?.toString()).find(value => value !== undefined)
  const fallback = efforts.find(entry => entry.id.toString() === preferred) ?? efforts.find(entry => entry.id.toString() === 'medium')
  return { efforts, ...(fallback ? { defaultEffort: fallback.id } : {}) }
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = (): void => { cleanup(); reject(llmError('Запрос ACP отменён', AGY_TURN_ERROR.ABORTED)) }
    const cleanup = (): void => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
    if (signal.aborted) abort()
  })
}
