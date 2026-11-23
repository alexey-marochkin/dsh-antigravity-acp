/**
 * Линейная идентичность режима прокси (wire identity): заголовки обмена agy CLI
 * и фиксированные эндпоинты.
 *
 * Маскировка совпадает с dsh-tool-antigravity 0.5.2 и целиком взята из
 * аудиторской реализации `@cortexkit/antigravity-auth-core` 3.0.14:
 * - `User-Agent`: `antigravity/cli/<version> (aidev_client; os_type=…; arch=…; cl=…; auth_method=consumer)`; 
 * - порядок заголовков: Host → User-Agent → (Transfer-Encoding|Content-Length) → Authorization → Content-Type → Accept-Encoding;
 * - `:streamGenerateContent` всегда идёт chunked-кадрами, остальное — Content-Length.
 *
 * Два отличия от эталонной реализации (границы этого bundle):
 * 1. **Заголовок принадлежности DSH не передаётся**. User-Agent из
 *    `attributionHeaders()` и маскировка agy взаимоисключающи (у одного
 *    заголовка может быть только одно значение), а маскировка здесь — функция
 *    режима прокси, явно включённая пользователем; эталонная реализация кладёт
 *    принадлежность во второй приватный заголовок, а этот bundle не вводит
 *    дополнительных заголовков, чтобы не отходить от agy-формы.
 * 2. Белый список эндпоинтов допускает только методы генерации, каталога,
 *    проектов и квоты Cloud Code Assist, а также token-эндпоинт Google OAuth;
 *    прочие URL отвергаются, и вызывающий не может подставить произвольный
 *    заголовок или адрес назначения.
 */
import { Buffer } from 'node:buffer'
import { buildAgyCliHeaderPairs, buildAntigravityHarnessUserAgent } from '@cortexkit/antigravity-auth-core'

export const AGY_PROXY_USER_AGENT = buildAntigravityHarnessUserAgent()

/** Эндпоинты вышестоящего API, к которым режиму прокси разрешено подключаться напрямую (точное совпадение origin + pathname). */
export const PROXY_WIRE_ORIGINS = Object.freeze([
  'https://daily-cloudcode-pa.googleapis.com',
  'https://cloudcode-pa.googleapis.com',
  'https://oauth2.googleapis.com',
])
export const PROXY_WIRE_PATHS = Object.freeze([
  '/v1internal:streamGenerateContent',
  '/v1internal:generateContent',
  '/v1internal:fetchAvailableModels',
  '/v1internal:loadCodeAssist',
  '/v1internal:retrieveUserQuotaSummary',
  '/token',
])

export type WireHeaderPair = readonly [name: string, value: string]

export class WireIdentityError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'WireIdentityError'
    this.code = code
  }
}

export interface ProxyWireRequest {
  /** Принимает только сырой access token или готовое значение `Bearer …`; в сообщения об ошибках не попадает. */
  readonly authorization?: string
  readonly body: string | Uint8Array
  /** Для token-эндпоинта OAuth — form-кодирование; по умолчанию JSON. */
  readonly contentType?: string
}

/** Проверяет, что эндпоинт в белом списке; в query допускается только `?alt=sse`. */
export function assertProxyEndpoint(url: string): URL {
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new WireIdentityError('WIRE_ENDPOINT_INVALID', 'Недопустимая точка запроса режима прокси') }
  if (parsed.protocol !== 'https:' || !PROXY_WIRE_ORIGINS.includes(parsed.origin) || !PROXY_WIRE_PATHS.includes(parsed.pathname)) {
    throw new WireIdentityError('WIRE_ENDPOINT_INVALID', 'Точка запроса режима прокси не входит в белый список')
  }
  if (parsed.username || parsed.password || (parsed.origin === 'https://oauth2.googleapis.com') !== (parsed.pathname === '/token')) {
    throw new WireIdentityError('WIRE_ENDPOINT_INVALID', 'Неверная идентичность или путь точки запроса режима прокси')
  }
  if (parsed.search.length > 0 && parsed.search !== '?alt=sse') {
    throw new WireIdentityError('WIRE_ENDPOINT_INVALID', 'Строка запроса этой точки запроса режима прокси не поддерживается')
  }
  if (parsed.hash.length > 0) throw new WireIdentityError('WIRE_ENDPOINT_INVALID', 'Фрагмент (fragment) в точке запроса режима прокси не допускается')
  return parsed
}

function assertSafeHeaderValue(name: string, value: string): void {
  if (value.length === 0 || value.length > 4096) throw new WireIdentityError('WIRE_HEADER_UNSAFE', `${name}: превышена безопасная длина`)
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.charCodeAt(index)
    if (codePoint < 0x20 || codePoint === 0x7f) throw new WireIdentityError('WIRE_HEADER_UNSAFE', `${name}: недопустимые символы`)
  }
}

function normalizeAuthorization(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const bearer = value.startsWith('Bearer ') ? value : `Bearer ${value}`
  if (!/^Bearer\s+\S+$/u.test(bearer)) throw new WireIdentityError('WIRE_AUTH_INVALID', 'Недопустимое значение авторизации режима прокси')
  assertSafeHeaderValue('Authorization', bearer)
  return bearer
}

/**
 * Формирует последовательность заголовков в форме agy CLI (фиксированный
 * порядок; вызывающий не может добавлять, удалять или менять их).
 * Возвращаемое значение заморожено; `User-Agent` всегда {@link AGY_PROXY_USER_AGENT}.
 */
export function buildProxyHeaderPairs(url: string, request: ProxyWireRequest): readonly WireHeaderPair[] {
  const parsed = assertProxyEndpoint(url)
  if (typeof request.body !== 'string' && !(request.body instanceof Uint8Array)) {
    throw new WireIdentityError('WIRE_BODY_INVALID', 'Тело запроса режима прокси должно быть байтами ограниченного размера')
  }
  const authorization = normalizeAuthorization(request.authorization)
  const basePairs = buildAgyCliHeaderPairs(url, {
    method: 'POST',
    body: request.body as RequestInit['body'],
    headers: {
      'User-Agent': AGY_PROXY_USER_AGENT,
      ...(authorization === undefined ? {} : { Authorization: authorization }),
      'Content-Type': request.contentType ?? 'application/json',
      'Accept-Encoding': 'gzip',
    },
  })
  void parsed
  return Object.freeze(basePairs.map((pair) => Object.freeze([pair[0], pair[1]] as const)))
}

/** Сериализует фиксированную последовательность заголовков в буквальные байты HTTP/1.1 (chunked или Content-Length). */
export function serializeProxyRequest(url: string, request: ProxyWireRequest): Uint8Array {
  const parsed = assertProxyEndpoint(url)
  const pairs = buildProxyHeaderPairs(url, request)
  const body = Buffer.from(typeof request.body === 'string' ? request.body : Buffer.from(request.body))
  const lines = pairs.map(([name, value]) => `${name}: ${value}`).join('\r\n')
  const head = Buffer.from(`POST ${parsed.pathname}${parsed.search} HTTP/1.1\r\n${lines}\r\n\r\n`)
  if (!pairs.some(([name]) => name === 'Transfer-Encoding')) {
    return body.byteLength === 0 ? head : Buffer.concat([head, body])
  }
  if (body.byteLength === 0) return Buffer.concat([head, Buffer.from('0\r\n\r\n')])
  return Buffer.concat([
    head,
    Buffer.from(`${body.byteLength.toString(16)}\r\n`),
    body,
    Buffer.from('\r\n0\r\n\r\n'),
  ])
}
