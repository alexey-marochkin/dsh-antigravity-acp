/**
 * **Только для чтения** канал данных официального CLI `agy`: квота тарифа (`-p /usage`) и список моделей
 * (`models`); AI Credits (`-p /credits`) использует CliRun этого модуля, см. credits.ts.
 *
 * Границы разрешения (явно одобрено пользователем 2026-10-16): послабление «не оборачивать agy CLI» **только для чтения
 * данных**. Модуль делает только две вещи:
 * - `-p /usage --output-format json`: slash-команду CLI обрабатывает локально (замерено:
 *   `num_turns: 0`, `total_tokens: 0`, ни одного хода модели);
 * - `models`: перечисляет официальные id и имена моделей.
 *
 * Диалоги не отправляются, файлы не пишутся, учётные данные не читаются и не пишутся. Дочерние процессы идут только через службу subprocess
 * DSH (инъекция через {@link CliRun}, без child_process), а сбои сводятся к читаемой ошибке.
 */
import { homedir } from 'node:os'
import { dirname, posix, win32 } from 'node:path'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { redactSensitiveText } from './redact.js'
import { ambientProxyEnv, buildProxyEnv } from './proxy-env.js'
import type { ProxySettings } from './proxy-env.js'
import type { QuotaBucket, QuotaGroup, QuotaSnapshot } from './quota.js'

/** Результат одного вызова CLI только для чтения (реализуется хостом через ctx.subprocess). */
export interface CliRunResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

export interface CliRunRequest {
  argv: readonly string[]
  timeoutMs?: number
}

export type CliRun = (request: CliRunRequest) => Promise<CliRunResult>

/** Таймаут по умолчанию: CLI при старте обновляет вход и конфигурацию, холодный старт занимает секунды. */
export const AGY_CLI_TIMEOUT_MS = 45_000

/** Приоритет кандидатов CLI: явная настройка, переопределение окружением, абсолютные каталоги PATH, стандартные места установки платформ. */
export function agyCliCandidates(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  explicitPath?: string,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const override = explicitPath?.trim() || env.AGY_CLI_BIN?.trim()
  if (override) return [override]
  const paths = platform === 'win32' ? win32 : posix
  const executable = platform === 'win32' ? 'agy.exe' : 'agy'
  const searchPath = Object.entries(env).find(([key]) => platform === 'win32' ? key.toLowerCase() === 'path' : key === 'PATH')?.[1]
  // Пустые записи и относительные каталоги пропускаются, чтобы не загрузить одноимённый файл из текущего рабочего каталога.
  const fromPath = (searchPath ?? '').split(paths.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter((entry) => paths.isAbsolute(entry))
    .map((entry) => paths.join(entry, executable))
  const localAppData = env.LOCALAPPDATA?.trim()
  const defaults = platform === 'win32'
    ? [...(localAppData ? [win32.join(localAppData, 'agy', 'bin', 'agy.exe')] : []), win32.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe')]
    : [posix.join(home, '.local', 'bin', 'agy'), posix.join(home, 'bin', 'agy')]
  return [...new Set([...fromPath, ...defaults])]
}

/** Сбой получения данных CLI (текст ошибки обезличен, учётных данных нет). */
export class AgyCliError extends Error {
  readonly code: 'cli-missing' | 'cli-failed' | 'cli-bad-output'
  constructor(code: 'cli-missing' | 'cli-failed' | 'cli-bad-output', message: string) {
    super(redactSensitiveText(message))
    this.name = 'AgyCliError'
    this.code = code
  }
}

/**
 * Разбор вывода `agy models`: в каждой строке `id<TAB>имя`.
 * Пустые строки пропускаются; при отсутствии имени подставляется id, имя не выдумывается.
 */
export function parseAgyModels(text: string): Array<{ id: string; name: string }> {
  const out: Array<{ id: string; name: string }> = []
  const seen = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const tab = trimmed.indexOf('\t')
    const id = (tab === -1 ? trimmed : trimmed.slice(0, tab)).trim()
    const name = (tab === -1 ? '' : trimmed.slice(tab + 1)).trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: name || id })
  }
  return out
}

/** Уровни интенсивности рассуждений (суффикс официального id модели), от слабого к сильному. */
export const AGY_REASONING_EFFORTS = ['low', 'medium', 'high'] as const
export type AgyReasoningEffort = (typeof AGY_REASONING_EFFORTS)[number]

/**
 * Суффиксы уровней, которые могут встретиться в каталоге. `xhigh` — уровень «распознаётся, но не маршрутизируется»: официальный 1.5.x
 * добавил `-xhigh` для Gemini 4 Hydrogen; если клиент знает только три уровня, этот id попадёт в выбор моделей как
 * отдельное семейство, но reasoning на стороне хоста принимает только low/medium/high, и его показ приведёт к
 * отказу вызова с UNSUPPORTED_REASONING_EFFORT после выбора.
 *
 * Поэтому: он распознаётся (сворачивается в семейство, суффикс убирается из имени), но не входит в AGY_REASONING_EFFORTS
 * (нет в меню интенсивности рассуждений и не участвует в откате к ближайшему уровню).
 */
export type AgyModelTier = AgyReasoningEffort | 'xhigh'

/** Отображаемые имена уровней (метки уровней совпадают с меню интенсивности рассуждений). */
export const AGY_REASONING_EFFORT_NAMES: Record<AgyReasoningEffort, string> = {
  low: 'Низкий',
  medium: 'Средний',
  high: 'Высокий',
}

/**
 * Уровень маршрутизации, когда интенсивность рассуждений не выбрана (модель по умолчанию официального CLI —
 * `Gemini 3.8 Flash (Medium)`, что соответствует среднему уровню).
 */
export const DEFAULT_AGY_REASONING_EFFORT: AgyReasoningEffort = 'medium'

/**
 * Семейства моделей, явно исключённые пользователем (указание 2026-10-16: gpt-oss-120b скоро снимается с продажи, в выбор не входит).
 * Исключение по семейству: `gpt-oss-120b` и все его уровневые варианты не появляются.
 */
export const AGY_MODEL_EXCLUDED_FAMILIES: ReadonlySet<string> = new Set(['gpt-oss-120b'])

/** Распознаёт суффикс интенсивности рассуждений в id; если не распознан — undefined. */
export function tierForModelId(id: string): AgyModelTier | undefined {
  const match = /-(low|medium|high|xhigh)$/.exec(id)
  return match ? (match[1] as AgyModelTier) : undefined
}

/** id семейства: суффикс интенсивности рассуждений отбрасывается; без суффикса id возвращается как есть. */
export function modelFamilyId(id: string): string {
  const tier = tierForModelId(id)
  return tier === undefined ? id : id.slice(0, -(tier.length + 1))
}

/** Метка уровня в отображаемом имени (например, `Claude Opus 5.5 (High)` → `Claude Opus 5.5`). */
function stripTierLabel(name: string): string {
  return name.replace(/\s*\((low|medium|high|xhigh)\)\s*$/i, '').trim() || name
}

/**
 * Сворачивает уровневые id моделей в записи семейств и запоминает уровни, поддерживаемые каждым семейством.
 *
 * В выборе моделей участвуют только **семейства** (строка `claude-opus-5-5`), а интенсивность рассуждений выбирается
 * в меню DSH и автоматически маршрутизируется на уровневую модель (`claude-opus-5-5-high`) — 2026-10-16
 * пользователь указал «не выносить интенсивность рассуждений в отдельную модель, а сделать маршрутизацию».
 * Исключённое семейство (gpt-oss-120b) не появляется целиком.
 */
export function foldAgyModelFamilies(
  rows: readonly { id: string; name: string; description?: string }[],
): { models: Array<{ id: string; name: string; description?: string }>; tiers: Map<string, ReadonlySet<AgyModelTier>> } {
  const families = new Map<string, { id: string; name: string; description?: string; tiers: Set<AgyModelTier> }>()
  for (const row of rows) {
    const tier = tierForModelId(row.id)
    const familyId = modelFamilyId(row.id)
    if (AGY_MODEL_EXCLUDED_FAMILIES.has(familyId)) continue
    const entry = families.get(familyId) ?? {
      id: familyId,
      name: stripTierLabel(row.name),
      ...(row.description === undefined ? {} : { description: row.description }),
      tiers: new Set<AgyModelTier>(),
    }
    if (tier) entry.tiers.add(tier)
    if (entry.name === familyId && stripTierLabel(row.name) !== row.name) entry.name = stripTierLabel(row.name)
    families.set(familyId, entry)
  }
  const tiers = new Map<string, ReadonlySet<AgyModelTier>>()
  const models: Array<{ id: string; name: string; description?: string }> = []
  for (const entry of families.values()) {
    models.push({
      id: entry.id,
      name: entry.name,
      ...(entry.description === undefined ? {} : { description: entry.description }),
    })
    tiers.set(entry.id, entry.tiers)
  }
  return { models, tiers }
}

/**
 * Семейство и интенсивность рассуждений → официальный id уровнем модели.
 *
 * - у семейства **есть** уровневые варианты: берётся запрошенный уровень, при его отсутствии — ближайший существующий
 *   (в порядке low→medium→high);
 * - у семейства **известно нет** уровневых вариантов (обычный id в каталоге): возвращается как есть, суффикс не выдумывается;
 * - семейство неизвестно (каталог ещё не наблюдён): суффикс добавляется только при явно заданной интенсивности, иначе id как есть.
 */
export function routeTieredModelId(
  familyId: string,
  effort: AgyReasoningEffort,
  tiers?: ReadonlySet<AgyModelTier>,
): string {
  if (tiers && tiers.size === 0) return familyId
  if (tiers && tiers.size > 0) {
    if (tiers.has(effort)) return `${familyId}-${effort}`
    const order = AGY_REASONING_EFFORTS
    const wanted = order.indexOf(effort)
    let best: AgyReasoningEffort | undefined
    let bestDistance = Number.POSITIVE_INFINITY
    for (const candidate of order) {
      if (!tiers.has(candidate)) continue
      const distance = Math.abs(order.indexOf(candidate) - wanted)
      if (distance < bestDistance) {
        best = candidate
        bestDistance = distance
      }
    }
    return best === undefined ? familyId : `${familyId}-${best}`
  }
  return `${familyId}-${effort}`
}

/**
 * Разбор вывода `-p /usage --output-format json`: результат команды в `command.data.groups`.
 * Поля по официальной форме (`window`/`remaining_fraction`/`reset_time`) отображаются в снимок этого пакета.
 */
export function parseAgyUsage(payload: unknown): QuotaGroup[] {
  if (typeof payload !== 'object' || payload === null) return []
  const command = (payload as { command?: unknown }).command
  if (typeof command !== 'object' || command === null) return []
  const data = (command as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return []
  const groups = (data as { groups?: unknown }).groups
  if (!Array.isArray(groups)) return []
  const out: QuotaGroup[] = []
  for (const raw of groups) {
    if (typeof raw !== 'object' || raw === null) continue
    const group = raw as Record<string, unknown>
    const buckets: QuotaBucket[] = []
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : []
    for (const rawBucket of rawBuckets) {
      if (typeof rawBucket !== 'object' || rawBucket === null) continue
      const bucket = rawBucket as Record<string, unknown>
      const fraction = typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)
        && bucket.remaining_fraction >= 0 && bucket.remaining_fraction <= 1
        ? bucket.remaining_fraction
        : undefined
      buckets.push({
        name: firstString(bucket.name) ?? firstString(bucket.id) ?? 'Квота',
        ...(firstString(bucket.description) === undefined ? {} : { description: firstString(bucket.description) }),
        ...(firstString(bucket.window) === undefined ? {} : { window: firstString(bucket.window) }),
        ...(fraction === undefined
          ? {}
          : { remainingFraction: fraction, remainingPct: Math.round(fraction * 10000) / 100 }),
        ...(firstString(bucket.reset_time) === undefined ? {} : { resetTime: firstString(bucket.reset_time) }),
        disabled: false,
      })
    }
    out.push({
      name: firstString(group.name) ?? 'Квота',
      ...(firstString(group.description) === undefined ? {} : { description: firstString(group.description) }),
      buckets,
    })
  }
  return out
}

/** Выполняет один запрос квоты официального CLI (slash-команда обрабатывается локально, без хода модели). */
export async function fetchAgyUsage(run: CliRun, cliPath: string): Promise<QuotaSnapshot> {
  const stamp = new Date().toISOString()
  let result: CliRunResult
  try {
    result = await run({ argv: [cliPath, '-p', '/usage', '--output-format', 'json'], timeoutMs: AGY_CLI_TIMEOUT_MS })
  } catch (error) {
    return usageFailure(stamp, error)
  }
  if (result.exitCode !== 0) {
    return usageFailure(stamp, new AgyCliError('cli-failed', `agy /usage код выхода ${result.exitCode}: ${result.stderr.slice(-300)}`))
  }
  let payload: unknown
  try {
    payload = JSON.parse(result.stdout)
  } catch {
    return usageFailure(stamp, new AgyCliError('cli-bad-output', 'Вывод agy /usage не является допустимым JSON'))
  }
  const envelope = typeof payload === 'object' && payload !== null ? payload as Record<string, unknown> : {}
  const command = typeof envelope.command === 'object' && envelope.command !== null
    ? envelope.command as Record<string, unknown>
    : {}
  if (envelope.status !== 'SUCCESS' || command.name !== 'usage') {
    return usageFailure(stamp, new AgyCliError('cli-bad-output', 'agy /usage не вернул успешный локальный отчёт о квоте'))
  }
  const groups = parseAgyUsage(payload)
  if (groups.length === 0) {
    return usageFailure(stamp, new AgyCliError('cli-bad-output', 'В выводе agy /usage нет групп квоты'))
  }
  const data = typeof command.data === 'object' && command.data !== null
    ? command.data as Record<string, unknown>
    : {}
  const plan = firstString(data.plan) ?? firstString(data.tier)
  return {
    status: 'ok',
    updatedAt: stamp,
    ...(plan === undefined ? {} : { plan }),
    groups,
  }
}

function usageFailure(updatedAt: string, error: unknown): QuotaSnapshot {
  const message = error instanceof AgyCliError
    ? error.message
    : redactSensitiveText(error instanceof Error ? error.message : String(error))
  return { status: 'error', updatedAt, groups: [], error: { code: 'request-failed', message } }
}

/** Выполняет один запрос списка моделей официального CLI (список только для чтения, без хода модели). */
export async function fetchAgyModels(run: CliRun, cliPath: string): Promise<Array<{ id: string; name: string }>> {
  const result = await run({ argv: [cliPath, 'models'], timeoutMs: AGY_CLI_TIMEOUT_MS })
  if (result.exitCode !== 0) {
    throw new AgyCliError('cli-failed', `agy models код выхода ${result.exitCode}: ${result.stderr.slice(-300)}`)
  }
  const models = parseAgyModels(result.stdout)
  if (models.length === 0) {
    throw new AgyCliError('cli-bad-output', 'В выводе agy models нет моделей')
  }
  return models
}

function firstString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Реализует {@link CliRun} через службу subprocess DSH (модуль не трогает child_process).
 * Окружение передаётся явно минимальным набором: системные ключи Windows + ключи каталогов пользователя + ключи прокси;
 * внутренние ключи DSH_* официальному бинарнику не передаются.
 */
export function createSubprocessCliRun(
  subprocess: SubprocessRuntime,
  proxy?: ProxySettings | undefined,
): CliRun {
  return async ({ argv, timeoutMs }) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? AGY_CLI_TIMEOUT_MS)
    try {
      const handle = subprocess.spawn({
        argv,
        // cwd — собственный каталог CLI: согласуется с запуском ACP server и не даёт рабочему каталогу
        // влиять на разрешение относительных ресурсов официального бинарника.
        cwd: dirname(String(argv[0])),
        env: cliEnv(process.env, proxy),
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: 512 * 1024 },
          stderr: { maxBytes: 32 * 1024 },
        },
        graceMs: 5_000,
        signal: controller.signal,
      })
      const outcome = await handle.done
      return {
        exitCode: outcome.exitCode,
        stdout: handle.collected.stdout?.readFrom(0).text ?? '',
        stderr: handle.collected.stderr?.readFrom(0).text ?? '',
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * Минимальное окружение официального CLI: системные ключи + ключи каталогов пользователя + прокси, остальное не передаётся.
 *
 * **Прокси обязан добавляться здесь**: `agy` при каждом запуске обновляет вход и конфигурацию (замерено: без прокси
 * `-p /usage` висит в сети, пока его не завершат), а subprocess DSH очищает родительское окружение.
 * В окружении хоста прокси-переменных может не быть — авторитетный источник — `proxyUrl` из настроек плагина. Правила совпадают с
 * официальным ACP-процессом: **приоритет у настроек плагина, затем прокси, экспортированный окружением хоста**.
 */
export function cliEnv(
  parent: Readonly<Record<string, string | undefined>> = process.env,
  proxy?: ProxySettings | undefined,
): Record<string, string> {
  const keys = [
    'SystemRoot', 'SystemDrive', 'windir', 'COMSPEC', 'ComSpec', 'PATHEXT', 'PATH',
    'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USER',
    'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR',
  ]
  const env: Record<string, string> = {}
  for (const key of keys) {
    const value = parent[key]
    if (value !== undefined && value !== '') env[key] = value
  }
  // Прокси объединяется последним: настроенный proxyUrl перекрывает одноимённые ключи окружения хоста.
  const proxyEnv = proxy ? buildProxyEnv(proxy) : ambientProxyEnv(parent)
  for (const [key, value] of Object.entries(proxyEnv ?? {})) {
    if (typeof value === 'string' && value !== '') env[key] = value
  }
  return env
}
