import { LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmErrorOptions } from '@deepseek-ai/dsh-llm'

type LegacyLlmErrorConstructor = new (message: string, code: string, options?: LlmErrorOptions) => LlmError

/**
 * Создаёт `LlmError` с собственным кодом этого пакета.
 *
 * Начиная с dsh-llm 0.2.2-rc.3 конструктор `LlmError` принимает только
 * `BuiltinLlmFailureCode`; этот пакет — перенаправляющий адаптер. Коды
 * `AGY_*`, `PROTOCOL_DRIFT`, `CANCELLED` — словарь диагностики, на который
 * опираются пользователи и журналы, поэтому их бросают как есть, а не
 * подменяют общими встроенными кодами. `LlmError.fromFailure` — официальный канал повторного броска с внешним кодом; в старых хостах такой фабрики нет, и конструктор принимает строковый код напрямую.
 *
 * `options` сохраняет семантику `LlmErrorOptions`: `cause` идёт вторым
 * аргументом `fromFailure`, а `status` / `providerRetryAfterMs` / `requestId` /
 * `offloadImages` передаются полями failure без изменений.
 */
export function llmError(message: string, code: string, options?: LlmErrorOptions): LlmError {
  if (typeof LlmError.fromFailure !== 'function') {
    const LegacyLlmError: LegacyLlmErrorConstructor = LlmError as LegacyLlmErrorConstructor
    return new LegacyLlmError(message, code, options)
  }
  if (options === undefined) return LlmError.fromFailure({ message, code })
  const { cause, ...facts } = options
  return LlmError.fromFailure({ message, code, ...facts }, cause === undefined ? {} : { cause })
}
