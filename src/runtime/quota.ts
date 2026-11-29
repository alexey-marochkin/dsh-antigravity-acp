/**
 * Получение квоты тарифа Antigravity (Cloud Code Assist quota summary).
 *
 * Слой данных (2026-10-16 пользователь явно выбрал вариант A, ослабив ограничение «bundle не читает учётные данные OAuth»):
 * 1. читается состояние входа официального CLI `~/.gemini/antigravity-cli/antigravity-oauth-token`;
 * 2. при истечении access token его refresh_token используется для обновления на token-эндпоинте Google OAuth
 *    (метаданные client берутся из официального бинарника или из переменных AGY_OAUTH_CLIENT_ID/SECRET);
 * 3. вызываются `loadCodeAssist` → `retrieveUserQuotaSummary` Cloud Code Assist.
 *
 * Границы (намеренно сдержанные):
 * - **учётные данные только читаются и никогда не пишутся обратно**: обновлённый access token живёт только в памяти и не меняет файл входа CLI;
 * - любое сообщение об ошибке перед попаданием в снимок или журнал проходит `redactSensitiveText`, поэтому материал token
 *   не попадает ни в возвращаемое значение, ни в текст ошибки, ни в диагностику;
 * - сбой не пробрасывается исключением, а возвращает снимок `status: 'error'`, чтобы UI показал читаемую причину.
 *
 * Форма API взята из **фактов** официального протокола и публичных реализаций (эндпоинты, имена полей, remainingFraction
 * в диапазоне 0..1), код — оригинальная реализация этого проекта.
 */
import { readFile, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  ANTIGRAVITY_CLIENT_ID,
  ANTIGRAVITY_CLIENT_SECRET,
  buildAntigravityHarnessBootstrapHeaders,
} from '@cortexkit/antigravity-auth-core'
import { redactSensitiveText } from './redact.js'
import { resolveInstallRoot, versionCachePaths, DEFAULT_ACP_SERVER_VERSION } from './binary.js'
import { agyCliCandidates } from './agy-cli.js'

/** Префикс внутренних эндпоинтов Cloud Code Assist (метод дописывается через `:method`, POST JSON). */
export const CODE_ASSIST_BASE_URL = 'https://daily-cloudcode-pa.googleapis.com/v1internal'
/** Token-эндпоинт Google OAuth 2.0 (обновление access token). */
export const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'
/** Файл состояния входа официального CLI (только чтение). */
export const TOKEN_SUBPATH = ['.gemini', 'antigravity-cli', 'antigravity-oauth-token'] as const

/** За сколько миллисекунд до истечения токен считается «истекающим» и обновляется. */
export const TOKEN_EXPIRY_MARGIN_MS = 60_000
/** Время кэширования снимка квоты в памяти (мс). */
export const QUOTA_CACHE_MS = 300_000
/**
 * Предел одного HTTP-запроса (обновление token и запросы Cloud Code Assist), мс.
 *
 * Без него «прокси недоступен / сеть зависла» превращается в вечный сбой: `quota-remote` объединяет конкурентные
 * `read()` в один незавершённый promise, и зависший запрос держит индикатор квоты в состоянии
 * «чтение», ручное обновление тоже не помогает (оно ждёт тот же promise).
 */
export const QUOTA_HTTP_TIMEOUT_MS = 20_000

export type QuotaErrorCode =
  | 'token-missing'
  | 'token-expired'
  | 'refresh-unavailable'
  | 'refresh-failed'
  | 'request-failed'
  | 'bad-response'
  | 'not-fetched'

/** Одно окно квоты (например, «5 часов», «еженедельно»). */
export interface QuotaBucket {
  name: string
  description?: string
  /** Семантический идентификатор окна (официальное поле window, например `5h`). */
  window?: string
  /** Доля остатка, 0..1; отсутствует, если официальная сторона её не сообщила. */
  remainingFraction?: number
  /** Процент остатка (remainingFraction * 100, два знака). */
  remainingPct?: number
  /** Время сброса квоты (ISO 8601). */
  resetTime?: string
  disabled: boolean
}

/** Группа квоты (например, группа «модели Gemini»). */
export interface QuotaGroup {
  name: string
  description?: string
  buckets: QuotaBucket[]
}

/** Отдельный снимок официальных AI Credits; неизвестное или неудачное состояние никогда не выдаётся за нулевой баланс. */
export interface CreditsSnapshot {
  status: 'ok' | 'unavailable' | 'error'
  updatedAt: string
  remainingCredits?: number
  planName?: string
  stale?: boolean
  staleReason?: string
  error?: { code: 'cli-disabled' | 'cli-unavailable' | 'no-credit-info' | 'unsupported' | 'request-failed' | 'bad-response'; message: string }
}

/** Снимок квоты: при успехе есть groups/plan, при сбое — error; у credits свой статус. */
export interface QuotaSnapshot {
  status: 'ok' | 'error'
  /** Время получения данных (ISO 8601). */
  updatedAt: string
  /** Текущее обновление не удалось, показаны данные прошлого успешного (`staleReason` объясняет причину). */
  stale?: boolean
  staleReason?: string
  /** Имя уровня подписки (paidTier/currentTier.name из loadCodeAssist). */
  plan?: string
  groups: QuotaGroup[]
  /** Публичная модель, запрошенная индикатором, и фактическая модель маршрута; только для выбора нужной группы квоты. */
  requestedModel?: string
  routeModel?: string
  credits?: CreditsSnapshot
  error?: { code: QuotaErrorCode; message: string }
}

/** Из файла состояния входа читаются только эти поля, остальные (`id_token` и подобные) не читаются и не используются. */
export interface QuotaTokenState {
  accessToken?: string
  refreshToken?: string
  expiry?: string
}

/** Метаданные OAuth-клиента (публичный идентификатор официального клиента, а не учётные данные пользователя). */
export interface OAuthClientMeta {
  clientId: string
  clientSecret: string
}

/** Зависимости получения данных: все внедряются, в тестах подставляются заглушки, реальная сеть и учётные данные не затрагиваются. */
export interface QuotaDeps {
  fetchImpl?: typeof fetch
  readFileImpl?: (path: string) => Promise<string>
  env?: Readonly<Record<string, string | undefined>>
  now?: () => number
  homedir?: () => string
  cacheDir?: string
  /** Корень установки исполняемого файла; отделён от cacheDir данных моделей и квоты. */
  installRoot?: string
  /** Явно выбранный в настройках путь к официальному CLI; важнее переменных окружения и PATH. */
  cliPath?: string
  /** Кандидатные пути официального бинарника (для извлечения метаданных OAuth client). */
  binaryPaths?: readonly string[]
  /**
   * Целевая версия ACP server (по ней в каталоге кэша ищется распакованный официальный бинарник).
   * По умолчанию {@link DEFAULT_ACP_SERVER_VERSION}.
   */
  acpVersion?: string
  baseUrl?: string
  tokenUrl?: string
  /** Предел одного HTTP-запроса (мс); по умолчанию {@link QUOTA_HTTP_TIMEOUT_MS}. */
  httpTimeoutMs?: number
}

function defaultReadFile(path: string): Promise<string> {
  return readFile(path, 'utf8')
}

/**
 * Читает официальный бинарник для извлечения метаданных client регулярным выражением: декодирование latin1.
 * Искомые строки целиком ASCII, latin1 отображает байт в байт, результат эквивалентен utf8; но utf8 на бинарнике
 * в 200 МБ занимает ~700 мс (замерено), а latin1 — только ~60 мс.
 */
function defaultReadBinary(path: string): Promise<string> {
  return readFile(path, 'latin1')
}

/**
 * Фактически действующий таймаут запроса (мс). Неположительное значение считается «не задано» и заменяется значением по умолчанию.
 *
 * Вариант «0 = отключить таймаут» не поддерживается: без него конкурентные read() снова сольются в один зависший
 * незавершённый promise, и индикатор квоты навсегда застрянет в чтении — именно эту неисправность и устраняет таймаут.
 */
function effectiveTimeoutMs(deps: QuotaDeps): number {
  const configured = deps.httpTimeoutMs
  return configured !== undefined && configured > 0 ? configured : QUOTA_HTTP_TIMEOUT_MS
}

/**
 * Сигнал таймаута запроса. Во всех хостовых Node есть `AbortSignal.timeout`; заглушке fetch в тестах
 * сигнал не нужен, она и так возвращает результат сразу.
 */
function timeoutSignal(deps: QuotaDeps): AbortSignal {
  return AbortSignal.timeout(effectiveTimeoutMs(deps))
}

/** Миллисекунды в читаемую длительность: меньше 1 с показывается в миллисекундах, чтобы не было «больше 0 секунд». */
function formatTimeout(ms: number): string {
  return ms >= 1_000 ? `${Math.round(ms / 1_000)} с` : `${ms} мс`
}

/** Таймауты и сетевые исключения сводятся к читаемому тексту; URL запроса (может содержать userinfo) не включается. */
function describeRequestError(method: string, error: unknown, deps: QuotaDeps): string {
  // `AbortSignal.timeout()` бросает TimeoutError; AbortError может прийти от активной отмены
  // вызывающим. Оба не должны выдаваться за «таймаут», иначе поиск уйдёт в сеть и пропустит реальный источник отмены.
  if (error instanceof Error && error.name === 'TimeoutError') {
    return `${method}: запрос не завершился за ${formatTimeout(effectiveTimeoutMs(deps))}; проверьте сеть или настройки прокси`
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return `${method}: запрос прерван до завершения`
  }
  return `Запрос ${method} не удался: ${describeError(error)}`
}

/** Разбирает файл состояния входа: поддерживает вложенную форму `token.{...}` и плоскую историческую форму. */
export function parseTokenState(raw: unknown): QuotaTokenState {
  const root = isRecord(raw) ? raw : {}
  const token = isRecord(root.token) ? root.token : root
  const pick = (key: string): string | undefined => {
    const value = token[key]
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }
  const outer = (key: string): string | undefined => {
    const value = root[key]
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }
  // В плоской форме token === root, `pick` уже покрывает внешний уровень; повторный поиск был бы дублированием.
  // Все три поля идут одним путём, иначе оптимизирован был бы только accessToken, а два других запрашивались бы дважды.
  const readOuter = (key: string): string | undefined => (token === root ? undefined : outer(key))
  const first = (nested: string, flat: string): string | undefined => pick(nested) ?? readOuter(flat)
  return {
    accessToken: pick('access_token') ?? pick('AccessToken') ?? readOuter('access_token') ?? readOuter('AccessToken'),
    refreshToken: first('refresh_token', 'refresh_token'),
    expiry: first('expiry', 'expiry'),
  }
}

/** Можно ли ещё использовать напрямую (без expiry токен считается неистекающим; запасной вариант — отказ запроса у вызывающего). */
export function isTokenUsable(state: QuotaTokenState, nowMs: number, marginMs = TOKEN_EXPIRY_MARGIN_MS): boolean {
  if (!state.accessToken) return false
  if (!state.expiry) return true
  const expiresAt = Date.parse(state.expiry)
  if (Number.isNaN(expiresAt)) return true
  return expiresAt - nowMs > marginMs
}

/** Извлекает метаданные client из текста официального бинарника (регулярное выражение компилируется на месте, без модульного глобального состояния); если не найдено — undefined (значения не угадываются). */
export function parseOAuthClientFromBinary(text: string): OAuthClientMeta | undefined {
  const ids: string[] = text.match(/\d+-[a-z0-9]+\.apps\.googleusercontent\.com/g) ?? []
  const secrets: string[] = text.match(/GOCSPX-[A-Za-z0-9_-]{28}/g) ?? []
  if (ids.length === 0 || secrets.length === 0) return undefined
  // В официальной поставке могут быть упакованы несколько наборов client (в agy 1.5.9 Linux замерено три: Gemini CLI,
  // antigravity и другие внутренние клиенты). Сопоставление по позиции в реальном бинарнике ненадёжно: выбранная пара
  // приводит к `invalid_client` / `unauthorized_client` от OAuth-эндпоинта, что выглядит как «401 при обновлении».
  // В аудированной реализации этот Antigravity client и есть используемый в этой цепочке; если обе половины на месте, приоритет у него;
  // иначе сохраняется исходное сопоставление по позиции, без выдумывания.
  if (ids.includes(ANTIGRAVITY_CLIENT_ID) && secrets.includes(ANTIGRAVITY_CLIENT_SECRET)) {
    return { clientId: ANTIGRAVITY_CLIENT_ID, clientSecret: ANTIGRAVITY_CLIENT_SECRET }
  }
  // Последний client id из того же источника, что и официальный CLI, скорее всего и используется сейчас.
  const clientId = ids[ids.length - 1] as string
  // При наличии нескольких наборов метаданных пары строятся по «соседству вхождения», нельзя брать первый secret:
  // иначе id/secret окажутся от разных client, и OAuth-эндпоинт отклонит обновление.
  // При одном наборе метаданных (в официальном CLI замерено именно так) правило вырождается в прямое попадание.
  const anchor = text.lastIndexOf(clientId)
  // Один и тот же secret может встречаться в бинарнике неоднократно (общий для нескольких client или дублирован при упаковке):
  // только первое вхождение может оказаться до anchor, и тот набор ошибочно сочтут «до id». Поэтому сначала ищется
  // вхождение после anchor, и лишь затем — первое вхождение.
  const positions = secrets.map((secret) => {
    const afterAnchor = text.indexOf(secret, anchor + 1)
    return { secret, at: afterAnchor >= 0 ? afterAnchor : text.indexOf(secret) }
  })
  // В одном наборе secret идёт сразу за id; при нескольких берётся первый secret после этого id в порядке документа,
  // и только если после него ничего нет — последний перед ним (редкая форма упаковки, где есть только secret).
  const after = positions.filter((entry) => entry.at > anchor).sort((a, b) => a.at - b.at)[0]
  const chosen = after ?? positions.filter((entry) => entry.at >= 0).sort((a, b) => b.at - a.at)[0]
  return chosen === undefined ? undefined : { clientId, clientSecret: chosen.secret }
}

/**
 * Разрешает метаданные OAuth client: сначала переменные окружения, затем сканирование официального бинарника.
 * Если не найдено ни там, ни там — undefined, и вызывающий сообщает «невозможно обновить token»; client не выдумывается.
 */
export async function resolveOAuthClient(deps: QuotaDeps = {}): Promise<OAuthClientMeta | undefined> {
  const env = deps.env ?? process.env
  const clientId = env.AGY_OAUTH_CLIENT_ID?.trim()
  const clientSecret = env.AGY_OAUTH_CLIENT_SECRET?.trim()
  if (clientId && clientSecret) return { clientId, clientSecret }
  const readFileImpl = deps.readFileImpl ?? defaultReadBinary
  for (const candidate of await candidateBinaryPaths(deps)) {
    try {
      const text = await readFileImpl(candidate)
      const meta = parseOAuthClientFromBinary(text)
      if (meta) return meta
    } catch {
      // Если прочитать не удалось, пробуется следующий кандидат; сбой извлечения не фатален.
    }
  }
  return undefined
}

/** Кандидаты официального бинарника: agy_acp_server из кэша и локальный официальный agy CLI.
 *
 * Замерено (2026-10-16, эта машина): метаданные OAuth client поставляются только с **agy CLI**,
 * в `agy_acp_server.exe` их нет; поэтому сканируются оба источника, а при неудаче сообщается
 * `refresh-unavailable`, и client не угадывается.
 */
async function candidateBinaryPaths(deps: QuotaDeps): Promise<string[]> {
  if (deps.binaryPaths) return [...deps.binaryPaths]
  const home = (deps.homedir ?? homedir)()
  const env = deps.env ?? process.env
  const installRoot = deps.installRoot ?? resolveInstallRoot(env, process.platform, () => home)
  const { extractDir } = versionCachePaths(installRoot, deps.acpVersion ?? DEFAULT_ACP_SERVER_VERSION)
  const names = process.platform === 'win32'
    ? ['agy.exe', 'agy_acp_server.exe', 'agy-acp-server.exe']
    : ['agy', 'agy_acp_server.par', 'agy_acp_server', 'agy-acp-server']
  // Метаданные client несёт только официальный agy CLI, он идёт первым; ACP server из кэша — лишь резерв
  // (его лишнее сканирование каждый раз читает 80 МБ и больше).
  const out = [...agyCliCandidates(env, home, deps.cliPath)]
  if (env.AGY_ACP_BIN?.trim()) out.push(env.AGY_ACP_BIN.trim())
  const scan = async (directory: string, depth: number): Promise<void> => {
    try {
      const entries = await readdir(directory, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isFile() && names.includes(entry.name)) out.push(join(directory, entry.name))
        else if (entry.isDirectory() && depth < 2) await scan(join(directory, entry.name), depth + 1)
      }
    } catch {
      // Каталога кэша нет: пропускаем.
    }
  }
  await scan(extractDir, 0)
  return [...new Set(out)]
}

/** Обновляет access_token по refresh_token (используется только в памяти, в файл входа не пишется). */
export async function refreshAccessToken(
  state: QuotaTokenState,
  client: OAuthClientMeta,
  deps: QuotaDeps = {},
): Promise<QuotaTokenState> {
  if (!state.refreshToken) {
    throw new QuotaError('token-expired', 'В состоянии входа нет refresh_token, обновление невозможно')
  }
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const tokenUrl = deps.tokenUrl ?? OAUTH_TOKEN_URL
  const body = new URLSearchParams({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: state.refreshToken,
  })
  let response: Response
  try {
    response = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: timeoutSignal(deps),
    })
  } catch (error) {
    // tokenUrl в сообщение не попадает: URL не содержит учётных данных, но в тексте ошибки остаётся только действенная информация.
    throw new QuotaError('refresh-failed', describeRequestError('обновление access token', error, deps))
  }
  if (!response.ok) {
    throw new QuotaError('refresh-failed', `Не удалось обновить access token (HTTP ${response.status})`, response.status)
  }
  const payload = await readJson(response)
  const issued = isRecord(payload) ? payload : {}
  const accessToken = typeof issued.access_token === 'string' ? issued.access_token : undefined
  if (!accessToken) {
    throw new QuotaError('refresh-failed', 'В ответе обновления нет access_token')
  }
  const expiresIn = typeof issued.expires_in === 'number' ? issued.expires_in : 3600
  return {
    accessToken,
    refreshToken: typeof issued.refresh_token === 'string' ? issued.refresh_token : state.refreshToken,
    expiry: new Date((deps.now ?? Date.now)() + expiresIn * 1000).toISOString(),
  }
}

/** Сбой получения данных с кодом ошибки; в message нет учётных данных. */
export class QuotaError extends Error {
  readonly code: QuotaErrorCode
  /**
   * HTTP-статус апстрима (обновление token и запросы Cloud Code Assist).
   *
   * Решение «после 401/403 обновить и повторить» принимается по этому полю, а не по совпадению с message:
   * текст меняется в любой момент, и одна правка молча отключит повтор. У не-HTTP сбоев (сеть, JSON, отсутствующее поле)
   * значение undefined.
   */
  readonly status: number | undefined

  constructor(code: QuotaErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'QuotaError'
    this.code = code
    this.status = status
  }
}

/** Из ответа `loadCodeAssist` используются только id проекта и имя уровня. */
export interface CodeAssistProject {
  projectId: string
  plan?: string
}

/** Получает проект Code Assist и уровень подписки. */
export async function loadCodeAssist(accessToken: string, deps: QuotaDeps = {}): Promise<CodeAssistProject> {
  const payload = await postCodeAssist('loadCodeAssist', { metadata: { ideType: 'ANTIGRAVITY' } }, accessToken, deps)
  const projectId = typeof payload.cloudaicompanionProject === 'string' ? payload.cloudaicompanionProject : ''
  if (!projectId) {
    throw new QuotaError('bad-response', 'loadCodeAssist не вернул cloudaicompanionProject')
  }
  const tiers = [payload.paidTier, payload.currentTier]
  const plan = tiers
    .map((tier) => (isRecord(tier) && typeof tier.name === 'string' ? tier.name : undefined))
    .find((name) => name)
  return { projectId, ...(plan === undefined ? {} : { plan }) }
}

/** Разбирает ответ сводки квоты (groups/buckets). */
export function parseQuotaSummary(raw: unknown): QuotaGroup[] {
  const root = isRecord(raw) ? raw : {}
  const rawGroups = Array.isArray(root.groups) ? root.groups : []
  return rawGroups.filter(isRecord).map((group) => {
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : []
    return {
      name: firstString(group.displayName) ?? 'Квота',
      ...(firstString(group.description) === undefined ? {} : { description: firstString(group.description) }),
      buckets: rawBuckets.filter(isRecord).map((bucket) => {
        const fraction = normalizeFraction(bucket.remainingFraction)
        return {
          name: firstString(bucket.displayName) ?? firstString(bucket.bucketId) ?? 'Квота',
          ...(firstString(bucket.description) === undefined ? {} : { description: firstString(bucket.description) }),
          ...(firstString(bucket.window) === undefined ? {} : { window: firstString(bucket.window) }),
          ...(fraction === undefined ? {} : { remainingFraction: fraction, remainingPct: Math.round(fraction * 10000) / 100 }),
          ...(firstString(bucket.resetTime) === undefined ? {} : { resetTime: firstString(bucket.resetTime) }),
          disabled: bucket.disabled === true,
        }
      }),
    }
  })
}

/** Получает снимок квоты (кэш в памяти + обновление истёкшего token + один повтор после 401/403). */
export async function fetchQuotaSnapshot(
  cache: { value?: QuotaSnapshot; at?: number },
  deps: QuotaDeps = {},
): Promise<QuotaSnapshot> {
  const now = deps.now ?? Date.now
  const cached = cache.value
  if (cached && cache.at !== undefined && now() - cache.at < QUOTA_CACHE_MS && cached.status === 'ok') {
    return cached
  }
  const snapshot = await fetchQuotaSnapshotUncached(deps)
  cache.value = snapshot
  cache.at = now()
  return snapshot
}

async function fetchQuotaSnapshotUncached(deps: QuotaDeps): Promise<QuotaSnapshot> {
  const now = deps.now ?? Date.now
  const stamp = () => new Date(now()).toISOString()
  try {
    const readFileImpl = deps.readFileImpl ?? defaultReadFile
    const home = (deps.homedir ?? homedir)()
    const tokenPath = join(home, ...TOKEN_SUBPATH)
    let state: QuotaTokenState
    try {
      state = parseTokenState(JSON.parse(await readFileImpl(tokenPath)))
    } catch (error) {
      const missing = typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
      return failure(stamp(), 'token-missing', missing
        ? 'Для квоты нужен отдельный вход в Antigravity CLI (agy). Вход в ACP и прогрев его не заменяют. Войдите в agy под тем же аккаунтом, проверьте /usage и снова нажмите «Запросить квоту».'
        : 'Не удалось прочитать данные входа Antigravity CLI. Проверьте вход и команду /usage в agy, затем повторите запрос квоты.')
    }
    if (!state.accessToken && !state.refreshToken) {
      return failure(stamp(), 'token-missing', 'В состоянии входа официального CLI нет пригодного token; сначала войдите в Antigravity')
    }
    if (!isTokenUsable(state, now())) {
      const client = await resolveOAuthClient(deps)
      if (!client) {
        return failure(stamp(), 'refresh-unavailable', 'access token истёк, а метаданные OAuth client получить не удалось (можно задать AGY_OAUTH_CLIENT_ID/SECRET)')
      }
      try {
        state = await refreshAccessToken(state, client, deps)
      } catch (error) {
        return failure(stamp(), 'refresh-failed', describeError(error))
      }
    }
    const accessToken = state.accessToken as string
    try {
      const project = await loadCodeAssist(accessToken, deps)
      const summary = await postCodeAssist('retrieveUserQuotaSummary', { project: project.projectId }, accessToken, deps)
      return {
        status: 'ok',
        updatedAt: stamp(),
        ...(project.plan === undefined ? {} : { plan: project.plan }),
        groups: parseQuotaSummary(summary),
      }
    } catch (error) {
      // 401/403: token отклонён апстримом (может истечь сразу после обновления) — обновляем и повторяем один раз.
      if (error instanceof QuotaError && error.code === 'request-failed'
        && (error.status === 401 || error.status === 403)) {
        return retryAfterRefresh(state, stamp, deps)
      }
      return failure(stamp(), errorCodeOf(error), describeError(error))
    }
  } catch (error) {
    return failure(stamp(), errorCodeOf(error), describeError(error))
  }
}

async function retryAfterRefresh(
  state: QuotaTokenState,
  stamp: () => string,
  deps: QuotaDeps,
): Promise<QuotaSnapshot> {
  try {
    const client = await resolveOAuthClient(deps)
    if (!client) return failure(stamp(), 'refresh-unavailable', 'Запрос отклонён (401/403), и метаданные OAuth client получить не удалось')
    const refreshed = await refreshAccessToken(state, client, deps)
    const project = await loadCodeAssist(refreshed.accessToken as string, deps)
    const summary = await postCodeAssist(
      'retrieveUserQuotaSummary',
      { project: project.projectId },
      refreshed.accessToken as string,
      deps,
    )
    return {
      status: 'ok',
      updatedAt: stamp(),
      ...(project.plan === undefined ? {} : { plan: project.plan }),
      groups: parseQuotaSummary(summary),
    }
  } catch (error) {
    return failure(stamp(), errorCodeOf(error), describeError(error))
  }
}

async function postCodeAssist(
  method: string,
  payload: Record<string, unknown>,
  accessToken: string,
  deps: QuotaDeps,
): Promise<Record<string, unknown>> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const base = (deps.baseUrl ?? CODE_ASSIST_BASE_URL).replace(/\/+$/, '')
  // Cloud Code Assist определяет клиента по сетевой идентичности вызывающего: если отправлен только `metadata.ideType`, апстрим возвращает
  // HTTP 200 без `cloudaicompanionProject` и с
  // `UNSUPPORTED_CLIENT` в ineligibleTiers (замерено 2026-11-17). Если переиспользовать заголовки линии agy,
  // уже используемые режимом прокси (User-Agent + Accept-Encoding), тот же аккаунт нормально возвращает проект и тариф.
  const headers: Record<string, string> = {
    ...buildAntigravityHarnessBootstrapHeaders(accessToken),
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  let response: Response
  try {
    response = await fetchImpl(`${base}:${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: timeoutSignal(deps),
    })
  } catch (error) {
    throw new QuotaError('request-failed', describeRequestError(method, error, deps))
  }
  if (!response.ok) {
    throw new QuotaError('request-failed', `${method}: ошибка (HTTP ${response.status})`, response.status)
  }
  const body = await readJson(response)
  return isRecord(body) ? body : {}
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    throw new QuotaError('bad-response', 'Ответ не является допустимым JSON')
  }
}

function failure(updatedAt: string, code: QuotaErrorCode, message: string): QuotaSnapshot {
  return { status: 'error', updatedAt, groups: [], error: { code, message: redactSensitiveText(message) } }
}

function errorCodeOf(error: unknown): QuotaErrorCode {
  return error instanceof QuotaError ? error.code : 'request-failed'
}

function describeError(error: unknown): string {
  return redactSensitiveText(error instanceof Error ? error.message : String(error))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function normalizeFraction(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (value < 0 || value > 1) return undefined
  return value
}
