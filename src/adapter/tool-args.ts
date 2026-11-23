/**
 * Отрисовка сигнатур параметров инструментов и предварительная проверка аргументов
 * (собственная реализация).
 *
 * Предыстория: официальный agy записывает схему инструментов MCP только в файл на диске,
 * модель при вызове его часто не читает и по привычке нативных инструментов угадывает имена
 * параметров (`path` вместо `file_path`) либо пропускает обязательные пункты, которые
 * выглядят нужными только интерфейсу (`description`). Здесь есть сигнатуры, осторожное
 * исправление псевдонимов и предварительная проверка внутри моста:
 * 1. `renderToolSignatures`: отрисовывает текущий каталог в компактные сигнатуры в стиле
 *    TypeScript и помещает их в prompt;
 * 2. `inspectToolArguments`: сверяет только `properties` / `required` схемы — **осторожная**
 *    проверка (типы не проверяются); мост заранее выдаёт модели исправимую ошибку и данные
 *    для диагностики в журнале.
 *
 * Итоговая проверка конвейера инструментов DSH остаётся главной; здешняя проверка ни в коем
 * случае не должна быть строже неё.
 */
import type { ToolSchema } from '@deepseek-ai/dsh-llm'

/** Результат предварительной проверки аргументов. */
export interface ToolArgumentIssues {
  /** Ключи, объявленные в `required` схемы, но отсутствующие в вызове; допустимость null проверяет DSH. */
  missing: string[]
  /** Ключи, присутствующие в вызове, но не объявленные в `properties` схемы (проверяется, только если properties объявлены). */
  unknown: string[]
}

const MAX_ENUM_VALUES = 6
const MAX_UNION_PARTS = 4

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function requiredKeys(parameters: unknown): string[] {
  const required = record(parameters)?.required
  return Array.isArray(required) ? required.filter((key): key is string => typeof key === 'string') : []
}

/** Отрисовывает схему свойства в короткую строку типа; при нераспознавании возвращает `any`. */
function renderType(schema: unknown, depth = 0): string {
  const node = record(schema)
  if (!node) return 'any'
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const values = node.enum.slice(0, MAX_ENUM_VALUES).map((value) => JSON.stringify(value))
    return node.enum.length > MAX_ENUM_VALUES ? `${values.join('|')}|…` : values.join('|')
  }
  if (node.const !== undefined) return JSON.stringify(node.const)
  for (const key of ['anyOf', 'oneOf'] as const) {
    const parts = node[key]
    if (Array.isArray(parts) && parts.length > 0 && depth < 2) {
      return parts.slice(0, MAX_UNION_PARTS).map((part) => renderType(part, depth + 1)).join('|')
    }
  }
  const type = node.type
  if (Array.isArray(type)) return type.filter((item): item is string => typeof item === 'string').join('|') || 'any'
  if (type === 'array') return depth < 2 ? `${renderType(node.items, depth + 1)}[]` : 'array'
  if (typeof type === 'string') return type
  return 'any'
}

/** `read(file_path: string, offset?: number, limit?: number)`; обязательные впереди, необязательные с `?`. */
export function renderToolSignature(tool: ToolSchema): string {
  const parameters = record(tool.parameters)
  const properties = record(parameters?.properties) ?? {}
  const required = new Set(requiredKeys(parameters))
  const names = Object.keys(properties)
  // Обязательные пункты идут в порядке объявления в `required` (инструменты DSH часто требуют определённого порядка параметров), необязательные — следом в порядке объявления.
  const ordered = [
    ...requiredKeys(parameters).filter((name, index, all) => all.indexOf(name) === index),
    ...names.filter((name) => !required.has(name)),
  ]
  const parts = ordered.map((name) => `${name}${required.has(name) ? '' : '?'}: ${renderType(properties[name])}`)
  return `${tool.name}(${parts.join(', ')})`
}

/** Текст блока сигнатур всего каталога; для пустого каталога возвращается undefined (блок не создаётся). */
export function renderToolSignatures(tools: readonly ToolSchema[]): string | undefined {
  if (tools.length === 0) return undefined
  return [
    'Сигнатуры параметров инструментов этой сессии (при вызове имена параметров должны совпадать дословно):',
    '- Параметр без ? обязателен и не может быть опущен; параметр с ? необязателен.',
    '- Не используйте имена параметров нативных инструментов agy (например path / AbsolutePath / CommandLine) и не придумывайте свои псевдонимы.',
    '- Перед вызовом дополните все обязательные параметры по сигнатуре; описательные обязательные параметры (например description) тоже нужно передавать.',
    ...tools.map((tool) => `- ${renderToolSignature(tool)}`),
  ].join('\n')
}

/**
 * Проверяет ключи аргументов одного вызова по схеме. Смотрит только `required` и `properties`,
 * не проверяет типы, значения или `additionalProperties`, поэтому не отклоняет вызовы,
 * которые примет сам DSH.
 */
export function inspectToolArguments(tool: Pick<ToolSchema, 'parameters'>, args: unknown): ToolArgumentIssues {
  const input = record(args) ?? {}
  const properties = record(record(tool.parameters)?.properties)
  const missing = requiredKeys(tool.parameters).filter((key) => !Object.hasOwn(input, key) || input[key] === undefined)
  const unknown = properties
    ? Object.keys(input).filter((key) => !Object.hasOwn(properties, key))
    : []
  return { missing: [...new Set(missing)], unknown }
}

// Без пересчёта единиц и без догадок о содержимом полей; например timeout и timeoutMs ни в коем случае не считаются псевдонимами.
const ARGUMENT_ALIASES = [
  ['file_path', 'path', 'absolute_path', 'AbsolutePath', 'target_file', 'TargetFile'],
  ['command', 'command_line', 'CommandLine'],
  ['cwd', 'working_directory', 'working_dir', 'Cwd'],
  ['description', 'Description'],
] as const

/** Исправляет частые имена строковых параметров, только когда в схеме цель единственная, в вводе источник единственный, а цель отсутствует. */
export function normalizeToolArguments(
  tool: Pick<ToolSchema, 'parameters'>,
  args: unknown,
): { arguments: Record<string, unknown>; renamed: Array<{ from: string; to: string }> } {
  const input = { ...record(args) }
  const properties = record(record(tool.parameters)?.properties) ?? {}
  const renamed: Array<{ from: string; to: string }> = []
  for (const group of ARGUMENT_ALIASES) {
    const targets = group.filter((key) => Object.hasOwn(properties, key))
    if (targets.length !== 1) continue
    const target = targets[0]!
    if (Object.hasOwn(input, target)) continue
    const sources = group.filter((key) => !Object.hasOwn(properties, key) && Object.hasOwn(input, key))
    if (sources.length !== 1) continue
    const source = sources[0]!
    // Эти псевдонимы однозначны только для строковых полей; для остальных форм схемы работает прежний путь проверки.
    if (record(properties[target])?.type !== 'string' || typeof input[source] !== 'string') continue
    input[target] = input[source]
    delete input[source]
    renamed.push({ from: source, to: target })
  }
  return { arguments: input, renamed }
}

/** Имена ключей попадают в журнал и текст ошибки, только если похожи на идентификатор и не слишком длинны (управляемые моделью строки не выводятся как есть). */
export function safeKeyNames(keys: readonly string[], limit = 8): string[] {
  return keys.filter((key) => /^[A-Za-z_][\w.-]{0,39}$/.test(key)).slice(0, limit)
}
