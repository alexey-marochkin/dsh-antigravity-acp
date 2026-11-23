/**
 * LlmAdapter режима прокси: маршрут provider `antigravity-proxy`.
 *
 * Регистрируется взаимоисключающе с режимом ACP (`antigravity-acp`): арбитр
 * режима (mode-arbiter) гарантирует, что в реестре одновременно только один
 * маршрут. Этот adapter не запускает никаких официальных процессов:
 * - учётные данные приходят из {@link ProxyCredentialSource} (импорт из CLI /
 *   loopback-вход / перевыпуск);
 * - запросы идут через буквальную agy-форму {@link ProxyTransport} напрямую в
 *   Cloud Code Assist;
 * - каталог моделей = аудиторский снимок core ∩ фактические данные
 *   `fetchAvailableModels` (TTL 30 с; при сбое сохраняется только уже
 *   наблюдённый каталог того же аккаунта).
 *
 * Семантика одного аккаунта: при 429 нет ротации аккаунтов, сразу отдаётся
 * `RATE_LIMIT`, и стратегию повтора решает хост; при 401/403 до выдачи блоков
 * выполняется один перевыпуск учётных данных и один повтор.
 */
import { getAgyNativeModel, getPublicModelDefinitions } from '@cortexkit/antigravity-auth-core'
import { createHash, randomUUID } from 'node:crypto'
import type { ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  ToolCallId,
  resolveRetryPolicy,
} from '@deepseek-ai/dsh-llm'
import type {
  FinishReason,
  LlmImageRequestPricing,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ReplayEnvelope,
  ResolvedRetryPolicy,
  StreamChunk,
  TokenUsage,
} from '@deepseek-ai/dsh-llm'
import type { AdapterPreparedCall, AdapterRequestOptions } from '../adapter/request-options.js'
import { PROXY_PROVIDER_ID, createProxyReplayState, proxyModelFamily } from './replay.js'
import type { ProxyReplayBlock } from './replay.js'
import {
  buildProxyGeneratePayload,
  completeProxyExecution,
  createProxySessionStore,
  normalizeReasoningEffort,
  parseProxyProviderEvent,
  reportsContextWindowExceeded,
  resolveProxyWireModel,
} from './payload.js'
import type { ProxyProviderEvent, ProxyProviderPart } from './payload.js'
import { proxyImageRequestTarget, requiredProxyImageOffload } from './image.js'
import type { ProxyAttachmentReader } from './image.js'
import { iterateProxySse, proxyStatusError, readProxyText } from './transport.js'
import type { ProxyTransport } from './transport.js'
import { ProxyTransportError } from './transport.js'
import { redactSensitiveText } from '../runtime/redact.js'
import { PROXY_RESPONSE_HEADER_TIMEOUT_MS, PROXY_IDLE_TIMEOUT_MS, PROXY_TOTAL_TIMEOUT_MS, PROXY_RESPONSE_BYTES, PROXY_STREAM_RESPONSE_BYTES, PROXY_FRAME_BYTES } from './transport.js'
import type { ProxyCredential } from './account-store.js'
import type { AntigravityHostConfig } from '../settings.js'
import { modelDisplayName, modelSettingFor, modelVisible, normalizeModelSettings, resolveModelTarget } from '../adapter/model-settings.js'
import type { ModelCapacity, ModelSetting } from '../adapter/model-settings.js'
import { llmError } from '../runtime/llm-error.js'
import { isLiveGeminiFamily, parseLiveProxyCatalog, PROXY_MODEL_EFFORTS } from './model-catalog.js'
import type { LiveProxyCatalog, LiveProxyModel } from './model-catalog.js'

export { PROXY_PROVIDER_ID }

const STREAM_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse'
const MODELS_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels'
const MODEL_CATALOG_TTL_MS = 30_000
const MAX_NETWORK_RETRIES = 3

export interface ProxyCredentialSource {
  /** Берёт рабочие учётные данные; `forceRefresh` означает «сначала перевыпустить, потом вернуть». Без состояния входа возвращает undefined. */
  credential(signal?: AbortSignal, options?: { forceRefresh?: boolean }): Promise<ProxyCredential | undefined>
}

/** Страница настроек читает каталог текущего маршрута прокси; ручное обновление обходит кэш каталога. */
export interface ProxyModelCatalog {
  models(force: boolean): Promise<readonly (LlmModelInfo & ModelCapacity)[]>
}

export interface ProxyAdapterOptions {
  credential: ProxyCredentialSource
  transport?: ProxyTransport
  responseHeaderTimeoutMs?: number
  /** Ленивая читающая сторона сервиса вложений хоста; без него ввод изображений даёт UNSUPPORTED_MODALITY, текстовая возможность не страдает. */
  attachments?: () => ProxyAttachmentReader | undefined
  readSettings?: () => Pick<AntigravityHostConfig, 'modelOverrides'>
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

interface CatalogSnapshot {
  readonly key: string
  readonly data: LiveProxyCatalog
}

interface ProxyGeneration {
  readonly settings: ReadonlyMap<string, ModelSetting>
  readonly attachments: ProxyAttachmentReader | undefined
  readonly catalog?: CatalogSnapshot
}

interface BlockState {
  readonly index: number
  readonly kind: 'text' | 'reasoning' | 'tool-call'
  readonly id: ReturnType<typeof ToolCallId>
  name?: string
  text: string
  signature?: string
  argumentsComplete?: boolean
}

export class AntigravityProxyAdapter extends LlmAdapter {
  private readonly sessions = createProxySessionStore()
  private readonly definitions = getPublicModelDefinitions()
  private catalogKey: string | undefined
  private catalogRevision = 0
  private catalogLastGood: CatalogSnapshot | undefined
  private catalogExpiresAt = 0
  private catalogFailureCode: string | undefined

  constructor(private readonly options: ProxyAdapterOptions & { transport: ProxyTransport }) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    if (provider !== PROXY_PROVIDER_ID) throw new LlmError('Неизвестный маршрут режима прокси', 'NO_ADAPTER')
    return { id: PROXY_PROVIDER_ID, name: 'Antigravity (режим прокси)' }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    return resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 2,
      retryableCodes: ['EMPTY_RESPONSE', 'TIMEOUT', 'TRANSPORT', 'UPSTREAM'],
      backoff: { initialDelayMs: 1000, maxDelayMs: 5000, jitterRatio: 0.1 },
    }, PROXY_PROVIDER_ID)
  }

  /** После смены учётных данных или режима сбрасывает кэш каталога, привязанный к аккаунту. */
  invalidateModelCatalog(): void {
    this.catalogRevision += 1
    this.catalogKey = undefined
    this.catalogLastGood = undefined
    this.catalogExpiresAt = 0
    this.catalogFailureCode = undefined
  }

  override async listModels(provider: string, signal?: AbortSignal): Promise<readonly LlmModelInfo[]> {
    this.providerInfo(provider)
    const generation = this.captureGeneration()
    let catalog: CatalogSnapshot
    let lookupKey: string | undefined
    try {
      catalog = await this.readLiveCatalog(signal, false, this.catalogRevision, key => { lookupKey = key })
    } catch (error) {
      if (error instanceof LlmError && (error.code === 'AUTH' || error.code === 'CANCELLED')) throw error
      if (this.catalogLastGood === undefined || this.catalogLastGood.key !== lookupKey) throw error
      this.options.log?.warn('antigravity-proxy: не удалось обновить каталог моделей, сохраняем уже наблюдённый каталог этого аккаунта', error)
      catalog = this.catalogLastGood
    }
    return this.pinnedTextModelInfos(generation, catalog).filter(model => modelVisible(generation.settings, model.id))
  }

  async discoverModels(force = false, signal?: AbortSignal): Promise<readonly (LlmModelInfo & ModelCapacity)[]> {
    const generation = this.captureGeneration()
    if (force) { this.catalogRevision += 1; this.catalogExpiresAt = 0; this.catalogFailureCode = undefined }
    const catalog = await this.readLiveCatalog(signal)
    return this.pinnedTextModelInfos(generation, catalog)
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    this.providerInfo(provider)
    return this.resolveModelInGeneration(provider, model, await this.captureModelGeneration(model, signal))
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<AdapterPreparedCall> {
    this.providerInfo(provider)
    const generation = await this.captureModelGeneration(model, signal)
    return {
      model: this.resolveModelInGeneration(provider, model, generation),
      stream: options => this.streamInGeneration(options, generation),
    }
  }

  override imageRequestTarget(provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    this.providerInfo(provider)
    return proxyImageRequestTarget(image)
  }

  private captureGeneration(): ProxyGeneration {
    const catalog = this.catalogLastGood
    return {
      settings: normalizeModelSettings(this.options.readSettings?.().modelOverrides), attachments: this.options.attachments?.(),
      ...(catalog !== undefined && catalog.key === this.catalogKey ? { catalog } : {}),
    }
  }

  private async captureModelGeneration(model: string, signal?: AbortSignal): Promise<ProxyGeneration> {
    const generation = this.captureGeneration()
    if (!isLiveGeminiFamily(model) || generation.catalog !== undefined) return generation
    return { ...generation, catalog: await this.readLiveCatalog(signal) }
  }

  private async readCredential(signal?: AbortSignal, forceRefresh = false): Promise<ProxyCredential | undefined> {
    if (signal?.aborted) throw llmError('Запрос режима прокси отменён', 'CANCELLED')
    let onAbort: (() => void) | undefined
    try {
      const operation = this.options.credential.credential(signal, forceRefresh ? { forceRefresh: true } : undefined)
      const credential = signal === undefined ? await operation : await Promise.race([operation, new Promise<never>((_, reject) => {
        onAbort = () => reject(llmError('Запрос режима прокси отменён', 'CANCELLED'))
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      })])
      if (signal?.aborted) throw llmError('Запрос режима прокси отменён', 'CANCELLED')
      return credential
    } catch (error) {
      if (signal?.aborted) throw llmError('Запрос режима прокси отменён', 'CANCELLED')
      throw toLlmError(error)
    } finally { if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort) }
  }

  private wireModel(model: string, effort: string | undefined, generation: ProxyGeneration): string {
    const normalized = normalizeReasoningEffort(effort)
    const observed = generation.catalog?.data.models.get(model)
    const wire = isLiveGeminiFamily(model) ? selectLiveGeminiWire(observed, modelSettingFor(generation.settings, model), effort) : resolveModelTarget({
      settings: generation.settings,
      model,
      ...(normalized === undefined ? {} : { effort: normalized }),
      route: tier => {
        if (generation.catalog === undefined) return resolveProxyWireModel(model, tier)
        if (observed === undefined) throw new LlmError('Каталог моделей текущего аккаунта не содержит эту модель', 'MODEL_UNSUPPORTED')
        if (tier !== undefined && observed.efforts.includes(tier)) return resolveProxyWireModel(model, tier)
        if (normalized !== undefined && modelReasoningEfforts(model) !== undefined) {
          throw new LlmError('Каталог моделей текущего аккаунта не содержит выбранный уровень рассуждений', 'UNSUPPORTED_REASONING_EFFORT')
        }
        return observed.defaultWire
      },
    })
    if (wire.length === 0 || wire.length > 256 || containsControl(wire)) throw llmError('Недопустимое сопоставление модели в режиме прокси', 'INVALID_MODEL')
    if (Object.values(this.definitions).some(definition => definition.modalities.output.includes('image') && resolveProxyWireModel(definition.id) === wire)) throw llmError('Текстовый маршрут режима прокси не принимает сопоставление с моделью генерации изображений', 'INVALID_MODEL')
    return wire
  }

  private resolveModelInGeneration(provider: string, model: string, generation: ProxyGeneration): LlmResolvedModelInfo {
    this.providerInfo(provider)
    if (typeof model !== 'string' || model.trim().length === 0 || model.length > 256) throw llmError('Недопустимый id модели в режиме прокси', 'INVALID_MODEL')
    if (isLiveGeminiFamily(model)) return this.resolveLiveGemini(model, generation)
    const definition = this.definitions[model]
    if (definition === undefined || definition.modalities.output.includes('image')) throw llmError('Эта модель отсутствует в аудиторском текстовом снимке режима прокси', 'INVALID_MODEL')
    const setting = modelSettingFor(generation.settings, model)
    const wireModel = this.wireModel(model, undefined, generation)
    const native = getAgyNativeModel(wireModel)
    const routedDefinition = setting.target === undefined ? definition : this.definitionForWireModel(wireModel)
    const reasoning = setting.target === undefined ? modelReasoningEfforts(model) : undefined
    if (reasoning !== undefined) {
      const observed = generation.catalog?.data.models.get(model)
      if (observed !== undefined) {
        reasoning.efforts = reasoning.efforts.filter(({ id }) => observed.efforts.some(effort => effort === id))
        const selected = observed.efforts.find(effort => resolveProxyWireModel(model, effort) === wireModel)
        if (selected !== undefined) reasoning.defaultEffort = ReasoningEffortId(selected)
      } else if (setting.effort !== undefined) reasoning.defaultEffort = ReasoningEffortId(setting.effort)
    }
    const candidates = this.possibleWires(model, wireModel, generation)
    const contextWindow = this.liveLimits(candidates, generation).contextWindow ?? native?.maxTokens ?? routedDefinition?.limit.context
    return {
      provider: PROXY_PROVIDER_ID,
      id: definition.id,
      name: modelDisplayName(generation.settings, model, cleanModelDisplayName(definition.name)),
      inputModalities: this.inputModalities(candidates, generation, routedDefinition?.modalities.input.includes('image') === true),
      ...(contextWindow === undefined ? {} : { context: { contextWindow } }),
      ...(routedDefinition === undefined ? {} : {
        defaultMaxTokens: native?.maxOutputTokens ?? routedDefinition.limit.output,
      }),
      ...(reasoning === undefined || reasoning.efforts.length === 0 ? {} : { reasoning }),
    }
  }

  private resolveLiveGemini(model: string, generation: ProxyGeneration): LlmResolvedModelInfo {
    const wire = this.wireModel(model, undefined, generation)
    const observed = generation.catalog!.data.models.get(model)!
    const family = observed.liveGemini!
    const target = modelSettingFor(generation.settings, model).target
    const selected = Array.from(family.variants).find(([, id]) => id === wire)?.[0]
    const candidates = this.possibleWires(model, wire, generation)
    const { contextWindow } = this.liveLimits(candidates, generation)
    return {
      provider: PROXY_PROVIDER_ID, id: model, name: modelDisplayName(generation.settings, model, family.name),
      inputModalities: this.inputModalities(candidates, generation),
      ...(contextWindow === undefined ? {} : { context: { contextWindow } }),
      ...(target === undefined && selected !== undefined ? { reasoning: {
        efforts: Array.from(family.variants.keys(), effort => ({ id: ReasoningEffortId(effort), name: effort === 'xhigh' ? 'Extra High' : effort[0]!.toUpperCase() + effort.slice(1) })),
        defaultEffort: ReasoningEffortId(selected),
      } } : {}),
    }
  }

  private possibleWires(model: string, wire: string, generation: ProxyGeneration): readonly string[] {
    const row = generation.catalog?.data.models.get(model)
    if (modelSettingFor(generation.settings, model).target !== undefined || row === undefined) return [wire]
    const alternates = row.liveGemini === undefined ? row.efforts.map(effort => resolveProxyWireModel(model, effort)) : [...row.liveGemini.variants.values()]
    return [...new Set([wire, ...alternates])]
  }

  private liveLimits(wires: readonly string[], generation: ProxyGeneration): { contextWindow?: number; maxOutputTokens?: number } {
    const bounded = (key: 'contextWindow' | 'maxOutputTokens') => {
      const values = wires.map(wire => generation.catalog?.data.wire.get(wire)?.[key])
      const known = values.filter(value => value !== undefined)
      return known.length === wires.length && known.length > 0 ? Math.min(...known) : undefined
    }
    return { contextWindow: bounded('contextWindow'), maxOutputTokens: bounded('maxOutputTokens') }
  }

  private acceptsImage(wire: string, generation: ProxyGeneration, fallback = false): boolean {
    return generation.catalog?.data.wire.get(wire)?.supportsImages
      ?? this.definitionForWireModel(wire)?.modalities.input.includes('image') ?? fallback
  }

  private inputModalities(wires: readonly string[], generation: ProxyGeneration, fallback = false): readonly ('text' | 'image')[] {
    // Core projects images before the adapter sees the selected effort. Preserve
    // them at route level if any tier supports them, then validate the exact wire.
    return generation.attachments !== undefined && wires.some(wire => this.acceptsImage(wire, generation, fallback)) ? ['text', 'image'] : ['text']
  }

  private definitionForWireModel(wireModel: string): ReturnType<typeof getPublicModelDefinitions>[string] | undefined {
    return Object.values(this.definitions).find(definition => !definition.modalities.output.includes('image')
      && [undefined, ...PROXY_MODEL_EFFORTS].some(effort => resolveProxyWireModel(definition.id, effort) === wireModel))
  }

  override async *stream(options: AdapterRequestOptions): AsyncIterable<StreamChunk> {
    this.providerInfo(options.provider)
    const generation = this.captureGeneration()
    if (!options.signal?.aborted && isLiveGeminiFamily(options.model) && generation.catalog === undefined) {
      const catalog = await this.readLiveCatalog(options.signal)
      yield* this.streamInGeneration(options, { ...generation, catalog })
      return
    }
    yield* this.streamInGeneration(options, generation)
  }

  private async *streamInGeneration(options: AdapterRequestOptions, generation: ProxyGeneration): AsyncIterable<StreamChunk> {
    if (options.provider !== PROXY_PROVIDER_ID) throw new LlmError('Adapter режима прокси получил неизвестный маршрут', 'NO_ADAPTER')
    const signal = options.signal
    const requested = this.definitions[options.model]
    if (!isLiveGeminiFamily(options.model) && (requested === undefined || requested.modalities.output.includes('image'))) {
      throw llmError('Эта модель отсутствует в аудиторском текстовом снимке режима прокси', 'INVALID_MODEL')
    }
    if (signal?.aborted) { yield finishChunk('aborted', 'CANCELLED'); return }
    const wireModel = this.wireModel(options.model, options.reasoningEffort, generation)
    const routedDefinition = modelSettingFor(generation.settings, options.model).target === undefined ? requested : this.definitionForWireModel(wireModel)
    const acceptsImage = this.acceptsImage(wireModel, generation, routedDefinition?.modalities.input.includes('image') === true)
    if (!acceptsImage && options.messages.some(message => message.content.some(block => block.type === 'image' && !block.offloaded))) {
      throw llmError('Выбранная модель прокси или уровень не поддерживают ввод изображений; переключитесь на уровень с поддержкой изображений или уберите изображения', 'UNSUPPORTED_MODALITY')
    }
    const attachments = acceptsImage ? generation.attachments : undefined
    const hasEmitted = { value: false }
    let refreshed = false
    let refreshNext = false
    let networkRetries = 0
    for (;;) {
      const credential = await this.readCredential(signal, refreshNext)
      refreshNext = false
      if (credential === undefined) throw new LlmError('Режим прокси требует входа: подключите аккаунт прокси на странице настроек', 'AUTH')
      if (generation.catalog !== undefined && credentialCatalogKey(credential) !== generation.catalog.key) {
        throw llmError('Аккаунт режима прокси сменился; выберите модель заново', 'CANCELLED')
      }
      let payload: Awaited<ReturnType<typeof buildProxyGeneratePayload>>
      try {
        payload = await buildProxyGeneratePayload(options, credential, this.sessions, Date.now(), attachments, signal, wireModel)
      } catch (error) {
        if (signal?.aborted) throw llmError('Запрос режима прокси отменён', 'CANCELLED')
        // Сбои допуска и проверки изображений в image.ts / payload.ts уже всегда
        // LlmError, здесь передаём как есть; не-LlmError — прочие исключения
        // сборки запроса, их нельзя выдавать за проблему вложений.
        if (error instanceof LlmError) throw error
        throw llmError(
          `Не удалось построить запрос режима прокси: ${redactSensitiveText(error instanceof Error ? error.message : String(error))}`,
          'AGY_PAYLOAD_BUILD',
          { cause: error },
        )
      }
      // Inline-изображения превысили бюджет: согласуем offload по принципу «сначала самое старое»; после выгрузки хостом раунд повторяется.
      const offload = requiredProxyImageOffload(options.messages, payload.sentImageBytes)
      if (offload > 0) {
        throw new LlmError(
          `Изображения режима прокси превысили inline-бюджет; выгрузите ${String(offload)} самых старых сохраняемых изображений и повторите`,
          IMAGE_OFFLOAD_REQUIRED_CODE,
          { offloadImages: offload } as Record<string, unknown>,
        )
      }
      const serialized = JSON.stringify({
        ...(payload.project === undefined ? {} : { project: payload.project }),
        requestId: payload.requestId,
        request: payload.request,
        model: payload.model,
        userAgent: payload.userAgent,
        requestType: payload.requestType,
      })
      if (new TextEncoder().encode(serialized).byteLength > 16 * 1024 * 1024) {
        throw llmError('Запрос режима прокси превысил лимит байтов транспорта', 'REQUEST_LIMIT')
      }
      let response: Response
      try {
        response = await this.options.transport.request({
          url: STREAM_ENDPOINT,
          accessToken: credential.accessToken,
          body: serialized,
          ...(signal === undefined ? {} : { signal }),
          ...(this.options.responseHeaderTimeoutMs === undefined ? {} : { responseHeaderTimeoutMs: this.options.responseHeaderTimeoutMs }),
        })
      } catch (error) {
        if (networkRetries < MAX_NETWORK_RETRIES && !hasEmitted.value && !signal?.aborted && isRetryableNetworkError(error)) {
          networkRetries += 1
          await waitBackoff(networkRetries, signal)
          continue
        }
        throw toLlmError(error)
      }
      const statusError = proxyStatusError(response.status)
      if (statusError !== undefined) {
        if (statusError.code === 'authentication' || statusError.code === 'forbidden') {
          // Сначала распознаём «аккаунт отключён вышестоящим API»: ни перевыпуск
          // состояния входа, ни повтор не помогут, поэтому нужно ловить и первый,
          // и второй 403 после обновления (magpie фиксирует, что эта форма
          // приходит и error-событием внутри потока).
          const suspended = await suspendedAccountError(response, signal)
          if (suspended !== undefined) throw suspended
          if (!refreshed && !hasEmitted.value && !signal?.aborted) {
            await cancelResponse(response)
            refreshed = true
            refreshNext = true
            continue
          }
        }
        if (statusError.code === 'rate-limited' && !hasEmitted.value) {
          // Признак исчерпания квоты — только слова вышестоящего API о квоте/ёмкости; прочие 429 — само ограничение частоты.
          const body = await readProxyText(response, { signal }).catch(() => '')
          await cancelResponse(response)
          const lowered = body.toLowerCase()
          const exhausted = lowered.includes('resource has been exhausted') || lowered.includes('exhausted your capacity')
          const detail = redactSensitiveText(body.trim().slice(0, 200))
          throw new LlmError(
            !exhausted
              ? `Запрос режима прокси отклонён вышестоящим API (429)${detail.length > 0 ? `: ${detail}` : ''}; повторите позже или переключитесь обратно на режим ACP`
              : 'Аккаунт режима прокси ограничен вышестоящим API (429 Resource has been exhausted, квота или ёмкость исчерпаны); повторите позже или переключитесь обратно на режим ACP',
            'RATE_LIMIT',
            { status: response.status },
          )
        }
        if ((response.status === 502 || response.status === 503 || response.status === 504) && networkRetries < MAX_NETWORK_RETRIES && !hasEmitted.value && !signal?.aborted) {
          await cancelResponse(response)
          networkRetries += 1
          await waitBackoff(networkRetries, signal)
          continue
        }
        if (response.status === 400 && await responseReportsContextWindowExceeded(response, signal)) {
          throw new LlmError('Контекст превысил ёмкость модели режима прокси', CONTEXT_WINDOW_EXCEEDED_CODE, { status: response.status })
        }
        await cancelResponse(response)
        throw toLlmError(statusError)
      }
      try {
        const completed = yield* this.streamResponse(response, options, hasEmitted, wireModel)
        if (completed) completeProxyExecution(this.sessions, options)
        return
      } catch (error) {
        const transportError = error instanceof Error && error.name === 'ProxyTransportError' ? error as ProxyTransportError : undefined
        if ((transportError?.code === 'authentication' || transportError?.code === 'forbidden') && !refreshed && !hasEmitted.value && !signal?.aborted) {
          refreshed = true
          refreshNext = true
          continue
        }
        if (networkRetries < MAX_NETWORK_RETRIES && !hasEmitted.value && !signal?.aborted && isRetryableNetworkError(error)) {
          networkRetries += 1
          await waitBackoff(networkRetries, signal)
          continue
        }
        throw toLlmError(error)
      }
    }
  }

  private async *streamResponse(response: Response, options: AdapterRequestOptions, hasEmitted: { value: boolean }, wireModel: string): AsyncGenerator<StreamChunk, boolean> {
    const states: BlockState[] = []
    let current: BlockState | undefined
    let usage: TokenUsage | undefined
    let finish: string | undefined
    let sawDone = false
    let eventError: ProxyProviderEvent['error']
    for await (const sse of iterateProxySse(response, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      idleTimeoutMs: PROXY_IDLE_TIMEOUT_MS,
      totalTimeoutMs: PROXY_TOTAL_TIMEOUT_MS,
      maxBytes: PROXY_STREAM_RESPONSE_BYTES,
      maxFrameBytes: PROXY_FRAME_BYTES,
    })) {
      if (sse.data.trim() === '[DONE]') { sawDone = true; break }
      let event: ProxyProviderEvent
      try {
        event = parseProxyProviderEvent(sse.data)
      } catch (error) {
        if (hasEmitted.value) throw new LlmError('Поток ответа режима прокси оборвался посередине', 'TRANSPORT', { cause: error })
        throw error
      }
      if (event.error !== undefined) {
        eventError = event.error
        if (event.error.status === 401 || isAuthenticationCode(event.error.code)) {
          throw new ProxyTransportError('authentication', 'Учётные данные режима прокси отклонены вышестоящим API', { status: event.error.status ?? 401 })
        }
        if (event.error.status === 403 || event.error.code?.toUpperCase() === 'PERMISSION_DENIED') throw new ProxyTransportError('forbidden', 'Аккаунт режима прокси отклонён вышестоящим API', { status: 403 })
        break
      }
      if (event.usage !== undefined) usage = event.usage
      if (event.finish !== undefined) finish = event.finish
      for (const part of event.parts) {
        if (part.signatureOnly === true && current !== undefined) { current.signature = part.signature; continue }
        if (current === undefined || !sameBlock(current, part)) {
          if (current !== undefined) yield endBlock(current)
          current = beginBlock(states, part)
          yield { type: 'block-start', index: current.index, blockType: current.kind }
        }
        if (part.kind === 'tool-call') {
          if (part.name !== undefined) current.name = assembleFunctionName(current.name, part.name)
          current.text += part.arguments ?? ''
          current.argumentsComplete = part.argumentsComplete
          hasEmitted.value ||= (part.arguments?.length ?? 0) > 0 || part.name !== undefined
          yield {
            type: 'tool-call-delta',
            index: current.index,
            id: current.id,
            ...(part.name === undefined ? {} : { name: part.name }),
            argumentsDelta: part.arguments ?? '',
          }
        } else {
          current.text += part.text ?? ''
          hasEmitted.value ||= (part.text?.length ?? 0) > 0
          if ((part.text?.length ?? 0) > 0) yield { type: part.kind === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: current.index, text: part.text ?? '' }
        }
        if (part.signature !== undefined) current.signature = part.signature
      }
    }
    if (current !== undefined) {
      try {
        yield endBlock(current)
      } catch (error) {
        // Если вышестоящий API уже прислал error-событие (429 / SAFETY / превышение
        // контекста) или раунд отменён, обрезанные параметры вызова инструмента не
        // должны подменять настоящую причину на PROTOCOL_DRIFT.
        if (eventError === undefined && !options.signal?.aborted) throw error
      }
    }
    if (usage !== undefined) yield { type: 'usage', usage }
    if (eventError !== undefined) {
      // Отключение тоже приходит error-событием внутри потока (magpie фиксировал эту форму): сначала распознаём его, потом остальное.
      const suspended = suspendedErrorFor(eventError.message ?? '', eventError.status)
      if (suspended !== undefined) throw suspended
      yield finishChunk(
        'error',
        eventError.contextWindowExceeded === true ? CONTEXT_WINDOW_EXCEEDED_CODE : safeProviderErrorCode(eventError.code, eventError.status),
        eventError.status,
      )
      return false
    }
    if (options.signal?.aborted) { yield finishChunk('aborted', 'CANCELLED'); return false }
    if (mapFinishReason(finish) === 'error') { yield finishChunk('error', finish ?? 'UPSTREAM'); return false }
    if (states.length === 0) { yield finishChunk('error', 'EMPTY_RESPONSE'); return false }
    if (finish === undefined && !sawDone) throw new LlmError('Поток ответа режима прокси завершился до маркера завершения', 'TRANSPORT')
    const replayBlocks: ProxyReplayBlock[] = states.map((state) => ({ kind: state.kind, ...(state.signature === undefined ? {} : { signature: state.signature }) }))
    const reason = mapFinishReason(finish)
    yield finishChunk(reason === 'stop' && states.some(state => state.kind === 'tool-call') ? 'tool-calls' : reason, finish ?? 'STOP', undefined,
      createProxyReplayState(options.model, proxyModelFamily(wireModel), finish, replayBlocks, wireModel))
    return reason !== 'error'
  }

  private pinnedTextModelInfos(generation: ProxyGeneration, catalog: CatalogSnapshot): readonly (LlmModelInfo & ModelCapacity)[] {
    const bound = { ...generation, catalog }
    return Array.from(catalog.data.models.keys(), id => {
      const resolved = this.resolveModelInGeneration(PROXY_PROVIDER_ID, id, bound)
      const wire = this.wireModel(id, undefined, bound)
      const { maxOutputTokens } = this.liveLimits(this.possibleWires(id, wire, bound), bound)
      return { provider: resolved.provider, id: resolved.id, name: resolved.name, inputModalities: resolved.inputModalities,
        contextWindow: resolved.context?.contextWindow, maxOutputTokens }
    })
  }

  private async readLiveCatalog(signal?: AbortSignal, force = false, revision = this.catalogRevision, onCredentialKey?: (key: string) => void): Promise<CatalogSnapshot> {
    const credential = await this.readCredential(signal, force)
    this.assertCatalogCurrent(revision, signal)
    if (credential === undefined) throw new LlmError('Чтобы прочитать каталог моделей, режим прокси требует входа', 'AUTH')
    const key = credentialCatalogKey(credential)
    onCredentialKey?.(key)
    if (!force && this.catalogKey === key && Date.now() < this.catalogExpiresAt) {
      if (this.catalogFailureCode !== undefined) throw llmError('Каталог моделей режима прокси всё ещё недоступен', this.catalogFailureCode)
      if (this.catalogLastGood?.key === key) return this.catalogLastGood
    }
    const body = credential.projectId ? { project: credential.projectId } : {}
    let response: Response
    try {
      response = await this.options.transport.request({
        url: MODELS_ENDPOINT,
        accessToken: credential.accessToken,
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
      })
      if (revision !== this.catalogRevision || signal?.aborted) { await cancelResponse(response); this.assertCatalogCurrent(revision, signal) }
    } catch (error) {
      const failure = toLlmError(error)
      this.rememberCatalogFailure(key, failure, revision)
      throw failure
    }
    if (response.status === 403 && credential.projectId) {
      try {
        const retry = await this.options.transport.request({
          url: MODELS_ENDPOINT,
          accessToken: credential.accessToken,
          body: JSON.stringify({}),
          ...(signal === undefined ? {} : { signal }),
        })
        if (revision !== this.catalogRevision || signal?.aborted) { await cancelResponse(retry); await cancelResponse(response); this.assertCatalogCurrent(revision, signal) }
        if (retry.ok) { await cancelResponse(response); response = retry } else await cancelResponse(retry)
      } catch (error) {
        this.assertCatalogCurrent(revision, signal)
        if (error instanceof LlmError && error.code === 'CANCELLED') throw error
        // Исходный 403 сохраняется как авторитетная причина сбоя.
      }
    }
    const statusError = proxyStatusError(response.status)
    if (statusError !== undefined) {
      await cancelResponse(response)
      if (statusError.code === 'authentication' && !force && !signal?.aborted) {
        this.catalogExpiresAt = 0
        return this.readLiveCatalog(signal, true, revision, onCredentialKey)
      }
      const failure = toLlmError(statusError)
      this.rememberCatalogFailure(key, failure, revision)
      throw failure
    }
    let value: unknown
    try {
      value = JSON.parse(await readProxyText(response, {
        ...(signal === undefined ? {} : { signal }),
        idleTimeoutMs: PROXY_IDLE_TIMEOUT_MS,
        totalTimeoutMs: PROXY_TOTAL_TIMEOUT_MS,
        maxBytes: PROXY_RESPONSE_BYTES,
      })) as unknown
    } catch (error) {
      const failure = error instanceof ProxyTransportError && error.code === 'response-too-large'
        ? llmError(`Не удалось прочитать каталог моделей режима прокси: ${error.message}`, 'REQUEST_LIMIT', { cause: error })
        : toLlmError(error)
      this.rememberCatalogFailure(key, failure, revision)
      throw failure
    }
    let data: LiveProxyCatalog
    try {
      data = parseLiveProxyCatalog(value, this.definitions)
    } catch (error) {
      const failure = error instanceof LlmError ? error : llmError('Каталог моделей режима прокси имеет неожиданную структуру', 'PROTOCOL_DRIFT')
      this.rememberCatalogFailure(key, failure, revision)
      throw failure
    }
    this.assertCatalogCurrent(revision, signal)
    this.catalogKey = key
    const catalog = this.catalogLastGood = { key, data }
    this.catalogFailureCode = undefined
    this.catalogExpiresAt = Date.now() + MODEL_CATALOG_TTL_MS
    return catalog
  }

  private assertCatalogCurrent(revision: number, signal?: AbortSignal): void {
    if (revision !== this.catalogRevision || signal?.aborted) throw llmError('Запрос каталога моделей режима прокси устарел или отменён', 'CANCELLED')
  }

  private rememberCatalogFailure(key: string, failure: LlmError, revision: number): void {
    this.assertCatalogCurrent(revision)
    if (failure.code === 'AUTH' || failure.code === 'CANCELLED') return
    this.catalogKey = key
    this.catalogFailureCode = failure.code
    this.catalogExpiresAt = Date.now() + MODEL_CATALOG_TTL_MS
  }
}

// ---------------------------------------------------------------- internals

export function cleanModelDisplayName(name: string): string {
  return name.replace(/\s*\([^)]*\)\s*$/u, '').trim()
}

function modelReasoningEfforts(modelId: string): { efforts: readonly { id: ReturnType<typeof ReasoningEffortId>; name: string }[]; defaultEffort: ReturnType<typeof ReasoningEffortId> } | undefined {
  const lower = modelId.toLowerCase()
  if (lower.includes('gemini-4-argon') || (lower.includes('flash') && !lower.includes('image'))) {
    return {
      efforts: [
        { id: ReasoningEffortId('low'), name: 'Low' },
        { id: ReasoningEffortId('medium'), name: 'Medium' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
      defaultEffort: ReasoningEffortId(/-(low|medium|high)$/u.exec(lower)?.[1] ?? 'medium'),
    }
  }
  if (lower.includes('claude-sonnet-5-5') || lower.includes('claude-opus-5-5')) {
    return {
      efforts: [
        { id: ReasoningEffortId('low'), name: 'Low' },
        { id: ReasoningEffortId('medium'), name: 'Medium' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
      defaultEffort: ReasoningEffortId(/-(low|medium|high)$/u.exec(lower)?.[1] ?? 'low'),
    }
  }
  return undefined
}

function credentialCatalogKey(credential: ProxyCredential): string {
  return createHash('sha256').update(JSON.stringify([credential.email ?? credential.refreshToken ?? credential.accessToken, credential.projectId])).digest('hex')
}

function selectLiveGeminiWire(observed: LiveProxyModel | undefined, setting: ModelSetting, effort: string | undefined): string {
  if (observed?.liveGemini === undefined) throw new LlmError('Каталог моделей текущего аккаунта не содержит эту модель', 'MODEL_UNSUPPORTED')
  if (setting.target !== undefined) return setting.target
  const { variants } = observed.liveGemini
  if (effort === undefined) return (setting.effort === undefined ? undefined : variants.get(setting.effort)) ?? observed.defaultWire
  const requested = effort.toLowerCase() === 'xhigh' ? 'xhigh' : normalizeReasoningEffort(effort)
  const wire = requested === undefined ? undefined : variants.get(requested)
  if (wire === undefined) throw new LlmError('Каталог моделей текущего аккаунта не содержит выбранный уровень рассуждений', 'UNSUPPORTED_REASONING_EFFORT')
  return wire
}

function containsControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function beginBlock(states: BlockState[], part: ProxyProviderPart): BlockState {
  const index = states.length
  const block: BlockState = part.kind === 'tool-call'
    ? {
        index,
        kind: 'tool-call',
        id: ToolCallId(part.id ?? `proxy-call-${randomUUID()}`),
        ...(part.name === undefined ? {} : { name: part.name }),
        text: '',
        ...(part.signature === undefined ? {} : { signature: part.signature }),
      }
    : {
        index,
        kind: part.kind,
        id: ToolCallId(`proxy-block-${String(index)}`),
        text: '',
        ...(part.signature === undefined ? {} : { signature: part.signature }),
      }
  states.push(block)
  return block
}

function sameBlock(state: BlockState, part: ProxyProviderPart): boolean {
  if (state.kind !== part.kind) return false
  if (part.kind !== 'tool-call') return true
  if (part.id !== undefined) return part.id === String(state.id)
  // Параллельные вызовы Gemini могут не указывать id; каждый полный объект параметров соответствует отдельному вызову.
  return state.argumentsComplete !== true
}

function assembleFunctionName(current: string | undefined, fragment: string): string {
  if (fragment.length === 0 || fragment.length > 256 || containsControl(fragment)) throw llmError('Недопустимое имя вызова инструмента в режиме прокси', 'PROTOCOL_DRIFT')
  if (current === undefined || current.length === 0) return fragment
  if (fragment === current) return current
  if (fragment.startsWith(current)) return fragment
  const combined = `${current}${fragment}`
  if (combined.length > 256) throw llmError('Имя вызова инструмента в режиме прокси превысило лимит', 'PROTOCOL_DRIFT')
  return combined
}

function endBlock(state: BlockState): StreamChunk {
  if (state.kind === 'text') return { type: 'block-end', index: state.index, block: { type: 'text', text: state.text } }
  if (state.kind === 'reasoning') return { type: 'block-end', index: state.index, block: { type: 'reasoning', text: state.text } }
  try {
    const parsed: unknown = JSON.parse(state.text || '{}')
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')
  } catch {
    throw llmError('Параметры вызова инструмента в режиме прокси — не полный JSON', 'PROTOCOL_DRIFT')
  }
  if (state.name === undefined || !/^[A-Za-z_][A-Za-z0-9_.:-]{0,255}$/u.test(state.name)) {
    throw llmError('Имя вызова инструмента в режиме прокси отсутствует или недопустимо', 'PROTOCOL_DRIFT')
  }
  return { type: 'block-end', index: state.index, block: { type: 'tool-call', id: state.id, name: state.name, arguments: state.text || '{}' } }
}

function finishChunk(kind: FinishReason['kind'], code: string, status?: number, replayState?: ReplayEnvelope): StreamChunk {
  const reason: FinishReason = kind === 'aborted'
    ? { kind: 'aborted', failure: { code, message: 'Запрос режима прокси отменён' } }
    : kind === 'error'
      ? { kind: 'error', failure: { code, message: 'Запрос к вышестоящему API в режиме прокси не удался', ...(status === undefined ? {} : { status }) } }
      : kind === 'max-tokens'
        ? { kind: 'max-tokens' }
        : kind === 'tool-calls'
          ? { kind: 'tool-calls' }
          : { kind: 'stop' }
  return { type: 'finish', reason, ...(replayState === undefined ? {} : { replayState }) }
}

function mapFinishReason(value: string | undefined): FinishReason['kind'] {
  const normalized = value?.toUpperCase()
  if (normalized === 'MAX_TOKENS' || normalized === 'LENGTH') return 'max-tokens'
  if (normalized === 'SAFETY' || normalized === 'BLOCKLIST' || normalized === 'ERROR') return 'error'
  if (normalized === 'TOOL_CALLS' || normalized === 'FUNCTION_CALL') return 'tool-calls'
  if (normalized !== undefined && normalized !== 'STOP') return 'error'
  return 'stop'
}

function safeProviderErrorCode(code: string | undefined, status?: number): string {
  if (status === 401) return 'AUTH'
  if (status === 403) return 'FORBIDDEN'
  if (status === 429) return 'RATE_LIMIT'
  const normalized = code?.toUpperCase()
  if (normalized === undefined) return 'UPSTREAM'
  if (normalized.includes('RATE') || normalized === 'RESOURCE_EXHAUSTED') return 'RATE_LIMIT'
  if (normalized.includes('QUOTA')) return 'RATE_LIMIT'
  if (normalized === 'UNAUTHENTICATED' || normalized === 'INVALID_GRANT') return 'AUTH'
  if (normalized === 'PERMISSION_DENIED' || normalized === 'FORBIDDEN') return 'FORBIDDEN'
  if (normalized.includes('INVALID') || normalized.includes('BAD_REQUEST')) return 'PROTOCOL_DRIFT'
  return 'UPSTREAM'
}

function isAuthenticationCode(code: string | undefined): boolean {
  const normalized = code?.toUpperCase()
  return normalized === 'UNAUTHENTICATED' || normalized === 'AUTHENTICATION' || normalized === 'INVALID_GRANT' || normalized === 'UNAUTHENTICATED_REQUEST'
}

function isRetryableNetworkError(error: unknown): boolean {
  if (error instanceof LlmError) return ['TRANSPORT', 'TIMEOUT', 'UPSTREAM'].includes(error.code)
  const name = error instanceof Error ? error.name : ''
  return name === 'ProxyTransportError' && ['offline', 'timeout', 'upstream'].includes((error as ProxyTransportError).code)
}

async function waitBackoff(attempt: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw llmError('Запрос режима прокси отменён', 'CANCELLED')
  const ms = Math.min(1000 * 2 ** (attempt - 1), 4000)
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => { clearTimeout(timer); reject(llmError('Запрос режима прокси отменён', 'CANCELLED')) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function cancelResponse(response: Response): Promise<void> {
  try { await response.body?.cancel() } catch { /* best effort */ }
}

async function responseReportsContextWindowExceeded(response: Response, signal?: AbortSignal): Promise<boolean> {
  try {
    for await (const event of iterateProxySse(response, {
      ...(signal === undefined ? {} : { signal }),
      maxBytes: 64 * 1024,
      idleTimeoutMs: 20_000,
      totalTimeoutMs: 30_000,
    })) {
      const text = event.data.trim().replace(/^\)\]\}'(?:\r?\n)?/u, '')
      let value: unknown
      try { value = JSON.parse(text) as unknown } catch { if (/context window|token limit|prompt is too long/iu.test(text)) return true; continue }
      if (isRecord(value) && reportsContextWindowExceeded(value)) return true
    }
    return false
  } catch (error) {
    if (signal?.aborted || error instanceof ProxyTransportError && error.code === 'cancelled') throw llmError('Запрос режима прокси отменён', 'CANCELLED')
    return false
  }
}

/** Роли сообщений, попадающие в systemInstruction: payload объединяет их с options.system в одну инструкцию. */
/** Ответ вышестоящего API на «аккаунт отключён» (формулировка Google, зафиксированная magpie):
 * 403 `This service has been disabled in this account for violation of Terms of
 * Service. Please submit an appeal …`. Экспортируется для юнит-тестов.
 */
export function isAccountSuspended(body: string): boolean {
  const text = body.toLowerCase()
  return text.includes('violation of terms of service') || text.includes('has been disabled in this account')
}

/** При совпадении «сервис отключён за нарушение условий» выдаёт отдельную ошибку; иначе undefined. */
function suspendedErrorFor(body: string, status?: number): LlmError | undefined {
  if (!isAccountSuspended(body)) return undefined
  return llmError(
    'Аккаунт режима прокси отключён вышестоящим API: Antigravity сообщает, что аккаунт нарушил условия обслуживания (violation of Terms of Service).' +
      'Ни перевыпуск состояния входа, ни повтор не помогут: подайте апелляцию на стороне аккаунта Google и подключитесь снова; пока можно вернуться к режиму ACP',
    'AGY_ACCOUNT_SUSPENDED',
    { status },
  )
}

/** Один раз читает ограниченный ответ, чтобы понять, «аккаунт отключён» ли это. */
async function suspendedAccountError(response: Response, signal?: AbortSignal): Promise<LlmError | undefined> {
  const body = await readProxyText(response, { signal }).catch(() => '')
  return suspendedErrorFor(body, response.status)
}

function toLlmError(error: unknown): LlmError {
  if (error instanceof LlmError) return error
  const transport = error instanceof Error && error.name === 'ProxyTransportError' ? error as ProxyTransportError : undefined
  if (transport !== undefined) {
    const code = transport.code === 'cancelled' ? 'CANCELLED'
      : transport.code === 'timeout' ? 'TIMEOUT'
        : transport.code === 'authentication' ? 'AUTH'
          : transport.code === 'forbidden' ? 'FORBIDDEN'
            : transport.code === 'rate-limited' ? 'RATE_LIMIT'
              : transport.code === 'upstream' ? 'UPSTREAM'
                : transport.code === 'request-too-large' || transport.code === 'response-too-large' || transport.code === 'frame-too-large' ? 'REQUEST_LIMIT'
                  : transport.code === 'proxy-unsupported' ? 'AGY_INVALID_PROXY'
                    : transport.code === 'protocol-drift' || transport.code === 'invalid-response' ? 'PROTOCOL_DRIFT'
                      : 'TRANSPORT'
    return llmError(transport.message, code, ...(transport.status === undefined ? [] : [{ status: transport.status }]))
  }
  return new LlmError(error instanceof Error ? error.message : String(error), 'TRANSPORT', { cause: error })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export { PROXY_RESPONSE_HEADER_TIMEOUT_MS }
export { normalizeReasoningEffort }
