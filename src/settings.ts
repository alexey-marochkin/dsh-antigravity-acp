/**
 * Интерфейс конфигурации плагина и schemastery Schema.
 * Запись schema соответствует фактическим экспортам установленного
 * @deepseek-ai/schemastery 3.18.x.
 */
import Schema from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import { DEFAULT_ACP_SERVER_VERSION } from './runtime/binary.js'

/** Пользовательские настройки одной записи каталога моделей; ключ — ID модели в выборе моделей DSH. */
export interface ModelOverride {
  /** Показывать ли в выборе моделей DSH; отсутствие поля означает «включено». Отключение не удаляет запись каталога — её по-прежнему может запросить сессия. */
  enabled?: boolean
  /** Уровень рассуждений по умолчанию для этой модели; используется, когда в меню силы рассуждений DSH ничего не выбрано, при отсутствии — официальный по умолчанию (medium). */
  effort?: 'low' | 'medium' | 'high'
  /** Переопределение отображаемого имени; при отсутствии берётся официальное имя каталога. */
  name?: string
  /** Сопоставление с официальным ID модели: пишется в ACP-сессию как есть и приоритетнее маршрутизации «семейство + уровень». */
  target?: string
}

export interface AntigravityHostConfig {
  /** Maximum independent ACP workers, started on demand. */
  maxConcurrentSessions?: number
  /** Maximum wait for an available worker. */
  queueTimeoutMs?: number
  /** Explicit official CLI path, re-detected for manual reads. */
  agyCliPath?: string
  /** Предварительно запускать ACP-соединение при включении плагина и держать его для чата; сообщения модели при этом не отправляются. */
  autoWarmup?: boolean
  /** Путь к официальному исполняемому файлу agy-acp-server; приоритетнее AGY_ACP_BIN и автозагрузки. */
  binaryPath?: string
  /** Скачивать ли автоматически с dl.google.com, если локальный бинарник не найден (по умолчанию true). */
  autoDownload?: boolean
  /** Дополнительные аргументы командной строки, передаваемые ACP server. */
  extraArgs?: string[]
  /** Целевая версия автозагрузки (по умолчанию 1.5.2). */
  acpVersion?: string
  /** Таймаут одного ACP-запроса по умолчанию (мс). */
  requestTimeoutMs?: number
  /** Предел ожидания рукопожатия initialize (мс); холодный старт официального процесса может занимать до 1 минуты. */
  handshakeTimeoutMs?: number
  /**
   * Предел ожидания authenticate (oauth-personal; требуется ручное завершение
   * авторизации в браузере), мс. Не зависит от requestTimeoutMs, по умолчанию
   * 5 минут.
   */
  authTimeoutMs?: number
  /** Предел ожидания одного session/prompt (мс); ACP-раунд может быть долгим, по умолчанию 30 минут. */
  promptTimeoutMs?: number
  /** Окно агрегации параллельных MCP tools/call (мс): определяет, сколько tool-call block несёт один раунд. */
  bridgeParkSettleMs?: number
  /**
   * Настройки каталога по ID модели: показывать ли в выборе моделей DSH,
   * уровень рассуждений по умолчанию, отображаемое имя, сопоставление с
   * официальным ID модели. Действуют только на существующие записи каталога и
   * не создают собственных моделей.
   */
  modelOverrides?: Record<string, ModelOverride>
  /**
   * Прокси выхода в сеть официального процесса (например http://127.0.0.1:7890).
   * Пусто — наследуется прокси хоста, прямое соединение только если хост тоже не
   * настроен; после заполнения внедряются оба регистра *_PROXY и NO_PROXY.
   */
  proxyUrl?: string
  /**
   * Список исключений прокси (через запятую). localhost/127.0.0.1/::1 исключаются
   * всегда, потому что приватный MCP-мост и OAuth-колбэк работают на loopback.
   */
  proxyBypass?: string
  /**
   * Переиспользовать одну ACP-сессию: последующие раунды того же диалога DSH
   * отправляют только новые сообщения, а не `session/new` с полным повтором
   * истории каждый раунд. При сжатии/откате истории, смене модели или каталога
   * инструментов сессия всё равно контролируемо пересоздаётся. Отключено —
   * прежнее поведение «новая сессия + полный повтор каждый раунд».
   */
  reuseSessions?: boolean
  /**
   * Восстановление ACP-сессии между процессами: после перезапуска плагина/хоста,
   * если осталось сохранённое сопоставление сессии, попытаться восстановить диалог
   * через `session/load`, а не строить его с нуля. Зависит от способности
   * `loadSession` агента; история на стороне агента может расходиться с текущей
   * историей DSH, при сбое автоматический откат к пересозданию.
   */
  resumeSessions?: boolean
  /**
   * Сохранять ли официальный процесс после отмены пользователем (кнопка «Стоп»):
   * по умолчанию выключено (сразу освобождается, следующий раунд — холодный старт).
   * После включения сначала ждём `cancelGraceMs`, чтобы агент подтвердил остановку;
   * подтвердил — отбрасываем только сессию, процесс оставляем.
   */
  keepProcessAfterCancel?: boolean
  /** Льготное время подтверждения после отмены (мс); 0 — не ждать и сразу освободить. */
  cancelGraceMs?: number
  /** Максимальное время простоя сохраняемого процесса (мс), по истечении освобождается; 0 — без предела. */
  idleRecycleMs?: number
  /**
   * Переключатель режима прокси (по умолчанию выключен): после включения
   * генерацию моделей берёт на себя второй компонент этого bundle —
   * `antigravity-proxy-router`: он сам держит учётные данные OAuth и подключается
   * к Cloud Code Assist под идентичностью линии agy CLI, минуя официальный
   * процесс ACP; одновременно строка хоста снимает маршрут `antigravity-acp`,
   * режимы взаимоисключающи. При выключении (по умолчанию) поведение прежнее:
   * генерация идёт через официальный ACP.
   */
  proxyMode?: boolean
  /**
   * Разрешать ли получению квоты вызывать локальный официальный agy CLI
   * (по умолчанию выключено). Пока выключено, ни один режим не запускает agy:
   * квота тарифа в режиме прокси берётся из аккаунта прокси, режим ACP идёт
   * через Cloud Code Assist HTTP, AI Credits не запрашиваются. После включения
   * режим ACP запускает `agy -p /usage` и `agy -p /credits`; в режиме прокси
   * квота тарифа по-прежнему берётся из аккаунта прокси, а `agy -p /credits`
   * вызывается только для AI Credits.
   */
  cliQuotaEnabled?: boolean
}

// Only fields owned by the custom settings card are live. Ordinary launch/pool
// configuration remains ordinary, so editing it still follows the host lifecycle.
export const LIVE_SETTING_KEYS = ['autoWarmup', 'reuseSessions', 'modelOverrides', 'proxyUrl', 'proxyBypass', 'agyCliPath', 'resumeSessions', 'keepProcessAfterCancel', 'cancelGraceMs', 'idleRecycleMs', 'proxyMode', 'cliQuotaEnabled'] as const
export type LiveSettingKey = typeof LIVE_SETTING_KEYS[number]
export type AntigravityPluginConfig = Omit<AntigravityHostConfig, LiveSettingKey> & {
  [K in LiveSettingKey]?: AntigravityHostConfig[K] | Volatile<AntigravityHostConfig[K]>
}

function readSetting(value: string | Volatile<string | undefined> | undefined): string | undefined
function readSetting(value: boolean | Volatile<boolean | undefined> | undefined): boolean | undefined
function readSetting(value: number | Volatile<number | undefined> | undefined): number | undefined
function readSetting(value: Record<string, ModelOverride> | Volatile<Record<string, ModelOverride> | undefined> | undefined): Record<string, ModelOverride> | undefined
function readSetting(value: string | boolean | number | Record<string, ModelOverride> | Volatile<string | boolean | number | Record<string, ModelOverride> | undefined> | undefined): string | boolean | number | Record<string, ModelOverride> | undefined {
  return typeof value === 'object' && value !== null && 'get' in value ? (value as Volatile<unknown>).get() as Record<string, ModelOverride> : value as string | boolean | number | Record<string, ModelOverride> | undefined
}

/** Keep references live; callers may spread this view to capture one operation. */
export function liveHostConfig(config: AntigravityPluginConfig): AntigravityHostConfig {
  return {
    ...config,
    get autoWarmup() { return readSetting(config.autoWarmup) },
    get reuseSessions() { return readSetting(config.reuseSessions) },
    get modelOverrides() { return readSetting(config.modelOverrides) },
    get proxyUrl() { return readSetting(config.proxyUrl) },
    get proxyBypass() { return readSetting(config.proxyBypass) },
    get agyCliPath() { return readSetting(config.agyCliPath) },
    get resumeSessions() { return readSetting(config.resumeSessions) },
    get keepProcessAfterCancel() { return readSetting(config.keepProcessAfterCancel) },
    get cancelGraceMs() { return readSetting(config.cancelGraceMs) },
    get idleRecycleMs() { return readSetting(config.idleRecycleMs) },
    get proxyMode() { return readSetting(config.proxyMode) },
    get cliQuotaEnabled() { return readSetting(config.cliQuotaEnabled) },
  }
}

/** Официальные уровни рассуждений; совпадают с AGY_REASONING_EFFORTS в runtime/agy-cli.ts. */
export const MODEL_EFFORTS = ['low', 'medium', 'high'] as const

/**
 * schema для modelOverrides.
 *
 * Обход TS2742: выведенный тип `Schema.dict` ссылается на cosmokit `Dict`, от
 * которого зависит schemastery; npm ci при расхождении версий вкладывает
 * cosmokit в `@deepseek-ai/schemastery/node_modules`, и экспортируемый тип не
 * может назвать этот путь (при плоском подъёме на этой машине это незаметно).
 * Явная аннотация в конце сводит тип Config к `ModelOverride` этого пакета и
 * проходит только через переносимые пути.
 */
const ModelOverrideSchema = Schema.object({
  enabled: Schema.boolean().default(true).description('Показывать в выборе моделей DSH'),
  effort: Schema.union(MODEL_EFFORTS).description('Уровень рассуждений по умолчанию: low / medium / high'),
  name: Schema.string().description('Переопределение отображаемого имени'),
  target: Schema.string().description('Официальный ID модели для сопоставления; приоритетнее маршрутизации «семейство + уровень»'),
})

export const Config = Schema.object({
  maxConcurrentSessions: Schema.natural().min(1).max(4).default(2).description('Максимум одновременных ACP-соединений (1–4), запускаются по требованию; разные диалоги не занимают раунд подтверждения инструментов друг друга'),
  queueTimeoutMs: Schema.natural().min(1000).default(120000).description('Максимальное время ожидания свободного ACP-соединения (мс); в очереди можно отменить'),
  agyCliPath: Schema.string().volatile().description('Путь к официальному agy CLI; пусто — последовательно проверяются AGY_CLI_BIN, PATH и каталог установки по умолчанию'),
  autoWarmup: Schema.boolean().default(true).volatile().description('Прогревать и держать ACP-соединение при включении плагина, чтобы сократить ожидание первого чата; использует локальное состояние входа и не отправляет сообщения модели'),
  binaryPath: Schema.string().description('Путь к официальному исполняемому файлу agy-acp-server; пусто — разбор по AGY_ACP_BIN → кэш → автозагрузка'),
  autoDownload: Schema.boolean().default(true).description('Скачивать автоматически с dl.google.com, если локальный бинарник не найден (только https + официальный домен + запрет редиректов)'),
  extraArgs: Schema.array(Schema.string()).default([]).description('Дополнительные аргументы командной строки для ACP server'),
  acpVersion: Schema.string().default(DEFAULT_ACP_SERVER_VERSION).description('Версия ACP server для автозагрузки'),
  requestTimeoutMs: Schema.natural().default(30_000).description('Таймаут одного ACP-запроса по умолчанию (мс)'),
  handshakeTimeoutMs: Schema.natural().min(1000).default(120_000).description('Предел ожидания рукопожатия initialize (мс); холодный старт официального процесса (распаковка, антивирусное сканирование) может превысить 1 минуту'),
  authTimeoutMs: Schema.natural().default(300_000).description('Предел ожидания authenticate (требуется ручное завершение OAuth-авторизации в браузере), мс'),
  promptTimeoutMs: Schema.natural().default(1_800_000).description('Предел ожидания одного session/prompt (мс)'),
  bridgeParkSettleMs: Schema.natural().default(50).description('Окно агрегации параллельных MCP tools/call (мс)'),
  modelOverrides: Schema.dict(ModelOverrideSchema).default({}).volatile().description('Настройки каталога по ID модели (показывать, уровень рассуждений по умолчанию, отображаемое имя, сопоставление с официальным ID модели); действуют только на существующие модели каталога') as Schema<
    Record<string, ModelOverride>,
    Record<string, ModelOverride>,
    'volatile-defined'
  >,
  proxyUrl: Schema.string().volatile().description('Прокси выхода в сеть официального процесса, например http://127.0.0.1:7890 (без scheme считается http). Пусто — наследуется прокси хоста, прямое соединение только если хост тоже не настроен'),
  proxyBypass: Schema.string().volatile().description('Список исключений прокси через запятую, например example.internal,*.internal; CIDR не поддерживается. localhost/127.0.0.1/::1 исключаются всегда'),
  reuseSessions: Schema.boolean().default(true).volatile().description('Переиспользовать одну ACP-сессию: последующие раунды отправляют только новые сообщения; при сжатии/откате истории или смене модели и каталога инструментов сессия пересоздаётся автоматически. Отключено — новая сессия и полный повтор истории каждый раунд'),
  resumeSessions: Schema.boolean().default(false).volatile().description('После перезапуска пытаться восстановить прошлую ACP-сессию через session/load; зависит от способности loadSession агента, при сбое автоматическое пересоздание'),
  keepProcessAfterCancel: Schema.boolean().default(false).volatile().description('Сохранять официальный процесс после отмены пользователем: если в пределах льготного времени агент подтвердил остановку, отбрасывается только сессия и следующий раунд не требует холодного старта; по умолчанию выключено'),
  cancelGraceMs: Schema.natural().max(60_000).default(30_000).volatile().description('Предел ожидания подтверждения остановки агентом после отмены (мс); 0 — не ждать и сразу освободить'),
  idleRecycleMs: Schema.natural().max(3_600_000).default(300_000).volatile().description('Максимальное время простоя сохраняемого процесса (мс), по истечении освобождается; 0 — без предела. Значение по умолчанию 5 минут — политика освобождения ресурсов этого плагина, а не TTL кэша вышестоящего API'),
  proxyMode: Schema.boolean().default(false).volatile().description('Режим прокси (по умолчанию выключен): после включения генерация моделей идёт через маршрут прокси этого bundle напрямую к вышестоящему API (собственное состояние входа OAuth + идентичность линии agy), а официальный маршрут ACP снимается; выключение возвращает режим ACP'),
  cliQuotaEnabled: Schema.boolean().default(false).volatile().description('Разрешать получению квоты вызывать локальный agy CLI (по умолчанию выключено). Пока выключено, agy не запускается, квота тарифа берётся из встроенного прямого соединения, AI Credits не запрашиваются. После включения режим ACP запускает agy -p /usage и agy -p /credits; в режиме прокси квота тарифа по-прежнему берётся из аккаунта прокси, и только AI Credits вызывает agy -p /credits'),
})
