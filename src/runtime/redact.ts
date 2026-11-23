/**
 * Обезличивание диагностического текста (чистая функция, без IO).
 *
 * Зачем: официальный `agy_acp_server` печатает в stderr **полный URL авторизации Google OAuth**,
 * который содержит `state`, `code_challenge`, `code_verifier` и другие
 * одноразовые фрагменты учётных данных текущего входа. Хост `subprocess` собирает stderr в режиме collect, а плагин раньше
 * напрямую приклеивал хвост stderr к `LlmError.message`, и через `normalizeLlmFailure` он попадал
 * в finish chunk — так URL авторизации оказывался в интерфейсе, журналах агента и любых последующих журналах.
 *
 * Стратегия: только **структурные и доказуемые** замены, без угадывания по ключевым словам:
 * 1. userinfo в URL (`scheme://user:pass@host`) → `scheme://***@`;
 * 2. значения параметров query в URL с чувствительными именами → `***`;
 * 3. «голые» пары ключ-значение вида `code_challenge=…` / `state=…` (вне URL) → `***`;
 * 4. заголовки учётных данных вида `Bearer <token>` (могут попасть в текст ошибок запроса квоты) → `Bearer ***`.
 *
 * Чего намеренно нет: строки не удаляются целиком (иначе теряется действительно полезная
 * диагностика вида «учётные данные отсутствуют или недействительны, нужен вход через браузер»); не угадываются имена, которых нет в списке
 * (общий `key` легко портит обычные журналы): лучше пропустить, чем испортить нормальный текст.
 */

/** Ключи query, всегда маскируемые (сравнение в нижнем регистре). */
const SENSITIVE_QUERY_KEYS = new Set([
  'access_token',
  'api_key',
  'apikey',
  'client_secret',
  'code',
  'code_challenge',
  'code_verifier',
  'id_token',
  'password',
  'refresh_token',
  'secret',
  'state',
  'token',
])

/** userinfo в URL: `scheme://user:pass@host` → `scheme://***@host`. */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi

/** Один параметр query: `name=value`, имя должно входить в список чувствительных (значение может содержать URL-кодирование). */
const SENSITIVE_QUERY_PARAM = new RegExp(
  `([?&;](?:${[...SENSITIVE_QUERY_KEYS].join('|')})=)([^&#\\s"']*)`,
  'gi',
)

/** «Голые» пары ключ-значение вне URL, например фрагменты `code_challenge: XXX` или `state=YYY` в журналах. */
const BARE_SENSITIVE_PAIR = new RegExp(
  `\\b(${[...SENSITIVE_QUERY_KEYS].join('|')})(\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;&)"']+)`,
  'gi',
)

/** Чувствительные поля в форме JSON/Python-словаря; ключ и кавычки сохраняются, экранирование поддерживается. */
const QUOTED_SENSITIVE_PAIR = new RegExp(
  `(["'](?:${[...SENSITIVE_QUERY_KEYS].join('|')})["']\\s*:\\s*)("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,}\\]]+)`,
  'gi',
)

/** Значение учётных данных вида `Authorization: Bearer <token>` / `Bearer <token>`. */
const BEARER_TOKEN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi

/** Заполнитель маски; по нему намеренно нельзя восстановить исходное значение. */
const MASK = '***'

/** Обезличивает произвольный текст. null/undefined и пустая строка возвращаются как есть, чтобы результат удобно было вставлять в шаблон. */
export function redactSensitiveText(text: string | undefined | null): string {
  if (!text) return ''
  return text
    .replace(URL_USERINFO, `$1${MASK}@`)
    .replace(QUOTED_SENSITIVE_PAIR, `$1"${MASK}"`)
    .replace(SENSITIVE_QUERY_PARAM, `$1${MASK}`)
    .replace(BARE_SENSITIVE_PAIR, `$1$2${MASK}`)
    .replace(BEARER_TOKEN, `$1${MASK}`)
}

/**
 * Превращает «долгое ожидание без результата входа» в подсказку, по которой можно действовать.
 *
 * Ключевая строка официального stderr при ожидании авторизации — `Launching browser login flow...`; остальное
 * для пользователя бессмысленно и содержит фрагменты учётных данных, поэтому возвращается только эта строка и фиксированная подсказка.
 */
export function describeAuthWait(text: string | undefined | null): string | undefined {
  const body = text ?? ''
  if (!/launching browser login flow/i.test(body)) return undefined
  return 'Официальный процесс открыл страницу входа Google. Завершите авторизацию в браузере; после этого текущий ход продолжится автоматически.'
}
