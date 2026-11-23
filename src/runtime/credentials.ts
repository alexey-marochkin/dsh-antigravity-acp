/**
 * Импорт состояния входа официального ACP server (`~/.gemini/antigravity-acp/`).
 *
 * ## Почему эти два файла готовит этот плагин
 *
 * Штатный способ входа официального server — браузерный OAuth (ACP `authenticate` + локальный колбэк).
 * Пользователь явно потребовал «не поднимать интерфейс входа», поэтому импортируются **учётные данные официального CLI, уже авторизованного на машине**:
 * состояние входа CLI лежит в `~/.gemini/antigravity-cli/antigravity-oauth-token` (этот модуль только читает его,
 * никогда не перезаписывает), а после обновления access token создаётся `acp_token.json`, который понимает ACP server.
 * Одновременно в `settings.json` пишется `auth.type = oauth-personal`, и server при запуске определяет способ
 * аутентификации из этого файла (замерено в журнале: `Selected auth method 'oauth-personal' inferred from
 * settings.json`), **поэтому запрос `authenticate` больше не нужен** — без интерактивного браузера он
 * висит бесконечно.
 *
 * ## Связь с песочницей DSH
 *
 * Каталог учётных данных находится в профиле пользователя (средний уровень целостности), поэтому вызывающий процесс должен иметь право записи. Если плагин работает вместе с хостом
 * с обычным уровнем целостности, проблем нет; если хост понижает права и плагина (Low), запись не удастся — этот модуль
 * сводит такую ситуацию к `ready: false` + `note`, вызывающий возвращается к браузерному входу, исключение не бросается.
 *
 * ## Красные линии
 *
 * - файл учётных данных CLI **только читается** и никогда не перезаписывается;
 * - полный token не попадает ни в журналы, ни в сообщения об ошибках;
 * - идентификаторы аккаунта и проекта не хардкодятся: `project_id` берётся только из существующего файла или из внедрённого резолвера.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir as osHomedir } from 'node:os'
import { join } from 'node:path'
import { parseTokenState, refreshAccessToken, resolveOAuthClient } from './quota.js'
import type { OAuthClientMeta, QuotaTokenState } from './quota.js'
import { redactSensitiveText } from './redact.js'

/** Каталог учётных данных (относительно home). */
export const ACP_HOME_SUBPATH = ['.gemini', 'antigravity-acp'] as const
/** Файл состояния входа CLI (источник только для чтения). */
export const CLI_TOKEN_SUBPATH = ['.gemini', 'antigravity-cli', 'antigravity-oauth-token'] as const
export const ACP_TOKEN_FILENAME = 'acp_token.json'
export const ACP_SETTINGS_FILENAME = 'settings.json'
export const ACP_TOKEN_URI = 'https://oauth2.googleapis.com/token'
/** Scope, нужные для состояния входа официального consumer (тот же источник, что у CLI). */
export const ACP_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/aicode',
] as const
/** id способа аутентификации, который ACP server выводит из settings.json. */
export const ACP_AUTH_TYPE = 'oauth-personal'

/** Каноническая форма `acp_token.json` (шесть полей CredentialInfo + необязательный кэш access token). */
export interface AcpCredentialDocument {
  client_id: string
  client_secret: string
  refresh_token: string
  token_uri: string
  scopes: readonly string[]
  project_id?: string
  /** access token в сериализованной форме google-auth; его наличие избавляет server от одного тихого обновления. */
  token?: string
  expiry?: string
}

export interface BuildAcpCredentialInput {
  client: OAuthClientMeta
  state: QuotaTokenState
  /** Известный id проекта; если неизвестен, опускается, и server сам разрешает его через loadCodeAssist. */
  projectId?: string
  tokenUri?: string
}

/*
 * project_id не хардкодится: идентификаторы аккаунта и проекта относятся к окружению пользователя и не могут попадать в продукт.
 * Значение передаётся только когда известно (наследовано из файла или выдано внедрённым резолвером); иначе опускается, и его разрешает сам server.
 */
export function buildAcpCredentialDocument(input: BuildAcpCredentialInput): AcpCredentialDocument {
  if (!input.state.refreshToken) {
    throw new Error('В состоянии входа нет refresh_token, невозможно создать acp_token.json')
  }
  const document: AcpCredentialDocument = {
    client_id: input.client.clientId,
    client_secret: input.client.clientSecret,
    refresh_token: input.state.refreshToken,
    token_uri: input.tokenUri ?? ACP_TOKEN_URI,
    scopes: [...ACP_SCOPES],
  }
  if (input.projectId) document.project_id = input.projectId
  if (input.state.accessToken) document.token = input.state.accessToken
  if (input.state.expiry) document.expiry = input.state.expiry
  return document
}

/** Форма settings.json: объявляется только способ аутентификации, поля пользователя (gcp и другие) не затрагиваются. */
export function buildAcpSettingsDocument(): { auth: { type: string } } {
  return { auth: { type: ACP_AUTH_TYPE } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Определяет, содержит ли существующий `acp_token.json` пригодные данные обновления (достаточно шести полей, token может отсутствовать). */
export function readAcpCredentialState(raw: unknown): {
  usable: boolean
  projectId?: string
  state: QuotaTokenState
} {
  const root = isRecord(raw) ? raw : {}
  const text = (key: string): string | undefined => {
    const value = root[key]
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }
  const state: QuotaTokenState = {
    accessToken: text('token'),
    refreshToken: text('refresh_token'),
    expiry: text('expiry'),
  }
  const usable =
    Boolean(text('client_id')) &&
    Boolean(text('client_secret')) &&
    Boolean(text('refresh_token')) &&
    Boolean(text('token_uri'))
  return { usable, projectId: text('project_id'), state }
}

/** Читает auth.type из существующего settings.json; отсутствие файла или неразборчивость дают undefined. */
export function readSettingsAuthType(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined
  const auth = raw.auth
  if (!isRecord(auth)) return undefined
  const type = auth.type
  return typeof type === 'string' && type.length > 0 ? type : undefined
}

export type AcpCredentialStatus = 'existing' | 'refreshed' | 'imported' | 'unavailable'

export interface AcpCredentialResult {
  /** true = состояние входа готово, вызывающий может пропустить ACP `authenticate`. */
  ready: boolean
  status: AcpCredentialStatus
  /** Итоговый действующий способ аутентификации в settings.json. */
  authType: string
  tokenPath: string
  settingsPath: string
  /** Был ли settings.json записан в этом вызове. */
  settingsWritten: boolean
  /** Причина сбоя (обезличена, token не содержит); при ready = true — undefined. */
  note?: string
}

export interface AcpCredentialDeps {
  homedir?: () => string
  env?: Readonly<Record<string, string | undefined>>
  /** Обновление access token; по умолчанию — OAuth-обновление из quota.ts. */
  refresh?: (state: QuotaTokenState, client: OAuthClientMeta) => Promise<QuotaTokenState>
  /** Разрешение метаданных OAuth client; по умолчанию через quota.ts (переопределение env → встроенное в официальный бинарник). */
  resolveClient?: (env: Readonly<Record<string, string | undefined>>) => Promise<OAuthClientMeta | undefined>
  /** Целевая версия ACP server (поиск распакованного официального бинарника в кэше); по умолчанию берётся версия по умолчанию. */
  acpVersion?: string
  /** Выбранный в настройках плагина путь к официальному CLI — для согласованного поиска метаданных OAuth client. */
  cliPath?: string
  /** Разрешение id проекта; по умолчанию не выполняется (project_id опускается, его разрешает сам server). */
  resolveProjectId?: (accessToken: string) => Promise<string | undefined>
  /** fetch для обновления (прокси плагина ставится в index.ts); по умолчанию глобальный fetch. */
  fetchImpl?: typeof fetch
  readFileImpl?: (path: string) => Promise<string>
  writeFileImpl?: (path: string, data: string) => Promise<void>
  mkdirImpl?: (path: string) => Promise<void>
  now?: () => number
  /** Если до истечения существующего access token меньше этого числа миллисекунд, он обновляется заранее. */
  freshnessMarginMs?: number
}

const DEFAULT_FRESHNESS_MARGIN_MS = 60_000

/**
 * Запись по умолчанию: временный файл в том же каталоге + rename, права файла 0600.
 *
 * В файле учётных данных есть refresh_token: на POSIX при стандартном umask он был бы читаем другим пользователям машины;
 * а падение в середине не должно оставлять обрезанный JSON, который официальный server прочтёт как битый. Windows игнорирует mode
 * и наследует ACL каталога пользователя.
 */
async function renameWithRetry(source: string, target: string, maxRetries = 3, delayMs = 50): Promise<void> {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      await rename(source, target)
      return
    } catch (error) {
      const code = (error as { code?: string })?.code
      const isLockError = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
      if (attempt < maxRetries && isLockError) {
        await new Promise((resolve) => setTimeout(resolve, delayMs * (attempt + 1)))
        continue
      }
      throw error
    }
  }
}

async function writeFileAtomic(path: string, data: string): Promise<void> {
  // Временное имя обязано быть уникальным: «pid + метка времени» совпадает, когда два worker одного процесса
  // в одну и ту же миллисекунду пишут один путь, второй затирает первый, и после успешного rename один получит ENOENT. 'wx' превращает
  // совпадение в явный сбой вместо тихой перезаписи (как в catalog-cache и session-map).
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, data, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await renameWithRetry(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

async function readJsonOrUndefined(
  path: string,
  read: (path: string) => Promise<string>,
): Promise<unknown> {
  try {
    return JSON.parse(await read(path)) as unknown
  } catch {
    return undefined
  }
}

/**
 * Читает JSON и различает «не читается (чаще всего файла нет)» и «существует, но не разбирается».
 * Для settings.json это важно: в первом случае файл можно создать, во втором у пользователя есть содержимое, и перезаписывать его целиком нельзя.
 */
async function readJsonState(
  path: string,
  read: (path: string) => Promise<string>,
): Promise<{ kind: 'missing' } | { kind: 'corrupt' } | { kind: 'ok'; value: unknown }> {
  let raw: string
  try {
    raw = await read(path)
  } catch {
    return { kind: 'missing' }
  }
  try {
    return { kind: 'ok', value: JSON.parse(raw) as unknown }
  } catch {
    return { kind: 'corrupt' }
  }
}

function tokenStillFresh(state: QuotaTokenState, nowMs: number, marginMs: number): boolean {
  if (!state.accessToken) return false
  if (!state.expiry) return true
  const expiry = Date.parse(state.expiry)
  if (Number.isNaN(expiry)) return true
  return expiry - nowMs > marginMs
}

/**
 * Готовит `acp_token.json` и `settings.json`. Исключения не бросаются: любой сбой подготовки сводится к
 * `ready: false`, и вызывающий возвращается к штатному браузерному входу официального процесса.
 */
export async function ensureAcpCredentials(deps: AcpCredentialDeps = {}): Promise<AcpCredentialResult> {
  const home = deps.homedir?.() ?? osHomedir()
  const env = deps.env ?? process.env
  const read = deps.readFileImpl ?? ((path: string) => readFile(path, 'utf8'))
  const write = deps.writeFileImpl ?? writeFileAtomic
  const makeDir = deps.mkdirImpl ?? ((path: string) => mkdir(path, { recursive: true }).then(() => undefined))
  const now = deps.now ?? Date.now
  const margin = deps.freshnessMarginMs ?? DEFAULT_FRESHNESS_MARGIN_MS
  const acpDir = join(home, ...ACP_HOME_SUBPATH)
  const tokenPath = join(acpDir, ACP_TOKEN_FILENAME)
  const settingsPath = join(acpDir, ACP_SETTINGS_FILENAME)
  const cliTokenPath = join(home, ...CLI_TOKEN_SUBPATH)

  const existingRaw = await readJsonOrUndefined(tokenPath, read)
  const existing = readAcpCredentialState(existingRaw)
  const settingsState = await readJsonState(settingsPath, read)
  const settingsRaw = settingsState.kind === 'ok' ? settingsState.value : undefined
  const settingsAuthType = readSettingsAuthType(settingsRaw)
  const authType = settingsAuthType ?? ACP_AUTH_TYPE

  const base: Omit<AcpCredentialResult, 'ready' | 'status' | 'settingsWritten' | 'note'> = {
    authType,
    tokenPath,
    settingsPath,
  }

  /*
   * Критерий деградации: при сбое обновления или записи, если на диске **уже есть** пригодные учётные данные с refresh_token,
   * состояние всё равно считается ready — официальный server сам выполнит тихое обновление (путь проверен),
   * и нет причин объявлять рабочее состояние входа нерабочим из-за сбоя нашего дополнительного обновления.
   * ready: false бывает только когда на диске действительно нет пригодных учётных данных, и тогда вызывающий уходит в браузерный вход.
   */
  const degrade = (note: string, settingsWritten: boolean): AcpCredentialResult =>
    existing.usable
      ? { ...base, ready: true, status: 'existing', settingsWritten, note }
      : { ...base, ready: false, status: 'unavailable', settingsWritten, note }

  // В settings.json дополняется только auth.type, существующее содержимое (включая поля gcp и иные способы аутентификации) уважается:
  // если файл есть, но auth.type отсутствует, выполняется слияние с существующими полями без полной перезаписи; если файл не разбирается, он не трогается.
  let settingsWritten = false
  if (settingsState.kind === 'corrupt') {
    return {
      ...base,
      ready: false,
      status: 'unavailable',
      settingsWritten: false,
      note: `settings.json (${settingsPath}) существует, но не является допустимым JSON; исходный файл сохранён без перезаписи — исправьте или удалите его и повторите`,
    }
  }
  if (settingsAuthType === undefined) {
    try {
      await makeDir(acpDir)
      const merged = isRecord(settingsRaw)
        ? { ...settingsRaw, auth: { ...(isRecord(settingsRaw.auth) ? settingsRaw.auth : {}), ...buildAcpSettingsDocument().auth } }
        : buildAcpSettingsDocument()
      await write(settingsPath, `${JSON.stringify(merged, null, 2)}\n`)
      settingsWritten = true
    } catch (error) {
      return {
        ...base,
        ready: false,
        status: 'unavailable',
        settingsWritten: false,
        note: `Не удалось записать settings.json: ${describeFsError(error)}`,
      }
    }
  }

  // Способ аутентификации, отличный от oauth-personal, выбирает пользователь, и учётные данные — не забота этого плагина.
  if (authType !== ACP_AUTH_TYPE) {
    return { ...base, ready: true, status: 'existing', settingsWritten }
  }

  // Существующий access token ещё свежий: используется как есть, файлы не меняются.
  if (existing.usable && tokenStillFresh(existing.state, now(), margin)) {
    return { ...base, ready: true, status: 'existing', settingsWritten }
  }

  // Нужно обновление: источник refresh_token — сначала существующий файл, затем состояние входа CLI.
  let source: AcpCredentialStatus = existing.usable ? 'refreshed' : 'imported'
  let state = existing.state
  if (!state.refreshToken) {
    const cliRaw = await readJsonOrUndefined(cliTokenPath, read)
    const cliState = parseTokenState(cliRaw)
    if (!cliState.refreshToken) {
      return {
        ...base,
        ready: false,
        status: 'unavailable',
        settingsWritten,
        note: 'Не найдено импортируемое официальное состояние входа (файла входа CLI нет или в нём нет refresh_token)',
      }
    }
    state = cliState
    source = 'imported'
  }

  let client: OAuthClientMeta | undefined
  try {
    client = deps.resolveClient
      ? await deps.resolveClient(env)
      : await resolveOAuthClient({
        env,
        cliPath: deps.cliPath,
        ...(deps.acpVersion === undefined ? {} : { acpVersion: deps.acpVersion }),
      })
  } catch {
    client = undefined
  }
  if (!client) {
    return degrade(
      'Не удалось определить идентификатор официального OAuth-клиента (можно задать AGY_OAUTH_CLIENT_ID / AGY_OAUTH_CLIENT_SECRET)',
      settingsWritten,
    )
  }

  // Цепочка кандидатов обновления: сначала существующий refresh_token; при сбое (обычно отзыв или invalid_grant)
  // делается ещё одна попытка с текущим состоянием входа официального CLI — после повторного входа в CLI оно новое, и не стоит
  // объявлять его непригодным только из-за устаревшего token в acp_token.json.
  const doRefresh = (candidate: QuotaTokenState, meta: OAuthClientMeta): Promise<QuotaTokenState> =>
    deps.refresh ? deps.refresh(candidate, meta) : refreshWithDefaults(candidate, meta, env, deps.fetchImpl)
  let refreshed: QuotaTokenState | undefined
  let refreshError: unknown
  try {
    refreshed = await doRefresh(state, client)
  } catch (error) {
    refreshError = error
    const cliState = parseTokenState(await readJsonOrUndefined(cliTokenPath, read))
    if (cliState.refreshToken && cliState.refreshToken !== state.refreshToken) {
      try {
        refreshed = await doRefresh(cliState, client)
        source = 'imported'
      } catch (fallbackError) {
        refreshError = fallbackError
      }
    }
  }
  if (!refreshed) {
    return degrade(`Не удалось обновить access token: ${describeFsError(refreshError)}`, settingsWritten)
  }

  // project_id берётся по порядку: существующий файл, затем внедрённый резолвер (по умолчанию не разрешается, его разрешает сам server).
  let projectId = existing.projectId
  if (!projectId && deps.resolveProjectId && refreshed.accessToken) {
    try {
      projectId = await deps.resolveProjectId(refreshed.accessToken)
    } catch {
      projectId = undefined
    }
  }

  try {
    await makeDir(acpDir)
    const document = buildAcpCredentialDocument({ client, state: refreshed, projectId })
    await write(tokenPath, `${JSON.stringify(document, null, 2)}\n`)
  } catch (error) {
    return degrade(`Не удалось записать acp_token.json: ${describeFsError(error)}`, settingsWritten)
  }
  return { ...base, ready: true, status: source, settingsWritten }
}

/** Реализация обновления по умолчанию: OAuth-обновление из quota.ts. */
async function refreshWithDefaults(
  state: QuotaTokenState,
  client: OAuthClientMeta,
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl?: typeof fetch,
): Promise<QuotaTokenState> {
  return refreshAccessToken(state, client, { env, ...(fetchImpl ? { fetchImpl } : {}) })
}

/** В текст ошибки попадают только тип и сообщение, фрагменты token никогда не выводятся. */
function describeFsError(error: unknown): string {
  return redactSensitiveText(error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 200)
}
