/**
 * Пользовательские настройки каталога моделей: видимость, уровень рассуждений по умолчанию,
 * переопределение отображаемого имени и сопоставление с официальным ID модели.
 *
 * Границы решения (в согласии с контрактом ACP v1):
 * - Записи каталога приходят только из `configOptions` сессии и списка официального CLI,
 *   доступного только для чтения; пользовательские настройки **не добавляют** собственных
 *   моделей и действуют только на наблюдаемые записи; принимает ли официальный agent
 *   `target` сопоставления, решает он сам, а незарегистрированный ID здесь молча не
 *   подменяется другой моделью.
 * - Отключение — это «не показывать в селекторе», а не удаление записи каталога: отображаемое
 *   имя, ёмкость контекста и маршрут известной модели сохраняются, чтобы при повторном
 *   включении не возвращаться к голому ID.
 * - Уровень по умолчанию определяет маршрут только при **отсутствии явного выбора** уровня
 *   рассуждений; выбор в меню уровня рассуждений DSH всегда имеет приоритет.
 *
 * Модуль содержит только чистые функции, без IO.
 */
import type { ModelOverride } from '../settings.js'

/** Read-only capacity shown in model settings; never submitted as an override. */
export interface ModelCapacity {
  contextWindow?: number
  maxOutputTokens?: number
}

/** Порядок уровней совпадает с runtime/agy-cli.ts (слабый → сильный). */
export type ModelEffort = 'low' | 'medium' | 'high'
const EFFORTS: readonly ModelEffort[] = ['low', 'medium', 'high']

function isEffort(value: unknown): value is ModelEffort {
  return typeof value === 'string' && (EFFORTS as readonly string[]).includes(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export interface ModelSetting {
  enabled: boolean
  effort?: ModelEffort
  name?: string
  target?: string
}

/**
 * Сводит исходные записи конфигурации к пригодным настройкам: недопустимые уровни, пустые
 * строки и не-объектные записи отбрасываются, чтобы ручная правка конфигурации не валила
 * весь каталог.
 */
export function normalizeModelSettings(input: unknown): Map<string, ModelSetting> {
  const settings = new Map<string, ModelSetting>()
  if (!input || typeof input !== 'object' || Array.isArray(input)) return settings
  for (const [rawId, row] of Object.entries(input as Record<string, unknown>)) {
    const id = text(rawId)
    if (!id || !row || typeof row !== 'object' || Array.isArray(row)) continue
    const record = row as ModelOverride
    const name = text(record.name)
    const target = text(record.target)
    settings.set(id, {
      enabled: record.enabled !== false,
      ...(isEffort(record.effort) ? { effort: record.effort } : {}),
      ...(name === '' ? {} : { name }),
      ...(target === '' ? {} : { target }),
    })
  }
  return settings
}

/** Настройки отображения этой модели; без конфигурации возвращается включённая запись без переопределений. */
export function modelSettingFor(settings: ReadonlyMap<string, ModelSetting>, id: string): ModelSetting {
  return settings.get(id) ?? { enabled: true }
}

/** Показывать ли модель в селекторе моделей DSH. */
export function modelVisible(settings: ReadonlyMap<string, ModelSetting>, id: string): boolean {
  return modelSettingFor(settings, id).enabled
}

/**
 * Применяет переопределение отображаемого имени; отключение на вызовы не влияет, поэтому
 * функция работает только с именем и ничего не фильтрует.
 */
export function modelDisplayName(settings: ReadonlyMap<string, ModelSetting>, id: string, fallback: string): string {
  const name = modelSettingFor(settings, id).name
  return name === undefined ? fallback : name
}

/**
 * Определяет официальный ID модели для записи в ACP.
 *
 * Порядок: явное сопоставление `target` → маршрутизация по семейству и уровню (обратный вызов
 * `route`). Уровень берётся из явного выбора текущего запроса, затем из уровня модели по
 * умолчанию, а окончательный вариант по умолчанию определяет обратный вызов маршрута.
 */
export function resolveModelTarget(options: {
  settings: ReadonlyMap<string, ModelSetting>
  /** Ключ маршрутизации в запросе DSH (id семейства или полный id уровня). */
  model: string
  /** Явно выбранный в этом запросе уровень рассуждений; при отсутствии выбора — undefined. */
  effort?: ModelEffort
  /** Официальный результат маршрутизации, когда нет ни сопоставления, ни уровня. */
  route(tier: ModelEffort | undefined): string
}): string {
  const setting = modelSettingFor(options.settings, options.model)
  if (setting.target !== undefined) return setting.target
  return options.route(options.effort ?? setting.effort)
}

/** Исходная запись модели (наблюдение каталога или список CLI); сохраняются только нужные поля. */
export interface CatalogRow {
  id: string
  name: string
  description?: string
}

/**
 * Применяет пользовательские настройки к свёрнутым записям каталога: переопределение
 * отображаемого имени и скрытие отключённых записей.
 *
 * Отключённые записи всё равно участвуют в свёртке уровней семейства (её выполняет
 * вызывающий код), здесь определяется только итоговый список.
 */
export function applyModelSettings(
  settings: ReadonlyMap<string, ModelSetting>,
  rows: readonly CatalogRow[],
): CatalogRow[] {
  const result: CatalogRow[] = []
  for (const row of rows) {
    const setting = modelSettingFor(settings, row.id)
    if (!setting.enabled) continue
    result.push(setting.name === undefined ? row : { ...row, name: setting.name })
  }
  return result
}
