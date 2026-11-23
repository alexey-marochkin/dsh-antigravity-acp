/**
 * Диагностика только для чтения: мандатный уровень целостности Windows (MIC, Mandatory Integrity Control).
 *
 * ## Зачем это нужно
 *
 * DSH явно помечает всё дерево `$DSH_HOME` (по умолчанию `~/.dsh`) как **низкий мандатный уровень целостности**
 * (`icacls` показывает `Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)`). Windows при
 * создании процесса **применяет мандатную метку целостности файла образа**, поэтому любой исполняемый файл, запущенный из этого дерева,
 * работает с уровнем LOW.
 *
 * Процесс уровня LOW подчиняется правилу MIC «запись вверх запрещена» и не может создавать файлы в каталоге среднего уровня целостности. Официальный
 * server во время `session/new` должен записать обновлённые учётные данные в `~/.gemini/antigravity-acp/
 * acp_token.json`, и делает это через `tempfile.NamedTemporaryFile(dir=<каталог учётных данных>)`:
 * `CreateFile(CREATE_NEW)` возвращает `ERROR_ACCESS_DENIED` → в CPython 3.10
 * `_mkstemp_inner` повторяет попытку только при истинном `isdir(dir) and access(dir, W_OK)`, а
 * `os.access(..., W_OK)` в Windows смотрит только на атрибут «только чтение» (без ACL/MIC), поэтому **повторяет бесконечно**,
 * а `session/new` никогда не возвращает ответ — снаружи это «Gemini зависает без ответа».
 *
 * Замер от 2026-10-16 (один и тот же бинарник, отличается только расположение):
 *
 * | Расположение | Метка файла | IL процесса |
 * |---|---|---|
 * | `~/.dsh/cache/antigravity-acp/1.4.0/extract-1.4.0/` | Low | LOW → зависание |
 * | `%LOCALAPPDATA%/dsh-antigravity-host/1.4.0/` | нет (Medium) | MEDIUM → норма |
 *
 * Поэтому корень установки бинарника обязан быть вне дерева с меткой Low (см. `binary.ts`,
 * `resolveInstallRoot`), а этот модуль перед запуском **явно сообщает** о ситуации, когда
 * бинарник всё ещё лежит в дереве Low**, а не оставляет пользователя перед зависанием без объяснения.
 *
 * ## Границы
 *
 * Только чтение: выполняется один `icacls <цель>` для чтения метки, ACL и метки не меняются. Неудачное определение (платформа
 * не Windows, icacls недоступен, вывод не разбирается) всегда **fail-open**: считается нормой, и никогда
 * запуск не блокируется из-за сбоя самой проверки.
 */

/** Английская метка низкой целостности в выводе icacls (это поле не локализуется вместе с системой; проверено на практике). */
export const LOW_INTEGRITY_MARKER = 'Mandatory Label\\Low Mandatory Level'

/**
 * Разбирает вывод `icacls <file>` и определяет, есть ли у целевого файла мандатная метка Low.
 *
 * Распознаётся только английская строка `Mandatory Label\\Low Mandatory Level`: остальной текст icacls
 * локализуется (в локализованной системе печатается переведённая фраза), а имя этой метки — нет.
 * Лучше пропустить, чем ошибиться: ложное срабатывание объявит рабочую конфигурацию нерабочей.
 */
export function parseLowIntegrityLabel(icaclsOutput: string): boolean {
  return icaclsOutput.toLowerCase().includes(LOW_INTEGRITY_MARKER.toLowerCase())
}

/** Диагностический текст для пользователя; учётных данных не содержит. */
export function describeLowIntegrity(executablePath: string): string {
  return [
    `Исполняемый файл находится в каталоге с низкой целостностью (Low integrity): ${executablePath}`,
    'Windows создаёт процесс по мандатной метке целостности файла образа, поэтому официальный ACP server будет работать с уровнем LOW',
    'и не сможет писать в пользовательский каталог среднего уровня целостности (~/.gemini/antigravity-acp); снаружи это выглядит как вечное зависание session/new.',
    'Установите его вне дерева с меткой Low: корень установки по умолчанию — %LOCALAPPDATA%\\dsh-antigravity-host;',
    'переопределить можно переменной окружения AGY_ACP_HOME или параметром конфигурации binaryPath.',
  ].join('')
}

export type IntegrityRunner = (target: string) => Promise<string | undefined>

/**
 * Только для чтения проверяет, есть ли у целевого файла метка Low. Не Windows — сразу false (без проверки).
 * Если `run` вернул undefined, проверка недоступна → fail-open.
 */
export async function isLowIntegrityTarget(
  target: string,
  run: IntegrityRunner,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform !== 'win32') return false
  let output: string | undefined
  try {
    output = await run(target)
  } catch {
    return false
  }
  if (output === undefined) return false
  return parseLowIntegrityLabel(output)
}
