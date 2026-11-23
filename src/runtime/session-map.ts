/**
 * Кэш соответствия сессий DSH → ACP (хранит только id и отпечатки отправленной истории, без содержимого диалога).
 *
 * Назначение: при включённом `resumeSessions` после перезапуска плагина или хоста можно найти прошлую ACP-сессию и
 * восстановить её через `session/load`, а не строить заново. Источник истины по истории — по-прежнему DSH: здесь записывается только
 * «какие сообщения уже отправлены в ту ACP-сессию», чтобы проверить, остаётся ли текущая история чистым продолжением.
 *
 * Семантика кэша (намеренно консервативная):
 * - хранятся только ID, счётчик и отпечаток sha256; текст сообщений, системный запрос и учётные данные не пишутся никогда;
 * - сбой чтения, повреждённый JSON и несовпадение версии формата трактуются как отсутствие соответствий, выполняется молчаливая пересборка;
 * - число записей ограничено, сохраняются самые свежие по времени использования.
 */
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

/** Одно соответствие сессии; при изменении семантики полей повышается SESSION_MAP_FORMAT. */
export interface SessionMapEntry {
  /** id сессии ACP (назначает официальный агент). */
  sessionId: string
  /** cwd на момент создания сессии (нужен для `session/load`). */
  cwd: string
  /** Число сообщений DSH, отправленных в эту сессию ACP. */
  sentCount: number
  /** Скользящий отпечаток первых sentCount сообщений (sha256 hex). */
  sentHash: string
  /** Отпечаток фактически переданных на прошлом шаге assistant blocks; при восстановлении должен совпадать с новыми сообщениями DSH. */
  outputHash: string
  /** Отпечаток маршрута: модель, интенсивность рассуждений, системный запрос и каталог инструментов. */
  route: string
  /** Время последней успешной отправки (мс). */
  updatedAt: number
}

interface SessionMapFile {
  format: number
  entries: Record<string, SessionMapEntry>
}

/** Версия формата файла соответствий. */
const SESSION_MAP_FORMAT = 2
/** Число сохраняемых соответствий сессий по умолчанию. */
const MAX_ENTRIES = 64
/** Имя файла по умолчанию. */
const FILE_NAME = 'sessions.json'

/** Читает соответствия сессий; любое исключение даёт пустую таблицу (вызывающий пересобирает). */
export async function readSessionMap(cacheDir: string): Promise<Record<string, SessionMapEntry>> {
  const file = join(cacheDir, FILE_NAME)
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    return {}
  }
  try {
    const parsed = JSON.parse(raw) as SessionMapFile
    if (parsed.format !== SESSION_MAP_FORMAT || typeof parsed.entries !== 'object' || parsed.entries === null) return {}
    const entries: Record<string, SessionMapEntry> = {}
    for (const [key, entry] of Object.entries(parsed.entries)) {
      if (!entry || typeof entry !== 'object') continue
      const row = entry as Partial<SessionMapEntry>
      if (typeof row.sessionId !== 'string' || row.sessionId === '') continue
      if (typeof row.cwd !== 'string' || row.cwd === '') continue
      if (!Number.isSafeInteger(row.sentCount) || row.sentCount === undefined || row.sentCount < 0) continue
      if (!isHash(row.sentHash) || !isHash(row.outputHash) || !isHash(row.route)) continue
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
      entries[key] = {
        sessionId: row.sessionId,
        cwd: row.cwd,
        sentCount: row.sentCount,
        sentHash: row.sentHash,
        outputHash: row.outputHash,
        route: row.route,
        updatedAt: typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
      }
    }
    return entries
  } catch {
    return {}
  }
}

/**
 * Записывает соответствия сессий. Сбой записи (каталог только для чтения, диск заполнен, файл занят) молча игнорируется:
 * возможность восстановления — оптимизация, а не функциональность.
 */
export async function writeSessionMap(cacheDir: string, entries: Record<string, SessionMapEntry>): Promise<boolean> {
  const kept = Object.entries(entries)
    .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_ENTRIES)
  const payload: SessionMapFile = { format: SESSION_MAP_FORMAT, entries: Object.fromEntries(kept) }
  const file = join(cacheDir, FILE_NAME)
  const temporary = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`)
  let ownsTemporary = false
  try {
    await mkdir(dirname(file), { recursive: true })
    const handle = await open(temporary, 'wx', 0o600)
    ownsTemporary = true
    try {
      await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    } finally {
      await handle.close()
    }
    await rename(temporary, file)
    ownsTemporary = false
    return true
  } catch {
    return false
  } finally {
    if (ownsTemporary) await unlink(temporary).catch(() => undefined)
  }
}

/**
 * Эксклюзивная аренда записи между Host; если кэш держит другой экземпляр, этот экземпляр работает только с памятью и не читает и не пишет карту восстановления.
 * Истечение блокировки не определяется по mtime: оставшуюся после сбоя блокировку снимают вручную, убедившись, что все Host завершены.
 */
export function createFileSessionMapStore(cacheDir: string, onError?: () => void): SessionMapStore {
  const file = join(cacheDir, 'sessions.lock')
  const marker = JSON.stringify({ pid: process.pid, token: randomUUID() })
  let handle: Awaited<ReturnType<typeof open>> | undefined
  let ready = false
  return new SessionMapStore({
    load: async () => {
      await mkdir(cacheDir, { recursive: true })
      handle = await open(file, 'wx', 0o600)
      await handle.writeFile(marker, 'utf8')
      ready = true
      return readSessionMap(cacheDir)
    },
    save: async entries => {
      if (!ready || !await writeSessionMap(cacheDir, entries)) throw new Error('Session map unavailable')
    },
    onError,
    close: async () => {
      if (!handle) return
      ready = false
      const owned = handle
      handle = undefined
      await owned.close()
      // Удаляется только блокировка, созданная этим экземпляром и всё ещё совпадающая по содержимому; чужие блокировки не трогаются.
      if (await readFile(file, 'utf8').catch(() => '') === marker) await unlink(file).catch(() => undefined)
    },
  })
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

export interface SessionMapStorage {
  load(): Promise<Record<string, SessionMapEntry>>
  save(entries: Record<string, SessionMapEntry>): Promise<void> | void
  onError?(): void
  close?(): Promise<void>
}

/**
 * Все worker одного плагина используют одно хранилище: владение ключами и инкрементальные обновления управляются централизованно, записи сериализуются.
 * При перехвате ключа, который ещё держит другой worker, старая ACP-сессия не загружается (она может оставаться в памяти старого процесса).
 * За каждый проход обновляются только ключи вызывающего, поэтому старый worker не может перезаписать или удалить состояние нового owner.
 */
export class SessionMapStore {
  readonly #owners = new Map<string, symbol>()
  #entries: Record<string, SessionMapEntry> = {}
  #ready?: Promise<void>
  #writes: Promise<void> = Promise.resolve()
  #errorReported = false

  constructor(private readonly storage: SessionMapStorage) {}

  async claim(key: string, owner: symbol): Promise<SessionMapEntry | undefined> {
    this.#ready ??= this.storage.load().then(entries => { this.#entries = { ...entries } }, () => { this.#reportError() })
    await this.#ready
    const previous = this.#owners.get(key)
    const entry = previous === undefined || previous === owner ? this.#entries[key] : undefined
    this.#owners.delete(key)
    this.#owners.set(key, owner)
    if (previous !== undefined && previous !== owner) {
      delete this.#entries[key]
      this.#enqueue()
    }
    while (this.#owners.size > MAX_ENTRIES) {
      const oldest = this.#owners.keys().next().value
      if (oldest === undefined) break
      this.#owners.delete(oldest)
    }
    return entry ? { ...entry } : undefined
  }

  owns(key: string, owner: symbol): boolean { return this.#owners.get(key) === owner }

  set(key: string, owner: symbol, entry: SessionMapEntry): void {
    if (!this.owns(key, owner)) return
    this.#entries[key] = { ...entry }
    this.#entries = Object.fromEntries(Object.entries(this.#entries)
      .sort(([, a], [, b]) => b.updatedAt - a.updatedAt).slice(0, MAX_ENTRIES))
    this.#enqueue()
  }

  delete(key: string, owner: symbol): void {
    if (!this.owns(key, owner)) return
    delete this.#entries[key]
    this.#enqueue()
  }

  /**
   * Возвращает владение только одним ключом, сохраняя восстановимую запись.
   *
   * Используется на путях отказа «ключ захвачен, но prompt в этом проходе не ушёл»: сама запись не отвергнута
   * (например, восстановление сорвалось только на запуске), и следующий worker может попытаться её перехватить.
   */
  unclaim(key: string, owner: symbol): void {
    if (this.#owners.get(key) !== owner) return
    this.#owners.delete(key)
  }

  /** При выгрузке освобождает владение в памяти, но сохраняет восстановимые записи. */
  release(owner: symbol): void {
    for (const [key, current] of this.#owners) if (current === owner) this.#owners.delete(key)
  }

  async flush(): Promise<void> { await this.#writes }

  async close(): Promise<void> {
    await this.#ready
    await this.flush()
    await this.storage.close?.()
  }

  #enqueue(): void {
    const snapshot = structuredClone(this.#entries)
    this.#writes = this.#writes.then(async () => {
      await this.storage.save(snapshot)
      this.#errorReported = false
    }).catch(() => { this.#reportError() })
  }

  #reportError(): void {
    if (!this.#errorReported) this.storage.onError?.()
    this.#errorReported = true
  }
}
