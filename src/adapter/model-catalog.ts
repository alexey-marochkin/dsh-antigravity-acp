/**
 * Отображение конфигурации сессии ACP → каталог моделей DSH (собственная реализация).
 *
 * ACP v1 выражает «выбор модели» через `SessionConfigOption` в ответах
 * `session/new` / `session/set_config_option` (см. `dist/schema/types.gen.d.ts`
 * пакета `@agentclientprotocol/sdk` 1.4.0) и предоставляет семантическую метку
 * `category: "model"`. Замечание: у `InitializeResponse` **нет** поля configOptions —
 * каталог наблюдается только после установления сессии (см. пояснение к listModels
 * в antigravity-adapter.ts).
 *
 * Модуль содержит только чистые функции: на входе массив configOptions, на выходе
 * LlmModelInfo[] и необязательные варианты выбора модели. Никакого IO нет, поэтому
 * в тестах с фиктивным агентом ACP результат проверяется напрямую.
 */
import type { LlmModelInfo } from '@deepseek-ai/dsh-llm'
import type { SessionConfigOption, SessionConfigSelect, SessionConfigSelectGroup, SessionConfigSelectOption } from '@agentclientprotocol/sdk'

/** Пункт конфигурации select, распознанный как «селектор модели». */
export interface ModelSelector {
  /** configId, которым задаётся этот пункт (configId для `session/set_config_option`). */
  configId: string
  /** Допустимые значения пункта в порядке, объявленном агентом. */
  options: readonly SessionConfigSelectOption[]
  /** Текущее значение (объявленное агентом по умолчанию); при пустом списке значений может быть undefined. */
  currentValue?: string
}

function isSelect(option: SessionConfigOption): option is SessionConfigOption & SessionConfigSelect & { type: 'select' } {
  return option.type === 'select'
}

/**
 * Разворачивает двухуровневые options ACP: там бывает и плоский SessionConfigSelectOption[],
 * и SessionConfigSelectGroup[] с группами; группы разворачиваются в последовательность
 * значений в порядке объявления.
 */
export function flattenSelectOptions(
  options: SessionConfigSelect['options'],
): readonly SessionConfigSelectOption[] {
  if (!Array.isArray(options) || options.length === 0) return []
  const first = options[0] as SessionConfigSelectOption | SessionConfigSelectGroup | undefined
  if (!first) return []
  if ('group' in first) {
    const flattened: SessionConfigSelectOption[] = []
    for (const group of options as SessionConfigSelectGroup[]) {
      for (const option of group.options) flattened.push(option)
    }
    return flattened
  }
  return [...(options as SessionConfigSelectOption[])]
}

/**
 * Находит селектор модели среди configOptions.
 *
 * Порядок определения: явная метка `category === "model"` имеет приоритет (спецификация ACP
 * зарезервировала для этого семантическую метку); без метки применяется эвристика «select,
 * у которого id/name содержит model». Если не подходит ничего, возвращается undefined — по
 * нему вызывающий код явно сообщает об отсутствии доступных моделей, а не берёт первый select.
 */
export function findModelSelector(configOptions: readonly SessionConfigOption[] | null | undefined): ModelSelector | undefined {
  if (!configOptions?.length) return undefined
  const selects = configOptions.filter(isSelect)
  const tagged = selects.find((option) => option.category === 'model')
  const picked = tagged ?? selects.find((option) => /model/i.test(option.id) || /model/i.test(option.name))
  if (!picked) return undefined
  const selector: ModelSelector = {
    configId: picked.id,
    options: flattenSelectOptions(picked.options),
  }
  return picked.currentValue === undefined ? selector : { ...selector, currentValue: picked.currentValue }
}

/**
 * Отображает допустимые значения селектора модели в каталог моделей DSH.
 *
 * id берётся из option value ACP (затем он как есть возвращается в `GenerateOptions.model`
 * и используется как значение этого configId в `session/set_config_option`), name берётся из
 * label ACP; если ACP не даёт описание, описание не выдумывается.
 */
export function toModelCatalog(provider: string, selector: ModelSelector | undefined): LlmModelInfo[] {
  if (!selector) return []
  return selector.options.map((option) => {
    const description = option.description ?? undefined
    const entry: LlmModelInfo = {
      provider,
      id: option.value,
      name: option.name,
      inputModalities: ['text'],
    }
    return description === undefined ? entry : { ...entry, description }
  })
}
