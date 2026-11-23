/**
 * Remote аккаунта прокси: управляющая плоскость аккаунта режима прокси,
 * выставленная странице настроек через Typert Gateway.
 *
 * Тот же приём подключения, что и в `quota/quota-remote.ts` (дескрипторы
 * invocations в форме generated-contribution), но пространство имён своё —
 * `agyProxyAccount`:
 * - `status`: этап / почта / источник / время обновления (без учётных данных
 *   и URL авторизации);
 * - `login`: запускает loopback-вход и возвращает **одноразовый** URL
 *   авторизации для страницы настроек;
 * - `cancel` / `logout`: отмена текущего входа / очистка локального состояния
 *   входа.
 *
 * Сам снимок квоты по-прежнему идёт через существующий `agyQuota.read`: сервис
 * квоты строки хоста выбирает источник данных по текущему режиму (CLI /
 * HTTP-фолбэк / аккаунт прокси), а клиентская «пилюля» режим не различает.
 */
import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { InvocationDescriptor, TypertCodec, TypertSchema } from '@deepseek-ai/dsh-typert-protocol'
import type { ProxyAccountService, ProxyAccountSnapshot } from './account-service.js'
import { toProxyAccountError } from './account-service.js'

export const PACKAGE_NAME = 'dsh-bundle-antigravity-host'
export const AGY_PROXY_ACCOUNT_SERVICE = 'agyProxyAccount'

export interface ProxyAccountRequest {
  action?: 'status' | 'login' | 'cancel' | 'logout'
}

export interface ProxyAccountResult {
  snapshot: ProxyAccountSnapshot
  authorizationUrl?: string
  message: string
}

function parseRequest(value: unknown): ProxyAccountRequest {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid AgYProxyAccountRequest')
  const action = (value as Record<string, unknown>).action
  if (action !== undefined && !['status', 'login', 'cancel', 'logout'].includes(String(action))) throw new TypeError('Invalid AgYProxyAccountRequest.action')
  return action === undefined ? {} : { action: action as NonNullable<ProxyAccountRequest['action']> }
}

function parseResult(value: unknown): ProxyAccountResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('Invalid AgYProxyAccountResult')
  const record = value as Record<string, unknown>
  if (typeof record.message !== 'string' || typeof record.snapshot !== 'object' || record.snapshot === null) throw new TypeError('Invalid AgYProxyAccountResult')
  return value as ProxyAccountResult
}

function strictCodec(typeSymbol: string, parse: (value: unknown) => unknown): TypertCodec {
  const schema: TypertSchema = { parse }
  return { mode: 'strict', typeSymbol, create: () => schema }
}

const requestCodec = strictCodec(`${PACKAGE_NAME}#AgYProxyAccountRequest`, parseRequest)
const resultCodec = strictCodec(`${PACKAGE_NAME}#AgYProxyAccountResult`, parseResult)

export const AGY_PROXY_ACCOUNT_INVOCATIONS: readonly InvocationDescriptor[] = [
  {
    id: `${PACKAGE_NAME}#${AGY_PROXY_ACCOUNT_SERVICE}/account`,
    service: AGY_PROXY_ACCOUNT_SERVICE,
    namespace: AGY_PROXY_ACCOUNT_SERVICE,
    method: 'account',
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: requestCodec }],
    result: resultCodec,
  },
]

/** Реализация сервиса на стороне Host: сбой сворачивается в message, исходную ошибку клиенту не отдаём. */
export class AgYProxyAccountService extends TypertRemoteService {
  private readonly auth: ProxyAccountService
  private inflight: Promise<ProxyAccountResult> | undefined

  constructor(ctx: Context, auth: ProxyAccountService) {
    super(ctx, AGY_PROXY_ACCOUNT_SERVICE)
    this.auth = auth
  }

  async account(request?: ProxyAccountRequest): Promise<ProxyAccountResult> {
    const action = request?.action ?? 'status'
    if (action === 'status') {
      const snapshot = this.auth.status()
      return { snapshot, message: snapshot.message }
    }
    if (action === 'login' && this.inflight) return this.inflight
    // Отмена/выход должны сразу попадать в сервис аккаунта и не сливаться с незавершённым входом.
    if (action !== 'login') this.inflight = undefined
    const run = (async (): Promise<ProxyAccountResult> => {
      try {
        if (action === 'login') {
          const started = await this.auth.login()
          return {
            snapshot: this.auth.status(),
            ...(started.authorizationUrl === undefined ? {} : { authorizationUrl: started.authorizationUrl }),
            message: started.message,
          }
        }
        if (action === 'cancel') {
          await this.auth.cancelLogin()
          return { snapshot: this.auth.status(), message: 'Вход в режим прокси отменён' }
        }
        await this.auth.logout()
        return { snapshot: this.auth.status(), message: 'Состояние входа режима прокси очищено' }
      } catch (error) {
        const safe = toProxyAccountError(error)
        return { snapshot: this.auth.status(), message: safe.message }
      }
    })()
    if (action === 'login') this.inflight = run
    try {
      return await run
    } finally {
      if (this.inflight === run) this.inflight = undefined
    }
  }
}
