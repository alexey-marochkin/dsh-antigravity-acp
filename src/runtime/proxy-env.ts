/**
 * Построение переменных окружения исходящего прокси.
 *
 * Официальный `agy_acp_server` сам ходит в сеть (Google OAuth + Cloud Code Assist), а `subprocess`
 * DSH очищает родительское окружение, поэтому прокси передаётся дочернему процессу только **явными переменными окружения**.
 *
 * Два обязательных ограничения:
 * 1. Приватный MCP-мост плагина привязан к `127.0.0.1`, вызовы инструментов идут через loopback. Если прокси
 *    включён без NO_PROXY, официальный процесс отправит в прокси и MCP-запросы, и ход с инструментами зависнет.
 *    Поэтому локальные адреса всегда добавляются в NO_PROXY, а список исключений пользователя только дополняет его.
 * 2. Официальный стек — Python (google-api-core / requests → urllib) под Windows, он
 *    в основном читает **верхний регистр** `*_PROXY`; ключи в нижнем регистре пишутся для возможных POSIX-образных читателей,
 *    записываются оба варианта, чтобы не было «половина трафика через прокси, половина напрямую».
 */

/** Конфигурация прокси на стороне плагина (поля взаимно однозначно соответствуют settings.ts). */
export interface ProxySettings {
  /** Адрес прокси, например `http://127.0.0.1:7890`, `socks5://127.0.0.1:7891`. */
  url?: string | undefined
  /** Список исключений через запятую, например `10.0.0.0/8,*.internal`. */
  bypass?: string | undefined
}

/** Нормализованная конфигурация прокси. */
export interface ResolvedProxy {
  url: string
  bypass: string
}

/** Бросается при недопустимом адресе прокси (упаковку в LlmError делает вызывающий). */
export class ProxyConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProxyConfigError'
  }
}

/** Локальные адреса, всегда обходящие прокси: приватный MCP-мост на 127.0.0.1 и локальный OAuth-колбэк официального процесса. */
const ALWAYS_BYPASS = ['localhost', '127.0.0.1', '::1'] as const

/** Загрузки плагина, OAuth и дочерний процесс должны поддерживать один протокол; без поддержки молчаливого прямого соединения нет. */
const KNOWN_PROTOCOLS = ['http:', 'https:', 'socks5:', 'socks5h:'] as const

/**
 * Нормализует адрес прокси из настроек: обрезает пробелы, дополняет отсутствующую схему, проверяет протокол, сохраняет данные аутентификации.
 * Пустая строка означает «без прокси» и даёт undefined.
 */
export function normalizeProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim() ?? ''
  if (trimmed === '') return undefined
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new ProxyConfigError('Не удаётся разобрать адрес прокси (пример: http://127.0.0.1:7890); проверьте имя хоста и порт')
  }
  const protocol = parsed.protocol.toLowerCase()
  if (!KNOWN_PROTOCOLS.includes(protocol as (typeof KNOWN_PROTOCOLS)[number])) {
    throw new ProxyConfigError(`Неподдерживаемый протокол прокси ${parsed.protocol} (поддерживаются ${KNOWN_PROTOCOLS.map((item) => item.replace(':', '')).join(', ')})`)
  }
  if (!parsed.hostname) {
    throw new ProxyConfigError('В адресе прокси отсутствует имя хоста (пример: http://127.0.0.1:7890)')
  }
  // host содержит порт и не содержит userinfo, поэтому данные аутентификации собираются заново.
  const credentials = parsed.username
    ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
    : ''
  return `${protocol}//${credentials}${parsed.host}`
}

/**
 * Объединяет список исключений пользователя с локальными адресами: записи пользователя идут первыми (с дедупликацией и без пустых),
 * локальные — в конце, чтобы loopback гарантированно обходил прокси.
 */
export function resolveProxyBypass(raw: string | undefined): string {
  const entries: string[] = []
  for (const part of (raw ?? '').split(',')) {
    const entry = part.trim()
    if (entry !== '' && !entries.includes(entry)) entries.push(entry)
  }
  for (const entry of ALWAYS_BYPASS) {
    if (!entries.includes(entry)) entries.push(entry)
  }
  return entries.join(',')
}

/**
 * Приводит конфигурацию прокси к виду, готовому для spawn. Если url пуст, возвращается undefined (переменные не подставляются,
 * официальный процесс идёт напрямую); иначе возвращаются нормализованный url и объединённый bypass.
 */
export function resolveProxy(settings: ProxySettings | undefined): ResolvedProxy | undefined {
  const url = normalizeProxyUrl(settings?.url)
  if (!url) return undefined
  return { url, bypass: resolveProxyBypass(settings?.bypass) }
}

/** Выбор исходящего маршрута для HTTPS-апстрима: явная настройка важнее, пустое значение наследует прокси-окружение хоста. */
export function resolveHttpsProxy(
  settings: ProxySettings | undefined,
  parent: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedProxy | undefined {
  const ambient = ambientProxyEnv(parent)
  return resolveProxy({
    url: normalizeProxyUrl(settings?.url) ?? ambient?.HTTPS_PROXY ?? ambient?.HTTP_PROXY,
    bypass: settings?.bypass ?? ambient?.NO_PROXY,
  })
}

/**
 * Формирует переменные прокси для официального дочернего процесса; без прокси возвращает undefined.
 *
 * Ключи пишутся в обоих регистрах: Python под Windows читает верхний, POSIX-образные читатели — нижний.
 * `ALL_PROXY`/`all_proxy` покрывают случай socks (общий выход urllib).
 */
export function buildProxyEnv(settings: ProxySettings | undefined): NodeJS.ProcessEnv | undefined {
  const resolved = resolveProxy(settings)
  if (!resolved) return undefined
  return {
    HTTP_PROXY: resolved.url,
    HTTPS_PROXY: resolved.url,
    ALL_PROXY: resolved.url,
    NO_PROXY: resolved.bypass,
    http_proxy: resolved.url,
    https_proxy: resolved.url,
    all_proxy: resolved.url,
    no_proxy: resolved.bypass,
  }
}

/**
 * Прокси-окружение самого процесса (то, что пользователь экспортировал для машины или терминала) —
 * резерв, когда в плагине не настроен proxyUrl.
 *
 * Зачем передавать: `subprocess` DSH очищает родительское окружение, поэтому экспортированные `*_PROXY`
 * **не** доходят до официального дочернего процесса сами; без передачи возникает «хост через прокси, официальный процесс напрямую» —
 * расщеплённый маршрут (прямое соединение с Google с этой машины не работает, это выглядит как таймаут аутентификации или запросов к моделям).
 *
 * Передаются только действительно заданные пользователем имена (с парным дополнением регистра);
 * если таких нет — undefined (прямое соединение, без выдумывания). NO_PROXY всегда дополняется записями loopback: приватный MCP-мост и
 * локальный OAuth-колбэк официального процесса работают на 127.0.0.1.
 */
export function ambientProxyEnv(
  parent: Readonly<Record<string, string | undefined>> = process.env,
): NodeJS.ProcessEnv | undefined {
  const pick = (names: readonly string[]): string | undefined => {
    for (const name of names) {
      const value = parent[name]
      if (value && value.trim().length > 0) return value.trim()
    }
    return undefined
  }
  const generic = pick(['all_proxy', 'ALL_PROXY'])
  const httpProxy = pick(['http_proxy', 'HTTP_PROXY']) ?? generic
  const httpsProxy = pick(['https_proxy', 'HTTPS_PROXY']) ?? generic
  if (!httpProxy && !httpsProxy) return undefined
  const bypass = resolveProxyBypass(pick(['no_proxy', 'NO_PROXY']))
  const env: NodeJS.ProcessEnv = { NO_PROXY: bypass, no_proxy: bypass }
  if (httpProxy) {
    env.HTTP_PROXY = httpProxy
    env.http_proxy = httpProxy
  }
  if (httpsProxy) {
    env.HTTPS_PROXY = httpsProxy
    env.https_proxy = httpsProxy
  }
  if (generic) {
    env.ALL_PROXY = generic
    env.all_proxy = generic
  }
  return env
}
