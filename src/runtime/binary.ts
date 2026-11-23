/**
 * Разрешение и получение бинарника официального Antigravity ACP server.
 *
 * Порядок разрешения: config.binaryPath → переменная окружения AGY_ACP_BIN → уже скачанная
 * версия в каталоге кэша → автоматическая загрузка в кэш. Все побочные эффекты собраны в процедурных функциях в конце файла; чистые
 * функции (сборка URL, проверка URL, проверка записей zip, выбор исполняемого файла, пути кэша) экспортируются отдельно
 * для удобства модульных тестов.
 */
import { createWriteStream } from 'node:fs'
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir as osHomedir, tmpdir } from 'node:os'
import { dirname, join, normalize, resolve, sep, win32 } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import yauzl from 'yauzl'

/** Загружаемая по умолчанию версия официального server (настраивается через config.acpVersion). */
export const DEFAULT_ACP_SERVER_VERSION = '1.5.2'
/** Общий таймаут загрузки официального zip (включая дочитывание тела ответа). */
export const DOWNLOAD_TIMEOUT_MS = 10 * 60_000
/** Единственный разрешённый домен загрузки. */
export const DOWNLOAD_HOST_WHITELIST = 'dl.google.com'
/** Относительное расположение кэша данных (**не исполняемых** артефактов, например списка моделей) внутри DSH home. */
export const CACHE_SUBPATH = ['cache', 'antigravity-acp'] as const
/** Имя каталога корня установки исполняемых файлов. */
export const INSTALL_DIR_NAME = 'dsh-antigravity-host'
/**
 * Пределы распаковки (эшелонированная защита от zip-бомб).
 *
 * Замерено 2026-11-22: объявленные в central directory официальных пакетов dl.google.com размеры распаковки:
 * - Windows x86_64: максимум одной записи около 156 MiB (localharness_external.exe);
 * - macOS, обе архитектуры: максимум одной записи около 269 MiB;
 * - Linux, обе архитектуры: основной .par — 681–890 MiB, у 1.4.x сумма двух записей доходит примерно до 1.06 GiB.
 * Старые значения 512 MiB / 1 GiB были откалиброваны только по пакетам Windows/macOS, поэтому все версии Linux (включая тогдашнюю
 * по умолчанию 1.4.0) отклонялись до записи на диск (issue #13). Источник загрузки уже ограничен https + dl.google.com +
 * отказом от редиректов, а этот слой — чистая эшелонированная защита: число записей по-прежнему 2000, одна запись 1.5 GiB, общий объём
 * 2 GiB — это примерно 73% и 102% запаса над замеренными максимумами (1.7×–2×), при этом блокируются поддельные
 * завышенные объявления распаковки.
 */
export const MAX_EXTRACT_ENTRIES = 2_000
export const MAX_EXTRACT_BYTES = 2 * 1_024 * 1_024 * 1_024
/** Предел одной записи: крупнейшая официальная запись — основной .par для Linux (замерено около 890 MiB). */
export const MAX_EXTRACT_ENTRY_BYTES = 1_536 * 1_024 * 1_024
/** Имя переменной окружения, переопределяющей корень установки исполняемых файлов. */
export const INSTALL_ROOT_ENV = 'AGY_ACP_HOME'

/**
 * Система собственных кодов ошибок пакета (AGY_*). Общий префикс с AGY_LAUNCH_FAILED и подобными из протокольного слоя
 * позволяет отличать принадлежность в журналах.
 */
export const AGY_BINARY_ERROR = {
  /** URL не проходит белый список https + dl.google.com. */
  BLOCKED_URL: 'AGY_DOWNLOAD_BLOCKED',
  /** Сервер вернул 3xx-редирект; политика безопасности требует отказа без перехода. */
  REDIRECT_REFUSED: 'AGY_DOWNLOAD_REDIRECT_REFUSED',
  /** Загрузка вернула статус не 2xx (и не 3xx). */
  BAD_STATUS: 'AGY_DOWNLOAD_BAD_STATUS',
  /** Потоковая загрузка прервалась: обрыв сети, таймаут или ошибка записи. */
  TRANSFER_FAILED: 'AGY_DOWNLOAD_TRANSFER_FAILED',
  /** Небезопасный путь записи zip (абсолютный путь, выход из каталога, буква диска и т.п.). */
  UNSAFE_ENTRY: 'AGY_UNSAFE_ZIP_ENTRY',
  /** Структурная аномалия zip, например отсутствие исполняемого файла. */
  ARCHIVE_LAYOUT: 'AGY_ARCHIVE_LAYOUT',
  /** Не удалось открыть или прочитать zip. */
  ARCHIVE_READ: 'AGY_ARCHIVE_READ',
  /** Число записей zip или размер после распаковки превысил предел (защита от zip-бомб). */
  ARCHIVE_TOO_LARGE: 'AGY_ARCHIVE_TOO_LARGE',
  /** Ни один шаг разрешения не дал бинарник, а автозагрузка отключена. */
  BINARY_MISSING: 'AGY_BINARY_MISSING',
  /** Для текущей платформы и архитектуры нет известных координат загрузки. */
  PLATFORM_UNSUPPORTED: 'AGY_PLATFORM_UNSUPPORTED',
  /** Исполняемый файл лежит в каталоге с мандатной меткой Low: процесс получит пониженные права, и официальный server точно зависнет. */
  LOW_INTEGRITY: 'AGY_BINARY_LOW_INTEGRITY',
} as const

export class AgyBinaryError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'AgyBinaryError'
  }
}

export type AcpPlatform = 'windows' | 'darwin' | 'linux'
export type AcpArch = 'x86_64' | 'aarch64'
/** posix = darwin / linux (правила выбора исполняемого файла совпадают). */
export type ExecutableFlavor = 'windows' | 'posix'

/** Раскладка поставки на 1.4.0–1.5.2 по всем платформам замерена одинаковой: точка входа macOS/Linux — agy_acp_server.par,
 * Windows — agy_acp_server.exe, в zip всегда основной файл и localharness_external[.exe]
 * (две записи). Таблица описывает имена и точки входа и не утверждает, что протокольное поведение каждой версии проверено на живом оборудовании.
 */
export const ACP_DISTRIBUTIONS = {
  windows: { directory: 'windows', executable: 'agy_acp_server.exe', defaultArgs: [] },
  darwin: { directory: 'macos', executable: 'agy_acp_server.par', defaultArgs: [] },
  linux: { directory: 'linux', executable: 'agy_acp_server.par', defaultArgs: ['--uid='] },
} as const

/**
 * Вспомогательная posix-программа в одном каталоге с основной, которую та запускает при session/new.
 * Распаковка не восстанавливает Unix-биты прав из zip, файл ложится с 0644, и без бита выполнения официальный процесс падает с
 * `PermissionError: [Errno 13]`, а JSON-RPC отвечает только `Internal error` (issue #3).
 */
export const POSIX_HELPER_EXECUTABLES = ['localharness_external'] as const

export function defaultAgentArgs(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === 'linux' ? [...ACP_DISTRIBUTIONS.linux.defaultArgs] : []
}

/** Собирает официальный URL загрузки; именование архитектур отделено от имён архитектур локального Node. */
export function resolveDownloadUrl(
  platform: AcpPlatform,
  arch: AcpArch,
  version: string = DEFAULT_ACP_SERVER_VERSION,
): string {
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new AgyBinaryError(AGY_BINARY_ERROR.BLOCKED_URL, 'Недопустимый формат номера версии ACP')
  }
  const distribution = ACP_DISTRIBUTIONS[platform]
  const publishedArch = arch === 'aarch64' ? 'arm64' : 'x86_64'
  return `https://${DOWNLOAD_HOST_WHITELIST}/agy-extensions/releases/${distribution.directory}/agy-acp-server-${version}-${platform}-${publishedArch}.zip`
}

/** Проверяет URL загрузки: только https + домен из белого списка, остальное отклоняется. */
export function assertDownloadUrl(url: string): URL {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch (cause) {
    throw new AgyBinaryError(AGY_BINARY_ERROR.BLOCKED_URL, `Не удаётся разобрать URL загрузки: ${url}`, { cause })
  }
  if (parsed.protocol !== 'https:') {
    throw new AgyBinaryError(AGY_BINARY_ERROR.BLOCKED_URL, `Разрешена только загрузка по https, отклонено: ${parsed.protocol}`)
  }
  if (parsed.hostname !== DOWNLOAD_HOST_WHITELIST) {
    throw new AgyBinaryError(AGY_BINARY_ERROR.BLOCKED_URL, `Разрешён только домен ${DOWNLOAD_HOST_WHITELIST}, отклонено: ${parsed.hostname}`)
  }
  return parsed
}

/** Минимальная форма HTTP-ответа для downloadBinary (структурная, удобная для подделки в тестах). */
export interface HttpResponseLike {
  ok: boolean
  status: number
  arrayBuffer(): Promise<ArrayBuffer>
  body?: unknown
}

export type FetchLike = (
  url: string,
  init: { redirect: 'manual'; signal?: AbortSignal },
) => Promise<HttpResponseLike>

/** Выполняет запрос загрузки и проверяет политику безопасности (домен из белого списка, https, отказ от 3xx, статус 2xx). */
async function fetchDownloadResponse(
  url: string,
  options: { fetchImpl?: FetchLike; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<HttpResponseLike> {
  assertDownloadUrl(url)
  const doFetch: FetchLike = options.fetchImpl ?? ((url2, init) => fetch(url2, init))
  // Общий таймаут: fetch без таймаута при зависшей сети заставит первый диалог ждать вечно (вместе со всеми
  // конкурентными ходами, собранными single-flight). Прерывание происходит при любом из событий: signal вызывающего (отмена при выгрузке) или таймаут.
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const response = await doFetch(url, { redirect: 'manual', signal })
  if (response.status >= 300 && response.status < 400) {
    throw new AgyBinaryError(
      AGY_BINARY_ERROR.REDIRECT_REFUSED,
      `Загрузка вернула редирект ${response.status}, политика безопасности запрещает переход: ${url}`,
    )
  }
  if (!response.ok) {
    throw new AgyBinaryError(AGY_BINARY_ERROR.BAD_STATUS, `Загрузка не удалась, HTTP ${response.status}: ${url}`)
  }
  return response
}

/**
 * Загружает бинарник в память. redirect явно задан как 'manual', любой 3xx считается ошибкой —
 * официальная поставка должна отдаваться прямой ссылкой; редирект означает недействительный или перехваченный URL, и переход не выполняется.
 */
export async function downloadBinary(
  url: string,
  options: { fetchImpl?: FetchLike; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Uint8Array> {
  const response = await fetchDownloadResponse(url, options)
  return new Uint8Array(await response.arrayBuffer())
}

/**
 * Потоково загружает бинарник сразу в указанный файл.
 * Если response.body даёт читаемый поток, данные пишутся через pipeline, чтобы не грузить zip ~100 МБ целиком в кучу V8;
 * если потока нет (например, заглушка на arrayBuffer в тестах), выполняется запись из arrayBuffer.
 */
export async function downloadBinaryToFile(
  url: string,
  destPath: string,
  options: { fetchImpl?: FetchLike; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> {
  const response = await fetchDownloadResponse(url, options)
  if (response.body && typeof Readable.fromWeb === 'function') {
    try {
      const nodeStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
      await pipeline(nodeStream, createWriteStream(destPath))
      return
    } catch (error) {
      // body уже вычитано потоком, поэтому повторный `response.arrayBuffer()` только бросит
      // «Body is unusable» и скроет реальную причину сбоя сети, таймаута или записи. Сообщаем напрямую.
      throw new AgyBinaryError(
        AGY_BINARY_ERROR.TRANSFER_FAILED,
        `Загрузка прервана (${url}): ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
  }
  // Чтение целиком выполняется только когда читаемого потока нет (заглушка в тестах или пробный ответ).
  const bytes = new Uint8Array(await response.arrayBuffer())
  await writeFile(destPath, bytes)
}

/**
 * Проверяет путь одной записи zip и возвращает нормализованный относительный POSIX-путь (у записей-каталогов сохраняется завершающий `/`).
 *
 * Отклоняются: пустой путь, разделитель-обратная косая, абсолютный путь, буква диска Windows, сегменты `.` и `..`, пустой сегмент внутри.
 * Допускаются: **записи-каталоги** с завершающим `/` (`dir/`, `dir/sub/`) — это законная раскладка
 * zip (её принимает и validateFileName в yauzl), завершающая косая черта лишь помечает «это каталог»
 * и не образует выхода из каталога или абсолютного пути; при распаковке создаётся каталог.
 */
export function validateZipEntryPath(entryName: string): string {
  if (entryName.length === 0) {
    throw new AgyBinaryError(AGY_BINARY_ERROR.UNSAFE_ENTRY, 'Путь записи zip пуст')
  }
  if (entryName.includes('\\')) {
    throw new AgyBinaryError(AGY_BINARY_ERROR.UNSAFE_ENTRY, `Запись zip содержит разделитель-обратную косую (подозрение на инъекцию пути Windows): ${entryName}`)
  }
  if (entryName.startsWith('/')) {
    throw new AgyBinaryError(AGY_BINARY_ERROR.UNSAFE_ENTRY, `Запись zip содержит абсолютный путь: ${entryName}`)
  }
  if (/^[A-Za-z]:/.test(entryName)) {
    throw new AgyBinaryError(AGY_BINARY_ERROR.UNSAFE_ENTRY, `Запись zip содержит букву диска Windows: ${entryName}`)
  }
  const isDirectory = entryName.endsWith('/')
  // Запись-каталог: пустой сегмент допускается только в конце (`dir//` всё равно отклонится в цикле ниже).
  const segments = isDirectory ? entryName.split('/').slice(0, -1) : entryName.split('/')
  if (segments.length === 0) {
    throw new AgyBinaryError(AGY_BINARY_ERROR.UNSAFE_ENTRY, `Запись zip содержит недопустимый сегмент (пустой/./..): ${entryName}`)
  }
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new AgyBinaryError(AGY_BINARY_ERROR.UNSAFE_ENTRY, `Запись zip содержит недопустимый сегмент (пустой/./..): ${entryName}`)
    }
  }
  return isDirectory ? `${segments.join('/')}/` : segments.join('/')
}

/**
 * Выбирает исполняемый файл ACP server из списка проверенных относительных записей.
 * Предпочтение отдаётся официальным именам точки входа с поддержкой старого написания через дефис. Выбор детерминирован: минимальная глубина пути,
 * при равной глубине — лексикографически меньший. Если не найдено, бросается AGY_ARCHIVE_LAYOUT.
 */
export function pickExecutablePath(entries: readonly string[], flavor: ExecutableFlavor): string {
  const candidates = entries.filter((entry) => {
    if (entry.endsWith('/')) return false
    const base = entry.split('/').at(-1) ?? ''
    if (flavor === 'windows') return /^(agy_acp_server|agy-acp-server)\.exe$/i.test(base)
    return base === 'agy_acp_server.par' || base === 'agy-acp-server' || base === 'agy_acp_server'
  })
  if (candidates.length === 0) {
    throw new AgyBinaryError(
      AGY_BINARY_ERROR.ARCHIVE_LAYOUT,
      `В zip не найден исполняемый файл ACP server (flavor=${flavor}, число записей=${entries.length})`,
    )
  }
  const depth = (entry: string): number => entry.split('/').length
  return candidates
    .slice()
    .sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0))
    .at(0)!
}

/** Имя подкаталога распаковки (внутри каталога кэша версии). */
export function extractDirName(version: string): string {
  return `extract-${version}`
}

/**
 * Разрешает корень кэша (**только данные, без исполняемых файлов**). Приоритет у $DSH_HOME (переменная,
 * которую внедряет хост); если её нет — откат к `.dsh` в home пользователя (совпадает с раскладкой home DSH по умолчанию,
 * это пояснительный откат, а не обещание); если недоступны оба — системный временный каталог, чтобы плагин работал и в среде разработки
 * без DSH_HOME.
 *
 * Внимание: дерево каталогов может нести мандатную метку Low, поэтому **исполняемые файлы сюда ставить нельзя**,
 * см. {@link resolveInstallRoot}.
 */
export function resolveCacheDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  homedir: () => string = osHomedir,
): string {
  const dshHome = env.DSH_HOME
  if (dshHome && dshHome.trim().length > 0) {
    return join(dshHome, ...CACHE_SUBPATH)
  }
  try {
    return join(homedir(), '.dsh', ...CACHE_SUBPATH)
  } catch {
    return join(tmpdir(), 'dsh-antigravity-cache')
  }
}

/**
 * Разрешает корень установки **исполняемых файлов** — намеренно не внутри `$DSH_HOME`.
 *
 * ## Почему необходимо выйти из DSH home
 *
 * DSH явно помечает всё дерево `$DSH_HOME` (по умолчанию `~/.dsh`) как **низкий мандатный уровень целостности**
 * (`icacls` показывает `Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)`, это основа песочницы),
 * новые файлы наследуют эту метку; а Windows при создании процесса **применяет мандатную метку
 * целостности файла образа**. Поэтому официальный exe в `~/.dsh` может работать только с LOW, подчиняясь правилу MIC «запись вверх запрещена»,
 * и не может писать в `~/.gemini/antigravity-acp/` среднего уровня целостности — из-за этого
 * `tempfile.NamedTemporaryFile`, которым официальный server сохраняет учётные данные, бесконечно повторяет попытку на `PermissionError`,
 * и `session/new` никогда не возвращает ответ (замерено и локализовано 2026-10-16, подробности в `integrity.ts`).
 *
 * Поэтому корень установки по умолчанию берётся из пользовательского каталога данных приложений (Windows: `%LOCALAPPDATA%`;
 * POSIX: `$XDG_CACHE_HOME` или `~/.cache`), они не входят в дерево с меткой Low.
 * Переопределяется через `AGY_ACP_HOME` или параметр `binaryPath`.
 */
export function resolveInstallRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  homedir: () => string = osHomedir,
): string {
  const override = env[INSTALL_ROOT_ENV]
  if (override && override.trim().length > 0) return override.trim()
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim()
    if (localAppData) return win32.join(localAppData, INSTALL_DIR_NAME)
    const profile = env.USERPROFILE?.trim()
    if (profile) return win32.join(profile, 'AppData', 'Local', INSTALL_DIR_NAME)
    return win32.join(tmpdir(), INSTALL_DIR_NAME)
  }
  const xdgCache = env.XDG_CACHE_HOME?.trim()
  if (xdgCache) return join(xdgCache, INSTALL_DIR_NAME)
  try {
    return join(homedir(), '.cache', INSTALL_DIR_NAME)
  } catch {
    return join(tmpdir(), INSTALL_DIR_NAME)
  }
}

/** Каталог кэша версии и его подкаталог распаковки. */
export function versionCachePaths(cacheDir: string, version: string): { versionDir: string; extractDir: string } {
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new AgyBinaryError(AGY_BINARY_ERROR.BLOCKED_URL, 'Недопустимый формат номера версии ACP')
  }
  const versionDir = join(cacheDir, version)
  return { versionDir, extractDir: join(versionDir, extractDirName(version)) }
}

/** Рабочий код и исполняемые файлы принадлежат пользовательскому корню установки; возвращать их в дерево кэша данных с меткой Low запрещено. */
export function resolveRuntimeRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  homedir: () => string = osHomedir,
): string {
  return join(resolveInstallRoot(env, platform, homedir), 'runtime')
}

const OWNER_FILE = 'dsh-owner.json'
const PROCESS_STARTED_AT = new Date(Date.now() - process.uptime() * 1000).toISOString()
interface DirectoryOwner { version: 1; pid: number; id: string; startedAt: string; state: 'active' | 'exited' }
export interface RuntimeDirectory { path: string; root: string; ownerId: string }
export type RuntimeDirectoryLease = RuntimeDirectory
export type ProcessLiveness = (pid: number) => boolean | undefined | Promise<boolean | undefined>

/** Признаком смерти считается только ESRCH; при нехватке прав, переиспользовании PID или любом неизвестном состоянии файл сохраняется. */
export function isProcessAlive(pid: number): boolean | undefined {
  try { process.kill(pid, 0); return true } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? false : undefined
  }
}

async function writeDirectoryOwner(path: string, pid = process.pid): Promise<DirectoryOwner> {
  const owner: DirectoryOwner = { version: 1, pid, id: randomUUID(), startedAt: PROCESS_STARTED_AT, state: 'active' }
  await writeFile(join(path, OWNER_FILE), JSON.stringify(owner), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  return owner
}

async function readDirectoryOwner(path: string): Promise<DirectoryOwner | undefined> {
  try {
    const file = join(path, OWNER_FILE)
    const info = await lstat(file)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return undefined
    const value = JSON.parse(await readFile(file, 'utf8')) as DirectoryOwner
    return value.version === 1 && Number.isSafeInteger(value.pid) && value.pid > 0
      && typeof value.id === 'string' && value.id.length > 0 && typeof value.startedAt === 'string'
      ? value : undefined
  } catch { return undefined }
}

/** Создаёт каталог, выделенный одному запуску. Вызывающий до spawn проверяет метку целостности Windows. */
export async function createRuntimeDirectory(options: { root?: string; ownerPid?: number } = {}): Promise<RuntimeDirectory> {
  const requestedRoot = resolve(options.root ?? resolveRuntimeRoot())
  await mkdir(requestedRoot, { recursive: true, mode: 0o700 })
  const root = await realpath(requestedRoot)
  const path = await mkdtemp(join(root, 'instance-'))
  try {
    const owner = await writeDirectoryOwner(path, options.ownerPid)
    return { path, root, ownerId: owner.id }
  } catch (error) {
    await rm(path, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

async function isOwnedDirectChild(path: string, root: string, prefix: string): Promise<boolean> {
  const target = resolve(path)
  if (dirname(target) !== resolve(root) || !target.slice(dirname(target).length + 1).startsWith(prefix)) return false
  try {
    const info = await lstat(target)
    return info.isDirectory() && !info.isSymbolicLink() && await realpath(target) === target
  } catch { return false }
}

/** Вызывать только после подтверждённого выхода связанного дочернего процесса; ownerId защищает от удаления позже подменённого каталога. */
export async function releaseRuntimeDirectory(lease: RuntimeDirectory): Promise<void> {
  if (!(await isOwnedDirectChild(lease.path, lease.root, 'instance-'))) return
  const owner = await readDirectoryOwner(lease.path)
  if (owner?.id !== lease.ownerId) return
  // Сначала фиксируется подтверждённый waitForExit факт выхода: если удаление заблокировано файлом, повтор выполнится при следующем запуске.
  await writeFile(join(lease.path, OWNER_FILE), JSON.stringify({ ...owner, state: 'exited' }), { encoding: 'utf8', mode: 0o600 })
  await rm(lease.path, { recursive: true, force: true, maxRetries: 2 })
}

/** Повторяет попытку только для каталогов с явно зафиксированным выходом дочернего процесса. Смерть хоста не означает остановку всех его потомков. */
export async function cleanupStaleRuntimeDirectories(
  root: string = resolveRuntimeRoot(),
): Promise<number> {
  let canonicalRoot: string
  try { canonicalRoot = await realpath(root) } catch { return 0 }
  const entries = await readdir(canonicalRoot, { withFileTypes: true }).catch(() => [])
  let removed = 0
  for (const entry of entries) {
    const path = join(canonicalRoot, entry.name)
    if (!(await isOwnedDirectChild(path, canonicalRoot, 'instance-'))) continue
    const owner = await readDirectoryOwner(path)
    if (!owner || owner.state !== 'exited') continue
    await releaseRuntimeDirectory({ path, root: canonicalRoot, ownerId: owner.id }).then(() => { removed += 1 }, () => undefined)
  }
  return removed
}

/** Префикс каталога распаковки PyInstaller onefile. */
export const PYI_TEMP_PREFIX = '_MEI'
/** Константа, сохранённая ради старого API; возраст больше не определяет безопасность удаления рабочего каталога. */
export const PYI_TEMP_MAX_AGE_MS = 3_600_000

/**
 * @deprecated у старых общих _MEI нет записи о владельце, безопасная автоочистка невозможна.
 * Новые рабочие каталоги очищаются через cleanupStaleRuntimeDirectories.
 */
export async function cleanupStalePyiTempDirs(
  _dir: string,
  _options: { maxAgeMs?: number; now?: () => number } = {},
): Promise<number> {
  // У старых общих каталогов _MEI нет записи о владельце процесса; возраст не доказывает смерть процесса, поэтому автоудаление запрещено.
  return 0
}

/** Префикс временного каталога загрузки и распаковки. */
export const STAGING_DIR_PREFIX = '.staging-'
/** Порог по умолчанию, после которого временный каталог считается «устаревшим» (1 час). */
export const STAGING_MAX_AGE_MS = 3_600_000

/**
 * Убирает устаревшие каталоги `.staging-*`, оставшиеся после принудительного завершения или сбоя при загрузке или распаковке.
 * Обходятся указанный каталог и его непосредственные подкаталоги (например, `<installRoot>/<version>/.staging-*`).
 * Удаляются только каталоги с записью о владельце, подтверждённо мёртвым PID хоста и mtime старше порога.
 * Каталоги старого формата без owner сохраняются, чтобы не мешать идущей установке.
 */
export async function cleanupStaleStagingDirs(
  dir: string,
  options: { maxAgeMs?: number; now?: () => number; isProcessAlive?: ProcessLiveness } = {},
): Promise<number> {
  const maxAgeMs = options.maxAgeMs ?? STAGING_MAX_AGE_MS
  const now = (options.now ?? Date.now)()
  let removed = 0
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined)
  if (!entries) return 0
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith(STAGING_DIR_PREFIX)) {
      const target = join(dir, entry.name)
      try {
        const info = await stat(target)
        const owner = await readDirectoryOwner(target)
        if (now - info.mtimeMs >= maxAgeMs && owner && await (options.isProcessAlive ?? isProcessAlive)(owner.pid) === false) {
          await rm(target, { recursive: true, force: true, maxRetries: 2 })
          removed += 1
        }
      } catch {
        // Сбой удаления игнорируется
      }
    } else {
      const subdir = join(dir, entry.name)
      const subentries = await readdir(subdir, { withFileTypes: true }).catch(() => undefined)
      if (!subentries) continue
      for (const sub of subentries) {
        if (!sub.isDirectory() || !sub.name.startsWith(STAGING_DIR_PREFIX)) continue
        const subtarget = join(subdir, sub.name)
        try {
          const info = await stat(subtarget)
          const owner = await readDirectoryOwner(subtarget)
          if (now - info.mtimeMs >= maxAgeMs && owner && await (options.isProcessAlive ?? isProcessAlive)(owner.pid) === false) {
            await rm(subtarget, { recursive: true, force: true, maxRetries: 2 })
            removed += 1
          }
        } catch {
          // Сбой удаления игнорируется
        }
      }
    }
  }
  return removed
}

/**
 * Отображение process.platform / process.arch Node → координаты загрузки.
 * Комбинация без отображения бросает AGY_PLATFORM_UNSUPPORTED (пользователь может задать binaryPath или AGY_ACP_BIN
 * либо AGY_ACP_URL, а не мы будем угадывать URL).
 */
export function mapNodePlatform(platform: NodeJS.Platform, arch: string): { platform: AcpPlatform; arch: AcpArch } {
  const mappedPlatform: AcpPlatform | undefined =
    platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : undefined
  const mappedArch: AcpArch | undefined = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : undefined
  if (!mappedPlatform || !mappedArch) {
    throw new AgyBinaryError(
      AGY_BINARY_ERROR.PLATFORM_UNSUPPORTED,
      `Неизвестная комбинация платформы ${platform}/${arch}; укажите бинарник вручную через binaryPath или AGY_ACP_BIN`,
    )
  }
  return { platform: mappedPlatform, arch: mappedArch }
}

/** Дополняет бит выполнения у продуктов распаковки posix: основной и вспомогательные программы в том же каталоге (если существуют и являются обычными файлами). */
export async function ensureExecutable(
  file: string,
  flavor: ExecutableFlavor,
  chmodImpl: (path: string, mode: number) => Promise<void> = chmod,
): Promise<void> {
  if (flavor === 'posix') {
    await chmodImpl(file, 0o755)
    for (const name of POSIX_HELPER_EXECUTABLES) {
      const helper = join(dirname(file), name)
      const info = await lstat(helper).catch(() => undefined)
      if (info?.isFile()) await chmodImpl(helper, 0o755)
    }
  } else {
    // В Windows дополнительных действий не нужно; проверка существования — на стороне вызывающего.
    await access(file)
  }
}

/** Пределы распаковки; по умолчанию берутся константы из начала файла, в тестах можно внедрить малые значения и проверить сам страж. */
export interface ExtractLimits {
  maxEntries?: number
  maxTotalBytes?: number
  maxEntryBytes?: number
}

/** Безопасно распаковывает zip в destDir через yauzl; возвращает все проверенные относительные пути записей. */
export async function extractZipSafely(zipPath: string, destDir: string, limits: ExtractLimits = {}): Promise<readonly string[]> {
  const maxEntries = limits.maxEntries ?? MAX_EXTRACT_ENTRIES
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_EXTRACT_BYTES
  const maxEntryBytes = limits.maxEntryBytes ?? MAX_EXTRACT_ENTRY_BYTES
  const zip = await new Promise<yauzl.ZipFile>((resolveOpen, rejectOpen) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (error, file) => {
      if (error) rejectOpen(new AgyBinaryError(AGY_BINARY_ERROR.ARCHIVE_READ, `Не удаётся открыть zip: ${zipPath}`, { cause: error }))
      else resolveOpen(file!)
    })
  })
  const extracted: string[] = []
  let entryCount = 0
  let totalBytes = 0
  try {
    for (;;) {
      const entry = await new Promise<yauzl.Entry | null>((resolveNext, rejectNext) => {
        // На каждое чтение вешается одна пара entry/error/end, снимаемая сразу после settle: при большом числе записей
        // накопленные слушатели вызвали бы MaxListenersExceededWarning и повторные расчёты по старым записям.
        let settled = false
        const cleanup = (): void => {
          zip.removeListener('entry', onEntry)
          zip.removeListener('error', onError)
          zip.removeListener('end', onEnd)
        }
        const settleOnce = (run: () => void): void => {
          if (settled) return
          settled = true
          cleanup()
          run()
        }
        const onEntry = (e: yauzl.Entry): void => settleOnce(() => resolveNext(e))
        // Сам yauzl тоже сообщает error на вредоносный fileName (absolute path / invalid
        // relative path / invalid characters in fileName); всё это отображается в
        // UNSAFE_ENTRY с общим кодом ошибки для нашей проверки записей.
        const onError = (error: Error): void => settleOnce(() => {
          const message = error instanceof Error ? error.message : String(error)
          const unsafe = /fileName|relative path|absolute path/.test(message)
          rejectNext(
            new AgyBinaryError(
              unsafe ? AGY_BINARY_ERROR.UNSAFE_ENTRY : AGY_BINARY_ERROR.ARCHIVE_READ,
              `Не удалось прочитать запись zip: ${zipPath}`,
              { cause: error },
            ),
          )
        })
        const onEnd = (): void => settleOnce(() => resolveNext(null))
        zip.on('entry', onEntry)
        zip.on('error', onError)
        zip.on('end', onEnd)
        zip.readEntry()
      })
      if (!entry) break
      // Проверка пределов выполняется до любой записи на диск: zip-бомба должна быть остановлена до побочных эффектов.
      entryCount += 1
      if (entryCount > maxEntries) {
        throw new AgyBinaryError(
          AGY_BINARY_ERROR.ARCHIVE_TOO_LARGE,
          `Число записей zip превысило предел ${maxEntries}: ${zipPath}`,
        )
      }
      const declared = entry.uncompressedSize
      if (declared > maxEntryBytes) {
        throw new AgyBinaryError(
          AGY_BINARY_ERROR.ARCHIVE_TOO_LARGE,
          `Объявленный размер записи zip превысил предел ${maxEntryBytes} байт: ${entry.fileName}`,
        )
      }
      totalBytes += declared
      if (totalBytes > maxTotalBytes) {
        throw new AgyBinaryError(
          AGY_BINARY_ERROR.ARCHIVE_TOO_LARGE,
          `Общий размер после распаковки zip превысил предел ${maxTotalBytes} байт: ${zipPath}`,
        )
      }
      const safeRelative = validateZipEntryPath(entry.fileName)
      // Двойная страховка: абсолютный путь после join обязан оставаться внутри destDir.
      const target = resolve(destDir, safeRelative)
      if (target !== normalize(destDir) && !target.startsWith(normalize(destDir) + sep)) {
        throw new AgyBinaryError(AGY_BINARY_ERROR.UNSAFE_ENTRY, `Запись zip выходит за пределы каталога распаковки: ${entry.fileName}`)
      }
      if (entry.fileName.endsWith('/')) {
        await mkdir(target, { recursive: true })
        continue
      }
      await mkdir(dirname(target), { recursive: true })
      // Объявленный в central directory uncompressedSize может лгать (zip допускает отсутствие и подделку).
      // Сейчас yauzl по умолчанию включает validateEntrySizes, и несовпадение объявления ловится в потоке, поэтому
      // в норме до предела здесь дело не доходит; он страхует случай «проверку отключили или заменили реализацию»,
      // а также мгновенную остановку по фактическим байтам, когда одна запись в норме, но суммарный предел превышен.
      let written = 0
      const budget = Math.min(maxEntryBytes, maxTotalBytes - (totalBytes - declared))
      const guard = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          written += chunk.length
          if (written > budget) {
            callback(new AgyBinaryError(
              AGY_BINARY_ERROR.ARCHIVE_TOO_LARGE,
              `Фактический размер записи zip превысил предел ${budget} байт: ${entry.fileName}`,
            ))
            return
          }
          callback(null, chunk)
        },
      })
      await new Promise<void>((resolveWrite, rejectWrite) => {
        zip.openReadStream(entry, (error, stream) => {
          if (error || !stream) {
            rejectWrite(new AgyBinaryError(AGY_BINARY_ERROR.ARCHIVE_READ, `Не удалось прочитать содержимое записи: ${entry.fileName}`, { cause: error }))
            return
          }
          // openReadStream у yauzl даёт node Readable; запись на диск идёт через guard.
          pipeline(stream, guard, createWriteStream(target))
            // Учёт по «объявленному значению» на предварительной проверке заменяется фактически записанным: если объявление завышено,
            // незаписанные байты не считаются использованными, и следующие записи не вытесняются фиктивным объёмом. Значение ограничивается снизу нулём, чтобы totalBytes
            // при аномальном порядке не ушёл в минус и не ослабил предел.
            .then(() => { totalBytes = Math.max(0, totalBytes - declared + written); resolveWrite() })
            .catch((cause) => rejectWrite(cause instanceof AgyBinaryError
              ? cause
              : new AgyBinaryError(AGY_BINARY_ERROR.ARCHIVE_READ, `Не удалось записать запись: ${entry.fileName}`, { cause })))
        })
      })
      extracted.push(safeRelative)
    }
  } finally {
    zip.close()
  }
  return extracted
}

export interface AgentBinaryResolution {
  /** Путь исполняемого файла, который можно передать ctx.subprocess. */
  executablePath: string
  /** Источник: ручная настройка, переменная окружения, кэш или автозагрузка. */
  source: 'config' | 'env' | 'cache' | 'download'
  /** Номер версии в кэше загрузки (для ручного пути undefined). */
  version?: string
  /** Официальная сторона не публикует контрольную сумму, поэтому здесь всегда честно false и подделывать true нельзя. */
  checksumVerified: false
}

export interface AgentBinaryOptions {
  /** Явно заданный пользователем путь к бинарнику, высший приоритет. */
  binaryPath?: string
  /** Разрешена ли автозагрузка (по умолчанию true). */
  autoDownload?: boolean
  /** Целевая версия (по умолчанию 1.5.2). */
  version?: string
  /** Переопределение URL загрузки (лазейка для непроверенных комбинаций платформ; белый список домена всё равно действует). */
  downloadUrl?: string
  fetchImpl?: FetchLike
  signal?: AbortSignal
  env?: Readonly<Record<string, string | undefined>>
  /** Переопределение корня установки; по умолчанию {@link resolveInstallRoot} (**не** DSH home). */
  cacheDir?: string
  /** Переопределение платформы для тестов офлайн-таблицы поставки; в обычных вызовах используется process.platform/arch. */
  platform?: NodeJS.Platform
  arch?: string
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function findExtractedExecutable(extractDir: string, flavor: ExecutableFlavor): Promise<string | undefined> {
  if (!(await fileExists(extractDir))) return undefined
  // Обход каталога распаковки (неглубокой рекурсии достаточно: в официальном zip максимум один уровень каталогов).
  const walk = async (dir: string, prefix: string): Promise<string[]> => {
    const items = await readdir(dir, { withFileTypes: true })
    const files: string[] = []
    for (const item of items) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name
      if (item.isDirectory()) files.push(...(await walk(join(dir, item.name), rel)))
      else files.push(rel)
    }
    return files
  }
  const entries = await walk(extractDir, '')
  try {
    const relative = pickExecutablePath(entries, flavor)
    return join(extractDir, relative)
  } catch {
    return undefined
  }
}

/**
 * Полный порядок разрешения. Загрузка: сначала пишется `<versionDir>/agy-acp-server.zip.tmp`,
 * при успехе выполняется атомарное переименование, при сбое временный остаток убирается; распаковка идёт сначала во временный каталог, и только после полного успеха
 * переименовывается в каталог extract, чтобы состояние кэша всегда было согласованным.
 */
export async function ensureAgentBinary(options: AgentBinaryOptions = {}): Promise<AgentBinaryResolution> {
  const env = options.env ?? process.env
  const version = options.version ?? DEFAULT_ACP_SERVER_VERSION
  // Корень установки — пользовательский каталог данных приложений, **не** DSH home: у последнего метка целостности Low,
  // она понизит процесс до LOW и приведёт к тихому зависанию session/new (см. комментарий у resolveInstallRoot).
  const cacheDir = options.cacheDir ?? resolveInstallRoot(env)
  if (options.binaryPath && options.binaryPath.trim().length > 0) {
    if (!(await fileExists(options.binaryPath))) {
      throw new AgyBinaryError(AGY_BINARY_ERROR.BINARY_MISSING, `config.binaryPath не существует: ${options.binaryPath}`)
    }
    return { executablePath: resolve(options.binaryPath), source: 'config', checksumVerified: false }
  }

  const envPath = env.AGY_ACP_BIN
  if (envPath && envPath.trim().length > 0) {
    if (!(await fileExists(envPath))) {
      throw new AgyBinaryError(AGY_BINARY_ERROR.BINARY_MISSING, `Файл, указанный переменной окружения AGY_ACP_BIN, не существует: ${envPath}`)
    }
    return { executablePath: resolve(envPath), source: 'env', checksumVerified: false }
  }

  const { platform, arch } = mapNodePlatform(options.platform ?? process.platform, options.arch ?? process.arch)
  const flavor: ExecutableFlavor = platform === 'windows' ? 'windows' : 'posix'

  const { versionDir, extractDir } = versionCachePaths(cacheDir, version)
  const cached = await findExtractedExecutable(extractDir, flavor)
  if (cached) {
    await ensureExecutable(cached, flavor)
    return { executablePath: cached, source: 'cache', version, checksumVerified: false }
  }

  const autoDownload = options.autoDownload ?? true
  if (!autoDownload) {
    throw new AgyBinaryError(
      AGY_BINARY_ERROR.BINARY_MISSING,
      `Бинарник ACP server не найден (binaryPath не настроен, AGY_ACP_BIN не задан, в кэше нет версии ${version}), а autoDownload=false`,
    )
  }

  // Переопределение URL предназначено только для непроверенных комбинаций платформ; любой источник проходит белый список домена.
  const url = options.downloadUrl ?? env.AGY_ACP_URL ?? resolveDownloadUrl(platform, arch, version)
  await mkdir(versionDir, { recursive: true })
  const staging = await mkdtemp(join(versionDir, '.staging-'))
  const zipTmp = join(staging, 'agy-acp-server.zip.tmp')
  try {
    await writeDirectoryOwner(staging)
    await downloadBinaryToFile(url, zipTmp, { fetchImpl: options.fetchImpl, signal: options.signal })
    const stagingExtract = join(staging, 'extract')
    await mkdir(stagingExtract, { recursive: true })
    const entries = await extractZipSafely(zipTmp, stagingExtract)
    const relative = pickExecutablePath(entries, flavor)
    const finalExtract = extractDir
    try {
      await rename(stagingExtract, finalExtract)
    } catch (error) {
      // Другой хост мог только что зафиксировать ту же версию; удалять его рабочий полный артефакт нельзя.
      const winner = await findExtractedExecutable(finalExtract, flavor)
      if (winner) {
        await ensureExecutable(winner, flavor)
        return { executablePath: winner, source: 'cache', version, checksumVerified: false }
      }
      // Повтор с очисткой старого каталога допускается только для самоустранимого сбоя «цель уже существует»: при ошибках прав,
      // переименования между устройствами или слишком длинного пути удаление каталога скроет реальную причину.
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error
      await rm(finalExtract, { recursive: true, force: true })
      await rename(stagingExtract, finalExtract)
    }
    const executablePath = join(finalExtract, relative)
    await ensureExecutable(executablePath, flavor)
    return { executablePath, source: 'download', version, checksumVerified: false }
  } finally {
    // Остатки временного каталога (временный zip и возможный брак) убираются и при сбое, и при успехе.
    await rm(staging, { recursive: true, force: true }).catch(() => undefined)
  }
}
