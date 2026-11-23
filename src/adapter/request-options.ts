import type { GenerateOptions, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'

/**
 * Этот плагин — **передающий адаптер**: параметры запроса формирует DSH и передаёт их как есть
 * в сессию ACP или в линию прокси, а значения `purpose` определяет заказчик, а не этот пакет.
 *
 * Начиная с `dsh-llm` 0.2.2 тип `GenerateOptions.purpose` сведён к литеральному объединению,
 * которое пакеты-производители объявляют в `LlmRequestPurposeMap`. Наш пакет эту карту не
 * расширяет, поэтому при типе по умолчанию `purpose` равен `never`. Комментарий типа той же
 * версии явно разрешает передающему адаптеру расширить его до `string`; здесь это расширение
 * зафиксировано, чтобы реально передаваемые хостом назначения `compaction` /
 * `session-title` оставались выразимыми и сравнимыми.
 */
export type AdapterRequestOptions = GenerateOptions<string>

/** Для определения принадлежности хода нужны только идентичность сессии и назначение запроса. */
export type AdapterRequestOwner = Pick<AdapterRequestOptions, 'sessionId' | 'purpose'>

/**
 * Точка входа потока подготовленного результата объявлена с тем же расширением типа.
 *
 * `PreparedAdapterCall.stream` использует тип `GenerateOptions` по умолчанию; пакет зависит
 * только от пяти контрактных пакетов, `LlmRequestPurposeMap` пуст, и при таком типе `purpose`
 * был бы `never`, что не совпадает с объединением назначений, которое на практике даёт слияние
 * объявлений пакетов-производителей. Двухвариантность параметров метода позволяет расширить
 * тип здесь, чтобы подготовленный результат соответствовал {@link AdapterRequestOptions}.
 */
export type AdapterPreparedCall = Omit<PreparedAdapterCall, 'stream'> & {
  stream(options: AdapterRequestOptions): AsyncIterable<StreamChunk>
}
