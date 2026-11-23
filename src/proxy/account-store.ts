/**
 * Хранилище учётных данных аккаунта режима прокси (приватное для Host, никогда
 * не попадает в логи и ответы клиента).
 *
 * Два источника:
 * 1. **Импорт из CLI**: состояние входа официального CLI читается только на
 *    чтение (`~/.gemini/antigravity-cli/antigravity-oauth-token`, трактовка из
 *    `runtime/quota.ts`), после импорта сохраняется на диск в собственную копию
 *    плагина; официальный файл остаётся только для чтения, результат обновления
 *    пишется лишь в копию.
 * 2. **loopback-вход**: записывается после завершения PKCE-потока из `proxy/oauth.ts`.
 *
 * Место хранения: `<cacheDir>/proxy-account.json`, атомарная запись (временный
 * файл + rename), по возможности chmod 600 (на Windows семантика chmod
 * ограничена, ошибка игнорируется).
 */
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseTokenState } from '../runtime/quota.js'
import type { QuotaTokenState } from '../runtime/quota.js'

export const PROXY_ACCOUNT_FILE = 'proxy-account.json'
/** За сколько миллисекунд до истечения токен считается истекающим и запускается перевыпуск (та же трактовка, что при получении квоты). */
export const PROXY_TOKEN_EXPIRY_MARGIN_MS = 60_000

export interface ProxyCredential {
  accessToken: string
  refreshToken?: string
  /** Момент истечения (epoch в мс); по умолчанию считается, что не истекает, — подстрахует ошибка запроса. */
  expiresAt?: number
  projectId?: string
  email?: string
  source: 'cli-import' | 'login'
  updatedAt: string
}

export interface ProxyAccountStoreDeps {
  cacheDir: string
  readFileImpl?: (path: string) => Promise<string>
  writeFileImpl?: (path: string, data: string) => Promise<void>
  renameImpl?: (from: string, to: string) => Promise<void>
  removeImpl?: (path: string) => Promise<void>
  mkdirImpl?: (path: string) => Promise<void>
  chmodImpl?: (path: string, mode: number) => Promise<void>
  now?: () => number
}

export function proxyAccountPath(cacheDir: string): string {
  return join(cacheDir, PROXY_ACCOUNT_FILE)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Разбирает копию с диска; нужен хотя бы один из access и refresh, иначе undefined (считаем, что входа нет, и не угадываем). */
export function parseProxyCredential(raw: unknown): ProxyCredential | undefined {
  if (!isRecord(raw)) return undefined
  const accessToken = typeof raw.accessToken === 'string' ? raw.accessToken : undefined
  const refreshToken = typeof raw.refreshToken === 'string' && raw.refreshToken.length > 0 ? raw.refreshToken : undefined
  if (!accessToken && !refreshToken) return undefined
  const expiresAt = typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? raw.expiresAt : undefined
  const projectId = typeof raw.projectId === 'string' && raw.projectId.length > 0 ? raw.projectId : undefined
  const email = typeof raw.email === 'string' && raw.email.length > 0 ? raw.email : undefined
  const source = raw.source === 'login' ? 'login' as const : raw.source === 'cli-import' ? 'cli-import' as const : undefined
  if (!source) return undefined
  return {
    accessToken: accessToken ?? '',
    ...(refreshToken === undefined ? {} : { refreshToken }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(email === undefined ? {} : { email }),
    source,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString(),
  }
}

export function isProxyCredentialUsable(credential: ProxyCredential | undefined, nowMs: number, marginMs = PROXY_TOKEN_EXPIRY_MARGIN_MS): boolean {
  if (!credential || !credential.accessToken) return false
  if (credential.expiresAt === undefined) return true
  return credential.expiresAt - nowMs > marginMs
}

/** Отображает состояние входа официального CLI в учётные данные прокси.
 *
 * Импорт разрешён и при наличии только refresh_token: адаптер перед
 * использованием сначала выпускает access token, как и при получении квоты
 * (истёкший access ≠ отсутствие входа).
 */
export function proxyCredentialFromCliToken(state: QuotaTokenState, nowMs: number): ProxyCredential | undefined {
  if (!state.accessToken && !state.refreshToken) return undefined
  const expiresAt = state.expiry ? Date.parse(state.expiry) : Number.NaN
  return {
    accessToken: state.accessToken ?? '',
    ...(state.refreshToken === undefined ? {} : { refreshToken: state.refreshToken }),
    ...(Number.isNaN(expiresAt) ? {} : { expiresAt }),
    source: 'cli-import',
    updatedAt: new Date(nowMs).toISOString(),
  }
}

export class ProxyAccountStore {
  private readonly deps: ProxyAccountStoreDeps
  private memory: ProxyCredential | undefined
  private loaded = false
  private loading?: Promise<ProxyCredential | undefined>
  private generation = 0
  private writes: Promise<void> = Promise.resolve()

  constructor(deps: ProxyAccountStoreDeps) {
    this.deps = deps
  }

  private get now(): number { return (this.deps.now ?? Date.now)() }
  private get path(): string { return proxyAccountPath(this.deps.cacheDir) }

  /** Сначала память; если ещё не загружено — одно чтение с диска. Не удалось прочитать — входа нет. */
  async load(): Promise<ProxyCredential | undefined> {
    if (this.loaded) return this.memory
    if (this.loading) return this.loading
    const generation = this.generation
    const run = (async () => {
      let credential: ProxyCredential | undefined
      try {
        const read = this.deps.readFileImpl ?? ((path: string) => readFile(path, 'utf8'))
        credential = parseProxyCredential(JSON.parse(await read(this.path)))
      } catch { /* Отсутствующую или повреждённую копию считаем отсутствием входа. */ }
      if (generation === this.generation) {
        this.memory = credential
        this.loaded = true
      }
      return this.memory
    })()
    this.loading = run
    try { return await run } finally { if (this.loading === run) this.loading = undefined }
  }

  peek(): ProxyCredential | undefined { return this.memory }

  usable(marginMs?: number): ProxyCredential | undefined {
    return isProxyCredentialUsable(this.memory, this.now, marginMs) ? this.memory : undefined
  }

  /** Пишет в память и на диск; вызывающий гарантирует отсутствие чувствительных полей помимо учётных данных. */
  async save(credential: ProxyCredential): Promise<void> {
    const generation = ++this.generation
    // Не даём начаться чтению с диска во время записи; уже идущие чтения отсекает generation.
    this.loaded = true
    const run = this.writes.then(async () => {
      const write = this.deps.writeFileImpl ?? ((path: string, data: string) => writeFile(path, data, 'utf8'))
      const ren = this.deps.renameImpl ?? ((from: string, to: string) => rename(from, to))
      const mk = this.deps.mkdirImpl ?? ((path: string) => mkdir(path, { recursive: true }))
      const mode = this.deps.chmodImpl ?? ((path: string, m: number) => chmod(path, m))
      await mk(this.deps.cacheDir)
      // Согласовано с записью catalog-cache / session-map / credentials / binary:
      // временное имя — ограниченно случайное внутри процесса (записи в процессе
      // уже сериализованы, здесь защита от совпадения имён между процессами).
      const temp = `${this.path}.tmp-${process.pid}-${randomUUID()}`
      await write(temp, `${JSON.stringify(credential, undefined, 2)}\n`)
      await mode(temp, 0o600).catch(() => undefined)
      await ren(temp, this.path)
      await mode(this.path, 0o600).catch(() => undefined)
      if (generation === this.generation) this.memory = credential
    })
    this.writes = run.catch(() => undefined)
    await run
  }

  /** Обновляет только производные поля — id проекта, почту и т. п. (после перевыпуска и обнаружения каталога). */
  async patch(patch: Partial<Pick<ProxyCredential, 'projectId' | 'email' | 'accessToken' | 'refreshToken' | 'expiresAt'>>): Promise<ProxyCredential | undefined> {
    const current = this.memory ?? await this.load()
    if (!current) return undefined
    const next: ProxyCredential = { ...current, ...patch, updatedAt: new Date(this.now).toISOString() }
    await this.save(next)
    return next
  }

  async clear(): Promise<void> {
    ++this.generation
    this.memory = undefined
    this.loaded = true
    const run = this.writes.then(async () => {
      const remove = this.deps.removeImpl ?? ((path: string) => rm(path))
      try { await remove(this.path) } catch (error) {
        if (!isRecord(error) || error.code !== 'ENOENT') throw error
      }
    })
    this.writes = run.catch(() => undefined)
    await run
  }
}

/** Читает состояние входа официального CLI и отображает его в учётные данные прокси; любая ошибка даёт undefined (не бросает). */
export async function importCliCredential(
  tokenPath: string,
  nowMs: number,
  readFileImpl?: (path: string) => Promise<string>,
): Promise<ProxyCredential | undefined> {
  try {
    const read = readFileImpl ?? ((path: string) => readFile(path, 'utf8'))
    const state = parseTokenState(JSON.parse(await read(tokenPath)))
    const credential = proxyCredentialFromCliToken(state, nowMs)
    // Смысл есть только при access или refresh; если есть только refresh, адаптер сначала перевыпускает access.
    if (!credential || (!credential.accessToken && !credential.refreshToken)) return undefined
    return credential
  } catch {
    return undefined
  }
}
