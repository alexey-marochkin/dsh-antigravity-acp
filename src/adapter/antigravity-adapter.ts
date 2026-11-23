/**
 * Реализация LlmAdapter для Antigravity ACP.
 *
 * Устройство: официальный ACP server (основная модель Gemini) работает по stdio, инструменты
 * остаются на стороне DSH и выставляются agent через частный мост loopback MCP внутри процесса
 * плагина (см. ../bridge/mcp-bridge.ts).
 *
 * Историей владеет DSH: сессия переиспользуется, только если совпадают префикс ввода, фактически
 * доставленный вывод прошлого хода и маршрут; при расхождении сессия строится заново. Результаты
 * инструментов возвращаются через MCP внутри того же prompt ACP.
 * Необязательное отображение на диске хранит только идентификаторы, счётчики и отпечатки, без
 * тела сообщений.
 */
import { LlmAdapter, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { llmError } from '../runtime/llm-error.js'
import type {
  ContentBlock,
  LlmModelInfo,
  LlmModelReasoningInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  RequestMessage,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { AdapterPreparedCall, AdapterRequestOptions, AdapterRequestOwner } from './request-options.js'
import type { AnyRequest, McpServer as AcpMcpServer, SessionConfigOption, SessionNotification, Usage } from '@agentclientprotocol/sdk'
import type { AgentLink, AgentLinkHandlers } from '../protocol/agent-link.js'
import { BRIDGE_MCP_SERVER_NAME, McpToolBridge } from '../bridge/mcp-bridge.js'
import type { BridgeToolResult } from '../bridge/mcp-bridge.js'
import {
  AGY_REASONING_EFFORTS,
  AGY_REASONING_EFFORT_NAMES,
  DEFAULT_AGY_REASONING_EFFORT,
  foldAgyModelFamilies,
  modelFamilyId,
  routeTieredModelId,
  tierForModelId,
} from '../runtime/agy-cli.js'
import type { AgyModelTier, AgyReasoningEffort } from '../runtime/agy-cli.js'
import { findModelSelector, toModelCatalog } from './model-catalog.js'
import type { ModelSelector } from './model-catalog.js'
import { applyModelSettings, modelDisplayName, modelSettingFor, normalizeModelSettings, resolveModelTarget } from './model-settings.js'
import type { ModelSetting } from './model-settings.js'
import { buildPromptDeltaWithImages, buildPromptWithImages, buildToolResultContent } from './image-content.js'
import type { ImageReader } from './image-content.js'
import { AGY_TURN_ERROR, PromptTurn } from './prompt-turn.js'
import type { AcpLifecycle } from '../runtime/lifecycle.js'
import { ContinuationState } from './continuation-state.js'
import { incrementalMessages, outputHash, outputMatches, prefixHash, prefixMatches, reusableSessionKey, routeFingerprint } from './session-reuse.js'
import { SessionMapStore } from '../runtime/session-map.js'
import type { SessionMapEntry } from '../runtime/session-map.js'
import type { ModelOverride } from '../settings.js'

/** Идентификатор провайдера на стороне DSH; совпадает с id в cordis.patch.yml и с документацией. */
export const AGY_PROVIDER_ID = 'antigravity-acp'

/**
 * Заглушка маршрута, которая может остаться в старых сессиях (`server-default`).
 *
 * Теперь эта запись каталога **больше не объявляется**: пока официальный каталог не наблюдался,
 * каталог может быть пустым (см. docs/reference.md), а реальные записи появляются только после
 * наблюдения сессии ACP или списка CLI. Константа сохранена лишь для распознавания этого id в
 * исторических сессиях и старых конфигурациях: при совпадении без явного сопоставления
 * session/set_config_option не вызывается и используется модель официальной сессии по умолчанию.
 */
export const AGY_PLACEHOLDER_MODEL_ID = 'server-default'

/**
 * @deprecated Код ошибки сохранён для совместимости старых экспортов; temperature / stop теперь
 * только вызывают предупреждение и игнорируются, этот код больше не выбрасывается.
 */
export const AGY_UNSUPPORTED_OPTION = 'UNSUPPORTED_OPTION'

/** Остальные собственные коды ошибок adapter (семейство AGY_*). */
export const AGY_ADAPTER_ERROR = {
  /** В этот момент уже есть активный ход, и текущий запрос не является его продолжением. */
  BUSY: 'AGY_BUSY',
  /** Ходу нужен селектор модели, но сессия ACP не объявила ни одного configOption категории model. */
  NO_MODEL_SELECTOR: 'AGY_NO_MODEL_SELECTOR',
  /** agent ответил на выбор модели, но не подтвердил запрошенную модель; молча подставлять другую нельзя. */
  MODEL_SELECTION_MISMATCH: 'AGY_MODEL_SELECTION_MISMATCH',
  /** Объём одного session/prompt превышает безопасный бюджет agy в 192 KB; отправка отклоняется, чтобы избежать молчаливого усечения. */
  PROMPT_TOO_LARGE: 'AGY_PROMPT_TOO_LARGE',
} as const

/** Настраиваемые параметры моста MCP и хода (index.ts внедряет их из конфигурации плагина). */
export interface AntigravityAcpAdapterOptions {
  lifecycle?: AcpLifecycle
  /**
   * Фабрика ленивого запуска: возвращает AgentLink, прошедший initialize + authenticate.
   * Переданные handlers должны оставаться **одним и тем же объектом** на всём жизненном цикле
   * adapter — index.ts закрепляет первый набор handler в кэшированном AgentLink, а последующие
   * ходы меняют только его внутреннее состояние.
   */
  getLink: (handlers: AgentLinkHandlers, signal?: AbortSignal, purpose?: 'warmup') => Promise<AgentLink>
  /** Пересоздаёт указанное соединение и его управляемый подпроцесс; до завершения новый ход не начинается. */
  recycleLink: (link: AgentLink) => Promise<void>
  /** Регистрирует хук закрытия моста (index.ts привязывает его к ActiveAcpRuntime.bridgeTeardown). */
  registerBridgeTeardown: (teardown: () => Promise<void>) => void
  /** Предел ожидания session/prompt (мс). */
  promptTimeoutMs?: number
  /** Окно агрегации одновременных park MCP (мс). */
  parkSettleMs?: number
  /** Рабочий каталог для session/new; по умолчанию cwd процесса. */
  cwd?: string
  /**
   * Настройки каталога по ID модели: видимость, уровень рассуждений по умолчанию, отображаемое
   * имя и сопоставление с официальным ID модели. Действуют только на существующие записи каталога
   * и не добавляют собственных моделей.
   */
  modelOverrides?: Record<string, ModelOverride>
  /**
   * Чтение каталога при холодном старте (кэш на диске). undefined означает, что кэша нет;
   * **запрещено** выбрасывать ошибку.
   * Методы метаданных не должны обращаться к сети, поэтому здесь допускается чтение только
   * локальных файлов.
   */
  loadCachedCatalog?: () => Promise<CachedModel[] | undefined>
  /** Обратный вызов записи на диск после наблюдения реального каталога; сбой глушит реализация. */
  saveCatalog?: (models: readonly CachedModel[]) => Promise<void> | void
  /** Metadata only, for sharing catalog/context observations across isolated workers. */
  onMetadataChanged?: (metadata: AdapterMetadata) => void
  readImage?: ImageReader
  canReadImages?: () => boolean
  /**
   * Список моделей официального CLI (только чтение данных `agy models`; разрешение от 2026-10-16
   * ограничено использованием только для чтения). Дополняет официальные модели, не попавшие в
   * наблюдение сессии; сбой глушит adapter.
   */
  loadCliCatalog?: () => Promise<readonly { id: string; name: string }[]>
  /**
   * Журнал хоста (index.ts подключает `ctx.logger`). Используется только для **самодиагностики**:
   * решения маршрутизации моделей и причины сбоя `session/set_config_option`. По умолчанию
   * журналирование не ведётся.
   */
  log?: AdapterLog
  /**
   * Переиспользовать одну и ту же сессию ACP (по умолчанию true): последующие ходы того же
   * диалога DSH отправляют только новые сообщения, без `session/new` каждый ход и без переигровки
   * всей истории. При компактификации или откате истории, смене маршрута или каталога инструментов
   * сессия по-прежнему пересоздаётся контролируемо. При отключении возвращается прежний режим
   * «новая сессия на каждый ход + полная переигровка».
   */
  reuseSessions?: boolean
  /**
   * Восстанавливать сессию ACP между процессами (по умолчанию false): если после перезапуска
   * есть отображение сессий, вместо построения с нуля выполняется попытка `session/load`.
   * Требует loadSessionMap / saveSessionMap.
   */
  resumeSessions?: boolean
  /**
   * Сохранять ли официальный процесс после отмены пользователем (по умолчанию false: сразу
   * пересоздаётся, и следующий ход требует холодного старта). При включении сначала ожидается
   * `cancelGraceMs`, чтобы agent подтвердил остановку; после подтверждения сессия отбрасывается,
   * а процесс сохраняется.
   */
  keepProcessAfterCancel?: boolean
  /** Ожидание подтверждения после отмены (мс); 0 означает «не ждать, сразу пересоздать» и никогда не переиспользовать неподтверждённое соединение. */
  cancelGraceMs?: number
  /** Максимальное время простоя сохранённого процесса (мс), после которого он пересоздаётся; 0 — без предела. */
  idleRecycleMs?: number
  /** Общее для всех воркеров хранилище отображений (с владением ключами и последовательной фиксацией). */
  sessionStore?: SessionMapStore
  /** Capture live preferences only between ACP turns, never during tool continuation. */
  readSettings?: () => Pick<AntigravityAcpAdapterOptions, 'modelOverrides' | 'reuseSessions' | 'resumeSessions' | 'keepProcessAfterCancel' | 'cancelGraceMs' | 'idleRecycleMs' | 'sessionStore'>
  /** Совместимый обратный вызов чтения для одиночного adapter; пул обязан использовать общий sessionStore. */
  loadSessionMap?: () => Promise<Record<string, SessionMapEntry>>
  /** Сохраняет отображение сессий ACP; сбой глушит реализация. */
  saveSessionMap?: (entries: Record<string, SessionMapEntry>) => Promise<void> | void
}

/** Минимальный журнальный интерфейс адаптера (совместим по структуре с `ctx.logger` из cordis). */
export interface AdapterLog {
  info(message: string): void
  warn(message: string, error?: unknown): void
}

/** Запись кэша каталога (только метаданные модели, без каких-либо учётных данных). */
export interface CachedModel {
  id: string
  name: string
  description?: string
  /** Измеренная ёмкость контекста (usage_update.size); официальный каталог её не сообщает, поэтому поле необязательно. */
  contextWindow?: number
}

export interface AdapterMetadata {
  catalog: CachedModel[]
  contextWindows: Array<[string, number]>
  /** Различает наблюдение реальных уровней ACP и откат по семейству CLI, чтобы слабый снимок не перекрыл полный каталог. */
  catalogSource: 'acp' | 'fallback'
  imageSupported?: boolean
}

/**
 * Переиспользуемая сессия ACP.
 *
 * `sentCount` / `sentHash` фиксируют, «какие сообщения DSH уже отражены в этой сессии ACP»:
 * новый ход отправляет только последующие новые сообщения; если из-за компактификации, отката или
 * правки истории префикс перестал совпадать, запись аннулируется и сессия контролируемо
 * пересоздаётся.
 */
interface ReusedSession {
  key: string
  sessionId: string
  link: AgentLink
  sentCount: number
  sentHash: string
  route: string
  /** Отпечаток фактически доставленного вывода прошлого шага; незавершённый ход восстановить нельзя. */
  outputHash?: string
  /** Регистрировались ли в этой сессии инструменты MCP; только такие сессии зависят от принадлежности токена моста. */
  usesTools: boolean
}

/*
 * О повторах при сбоях: `providerRetryPolicy` **намеренно не переопределяется**.
 *
 * Если хост учитывает эту политику (необязательный плагин dsh-llm-retry), на failed-step он
 * выполняет **повтор всего шага** `stream()`. А каждый вид сбоя в этом adapter безопасно
 * повторить нельзя:
 * - сбой рукопожатия / обрыв соединения → повтор означает новый spawn официального процесса;
 * - таймаут аутентификации (`AGY_AUTH_TIMEOUT`) → повтор означает новое окно входа Google;
 * - таймаут `session/prompt` (`AGY_REQUEST_TIMEOUT`) → официальный agent мог уже выдать
 *   содержимое или начать вызовы инструментов, и повтор создаст новую сессию с переигровкой всей
 *   истории, что даст дубли содержимого и вызовов инструментов.
 *
 * Из словаря по умолчанию (`EMPTY_RESPONSE` / `RATE_LIMIT` / `SERVER` / `TIMEOUT` / `TRANSPORT`)
 * этот adapter не выбрасывает ни одного кода: поэтому политика по умолчанию, которую хост ставит
 * в `providerRetryPolicy() ?? resolveRetryPolicy(undefined)`, на этого провайдера не действует.
 * Предпосылка здесь — «все наши коды имеют префикс `AGY_`», и её закрепляет тест-случай
 * «коды сбоев не пересекаются со словарём повторов хоста по умолчанию» в
 * `tests/acp-adapter.test.ts`: если в будущем dsh-llm добавит какой-то код AGY_ в словарь по
 * умолчанию, тест покраснеет. Когда понадобится семантика повторов, следует вводить отдельный
 * доказуемо идемпотентный путь для конкретного вида сбоя, а не повторять весь шаг.
 */

const DEFAULT_PROMPT_TIMEOUT_MS = 30 * 60_000
const DEFAULT_PARK_SETTLE_MS = 50

export class AntigravityAcpAdapter extends LlmAdapter {
  readonly #lifecycle: AcpLifecycle | undefined
  readonly #getLink: AntigravityAcpAdapterOptions['getLink']
  readonly #recycleLink: AntigravityAcpAdapterOptions['recycleLink']
  #cleanup: Promise<void> = Promise.resolve()
  /**
   * Соединение, которое не удалось пересоздать. Пока пересоздание не удалось (старый процесс ещё
   * не завершился), барьер по-прежнему не пускает новые ходы, но это не должно отравлять adapter
   * навсегда: следующий ход повторит пересоздание **того же соединения**, и после выхода старого
   * процесса состояние восстановится автоматически.
   */
  #unrecycledLink: AgentLink | undefined
  readonly #registerBridgeTeardown: AntigravityAcpAdapterOptions['registerBridgeTeardown']
  readonly #promptTimeoutMs: number
  readonly #parkSettleMs: number
  readonly #cwd: string
  /** Снимок пользовательских настроек моделей только для чтения; при каждом чтении настроек заменяется целиком. */
  #modelSettings: ReadonlyMap<string, ModelSetting> = new Map()
  readonly #readSettings?: AntigravityAcpAdapterOptions['readSettings']
  readonly #loadCachedCatalog?: AntigravityAcpAdapterOptions['loadCachedCatalog']
  readonly #saveCatalog?: AntigravityAcpAdapterOptions['saveCatalog']
  readonly #loadCliCatalog?: AntigravityAcpAdapterOptions['loadCliCatalog']
  readonly #log?: AdapterLog
  readonly #onMetadataChanged?: AntigravityAcpAdapterOptions['onMetadataChanged']
  #reuseSessions: boolean
  #resumeSessions: boolean
  #sessionStore?: SessionMapStore
  readonly #sessionOwner = Symbol('acp-worker')
  /** Тот же диалог DSH (обычный чат-ход) → переиспользуемая сессия ACP, не более 64. */
  readonly #sessions = new Map<string, ReusedSession>()
  /** При значении >0 входящие session/update отбрасываются: `session/load` переигрывает всю историю. */
  #suppressUpdates = 0
  #keepProcessAfterCancel: boolean
  #cancelGraceMs: number
  #idleRecycleMs: number
  /** Таймер подтверждения после отмены; если agent подтвердил остановку раньше, пересоздание отменяется. */
  #cancelGrace: { timer: ReturnType<typeof setTimeout>; link: AgentLink; turn: PromptTurn; pending: Promise<void>; resolve(): void } | undefined
  /** Таймер пересоздания по простою для сохранённого процесса; при новом ходе отменяется. */
  #idleRecycle: { timer: ReturnType<typeof setTimeout>; link: AgentLink } | undefined
  #currentLink: AgentLink | undefined
  readonly #ephemeral = new Map<PromptTurn, AgentLink>()
  readonly #sessionCloses = new Set<Promise<void>>()
  #continuationState: ContinuationState | undefined
  readonly #readImage?: ImageReader
  readonly #canReadImages?: () => boolean
  #imageSupported: boolean | undefined
  /** Источник текущего каталога: наблюдение уровней ACP приоритетнее отката по семейству CLI. */
  #catalogSource: 'acp' | 'fallback' = 'fallback'
  /** Каталог по семействам CLI только от других воркеров; он не может выдавать себя за наблюдение ACP текущего воркера. */
  #fallbackCatalog: LlmModelInfo[] = []
  /** Чтение списка официального CLI в полёте; освобождается по завершении, кэш и фоновое обновление — задача нижнего слоя. */
  #cliCatalog?: Promise<readonly { id: string; name: string }[]>
  /** Семейство → поддерживаемые уровни рассуждений (получено свёрткой каталога). */
  #familyTiers = new Map<string, ReadonlySet<AgyModelTier>>()
  /** Не даёт устаревшему результату свёртки после асинхронного чтения CLI перекрыть более новый каталог сессии. */
  #catalogFoldGeneration = 0
  /**
   * Результат последней свёртки семейств (id → свёрнутая запись). Нужен `resolveModel` для
   * синхронного получения отображаемого имени: ключ маршрутизации DSH — id свёрнутого семейства,
   * а `#catalog` содержит только id уровней ACP.
   */
  #foldedFamilies = new Map<string, { id: string; name: string; description?: string }>()
  readonly #bridge: McpToolBridge
  /** Обработчики событий ACP с устойчивой идентичностью: AgentLink берёт handlers только один раз, при создании. */
  readonly #handlers: AgentLinkHandlers
  #turn: PromptTurn | undefined
  /** Занимает место до первого await, чтобы одновременные первые ходы не проскочили в окно, когда #turn ещё не создан. */
  #streamActive = false
  #disposed = false
  #turnOwner: AdapterRequestOwner | undefined
  readonly #accessWaiters = new Set<() => void>()
  /**
   * Подписка на park текущего хода ACP. Её жизненный цикл — **ход**, а не один вызов `stream`:
   * когда первый ход завершается через `finish(tool-calls)`, prompt ACP ещё жив (agent ждёт
   * обратной передачи), и отписка в этот момент оставила бы следующую порцию tools/call,
   * инициированную agent после обратной передачи, без обработчика, а запросы MCP повисли бы
   * навсегда (см. комментарий к #subscribeTurn).
   */
  #turnSubscription: { turn: PromptTurn; unsubscribe: () => void } | undefined
  #catalog: LlmModelInfo[] = []
  #modelSelector: ModelSelector | undefined
  /**
   * Значения модели, запись которых уже подтверждена для конкретной сессии ACP.
   * `#modelSelector.currentValue` — кэш **уровня соединения** (может прийти из другой сессии или
   * из прошлого `session/new`), и когда новая сессия опускает configOptions, он не отражает
   * фактическую модель этой сессии; короткое замыкание по нему молча оставило бы новую сессию на
   * модели agent по умолчанию. Замыкание допускается только по значению, подтверждённому самой
   * сессией.
   */
  #sessionModelValues = new Map<string, string>()
  /**
   * Сессии, которые при создании **сами объявили** селектор модели. Только для них допустимо
   * короткое замыкание по `#modelSelector.currentValue`: когда сессия опускает configOptions,
   * в селекторе остаётся значение прошлой сессии, и замыкание по нему оставило бы новую сессию на
   * модели agent по умолчанию.
   */
  #sessionModelDeclared = new Set<string>()
  /** Источник наблюдения каталога моделей: страница списка получает кэшированный каталог ещё до реальной сессии. */
  #catalogObserved = false
  /** Результат ленивого чтения кэша каталога (читается один раз). */
  #cacheLoad?: Promise<LlmModelInfo[]>
  /**
   * Измеренная ёмкость контекста для каждого ключа маршрутизации DSH
   * (`AdapterRequestOptions.model`), взятая из официального `usage_update.size` (в ACP `size`
   * означает total context window size).
   * Только с ней движок компактификации может измерять контекст, а не сообщать на каждом шаге
   * «no context capacity».
   */
  #contextWindows = new Map<string, number>()
  /** Ключ маршрутизации DSH текущей сессии ACP: по нему usage_update относится к конкретной модели. */
  #routeModelId: string | undefined

  constructor(options: AntigravityAcpAdapterOptions) {
    super()
    this.#lifecycle = options.lifecycle
    this.#getLink = options.getLink
    this.#recycleLink = options.recycleLink
    this.#registerBridgeTeardown = options.registerBridgeTeardown
    this.#promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS
    this.#parkSettleMs = options.parkSettleMs ?? DEFAULT_PARK_SETTLE_MS
    this.#cwd = options.cwd ?? process.cwd()
    this.#modelSettings = normalizeModelSettings(options.modelOverrides)
    this.#readSettings = options.readSettings
    this.#loadCachedCatalog = options.loadCachedCatalog
    this.#saveCatalog = options.saveCatalog
    this.#loadCliCatalog = options.loadCliCatalog
    this.#log = options.log
    this.#onMetadataChanged = options.onMetadataChanged
    this.#reuseSessions = options.reuseSessions ?? true
    this.#resumeSessions = options.resumeSessions ?? false
    this.#sessionStore = options.sessionStore ?? (options.loadSessionMap && options.saveSessionMap
      ? new SessionMapStore({ load: options.loadSessionMap, save: options.saveSessionMap,
        onError: () => this.#log?.warn('antigravity-acp: не удалось прочитать или записать отображение сессий; восстановление между процессами может быть недоступно') })
      : undefined)
    this.#keepProcessAfterCancel = options.keepProcessAfterCancel ?? false
    this.#cancelGraceMs = Math.max(0, options.cancelGraceMs ?? 30_000)
    this.#idleRecycleMs = Math.max(0, options.idleRecycleMs ?? 300_000)
    this.#readImage = options.readImage
    this.#canReadImages = options.canReadImages
    this.#bridge = new McpToolBridge({
      onArgumentsNormalized: (tool, renamed) => this.#log?.info(
        `antigravity-acp: псевдонимы параметров инструмента исправлены tool=${tool} ${renamed.map(({ from, to }) => `${from}->${to}`).join(',')} (только имена ключей)`,
      ),
    })
    this.#registerBridgeTeardown(async () => {
      this.#disposed = true
      this.#wakeAccessWaiters()
      if (this.#turn && !this.#isTurnClosed(this.#turn)) this.#turn.abort('adapter выгружен')
      this.#turn?.dispose()
      this.#releaseTurnSubscription()
      this.#dropAllSessions('adapter выгружен')
      for (const [turn, link] of this.#ephemeral) this.#closeSession(link, turn.sessionId)
      this.#ephemeral.clear()
      this.#clearCancelGrace()
      this.#clearIdleRecycle()
      await this.#bridge.close()
      await Promise.allSettled(this.#sessionCloses)
      this.#sessionStore?.release(this.#sessionOwner)
      await this.#sessionStore?.flush()
    })
    this.#handlers = {
      onSessionUpdate: (notification) => {
        // session/load переигрывает всю историю; это не вывод текущего хода, и его нужно отбрасывать.
        if (this.#disposed || this.#suppressUpdates > 0) return
        this.#observeUsageUpdate(notification)
        return this.#turn?.handleSessionUpdate(notification)
      },
      onRequestPermission: (request) => (!this.#disposed ? this.#turn?.handleRequestPermission(request) : undefined)
        ?? { outcome: { outcome: 'cancelled' } },
      onUnexpectedAgentRequest: (method, request) => this.#handleUnexpectedRequest(method, request),
      onProtocolViolation: (detail) =>
        this.#log?.warn(`antigravity-acp: отброшен немаршрутизируемый кадр JSON-RPC (соединение и запросы в полёте не затронуты): ${detail}`),
    }
  }

  /** Подключение со страницы настроек не должно конкурировать с идущим диалогом или ходом инструментов за одно состояние входа. */
  get busy(): boolean {
    return this.#streamActive || Boolean(this.#cancelGrace) || Boolean(this.#turn && !this.#isTurnClosed(this.#turn))
  }

  get streamActive(): boolean { return this.#streamActive }
  get awaitingToolResults(): boolean { return this.#turn?.awaitingToolResults === true }
  ownsRequest(options: AdapterRequestOwner): boolean {
    return this.#turnOwner !== undefined && this.#turnOwner.sessionId === options.sessionId && this.#turnOwner.purpose === options.purpose
  }

  exportMetadata(): AdapterMetadata {
    return {
      // Передаём исходные записи уровней: если передать только свёрнутые семейства, потеряются
      // варианты low/high, ещё не перечисленные другими воркерами, и имена моделей с уровнями
      // рассуждений разойдутся между воркерами.
      catalog: this.#catalog.length ? this.#catalog.map(({ id, name, description }) => ({ id, name, ...(description === undefined ? {} : { description }) }))
        : [...this.#foldedFamilies.values()].map(({ id, name, description }) => ({ id, name, ...(description === undefined ? {} : { description }) })),
      catalogSource: this.#catalogSource,
      contextWindows: [...this.#contextWindows],
      ...(this.#imageSupported === undefined ? {} : { imageSupported: this.#imageSupported }),
    }
  }

  importMetadata(metadata: AdapterMetadata): void {
    if (metadata.imageSupported !== undefined) this.#imageSupported = metadata.imageSupported
    if (metadata.catalog.length && (this.#catalog.length === 0 || metadata.catalogSource === 'acp' || this.#catalogSource !== 'acp')) {
      ++this.#catalogFoldGeneration
      const catalog = metadata.catalog.map((model) => ({ ...model, provider: AGY_PROVIDER_ID, inputModalities: ['text'] as const }))
      if (metadata.catalogSource === 'fallback') {
        this.#fallbackCatalog = catalog
        this.#catalogSource = 'fallback'
      } else {
        this.#catalog = catalog
        this.#catalogSource = 'acp'
      }
      this.#catalogObserved = true
      this.#cacheLoad = undefined
    }
    for (const [model, size] of metadata.contextWindows) {
      if (Number.isFinite(size) && size > 0) this.#rememberContextWindow(model, size)
    }
  }

  /**
   * Текущие пользовательские настройки моделей. Каталог и маршрут могут прочитаться раньше
   * следующего прогрева (например, хост только что сохранил настройки и сразу обновляет каталог),
   * поэтому здесь по требованию берётся свежее значение из live-ссылки, а не только снимок,
   * сделанный при создании.
   */
  #modelSettingsSnapshot(): ReadonlyMap<string, ModelSetting> {
    const settings = this.#readSettings?.()
    if (settings) this.#modelSettings = normalizeModelSettings(settings.modelOverrides)
    return this.#modelSettings
  }

  #refreshSettings(): void {
    const settings = this.#readSettings?.()
    if (!settings) return
    this.#modelSettings = normalizeModelSettings(settings.modelOverrides)
    this.#reuseSessions = settings.reuseSessions ?? true
    this.#resumeSessions = settings.resumeSessions ?? false
    this.#keepProcessAfterCancel = settings.keepProcessAfterCancel ?? false
    this.#cancelGraceMs = Math.max(0, settings.cancelGraceMs ?? 30_000)
    this.#idleRecycleMs = Math.max(0, settings.idleRecycleMs ?? 300_000)
    if (this.#sessionStore !== settings.sessionStore) this.#sessionStore?.release(this.#sessionOwner)
    this.#sessionStore = settings.sessionStore
  }

  /** Explicit discovery is allowed to authenticate, but never sends a model prompt. */
  async discoverModels(signal?: AbortSignal, interactive = true): Promise<readonly LlmModelInfo[]> {
    if (this.busy) throw llmError('ACP занят обработкой диалога; подключитесь и прочитайте каталог моделей, когда он освободится', AGY_ADAPTER_ERROR.BUSY)
    if (this.#disposed) throw llmError('Antigravity ACP adapter выгружен', 'AGY_LINK_CLOSED')
    this.#refreshSettings()
    this.#streamActive = true
    this.#clearIdleRecycle()
    let link: AgentLink | undefined
    let discoverySession: string | undefined
    try {
      await withAbort(this.#settleRecycle(true), signal)
      link = await this.#getLink(this.#handlers, signal, interactive ? undefined : 'warmup')
      this.#observeCapabilities(link)
      throwIfAborted(signal)
      const session = await link.newSession({
        cwd: this.#cwd, mcpServers: [],
        _meta: { antigravity: { enabledTools: [], eagerMcpServers: [] } },
      }, { signal })
      discoverySession = session.sessionId
      throwIfAborted(signal)
      if (!findModelSelector(session.configOptions)) throw llmError('Сессия ACP не предоставила каталог моделей', AGY_ADAPTER_ERROR.NO_MODEL_SELECTOR)
      this.observeSessionConfigOptions(session.configOptions)
      return await this.listModels(AGY_PROVIDER_ID)
    } catch (error) {
      if (link) this.#scheduleRecycle(link)
      throw error
    } finally {
      if (link && discoverySession) this.#closeSession(link, discoverySession)
      this.#streamActive = false
      this.#maybeIdle()
      this.#wakeAccessWaiters()
    }
  }

  /** Прогревает те же handlers и рантайм, что используются в чате; временная сессия не создаётся и модельные запросы не тратятся. */
  async warmup(signal?: AbortSignal, interactive = false): Promise<void> {
    if (this.#disposed) throw llmError('Antigravity ACP adapter выгружен', 'AGY_LINK_CLOSED')
    if (this.busy) throw llmError('ACP уже обрабатывает диалог, повторный прогрев не нужен', AGY_ADAPTER_ERROR.BUSY)
    this.#refreshSettings()
    this.#streamActive = true
    this.#clearIdleRecycle()
    try {
      await withAbort(this.#settleRecycle(true), signal)
      const link = await this.#getLink(this.#handlers, signal, interactive ? undefined : 'warmup')
      this.#observeCapabilities(link)
    } finally {
      this.#streamActive = false
      this.#maybeIdle()
      this.#wakeAccessWaiters()
    }
  }

  #observeCapabilities(link: AgentLink): void {
    this.#currentLink = link
    const supported = link.initializeResponse?.agentCapabilities?.promptCapabilities?.image === true
    if (supported === this.#imageSupported) return
    this.#imageSupported = supported
    this.#onMetadataChanged?.(this.exportMetadata())
  }

  #imageOptions(signal?: AbortSignal) {
    return {
      readImage: this.#readImage,
      supported: this.#imageSupported === true && (this.#canReadImages?.() ?? true),
      signal,
      onHistoryTruncated: (info: { omittedCount: number; omittedBytes: number; totalBytes: number }) =>
        this.#log?.warn(
          `antigravity-acp: полная переигровка превысила байтовый бюджет одного prompt; автоматически отсечены самые ранние сообщения истории (${info.omittedCount} шт., около ${Math.ceil(info.omittedBytes / 1024)} KB), сохранены недавний контекст и текущий запрос (итого ${info.totalBytes} байт)`,
        ),
    }
  }

  #inputModalities(): readonly ('text' | 'image')[] | undefined {
    if (!this.#readImage || !(this.#canReadImages?.() ?? true)) return ['text']
    // До рукопожатия возможность неизвестна, а не «только текст»; согласование выполнит подготовка вызова.
    if (this.#imageSupported === undefined) return undefined
    return this.#imageSupported ? ['text', 'image'] : ['text']
  }

  /** Частный мост MCP (виден диагностике и тестам; agent обращается к нему только через ACP mcpServers). */
  get bridge(): McpToolBridge {
    return this.#bridge
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Antigravity (ACP)' }
  }

  /**
   * Каталог моделей: читается только **уже наблюдённая** конфигурация сессии ACP, и рантайм
   * ради перечисления каталога не запускается никогда.
   *
   * По d.ts установленного SDK 1.4.0: у `InitializeResponse` есть только protocolVersion /
   * agentCapabilities / authMethods / agentInfo и **нет configOptions**; селектор модели
   * появляется в ответе `session/new`, в ответе `session/set_config_option` или в
   * `session/update(config_option_update)`. Иначе говоря, в ACP v1 нет метода, позволяющего
   * прочитать каталог моделей без побочных эффектов, а запуск рантайма неизбежно проходит через
   * `authenticate` (официальный процесс сам открывает браузер).
   *
   * Без реального каталога заглушка первого входа больше не объявляется; на странице настроек
   * можно явно подключиться к ACP или запросить каталог CLI. Реальный каталог наблюдается через
   * `observeSessionConfigOptions` и кэшируется.
   */
  /**
   * Каталог моделей этого провайдера: официальные записи **семейств** и пользовательские
   * собственные ID.
   *
   * Свёртка семейств (указание пользователя от 2026-10-16): официальная сторона кодирует уровень
   * рассуждений в id модели (`claude-opus-5-5-{low,medium,high}`), но в выборе моделей выводится
   * только одна строка семейства, а уровень маршрутизируется меню уровня рассуждений (см.
   * #applyModelSelection). Наблюдённый каталог сессии и список официального CLI сворачиваются
   * вместе, одинаковые id дедуплицируются; исключённые семейства (gpt-oss-120b на грани снятия)
   * не показываются.
   */
  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    const folded = await this.#foldCatalog(_provider)
    // Пользовательские настройки действуют только на наблюдаемые записи: отключённые не попадают в селектор, отображаемое имя может быть переопределено.
    const models = applyModelSettings(this.#modelSettingsSnapshot(), folded.models)
    return [
      ...models.map((model) => ({
        provider: _provider,
        id: model.id,
        name: model.name,
        ...(model.description === undefined ? {} : { description: model.description }),
        ...(this.#inputModalities() === undefined ? {} : { inputModalities: this.#inputModalities() }),
        ...(this.#contextWindows.has(model.id) ? { contextWindow: this.#contextWindows.get(model.id) } : {}),
      })),
    ]
  }

  /**
   * Свёртка таблицы уровней семейств: наблюдённый каталог сессии (или кэш на диске) + список
   * официального CLI. Общая для listModels и маршрутизации моделей; заглушка id в таблицу
   * семейств не попадает.
   */
  async #foldCatalog(provider: string): Promise<{
    models: Array<{ id: string; name: string; description?: string }>
    tiers: Map<string, ReadonlySet<AgyModelTier>>
  }> {
    const generation = ++this.#catalogFoldGeneration
    // Пока реальный каталог не наблюдался, пустое окно селектора закрывает кэш на диске.
    // Кэш на диске получен из наблюдения исходных уровней ACP и приоритетнее отката по семействам
    // CLI от других воркеров.
    const cached = this.#catalog.length > 0 ? this.#catalog : await this.#cachedModels(provider)
    const source = cached.length > 0 ? cached : [...this.#fallbackCatalog]
    const folded = foldAgyModelFamilies([
      ...source
        .filter((model) => model.id !== AGY_PLACEHOLDER_MODEL_ID)
        .map((model) => ({
          id: model.id,
          name: model.name,
          ...(model.description === undefined ? {} : { description: model.description }),
        })),
      ...await this.#cliRawRows(),
    ])
    // Каталог мог обновиться за время чтения кэша CLI; устаревший результат свёртки не должен перекрыть новое наблюдение.
    if (generation === this.#catalogFoldGeneration) {
      this.#familyTiers = folded.tiers
      this.#foldedFamilies = new Map(folded.models.map((model) => [model.id, model]))
    }
    return folded
  }

  /**
   * Исходные строки списка моделей официального CLI (одновременные вызовы объединяются в один;
   * при сбое возвращается пустой список).
   * Каждый раз читается свежий снимок кэша нижнего слоя, и непустой устаревший результат не
   * запоминается навсегда, чтобы обновление в фоне было заметно.
   */
  async #cliRawRows(): Promise<readonly { id: string; name: string }[]> {
    const load = this.#loadCliCatalog
    if (!load) return []
    this.#cliCatalog ??= (async () => {
      try {
        return await load()
      } catch {
        return []
      }
    })()
    const inflight = this.#cliCatalog
    try {
      return await inflight
    } finally {
      // Объединяются только одновременные чтения; каталог нижнего слоя мог уже обновиться в фоне, поэтому старый снимок не запоминается навсегда.
      if (this.#cliCatalog === inflight) this.#cliCatalog = undefined
    }
  }

  /** Читает кэш каталога один раз (результат запоминается в экземпляре, чтобы не обращаться к файловой системе при каждом перечислении). */
  async #cachedModels(provider: string): Promise<LlmModelInfo[]> {
    this.#cacheLoad ??= (async () => {
      if (!this.#loadCachedCatalog) return []
      try {
        const rows = await this.#loadCachedCatalog()
        if (!rows || rows.length === 0) return []
        return rows.map((row) => {
          // Если в кэше есть измеренная ёмкость контекста, после перезапуска движку компактификации не нужно ждать следующего usage_update.
          if (typeof row.contextWindow === 'number' && Number.isFinite(row.contextWindow) && row.contextWindow > 0) {
            this.#rememberContextWindow(row.id, row.contextWindow)
          }
          const entry: LlmModelInfo = { provider, id: row.id, name: row.name, inputModalities: ['text'] }
          return row.description === undefined ? entry : { ...entry, description: row.description }
        })
      } catch {
        // Неудача чтения кэша не ошибка: достаточно вернуться к заглушке.
        return []
      }
    })()
    return this.#cacheLoad
  }

  /**
   * Этот провайдер **не объявляет** ни одного повторяемого кода сбоя: при повторе всего шага
   * `stream()` сбой рукопожатия повторит spawn, таймаут аутентификации снова откроет окно входа,
   * а таймаут prompt переиграет всю историю и вызовы инструментов. Подробности — в комментарии
   * «О повторах при сбоях» в этом файле.
   *
   * Заметьте: возврат `undefined` заставляет хост включить свою политику по умолчанию; то, что на
   * этого провайдера она не действует (мы выбрасываем только коды с префиксом `AGY_`), закреплено
   * тестами, а не этим комментарием.
   */
  override providerRetryPolicy(_provider: string) {
    return undefined
  }

  /**
   * Точное разрешение модели. По семантике каталога в dsh-llm принадлежность каталогу
   * **рекомендательна** (catalog membership remains advisory), поэтому незарегистрированный id
   * здесь не вызывает ошибку; фактический отказ по возможности происходит на стороне сессии ACP
   * (при отсутствии модели agent сам сообщает об ошибке).
   */
  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    // Отображаемое имя и уровни не должны зависеть от того, кто и когда перечислял каталог;
    // после импорта каталога между воркерами используется тот же результат свёртки. Здесь только
    // читается кэш, соединение ACP не открывается.
    const folded = await withAbort(this.#foldCatalog(provider), signal)
    throwIfAborted(signal)
    const families = new Map(folded.models.map((entry) => [entry.id, entry]))
    const tiers = folded.tiers
    // Ключ маршрутизации DSH — id свёрнутого семейства (`claude-opus-5-5`), а `#catalog` содержит
    // только id уровней, объявленных ACP (`…-high`). Если в нём ничего не нашлось, отображаемое
    // имя берётся из последнего результата свёртки, а не вырождается в голый id.
    const known = this.#catalog.find((entry) => entry.id === model)
      ?? families.get(model)
    // Переопределение отображаемого имени действует и для известных, и для неизвестных ключей
    // маршрутизации: если пользователь изменил имя на странице настроек, оно должно совпадать
    // и в селекторе, и в заголовке сессии, а не только в listModels.
    const displayName = modelDisplayName(this.#modelSettingsSnapshot(), model, known?.name ?? model)
    // Ёмкость контекста объявляется, только если она **измерена** (usage_update.size) или была
    // в кэше; официальный каталог её не сообщает, и выдуманное значение не подставляется никогда.
    // По умолчанию context не передаётся, и движок компактификации считает её неизвестной.
    const contextWindow = this.#contextWindows.get(model)
    // У модели без вариантов уровней поле reasoning должно отсутствовать (хост отклоняет пустой efforts).
    const reasoning = this.#reasoningInfo(model, tiers)
    return {
      provider,
      id: model,
      name: displayName,
      ...(this.#inputModalities() === undefined ? {} : { inputModalities: this.#inputModalities() }),
      ...(known?.description === undefined ? {} : { description: known.description }),
      ...(contextWindow === undefined ? {} : { context: { contextWindow } }),
      // Меню уровня рассуждений: официальная сторона кодирует уровень в суффиксе id модели, а этот
      // провайдер выводит только записи семейств, и выбор в меню маршрутизируется на нужный уровень
      // (указание пользователя от 2026-10-16).
      ...(reasoning === undefined ? {} : { reasoning }),
    }
  }

  /**
   * Доступные уровни рассуждений для этого маршрута (low/medium/high, от слабого к сильному);
   * уровень по умолчанию — medium.
   * undefined означает «у этой модели нет меню уровня рассуждений»; хост считает `efforts: []`
   * недопустимыми метаданными (INVALID_MODEL_REASONING) и делает модель непригодной, поэтому
   * у модели без поддержки уровней поле **reasoning должно отсутствовать**, пустой массив не
   * передаётся.
   */
  #reasoningInfo(model: string, familyTiers = this.#familyTiers): LlmModelReasoningInfo | undefined {
    const tiers = familyTiers.get(modelFamilyId(model))
    // Известно, что у этого id нет вариантов уровней (обычный id из каталога): меню уровней неприменимо, reasoning не объявляется.
    if (tiers !== undefined && tiers.size === 0) return undefined
    const efforts = AGY_REASONING_EFFORTS
      .filter((effort) => tiers === undefined || tiers.has(effort))
      .map((effort) => ({
        id: ReasoningEffortId(effort),
        name: AGY_REASONING_EFFORT_NAMES[effort],
      }))
    // Уровень по умолчанию: сначала настроенный пользователем для этой модели, затем официальный
    // (medium). Если настроенный уровень не объявлен официальной стороной, берётся официальный,
    // а не несуществующий пункт.
    const preferred = modelSettingFor(this.#modelSettingsSnapshot(), modelFamilyId(model)).effort
    const fallback = (preferred === undefined ? undefined : efforts.find((entry) => entry.id === ReasoningEffortId(preferred)))
      ?? efforts.find((entry) => entry.id === ReasoningEffortId(DEFAULT_AGY_REASONING_EFFORT))
    return { efforts, ...(fallback ? { defaultEffort: fallback.id } : {}) }
  }

  /** После того как пул выбрал воркер, согласует для этого соединения поддержку изображений; сессия не создаётся и prompt не отправляется. */
  async prepareImages(signal?: AbortSignal): Promise<void> {
    if (this.#readImage && (this.#canReadImages?.() ?? true) && this.#imageSupported === undefined) await this.warmup(signal, true)
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<AdapterPreparedCall> {
    // Request preparation runs before DSH projects image blocks. Discovery here only
    // handshakes; passive listModels/resolveModel remain free of connection I/O.
    await this.prepareImages(signal)
    const modelInfo = await this.resolveModel(provider, model, signal)
    return {
      model: modelInfo,
      stream: (options: AdapterRequestOptions) => this.stream(options),
    }
  }

  /**
   * Поток chunk одного вызова модели.
   *
   * Определение «продолжение против нового хода»: если идущие подряд в конце messages сообщения
   * с результатами инструментов **по порядку по одному** совпадают с park-вызовами MCP текущего
   * хода и prompt ACP этого хода ещё не ответил → продолжение; иначе ход строится заново
   * (старый ход отбрасывается, создаётся новая сессия ACP, messages переигрываются целиком).
   * Защита от параллельности: основной диалог и запросы заголовка или компактификации могут
   * одновременно войти в один adapter, поэтому stream сериализуется ещё до первого await.
   * Park инструментов сохраняет владение ходом: вспомогательный запрос ждёт, а не захватывает
   * основной ход.
   */
  override async *stream(options: AdapterRequestOptions): AsyncIterable<StreamChunk> {
    // У temperature / stop в ACP v1 нет канала сессии: отклонять из-за них весь запрос нельзя
    // (иначе любой поток в хосте, несущий эти поля, падал бы целиком), поэтому явно сообщается
    // только о том, что значения не действуют.
    const unsupported = unsupportedOptions(options)
    if (unsupported.length > 0) {
      this.#log?.warn(`antigravity-acp: не поддерживаемые параметры запроса проигнорированы ${unsupported.join(', ')} (в ACP v1 нет соответствующего канала сессии, значения не применяются)`)
    }
    if (options.signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: {
        code: AGY_TURN_ERROR.ABORTED, message: 'Запрос Antigravity ACP отменён до отправки',
      } } }
      return
    }
    await this.#acquireStream(options)
    if (!this.#turn || this.#isTurnClosed(this.#turn)) this.#refreshSettings()
    this.#clearIdleRecycle()
    let handedOff = false
    try {
      for await (const chunk of this.#streamExclusive(options)) {
        if (chunk.type === 'block-end') this.#continuationState?.emitted(chunk.block)
        // Потребитель вправе выйти из цикла после получения finish (особенно при продолжении после инструментов).
        if (chunk.type === 'finish') handedOff = true
        yield chunk
      }
    } finally {
      if (!handedOff && this.#turn && !this.#isTurnClosed(this.#turn)) {
        this.#abandonTurn('потребитель закрыл поток раньше времени, незавершённый ход отменён')
      }
      this.#streamActive = false
      this.#maybeIdle()
      this.#wakeAccessWaiters()
    }
  }

  /* ── Переиспользование сессии ACP ─────────────────────────────────── */

  /** В отпечаток входят только переопределения, реально влияющие на официальный маршрут; переименование и видимость не вызывают лишних пересозданий. */
  #sessionRouteFingerprint(options: AdapterRequestOptions): string {
    const setting = modelSettingFor(this.#modelSettingsSnapshot(), options.model)
    const override = setting.target !== undefined
      ? { target: setting.target }
      : options.reasoningEffort === undefined && setting.effort !== undefined
        ? { effort: setting.effort }
        : undefined
    return routeFingerprint(options, override)
  }

  /**
   * Восстановление между процессами: если после перезапуска на диске осталось отображение сессии
   * ACP этого диалога, выполняется попытка `session/load`.
   * Доверяем только паре «маршрут совпадает + история по-прежнему начинается с отправленного
   * префикса»; в остальных случаях сессия строится заново, без догадок.
   */
  async #resumeSession(options: AdapterRequestOptions, key: string, entry?: SessionMapEntry): Promise<ReusedSession | undefined> {
    if (!this.#reuseSessions || !this.#resumeSessions || !entry) return undefined
    const discard = (reason: string): undefined => {
      this.#log?.info(`antigravity-acp: восстановление сессии ACP отменено (${reason})`)
      this.#sessionStore?.delete(key, this.#sessionOwner)
      return undefined
    }
    if (entry.cwd !== this.#cwd) return discard('рабочий каталог сессии не совпадает с текущим')
    if (entry.route !== this.#sessionRouteFingerprint(options)) return discard('модель, системная подсказка или каталог инструментов изменились')
    if (options.messages.length <= entry.sentCount) return discard('нет новых сообщений')
    if (!prefixMatches(options.messages, entry.sentCount, entry.sentHash)) return discard('история не является добавлением к отправленному префиксу')
    if (!outputMatches(options.messages.slice(entry.sentCount), entry.outputHash)) return discard('вывод прошлого хода изменился или пришёл из другой сессии')
    if (options.messages.slice(entry.sentCount).some((message) => message.role === 'tool')) return discard('новые сообщения содержат результаты инструментов')
    if (incrementalMessages(options.messages, entry.sentCount).length === 0) return discard('нет инкремента для отправки, сессия строится по полной истории')
    // При сбое запуска или отмене claim нельзя оставлять за этим воркером: содержимое записи не
    // опровергнуто (просто процесс на этот раз не поднялся), и следующий воркер может попытаться
    // её забрать.
    let link: AgentLink
    try {
      link = await this.#getLink(this.#handlers, options.signal)
    } catch (error) {
      this.#sessionStore?.unclaim(key, this.#sessionOwner)
      throw error
    }
    this.#observeCapabilities(link)
    const tools = options.tools ?? []
    let mcpServers: AcpMcpServer[] = []
    if (tools.length > 0) {
      this.#bridge.beginRound(tools, key)
      if (!this.#bridge.listening) await this.#bridge.start()
      mcpServers = this.#bridge.acpRegistration()
    }
    this.#suppressUpdates += 1
    try {
      const response = await link.loadSession({
        sessionId: entry.sessionId,
        cwd: this.#cwd,
        mcpServers,
        _meta: { antigravity: { enabledTools: [], eagerMcpServers: tools.length > 0 ? [BRIDGE_MCP_SERVER_NAME] : [] } },
      }, { signal: options.signal, timeoutMs: Math.min(this.#promptTimeoutMs, 120_000) })
      this.observeSessionConfigOptions(response.configOptions)
      if (findModelSelector(response.configOptions)) this.#rememberSessionModelSelector(entry.sessionId)
      await this.#applyModelSelection(link, entry.sessionId, options.model, options.reasoningEffort, options.signal)
      throwIfAborted(options.signal)
    } catch (error) {
      this.#log?.warn(`antigravity-acp: восстановление через session/load не удалось, сессия пересоздаётся как новый ход session=${entry.sessionId}`, error)
      // При сбое восстановления возможна запоздавшая переигровка; перед пересозданием соединение закрывается.
      this.#bridge.invalidateRound('сбой восстановления')
      this.#scheduleRecycle(link)
      await this.#settleRecycle()
      throwIfAborted(options.signal)
      return discard('сбой session/load')
    } finally {
      this.#suppressUpdates -= 1
    }
    const record: ReusedSession = {
      key,
      sessionId: entry.sessionId,
      link,
      sentCount: entry.sentCount,
      sentHash: entry.sentHash,
      outputHash: entry.outputHash,
      route: entry.route,
      usesTools: tools.length > 0,
    }
    this.#sessions.set(key, record)
    this.#evictSessions()
    this.#log?.info(`antigravity-acp: сессия ACP восстановлена session=${entry.sessionId} отправлено сообщений=${entry.sentCount}`)
    return record
  }

  /** Находит переиспользуемую сессию; недействительная запись попутно отбрасывается (сессия на другой стороне закрывается, следующий ход строит новую). */
  #findReusableSession(options: AdapterRequestOptions, key: string): ReusedSession | undefined {
    if (!this.#reuseSessions) return undefined
    const record = this.#sessions.get(key)
    if (!record) return undefined
    if (this.#resumeSessions && this.#sessionStore && !this.#sessionStore.owns(key, this.#sessionOwner)) {
      this.#dropSession(record, 'сессия перешла к другому воркеру')
      return undefined
    }
    // После падения процесса или его пересоздания соединение закрыто: запись непригодна, ход строится заново.
    if (record.link.closed) {
      this.#dropSession(record, 'соединение ACP закрыто')
      return undefined
    }
    if (record.route !== this.#sessionRouteFingerprint(options)) {
      this.#dropSession(record, 'модель, системная подсказка или каталог инструментов изменились')
      return undefined
    }
    // Сессия, использовавшая инструменты, зависит от поколения авторизации моста: после перехода
    // моста к другому диалогу её соединение MCP держит старый token, и продолжение приведёт лишь к
    // отказу в вызовах инструментов; сессия строится заново.
    if (record.usesTools && this.#bridge.owner !== record.key) {
      this.#dropSession(record, 'мост MCP перешёл к другому диалогу')
      return undefined
    }
    if (options.messages.length <= record.sentCount) {
      this.#dropSession(record, 'нет строго добавленного нового ввода')
      return undefined
    }
    if (!prefixMatches(options.messages, record.sentCount, record.sentHash)) {
      this.#dropSession(record, 'история больше не является добавлением к отправленному префиксу (компактификация, откат или правка)')
      return undefined
    }
    if (!outputMatches(options.messages.slice(record.sentCount), record.outputHash)) {
      this.#dropSession(record, 'вывод прошлого хода изменился или пришёл из другой сессии')
      return undefined
    }
    // Если в добавленной части есть результаты инструментов, их можно передать только обратно через MCP, а не пересылать как текст prompt.
    if (options.messages.slice(record.sentCount).some((message) => message.role === 'tool')) {
      this.#dropSession(record, 'новые сообщения содержат результаты инструментов')
      return undefined
    }
    if (incrementalMessages(options.messages, record.sentCount).length === 0) {
      this.#dropSession(record, 'нет инкремента для отправки, сессия строится по полной истории')
      return undefined
    }
    return record
  }

  /** Записывает сессию ACP, только что созданную или только что получившую полную отправку. */
  #rememberSession(options: AdapterRequestOptions, key: string, link: AgentLink, sessionId: string): ReusedSession {
    const record: ReusedSession = {
      key,
      sessionId,
      link,
      sentCount: options.messages.length,
      sentHash: prefixHash(options.messages),
      route: this.#sessionRouteFingerprint(options),
      usesTools: (options.tools?.length ?? 0) > 0,
    }
    this.#sessions.set(key, record)
    this.#evictSessions()
    return record
  }

  /** Вытеснение по ёмкости таблицы сессий: восстановление и создание делят один предел в 64 записи; при превышении вытесняется самая старая. */
  #evictSessions(): void {
    while (this.#sessions.size > 64) {
      const oldest = this.#sessions.values().next().value
      if (!oldest) break
      this.#dropSession(oldest, 'вытеснение сессии из памяти по LRU')
    }
  }

  /** Фиксирует ввод и фактически доставленный вывод до того, как finish станет виден снаружи, чтобы потребитель мог сразу выйти. */
  #advanceSession(record: ReusedSession, options: AdapterRequestOptions, blocks: readonly ContentBlock[], settled: boolean): void {
    if (this.#sessions.get(record.key) !== record) return
    record.sentCount = options.messages.length
    record.sentHash = prefixHash(options.messages)
    record.outputHash = outputHash(blocks)
    this.#sessions.delete(record.key)
    this.#sessions.set(record.key, record)
    if (settled) this.#sessionStore?.set(record.key, this.#sessionOwner, {
      sessionId: record.sessionId, cwd: this.#cwd, sentCount: record.sentCount,
      sentHash: record.sentHash, outputHash: record.outputHash, route: record.route, updatedAt: Date.now(),
    })
    else this.#sessionStore?.delete(record.key, this.#sessionOwner)
  }

  /**
   * Запоминает подтверждённое значение модели для сессии ACP. Предел тот же, что у таблицы
   * переиспользования (64); Map сохраняет порядок вставки, при превышении вытесняется самая
   * старая запись, чтобы в долгоживущем процессе не было безграничного роста.
   */
  #rememberSessionModelValue(sessionId: string, value: string): void {
    this.#sessionModelValues.delete(sessionId)
    this.#sessionModelValues.set(sessionId, value)
    while (this.#sessionModelValues.size > 64) {
      const oldest = this.#sessionModelValues.keys().next().value
      if (oldest === undefined) break
      this.#sessionModelValues.delete(oldest)
    }
  }

  /**
   * Запоминает, что «эта сессия сама объявила селектор модели». Предел тот же, что у таблицы
   * переиспользования; при превышении вытесняется самая старая запись вместе с её значением модели.
   */
  #rememberSessionModelSelector(sessionId: string): void {
    this.#sessionModelDeclared.delete(sessionId)
    this.#sessionModelDeclared.add(sessionId)
    while (this.#sessionModelDeclared.size > 64) {
      const oldest = this.#sessionModelDeclared.values().next().value
      if (oldest === undefined) break
      this.#sessionModelDeclared.delete(oldest)
      this.#sessionModelValues.delete(oldest)
    }
  }

  /** Отбрасывает запись сессии и закрывает сессию на другой стороне; сбой игнорируется — запись и так уже недостоверна. */
  #dropSession(record: ReusedSession, reason: string): void {
    if (this.#sessions.get(record.key) !== record) return
    this.#sessions.delete(record.key)
    this.#sessionStore?.delete(record.key, this.#sessionOwner)
    this.#sessionModelValues.delete(record.sessionId)
    this.#sessionModelDeclared.delete(record.sessionId)
    this.#log?.info(`antigravity-acp: переиспользование сессии ACP отменено (${reason})`)
    this.#closeSession(record.link, record.sessionId)
  }

  #dropSessionsForLink(link: AgentLink, reason: string): void {
    for (const record of [...this.#sessions.values()]) {
      if (record.link === link) this.#dropSession(record, reason)
    }
  }

  #dropSessionsForTurn(sessionId: string, reason: string): void {
    for (const record of [...this.#sessions.values()]) {
      if (record.sessionId === sessionId) this.#dropSession(record, reason)
    }
  }

  /**
   * При выгрузке закрывает все сессии на другой стороне, но **сохраняет** отображение на диске:
   * именно по нему следующий запуск восстановит сессию через `session/load`. Действительно
   * недействительные сессии удаляются вместе с отображением в #dropSession.
   */
  #dropAllSessions(reason: string, link?: AgentLink): void {
    for (const record of [...this.#sessions.values()]) {
      if (link && record.link !== link) continue
      this.#sessions.delete(record.key)
      this.#sessionModelValues.delete(record.sessionId)
      this.#sessionModelDeclared.delete(record.sessionId)
      this.#log?.info(`antigravity-acp: сессия ACP закрыта (${reason})`)
      this.#closeSession(record.link, record.sessionId)
    }
  }

  /** Отслеживает запросы закрытия «по возможности» и при выгрузке ждёт их завершения; ошибки не влияют на текущий диалог. */
  #closeSession(link: AgentLink, sessionId: string): void {
    const pending = link.closeSession(sessionId).catch(() => {
      if (!link.closed) this.#log?.warn('antigravity-acp: session/close не удался, сессию освободит завершение процесса')
    }).finally(() => this.#sessionCloses.delete(pending))
    this.#sessionCloses.add(pending)
  }

  #maybeIdle(): void {
    const link = this.#currentLink
    if (this.#disposed || this.busy || this.#unrecycledLink || !link || link.closed) return
    this.#scheduleIdleRecycle(link)
  }

  /** Отсчёт простоя запускается, только когда нет активных запросов, park инструментов и вытеснения после отмены. */
  #scheduleIdleRecycle(link: AgentLink): void {
    this.#clearIdleRecycle()
    if (this.#idleRecycleMs <= 0 || this.#disposed || this.busy || link.closed) return
    const timer = setTimeout(() => {
      if (this.#idleRecycle?.timer !== timer) return
      this.#idleRecycle = undefined
      if (this.busy || this.#disposed || this.#currentLink !== link || link.closed) return
      this.#log?.info(`antigravity-acp: процесс простаивал ${this.#idleRecycleMs} мс без новых сообщений, пересоздаётся`)
      this.#scheduleRecycle(link, true)
    }, this.#idleRecycleMs)
    timer.unref?.()
    this.#idleRecycle = { timer, link }
  }

  #clearIdleRecycle(): void {
    const idle = this.#idleRecycle
    if (!idle) return
    clearTimeout(idle.timer)
    this.#idleRecycle = undefined
  }

  /**
   * Ждёт вытеснения после отмены и пересоздания. В обычном чате сохраняется прежняя семантика:
   * сбой предыдущего пересоздания сначала сообщается текущему ходу, а повтор идёт в фоне;
   * при явном прогреве или обновлении каталога ожидается эта повторная попытка без бесконечного
   * прокручивания.
   */
  async #settleRecycle(retryFailed = false): Promise<void> {
    // Локальный aborted не доказывает остановку; новый ход не может отменить барьер вытеснения прошлого хода.
    await this.#cancelGrace?.pending
    try {
      await this.#cleanup
    } catch (error) {
      const stuck = this.#unrecycledLink
      this.#cleanup = stuck === undefined
        ? Promise.resolve()
        : this.#recycleLink(stuck).then(() => {
          if (this.#unrecycledLink === stuck) this.#unrecycledLink = undefined
        })
      void this.#cleanup.catch(() => undefined)
      if (retryFailed) return await this.#cleanup
      throw error
    }
  }

  /**
   * Ожидание после отмены: пока agent не ответит `cancelled`, решение о пересоздании процесса
   * не принимается.
   *
   * Официальный `session/cancel` — уведомление и не означает, что исполнение остановлено;
   * сохранение процесса сразу может оставить его работать со старой сессией. Поэтому по умолчанию
   * процесс всё равно пересоздаётся сразу; при включённом keepProcessAfterCancel:
   * - в пределах ожидания пришёл ответ на prompt (отмена сработала) → сессия отбрасывается,
   *   процесс сохраняется;
   * - ожидание истекло без ответа → пересоздание по прежней политике;
   * - cancelGraceMs = 0 → без ожидания, немедленное пересоздание.
   */
  #scheduleCancelGrace(link: AgentLink, turn: PromptTurn): void {
    this.#clearCancelGrace()
    if (this.#cancelGraceMs <= 0) {
      this.#scheduleRecycle(link)
      return
    }
    let resolve!: () => void
    const pending = new Promise<void>(done => { resolve = done })
    const timer = setTimeout(() => {
      this.#log?.warn(`antigravity-acp: за ${this.#cancelGraceMs} мс после отмены подтверждение от agent не получено, процесс пересоздаётся`)
      this.#scheduleRecycle(link)
    }, this.#cancelGraceMs)
    timer.unref?.()
    this.#cancelGrace = { timer, link, turn, pending, resolve }
    this.#log?.info(`antigravity-acp: процесс сохранён после отмены, ожидание остановки agent — не более ${this.#cancelGraceMs} мс`)
  }

  /** agent ответил (отмена сработала): пересоздание отменяется, отбрасывается только сессия. */
  #confirmCancelGrace(turn: PromptTurn): void {
    const grace = this.#cancelGrace
    if (!grace || grace.turn !== turn) return
    this.#clearCancelGrace()
    this.#log?.info('antigravity-acp: agent подтвердил остановку, процесс ACP сохраняется')
    this.#maybeIdle()
    this.#wakeAccessWaiters()
  }

  #clearCancelGrace(): void {
    const grace = this.#cancelGrace
    if (!grace) return
    clearTimeout(grace.timer)
    this.#cancelGrace = undefined
    grace.resolve()
  }

  /** Сначала даёт текущему ответу с отказом уйти, затем пересоздаёт; перехват или отмена того же соединения не должны повторно перекрывать барьер. */
  #scheduleRecycle(link: AgentLink, preserveMapping = false): void {
    this.#clearCancelGrace()
    this.#clearIdleRecycle()
    if (preserveMapping) this.#dropAllSessions('пересоздание по простою, отображение восстановления сохраняется', link)
    else this.#dropSessionsForLink(link, 'пересоздание соединения ACP')
    if (this.#currentLink === link) this.#currentLink = undefined
    if (this.#unrecycledLink === link) return
    this.#unrecycledLink = link
    this.#cleanup = new Promise<void>((resolve) => setTimeout(resolve, 0))
      .then(() => this.#recycleLink(link))
      .then(() => {
        if (this.#unrecycledLink === link) this.#unrecycledLink = undefined
      })
    void this.#cleanup.catch((error: unknown) => this.#log?.warn('antigravity-acp: не удалось пересоздать соединение хода', error))
  }

  /** В один момент только один stream может создавать или переключать сессию и читать очередь хода. */
  async *#streamExclusive(options: AdapterRequestOptions): AsyncGenerator<StreamChunk> {
    const tail = trailingToolResults(options.messages)
    let turn = this.#turn
    if (turn?.awaitingToolResults) {
      // Для продолжения нужны два условия: prompt ACP ещё не ответил (продолжать выдачу можно
      // только в том же prompt), и результаты инструментов в хвосте по порядку совпадают с
      // таблицей park по id вызова.
      if (!turn.promptSettled && matchesParkedCalls(turn, tail, this.#bridge) && this.#continuationState?.accepts(options, tail.length)) {
        this.#continuationState = new ContinuationState(options)
        yield* this.#runContinuation(turn, options, tail)
        return
      }
      // Не совпало (или agent уже закрыл ход) → по резервному правилу из brief старый ход
      // отбрасывается и используется путь W4 «пересобрать новый prompt»; историей по-прежнему
      // владеет полный messages от DSH.
      this.#abandonTurn('условия продолжения не выполнены (изменились результаты инструментов, маршрут, контекст или определения инструментов, либо prompt ACP уже ответил), ход строится заново')
      turn = undefined
    }
    if (turn && !this.#isTurnClosed(turn)) {
      throw llmError(
        'Antigravity ACP допускает только один активный stream одновременно: текущий ход ещё идёт, а этот запрос не является его продолжением и не может безопасно его перехватить',
        AGY_ADAPTER_ERROR.BUSY,
      )
    }
    yield* this.#runNewRound(options)
  }

  #wakeAccessWaiters(): void {
    const waiters = [...this.#accessWaiters]
    this.#accessWaiters.clear()
    for (const wake of waiters) wake()
  }

  #sameTurnOwner(options: AdapterRequestOptions): boolean {
    return this.#turnOwner?.sessionId === options.sessionId && this.#turnOwner?.purpose === options.purpose
  }

  async #acquireStream(options: AdapterRequestOptions): Promise<void> {
    for (;;) {
      if (this.#disposed) throw llmError('Antigravity ACP adapter выгружен', 'AGY_LINK_CLOSED')
      if (options.signal?.aborted) throw llmError('Запрос Antigravity ACP отменён во время ожидания планирования', AGY_TURN_ERROR.ABORTED)
      // Компактификацию основной цикл синхронно ждёт перед следующим шагом, поэтому её нельзя
      // ставить в очередь за её же ходом инструментов без обратной передачи; для компактификации
      // той же сессии ниже остаётся резервный путь abandon + построение по полной истории,
      // а фоновые запросы вроде заголовка обязаны ждать.
      const inlineCompaction = options.purpose === 'compaction' && this.#turnOwner?.sessionId === options.sessionId
      const foreignPark = this.#turn?.awaitingToolResults && !this.#sameTurnOwner(options) && !inlineCompaction
      if (!this.#streamActive && !foreignPark) {
        this.#streamActive = true
        return
      }
      await new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          this.#accessWaiters.delete(wake)
          options.signal?.removeEventListener('abort', onAbort)
        }
        const wake = (): void => { cleanup(); resolve() }
        const onAbort = (): void => {
          cleanup()
          reject(llmError('Запрос Antigravity ACP отменён во время ожидания планирования', AGY_TURN_ERROR.ABORTED))
        }
        this.#accessWaiters.add(wake)
        options.signal?.addEventListener('abort', onAbort, { once: true })
        if (options.signal?.aborted) onAbort()
      })
    }
  }

  /** Отмена учитывается и на этапе запуска; запоздавшие ресурсы сначала пересоздаются, и следующие ходы не проходят мимо барьера очистки. */
  async #prepareRound(options: AdapterRequestOptions, owner?: string) {
    let link: AgentLink | undefined
    const check = (): void => {
      if (this.#disposed) throw llmError('Antigravity ACP adapter выгружен', 'AGY_LINK_CLOSED')
      throwIfAborted(options.signal)
    }
    const setup = (async () => {
      check()
      link = await this.#getLink(this.#handlers, options.signal)
      this.#observeCapabilities(link)
      check()
      const tools = options.tools ?? []
      let mcpServers: AcpMcpServer[] = []
      // При переиспользовании сессии разовый запрос без инструментов (заголовок, компактификация)
      // мост не перехватывает: ротация token лишила бы инструментов ещё переиспользуемую сессию ACP
      // на том же воркере. При выключенном переиспользовании возвращается прежняя очистка моста
      // каждый ход.
      if (tools.length > 0 || !this.#reuseSessions) this.#bridge.beginRound(tools, owner)
      if (tools.length > 0) {
        if (!this.#bridge.listening) await this.#bridge.start()
        check()
        mcpServers = this.#bridge.acpRegistration()
      }
      // Расширение сессии официальной версии 1.4.0 (tool_filter.py / mcp_servers.py): встроенные
      // инструменты отключаются (одного отключения ACP clientCapabilities недостаточно), а полная
      // схема MCP загружается модели напрямую.
      this.#lifecycle?.roundPhase('session')
      const session = await link.newSession({
        cwd: this.#cwd,
        mcpServers,
        _meta: { antigravity: { enabledTools: [], eagerMcpServers: tools.length > 0 ? [BRIDGE_MCP_SERVER_NAME] : [] } },
      }, { signal: options.signal })
      check()
      this.observeSessionConfigOptions(session.configOptions)
      if (findModelSelector(session.configOptions)) this.#rememberSessionModelSelector(session.sessionId)
      this.#lifecycle?.roundPhase('model')
      await this.#applyModelSelection(link, session.sessionId, options.model, options.reasoningEffort, options.signal)
      check()
      return { link, session, tools }
    })()
    try {
      return await withAbort(setup, options.signal)
    } catch (error) {
      if (options.signal?.aborted || this.#disposed) {
        this.#bridge.invalidateRound('отмена на этапе запуска')
        this.#cleanup = setup.catch(() => undefined).then(async () => {
          if (!link) return
          this.#unrecycledLink = link
          await this.#recycleLink(link)
          if (this.#unrecycledLink === link) this.#unrecycledLink = undefined
        })
        void this.#cleanup.catch(() => undefined)
      } else {
        this.#bridge.invalidateRound('сбой подготовки хода ACP')
        if (link) this.#scheduleRecycle(link)
      }
      throwIfAborted(options.signal)
      throw error
    }
  }

  async *#runNewRound(options: AdapterRequestOptions): AsyncGenerator<StreamChunk> {
    this.#clearIdleRecycle()
    await withAbort(this.#settleRecycle(), options.signal)
    if (this.#disposed) throw llmError('Antigravity ACP adapter выгружен', 'AGY_LINK_CLOSED')
    this.#turnOwner = {
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
    }
    this.#continuationState = new ContinuationState(options)
    // Ёмкость контекста из usage_update привязывается к ключу маршрутизации DSH этого запроса.
    this.#routeModelId = options.model
    this.#lifecycle?.beginRound(options.model)
    const key = reusableSessionKey(options)
    const hadMemoryRecord = key !== undefined && this.#sessions.has(key)
    // Сначала проверяется прежний owner и только потом делается claim; в обратном порядке только что подобранная устаревшая запись в памяти была бы признана своей.
    let reused = key === undefined ? undefined : this.#findReusableSession(options, key)
    const entry = key !== undefined && this.#reuseSessions && this.#resumeSessions
      ? await withAbort(this.#sessionStore?.claim(key, this.#sessionOwner) ?? Promise.resolve(undefined), options.signal) : undefined
    // Когда в памяти записи нет (плагин только что перезапущен), восстановление из отображения на диске выполняется, только если включён resume.
    if (!reused && key !== undefined && !hadMemoryRecord) reused = await this.#resumeSession(options, key, entry)
    const tools = options.tools ?? []
    let link: AgentLink
    let sessionId: string
    if (reused) {
      // Переиспользование: в той же сессии ACP уже есть собственная история, отправляются только новые сообщения хода.
      link = reused.link
      sessionId = reused.sessionId
      this.#log?.info(
        `antigravity-acp: сессия ACP переиспользуется session=${sessionId} отправлено сообщений=${reused.sentCount}` +
          ` новых в этом ходе=${options.messages.length - reused.sentCount}`,
      )
    } else {
      try {
        const prepared = await this.#prepareRound(options, key)
        link = prepared.link
        sessionId = prepared.session.sessionId
      } catch (error) {
        // claim прошёл успешно, но ход не дошёл до отправки prompt: claim записи на диске нужно
        // вернуть, иначе он останется за этим воркером до выгрузки (при переходе между воркерами
        // прежний owner перекрывается, но само отображение owner остаётся). Остаётся ли запись
        // действительной, решает проверка восстановления — здесь она не меняется.
        if (key !== undefined) this.#sessionStore?.unclaim(key, this.#sessionOwner)
        this.#lifecycle?.failed(error)
        throw error
      }
    }

    const turn = new PromptTurn(sessionId, {
      link,
      bridge: this.#bridge,
      promptTimeoutMs: purposeTimeoutMs(options.purpose, this.#promptTimeoutMs),
      parkSettleMs: this.#parkSettleMs,
      // Вызывающий код разовых запросов вроде генерации заголовка и компактификации только читает chunk и не возвращает результаты инструментов.
      oneShot: options.purpose !== undefined,
      onPromptSettled: (settledTurn, response) => {
        if (this.#cancelGrace?.turn === settledTurn) {
          if (response && ['cancelled', 'end_turn', 'max_tokens', 'max_turn_requests', 'refusal'].includes(response.stopReason)) {
            this.#confirmCancelGrace(settledTurn)
          } else this.#scheduleRecycle(link)
        }
      },
      onTerminate: (reason, info) => {
        if (this.#disposed) {
          this.#bridge.invalidateRound(reason)
          this.#dropSessionsForTurn(turn.sessionId, 'незавершённый ход прекращён при выгрузке')
          this.#wakeAccessWaiters()
          return
        }
        this.#lifecycle?.failed(reason)
        this.#releaseTurnSubscription(turn)
        // «Чистый» сбой (refusal / пустой ответ) не считается исключительным: agent ответил,
        // состояние согласовано, мост и сессия сохраняются (включая сессии с инструментами),
        // и следующий ход может их переиспользовать.
        if (info?.clean !== true) {
          this.#bridge.invalidateRound(reason)
          this.#dropSessionsForLink(link, 'аварийное завершение хода')
        }
        if (info?.clean === true) {
          // «Чистый» сбой, когда prompt нормально ответил (refusal / пустой ответ и т.п.): состояние
          // agent согласовано, соединение можно переиспользовать — официальный процесс не
          // запускается заново и окно входа не появляется снова.
          // Сбрасываются только park без обратной передачи, token/owner не ротируются (иначе
          // сессии с инструментами нельзя было бы переиспользовать).
          this.#bridge.resetPending(reason)
          this.#wakeAccessWaiters()
          return
        }
        // Пользователь отменил ход и включено сохранение процесса: сначала ожидается подтверждение остановки от agent; после подтверждения отбрасывается только сессия, процесс не пересоздаётся.
        if (info?.aborted === true && this.#keepProcessAfterCancel && turn.promptStarted) {
          this.#scheduleCancelGrace(link, turn)
          this.#wakeAccessWaiters()
          return
        }
        // Входящий запрос прав или fs сначала получает ответ с отказом, и только затем соединение разбирается; следующий ход обязан ждать пересоздания.
        this.#scheduleRecycle(link)
        this.#wakeAccessWaiters()
      },
      onBridgePermission: (tool) => this.#log?.info(
        `antigravity-acp: частному мосту MCP разрешён один вызов tool=${tool}; исполнение и подтверждение по-прежнему за DSH, используется текущий prompt ACP`,
      ),
      onArgumentIssues: (info) =>
        this.#log?.warn(
          `antigravity-acp: аргументы переданного вызова инструмента не соответствуют схеме tool=${info.tool}` +
            ` (отсутствуют обязательные=[${info.missing.join(',')}] необъявленных ключей=${info.unknownCount}[${info.unknown.join(',')}]; только имена ключей, при входе в мост псевдонимы исправляются и выполняется предварительная проверка)`,
        ),
      onConfigOptions: (observed) => this.observeSessionConfigOptions(observed),
      onPermissionDiagnostic: (diagnostic) =>
        this.#log?.warn(`antigravity-acp: структура запроса прав (только диагностика, не означает авторизацию) ${JSON.stringify(diagnostic)}`),
      onNativeRefusal: (info) =>
        this.#log?.warn(
          `antigravity-acp: отклонено${info.kind === 'permission' ? ' ACP-запрос прав на инструмент' : ' нативный клиентский запрос'}` +
            ` (${info.detail}, ${info.count}-й раз в этом ходе; источник=плагин ACP, в подтверждение инструментов DSH ещё не передавалось)`,
        ),
    })
    this.#turn = turn
    if (key === undefined || !this.#reuseSessions) this.#ephemeral.set(turn, link)
    this.#subscribeTurn(turn)
    // Отметка жизненного цикла хода: только по ней в проблеме «после выбора модели нет реакции»
    // можно различить «prompt не ушёл», «ушёл, но блоки не вернулись» и «блоки вернулись, но не
    // были прочитаны потребителем».
    this.#log?.info(
      `antigravity-acp: ход начат model=${options.model} purpose=${options.purpose ?? 'chat'} session=${sessionId} tools=${tools.length}` +
        `${options.reasoningEffort === undefined ? '' : ` effort=${String(options.reasoningEffort)}`}` +
        `${reused ? ' reused=true' : ''}`,
    )
    // При переиспользовании сессии отправляется только инкремент; иначе всё строится заново (с system, политикой инструментов и блоком акцента истории).
    let content: Awaited<ReturnType<typeof buildPromptWithImages>>
    try {
      content = reused
        ? await buildPromptDeltaWithImages(incrementalMessages(options.messages, reused.sentCount), this.#imageOptions(options.signal))
        : await buildPromptWithImages(options.system, options.messages, tools, this.#imageOptions(options.signal))
    } catch (error) {
      // Сбой до отправки prompt (изображение недоступно / отмена / содержимое не поддерживается):
      // только что созданная сессия ACP и claim на диске должны быть освобождены сразу, а не
      // оставлены на пересоздание по простою.
      this.#bridge.invalidateRound('сбой построения prompt')
      this.#releaseTurnSubscription(turn)
      if (this.#turn === turn) this.#turn = undefined
      const ephemeral = this.#ephemeral.get(turn)
      if (ephemeral) {
        this.#ephemeral.delete(turn)
        this.#closeSession(ephemeral, turn.sessionId)
      }
      if (reused) this.#dropSession(reused, 'сбой построения prompt')
      else if (key !== undefined) this.#sessionStore?.unclaim(key, this.#sessionOwner)
      this.#lifecycle?.failed(error)
      throw error
    }
    this.#lifecycle?.promptSent()
    // После полного пересоздания сначала фиксируется «отправлено» для полной истории хода, и только потом сессия становится пригодной к переиспользованию.
    const record = reused ?? (key !== undefined && this.#reuseSessions
      ? this.#rememberSession(options, key, link, sessionId)
      : undefined)
    // Пока новый prompt в полёте, старый курсор прошлого хода не считается пригодным состоянием для восстановления.
    if (record) {
      this.#sessionStore?.delete(record.key, this.#sessionOwner)
      if (this.#sessionStore) await withAbort(this.#sessionStore.flush(), options.signal)
    }
    if (this.#disposed) {
      turn.abort('adapter выгружен')
      throw llmError('Antigravity ACP adapter выгружен', 'AGY_LINK_CLOSED')
    }
    turn.startPrompt(content, options.signal)
    try {
      let chunks = 0
      let textChars = 0
      let reasoningChars = 0
      let finish = ''
      const emitted: ContentBlock[] = []
      for await (const chunk of drainTurn(turn)) {
        if (chunk.type === 'text-delta') textChars += chunk.text.length
        if (chunk.type === 'reasoning-delta') reasoningChars += chunk.text.length
        if (chunk.type === 'block-end') emitted.push(structuredClone(chunk.block))
        if (chunk.type === 'finish') {
          finish = chunk.reason.kind
          if (record) this.#advanceSession(record, options, emitted, turn.promptSettled)
        }
        if (chunks === 0) this.#log?.info(`antigravity-acp: первый блок хода получен (type=${chunk.type})`)
        if (chunk.type !== 'finish') this.#lifecycle?.firstOutput(chunk.type === 'block-end' && chunk.block.type === 'tool-call')
        else this.#lifecycle?.finish(chunk.reason.kind)
        chunks += 1
        yield chunk
      }
      this.#log?.info(
        `antigravity-acp: ход завершён model=${options.model} purpose=${options.purpose ?? 'chat'}` +
          ` блоков=${chunks} textChars=${textChars} reasoningChars=${reasoningChars} finish=${finish}`,
      )
      const timing = this.#lifecycle?.read().round
      if (timing) this.#log?.info(`antigravity-acp: время хода elapsedMs=${Math.round(timing.elapsedMs)} firstChunkMs=${timing.firstChunkMs === undefined ? '-' : Math.round(timing.firstChunkMs)} firstToolMs=${timing.firstToolMs === undefined ? '-' : Math.round(timing.firstToolMs)} setup=${JSON.stringify(timing.timings)}`)
    } catch (error) {
      this.#log?.warn(`antigravity-acp: ход завершился сбоем model=${options.model}`, error)
      if (record) this.#dropSession(record, 'сбой хода')
      throw error
    } finally {
      // Отписка выполняется, только когда prompt ACP **действительно завершён** (ответил и больше
      // не ждёт обратной передачи); после finish(tool-calls) prompt ещё жив, и подписка должна
      // остаться для продолжения.
      this.#releaseTurnSubscriptionIfClosed(turn)
    }
  }

  async *#runContinuation(turn: PromptTurn, options: AdapterRequestOptions, tail: readonly RequestMessage[]): AsyncGenerator<StreamChunk> {
    this.#bridge.publishTools(options.tools ?? [])
    if (turn.terminated) {
      // У завершённого хода источника больше не будет. Проверка должна идти **до resume()**:
      // resume сбросит producerDone, и drainTurn после этого повиснет навсегда, так как выдачу
      // никто не возобновит.
      yield { type: 'finish', reason: { kind: 'aborted', failure: {
        code: AGY_TURN_ERROR.ABORTED, message: 'целевой ход продолжения уже завершён, обрабатывается как отмена',
      } } }
      return
    }
    turn.resume(options.signal)
    this.#lifecycle?.continuing()
    // Продолжение идёт в том же prompt ACP: сначала нужно убедиться, что подписка на park на
    // месте — после обратной передачи agent может сразу выдать вторую порцию tools/call, и без
    // подписки эти запросы MCP повисли бы навсегда.
    // Повторный вызов для того же хода идемпотентен и слушатели не наслаивает.
    this.#subscribeTurn(turn)
    const results: BridgeToolResult[] = await Promise.all(tail.map(async (message) => {
      if (message.role !== 'tool') throw llmError('внутренняя ошибка продолжения: в обратную передачу инструментов попала роль не tool', AGY_ADAPTER_ERROR.BUSY)
      return {
        callId: message.toolCallId,
        text: '',
        content: await buildToolResultContent(message.content, this.#imageOptions(options.signal)),
        isError: message.isError === true,
      }
    }))
    try {
      // Продолжение не пересылает prompt: результаты передаются мосту для resolve park-вызовов MCP
      // прошлого хода, и agent продолжает выдавать session/update в **том же prompt ACP**.
      try {
        await turn.deliverToolResults(results)
      } catch (error) {
        // Если во время обратной передачи ход был завершён параллельно (например, из-за
        // превышения отказов в правах сработал resetPending), главная причина — сбой самого хода:
        // нужно drain-ить его finish, а не давать второстепенной ошибке обратной передачи
        // (AGY_NO_PENDING_TOOL_CALL) скрыть исходный сбой.
        if (!turn.terminated) throw error
      }
      const emitted: ContentBlock[] = []
      for await (const chunk of drainTurn(turn)) {
        if (chunk.type === 'block-end') emitted.push(structuredClone(chunk.block))
        if (chunk.type === 'finish') {
          const key = reusableSessionKey(options)
          const record = key === undefined ? undefined : this.#sessions.get(key)
          if (record?.sessionId === turn.sessionId) this.#advanceSession(record, options, emitted, turn.promptSettled)
        }
        if (chunk.type !== 'finish') this.#lifecycle?.firstOutput(chunk.type === 'block-end' && chunk.block.type === 'tool-call')
        else this.#lifecycle?.finish(chunk.reason.kind)
        yield chunk
      }
    } finally {
      // Сообщения assistant/tool, пришедшие с продолжением, уже отражены в сессии ACP: при успехе
      // курсор продвигается, чтобы следующий ход пользователя отправлял только действительно новые
      // сообщения; при завершении хода сессия аннулируется.
      if (turn.terminated) this.#dropSessionsForTurn(turn.sessionId, 'целевой ход продолжения завершён')
      this.#releaseTurnSubscriptionIfClosed(turn)
    }
  }

  /**
   * Гарантирует подписку хода на события park моста (идемпотентно). Подписка привязана к
   * **ходу**: завершение одного вызова stream не равно завершению prompt ACP, а park может
   * прийти в любой момент.
   */
  #subscribeTurn(turn: PromptTurn): void {
    if (this.#turnSubscription?.turn === turn) return
    this.#releaseTurnSubscription()
    this.#turnSubscription = {
      turn,
      unsubscribe: this.#bridge.onParked((call) => turn.handleParked(call)),
    }
  }

  /** Освобождает подписку на park; при переданном turn освобождается только подписка этого хода. Идемпотентно. */
  #releaseTurnSubscription(turn?: PromptTurn): void {
    const subscription = this.#turnSubscription
    if (!subscription) return
    if (turn && subscription.turn !== turn) return
    this.#turnSubscription = undefined
    subscription.unsubscribe()
  }

  /** Отписка выполняется, только когда ход закрыт (prompt ответил и обратной передачи больше не ждётся). */
  #releaseTurnSubscriptionIfClosed(turn: PromptTurn): void {
    if (!this.#isTurnClosed(turn)) return
    this.#releaseTurnSubscription(turn)
    const link = this.#ephemeral.get(turn)
    if (link) {
      this.#ephemeral.delete(turn)
      this.#closeSession(link, turn.sessionId)
    }
    // При переиспользовании сессии invalidateRound больше не вызывается: ротация token сразу
    // делает недействительным соединение MCP в руках agent. При выключенном переиспользовании
    // возвращается прежнее поведение (очистка моста в конце каждого хода).
    if (!this.#reuseSessions && this.#turn === turn) this.#bridge.invalidateRound('ход ACP завершён')
  }

  /** Отказывается от текущего хода: отменяет сессию ACP, закрывает очередь chunk и очищает park моста. */
  #abandonTurn(reason: string): void {
    const turn = this.#turn
    this.#turn = undefined
    this.#releaseTurnSubscription(turn)
    if (!turn) return
    if (!turn.promptSettled) void turn.abort(reason)
    turn.finishRound()
    turn.dispose()
    this.#bridge.resetPending(reason)
    // Отказ от условий продолжения означает, что сессии ACP больше нельзя доверять; следующий ход строит новую.
    this.#dropSessionsForTurn(turn.sessionId, reason)
    this.#releaseTurnSubscriptionIfClosed(turn)
  }

  #isTurnClosed(turn: PromptTurn): boolean {
    // Признак finished: ход завершён и результаты инструментов больше не ожидаются.
    return turn.terminated || (turn.promptSettled && !turn.awaitingToolResults)
  }

  #handleUnexpectedRequest(method: string, _request: AnyRequest): void {
    if (this.#disposed || !this.#turn) return
    const params = _request.params as { sessionId?: unknown } | undefined
    if (params?.sessionId !== undefined && params.sessionId !== this.#turn.sessionId) return
    this.#turn.handleUnexpectedAgentRequest(method)
  }

  /**
   * Наблюдает ёмкость контекста из `usage_update`: в ACP `size` определён как
   * «Total context window size in tokens» и прямо заполняет `LlmResolvedModelInfo.context`.
   * Значение привязывается к ключу маршрутизации DSH текущего хода (`#routeModelId`);
   * принимаются только положительные конечные числа.
   */
  #observeUsageUpdate(notification: SessionNotification): void {
    const update = notification.update
    if (update.sessionUpdate !== 'usage_update') return
    // Принимается только сессия ACP текущего хода: отброшенная старая сессия может продолжать
    // присылать уведомления, и её ёмкость нельзя записывать на ключ маршрута нового хода.
    const turn = this.#turn
    if (!turn || turn.terminated || notification.sessionId !== turn.sessionId) return
    const size = update.size
    if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return
    const model = this.#routeModelId
    if (!model) return
    if (this.#contextWindows.get(model) === size) return
    this.#contextWindows.set(model, size)
    this.#onMetadataChanged?.(this.exportMetadata())
    // Ёмкость сохраняется на диск вместе с каталогом, чтобы после перезапуска движку компактификации не ждать следующего usage_update.
    this.#persistCatalog()
  }

  /**
   * Запоминает измеренную ёмкость и одновременно привязывает её к id семейства.
   *
   * `usage_update` привязан к ключу маршрутизации DSH (id семейства), а записи каталога и кэша
   * используют id уровней ACP; записываются оба ключа, чтобы данные на диске и прочитанные после
   * перезапуска совпадали.
   */
  #rememberContextWindow(id: string, size: number): void {
    this.#contextWindows.set(id, size)
    const family = modelFamilyId(id)
    if (family !== id && this.#contextWindows.get(family) === undefined) {
      this.#contextWindows.set(family, size)
    }
  }

  /**
   * Наблюдает конфигурацию сессии ACP один раз: обновляет кэш каталога моделей и селектор модели.
   * Общая для `session/new`, `session/set_config_option` и `config_option_update`.
   */
  observeSessionConfigOptions(configOptions: readonly SessionConfigOption[] | null | undefined): void {
    ++this.#catalogFoldGeneration
    const selector = findModelSelector(configOptions)
    this.#catalogObserved = true
    // session/new и session/load могут опускать configOptions. Неполное наблюдение не должно
    // стирать известный каталог или селектор, иначе последующие сессии без причины потеряют
    // возможность маршрутизации моделей.
    if (selector) {
      this.#modelSelector = selector
      this.#catalog = toModelCatalog(AGY_PROVIDER_ID, selector)
      this.#catalogSource = 'acp'
      this.#onMetadataChanged?.(this.exportMetadata())
    }
    // После наблюдения реального каталога кэш больше не участвует в listModels, чтобы после изменения конфигурации не читался старый каталог с диска.
    this.#cacheLoad = undefined
    // Реальный каталог наблюдается только после создания сессии; после записи на диск перезапуск
    // не обязан откатываться к модели-заглушке.
    // Сбой записи и конфликты одновременных записей не важны: кэш — оптимизация, а не функция.
    if (selector) this.#persistCatalog()
  }

  /** Записывает текущий каталог (с измеренной ёмкостью контекста) на диск; сбой записи не влияет на работу. */
  #persistCatalog(): void {
    if (!this.#saveCatalog || this.#catalog.length === 0) return
    const payload = this.#catalog.map((model) => {
      // `usage_update` привязан к ключу маршрутизации DSH (id семейства), а записи каталога
      // используют id уровней ACP; резервный поиск идёт по id семейства, иначе свёрнутый каталог
      // никогда не сохранил бы contextWindow на диск.
      const contextWindow = this.#contextWindows.get(model.id)
        ?? this.#contextWindows.get(modelFamilyId(model.id))
      return {
        id: model.id,
        name: model.name,
        ...(model.description === undefined ? {} : { description: model.description }),
        ...(contextWindow === undefined ? {} : { contextWindow }),
      }
    })
    void Promise.resolve().then(() => this.#saveCatalog?.(payload)).catch(() => undefined)
  }

  /** Наблюдалась ли когда-либо конфигурация реальной сессии ACP (основание для диагностики пустого каталога в listModels). */
  get catalogObserved(): boolean {
    return this.#catalogObserved
  }

  /**
   * Записывает выбранную в DSH модель в конфигурацию сессии ACP.
   *
   * `session/set_config_option` в ACP v1 требует уже существующий sessionId, поэтому порядок
   * такой: `session/new` → `set_config_option` → `session/prompt` (ответ initialize не несёт
   * configOptions, канала «настроить до new» нет).
   *
   * **Приоритет**: сопоставление официального ID модели со страницы настроек
   * (`modelOverrides[id].target`) → маршрутизация по семейству и уровню рассуждений. В выборе
   * моделей выводится только семейство (`claude-opus-5-5`), а меню уровня рассуждений
   * (low/medium/high) решает, на какую официальную модель уровня маршрутизировать
   * (`claude-opus-5-5-high`); без выбранного уровня берётся уровень модели по умолчанию, затем
   * официальный по умолчанию (medium). Явно заданный id уровня уважается.
   */
  async #applyModelSelection(
    link: AgentLink,
    sessionId: string,
    model: string,
    effort?: { toString(): string },
    signal?: AbortSignal,
  ): Promise<void> {
    // Таблица уровней может быть ещё не построена (при прямом вызове API каталог ещё не перечислялся): сначала выполняется свёртка, затем маршрутизация.
    await withAbort(this.#foldCatalog(AGY_PROVIDER_ID), signal)
    throwIfAborted(signal)
    const settings = this.#modelSettingsSnapshot()
    // Заглушка маршрута из старой сессии: обрабатывается только по явному сопоставлению, без него остаётся модель официальной сессии по умолчанию.
    if (model === AGY_PLACEHOLDER_MODEL_ID && modelSettingFor(settings, model).target === undefined) return
    const family = modelFamilyId(model)
    const pinnedTier = tierForModelId(model)
    const effortTier = normalizeEffort(effort)
    const tiers = this.#familyTiers.get(family)
    const requested = resolveModelTarget({
      settings,
      model,
      effort: effortTier,
      route: (tier) => tier !== undefined
        ? routeTieredModelId(family, tier, tiers)
        : pinnedTier !== undefined
          ? model
          : tiers !== undefined && tiers.size > 0
            ? routeTieredModelId(family, DEFAULT_AGY_REASONING_EFFORT, tiers)
            : family,
    })
    const selector = this.#modelSelector
    if (!selector) {
      throw llmError(
        'Сессия Antigravity ACP не объявила ни одного пункта конфигурации категории model (select с совпадением category/name с model); выбрать модель для этого провайдера нельзя',
        AGY_ADAPTER_ERROR.NO_MODEL_SELECTOR,
      )
    }
    // Оба коротких замыкания опираются только на свидетельства самой сессии: подтверждённое
    // значение записи или текущее значение селектора, объявленного этой же сессией при создании.
    // Селектор уровня соединения мог прийти из другой сессии и не подходит.
    if (this.#sessionModelValues.get(sessionId) === requested) return
    if (this.#sessionModelDeclared.has(sessionId) && selector.currentValue === requested) return
    // Самодиагностика: результат маршрутизации пишется в журнал хоста (при проблемах с выбором
    // модели это единственное место, где видно «id от DSH → отправленные нами configId/value»).
    this.#log?.info(
      `antigravity-acp: маршрут модели dsh=${model} → configId=${selector.configId} value=${requested}` +
        ` (family=${family}${effortTier ? ` effort=${effortTier}` : ''}${pinnedTier ? ' уровень закреплён' : ''}` +
        `${modelSettingFor(settings, model).target === undefined ? '' : ' переписано по сопоставлению'})`,
    )
    // Принадлежность каталогу по семантике dsh-llm рекомендательна: незарегистрированный id всё
    // равно отправляется, и принимает ли его agent ACP, решает он сам, а не молчаливая подмена на
    // другую модель здесь.
    let response: { configOptions?: readonly SessionConfigOption[] }
    try {
      response = await link.setConfigOption({ sessionId, configId: selector.configId, value: requested }, { signal })
    } catch (error) {
      this.#log?.warn(
        `antigravity-acp: session/set_config_option не удался (configId=${selector.configId} value=${requested})`,
        error,
      )
      throw error
    }
    // Успех RPC означает, что выбор модели принят; сервер может нормализовать ID модели, поэтому
    // дословного совпадения в ответе не требуется.
    // При отсутствии конфигурации модели текущий каталог сохраняется, и последующий
    // config_option_update всё ещё может его обновить.
    this.#rememberSessionModelValue(sessionId, requested)
    if (findModelSelector(response.configOptions)) this.observeSessionConfigOptions(response.configOptions)
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw llmError('Запрос Antigravity ACP отменён', AGY_TURN_ERROR.ABORTED)
}

/** Обработка отказа без потери исходного promise; отмена только прекращает ожидание, очисткой занимается владелец ресурсов. */
function withAbort<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort)
      reject(llmError('Запрос Antigravity ACP отменён', AGY_TURN_ERROR.ABORTED))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    if (signal.aborted) onAbort()
  })
}

/** Выдаёт очередь chunk хода вызывающему коду по одному; undefined означает, что ход исчерпан. */
async function* drainTurn(turn: PromptTurn): AsyncGenerator<StreamChunk> {
  for (;;) {
    const chunk = await turn.nextChunk()
    if (chunk === undefined) return
    yield chunk
  }
}

/**
 * Ужесточает предел ожидания по назначению: генерация заголовка и компактификация — разовые
 * запросы, и их зависание занимает воркер и замедляет чат; для них заданы более короткие пределы
 * вместо 30 минут чата.
 */
function purposeTimeoutMs(purpose: string | undefined, fallback: number): number {
  if (purpose === 'session-title') return Math.min(fallback, 90_000)
  if (purpose === 'compaction') return Math.min(fallback, 600_000)
  return fallback
}

/** Приводит уровень рассуждений от DSH к официальному уровню; при нераспознавании возвращает undefined (используется уровень по умолчанию). */
function normalizeEffort(effort?: { toString(): string }): AgyReasoningEffort | undefined {
  const raw = effort === undefined ? undefined : effort.toString().toLowerCase()
  return AGY_REASONING_EFFORTS.find((candidate) => candidate === raw)
}

/**
 * Проверка неподдерживаемых параметров. У temperature / stop нет соответствующего канала ACP,
 * поэтому выводится предупреждение и значение игнорируется.
 *
 * `reasoningEffort` **не** относится к неподдерживаемым: теперь это ключ маршрутизации
 * «семейство → модель уровня» (указание пользователя от 2026-10-16 «выбор уровня рассуждений в
 * меню автоматически маршрутизирует на соответствующую модель»), см. `#applyModelSelection`.
 * `maxTokens` тоже молча игнорируется (такие потоки хоста, как заголовок сессии, передают его
 * постоянно, и жёсткий отказ навсегда сломал бы эти функции).
 */
function unsupportedOptions(options: AdapterRequestOptions): string[] {
  const unsupported: string[] = []
  if (options.temperature !== undefined) unsupported.push('temperature')
  if (options.stop !== undefined) unsupported.push('stop')
  return unsupported
}

/** Берёт идущие подряд в конце messages сообщения с результатами инструментов (в исходном порядке). */
function trailingToolResults(messages: readonly RequestMessage[]): RequestMessage[] {
  const tail: RequestMessage[] = []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== 'tool') break
    tail.unshift(message)
  }
  return tail
}

/**
 * Сопоставление продолжения: результаты инструментов в хвосте по одному соответствуют park-вызовам,
 * которые **всё ещё ждут обратной передачи**, по id.
 * Порядок завершения параллельных инструментов может отличаться от порядка запуска.
 *
 * Учитываются только park без обратной передачи: в одном prompt ACP может быть несколько порций
 * вызовов инструментов, и прежние порции после передачи остаются в `parkedCalls` как реестр хода;
 * если включать их в сравнение длин, продолжение после второй порции никогда не совпадёт и
 * придётся отказываться от хода и пересоздавать сессию.
 */
function matchesParkedCalls(turn: PromptTurn, tail: readonly RequestMessage[], bridge: McpToolBridge): boolean {
  if (tail.length === 0) return false
  const parked = turn.parkedCalls.filter((call) => bridge.hasPending(call.callId))
  if (parked.length !== tail.length) return false
  const remaining = new Set(parked.map((call) => call.callId))
  return tail.every((message) => message.role === 'tool' && remaining.delete(message.toolCallId))
}
