/**
 * Дисковый кэш каталога моделей (только id/name/description/contextWindow, без каких-либо учётных данных).
 *
 * Зачем нужен: в ACP v1 нет метода только для чтения каталога «без создания сессии и аутентификации», поэтому реальный каталог доступен лишь
 * после наблюдения `session/new`. Как только плагин или официальный процесс перезапускается, каталог в памяти обнуляется, и селектор моделей
 * откатывается к заглушке `server-default` — выбранный до входа id после входа больше не появляется в списке.
 *
 * Семантика кэша (намеренно консервативная):
 * - **кэшируется только** наблюдённый каталог, никакой «угаданный список моделей» не предзаполняется;
 * - ключ содержит версию ACP server и major/minor плагина, поэтому смена официальной версии или формы каталога аннулирует кэш;
 * - сбой чтения, повреждённый JSON и несоответствие полей молча деградируют до «кэша нет» и никогда не дают исключения, влияющего на
 *   `listModels`;
 * - на диск попадают только метаданные моделей, никогда stderr, URL авторизации или фрагменты учётных данных.
 */
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

/** Форма файла кэша; дополнительные поля игнорируются. */
interface CatalogCacheFile {
  acpVersion: string
  format: number
  models: CachedModelRow[]
}

/** Одна запись кэша; contextWindow берётся из измерения (`usage_update.size`) и может отсутствовать. */
interface CachedModelRow {
  id: string
  name: string
  description?: string
  contextWindow?: number
}

/** Версия формата кэша: +1 при изменении семантики полей, старый файл становится недействительным. */
const CACHE_FORMAT = 1

/** Читает наблюдённый каталог моделей; любое исключение даёт undefined (вызывающий откатывается к модели-заглушке). */
export async function readCachedCatalog(options: {
  cacheDir: string
  acpVersion: string
  /** Имя файла кэша (по умолчанию catalog.json); позволяет отделить отдельно хранимый список от CLI. */
  fileName?: string
}): Promise<CachedModelRow[] | undefined> {
  const file = join(options.cacheDir, options.fileName ?? 'catalog.json')
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    return undefined
  }
  try {
    const parsed = JSON.parse(raw) as CatalogCacheFile
    if (parsed.format !== CACHE_FORMAT) return undefined
    if (parsed.acpVersion !== options.acpVersion) return undefined
    if (!Array.isArray(parsed.models) || parsed.models.length === 0) return undefined
    const models = parsed.models.filter((entry): entry is CachedModelRow => (
      typeof entry?.id === 'string' && entry.id !== '' && typeof entry.name === 'string'
    ))
    return models.length > 0 ? models : undefined
  } catch {
    return undefined
  }
}

/**
 * Записывает наблюдённый каталог моделей. Сбой записи (каталог только для чтения, диск заполнен, файл занят) молча игнорируется:
 * кэш — оптимизация, а не функциональность, сбой не должен влиять на текущий диалог.
 */
export async function writeCachedCatalog(options: {
  cacheDir: string
  acpVersion: string
  models: readonly CachedModelRow[]
  /** Имя файла кэша (по умолчанию catalog.json). */
  fileName?: string
}): Promise<void> {
  if (options.models.length === 0) return
  const payload: CatalogCacheFile = {
    acpVersion: options.acpVersion,
    format: CACHE_FORMAT,
    models: options.models.map((model) => ({
      id: model.id,
      name: model.name,
      ...(model.description === undefined ? {} : { description: model.description }),
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    })),
  }
  const file = join(options.cacheDir, options.fileName ?? 'catalog.json')
  const temporary = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`)
  let ownsTemporary = false
  try {
    await mkdir(dirname(file), { recursive: true })
    // Each writer owns a different sibling. Readers only see a complete old or new snapshot.
    // open(wx) lets cleanup distinguish our partially written file from an unlikely collision.
    const handle = await open(temporary, 'wx', 0o600)
    ownsTemporary = true
    try {
      await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    } finally {
      await handle.close()
    }
    await rename(temporary, file)
    ownsTemporary = false
  } catch {
    // Неудачная запись кэша не влияет на работу.
  } finally {
    if (ownsTemporary) await unlink(temporary).catch(() => undefined)
  }
}
