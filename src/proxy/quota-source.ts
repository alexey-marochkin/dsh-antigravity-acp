/**
 * Получение квоты в режиме прокси: переиспользует существующую трактовку
 * мониторинга квоты этого плагина (структура снимка и функции разбора из
 * `runtime/quota.ts`), но учётные данные и транспорт берутся от аккаунта прокси:
 * - учётные данные: {@link ProxyCredentialSource} (файл состояния входа официального CLI больше не читается);
 * - транспорт: agy-форма {@link ProxyTransport} (та же маскировка, что у запросов генерации);
 * - сбой сворачивается в снимок `status: 'error'`, при 401/403 — один перевыпуск и один повтор.
 *
 * AI Credits по умолчанию не запрашиваются; только после явного включения
 * `cliQuotaEnabled` сервис квоты отдельно запускает команду только для чтения
 * официального CLI, что к этому модулю не относится, и сам модуль не spawn-ит
 * никаких официальных процессов.
 */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { llmError } from '../runtime/llm-error.js'
import { buildAntigravityLoadCodeAssistMetadata } from '@cortexkit/antigravity-auth-core'
import { withProxyAccountDeadline } from './oauth.js'
import { parseQuotaSummary } from '../runtime/quota.js'
import type { QuotaGroup, QuotaSnapshot } from '../runtime/quota.js'
import { redactSensitiveText } from '../runtime/redact.js'
import type { ProxyCredentialSource } from './adapter.js'
import type { ProxyCredential } from './account-store.js'
import { proxyStatusError, readProxyText } from './transport.js'
import type { ProxyTransport } from './transport.js'

const LOAD_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist'
const QUOTA_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary'

export interface ProxyQuotaDeps {
  credential: ProxyCredentialSource
  transport: ProxyTransport
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

/** Берёт снимок квоты; любой сбой сворачивается в снимок error и наружу не бросается. */
export async function fetchProxyQuotaSnapshot(deps: ProxyQuotaDeps, signal?: AbortSignal): Promise<QuotaSnapshot> {
  const stamp = () => new Date(Date.now()).toISOString()
  try {
    return await withProxyAccountDeadline(async signal => {
    const credential = await deps.credential.credential(signal)
    if (credential === undefined) {
      return failure(stamp(), 'token-missing', 'Режим прокси не авторизован: тарифную квоту прочитать нельзя; подключите аккаунт прокси на странице настроек')
    }
    try {
      return await readWith(credential, stamp, deps, signal)
    } catch (error) {
      const status = error instanceof LlmError ? error.failure?.status : undefined
      if (status === 401 || status === 403) {
        const refreshed = await deps.credential.credential(signal, { forceRefresh: true })
        if (refreshed) return await readWith(refreshed, stamp, deps, signal)
      }
      throw error
    }
    }, signal, 45_000)
  } catch (error) {
    const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
    deps.log?.warn(`antigravity-proxy: не удалось получить квоту: ${message}`)
    return failure(stamp(), 'request-failed', message)
  }
}

async function readWith(credential: ProxyCredential, stamp: () => string, deps: ProxyQuotaDeps, signal?: AbortSignal): Promise<QuotaSnapshot> {
  const { accessToken } = credential
  const savedProject = managedProjectId(credential.projectId)
  let projectPayload: Record<string, unknown> = {}
  try {
    projectPayload = await post(LOAD_ENDPOINT, { metadata: buildAntigravityLoadCodeAssistMetadata() }, accessToken, deps, signal)
  } catch (error) {
    signal?.throwIfAborted()
    const status = error instanceof LlmError ? error.failure?.status : undefined
    // Authentication still follows the shared one-refresh rule. Project discovery
    // otherwise only enriches the snapshot when the account already has a project.
    if (savedProject === undefined || status === 401 || status === 403) throw error
    deps.log?.info('antigravity-proxy: обнаружение проекта недоступно; квоту читаем по сохранённому проекту текущего аккаунта')
  }
  const projectId = savedProject ?? managedProjectId(projectPayload.cloudaicompanionProject)
  if (!projectId) throw llmError('loadCodeAssist не вернул id проекта', 'PROTOCOL_DRIFT')
  const tiers = [projectPayload.paidTier, projectPayload.currentTier]
  const plan = tiers
    .map((tier) => (isRecord(tier) && typeof tier.name === 'string' ? tier.name : undefined))
    .find((name) => name)
  const summary = await post(QUOTA_ENDPOINT, { project: projectId }, accessToken, deps, signal)
  const groups: QuotaGroup[] = parseQuotaSummary(summary)
  return {
    status: 'ok',
    updatedAt: stamp(),
    ...(plan === undefined ? {} : { plan }),
    groups,
  }
}

async function post(url: string, payload: Record<string, unknown>, accessToken: string, deps: ProxyQuotaDeps, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await deps.transport.request({
    url,
    accessToken,
    body: JSON.stringify(payload),
    ...(signal === undefined ? {} : { signal }),
  })
  const statusError = proxyStatusError(response.status)
  if (statusError !== undefined) {
    try { await response.body?.cancel() } catch { /* best effort */ }
    throw llmError(`Запрос к сервису аккаунта прокси завершился ошибкой (HTTP ${response.status})`, response.status === 401 || response.status === 403 ? 'AUTH' : 'UPSTREAM', { status: response.status })
  }
  const text = await readProxyText(response, { ...(signal === undefined ? {} : { signal }), maxBytes: 512 * 1024,
    idleTimeoutMs: 15_000, totalTimeoutMs: 30_000 })
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : {}
  } catch {
    throw llmError('Ответ сервиса аккаунта прокси — не корректный JSON', 'PROTOCOL_DRIFT')
  }
}

/** На этапе подключения читает только существующий проект, как и поток обнаружения в project-context эталонного плагина. */
export async function resolveProxyProject(accessToken: string, transport: ProxyTransport, signal?: AbortSignal): Promise<string> {
  return withProxyAccountDeadline(async signal => {
    const deps: ProxyQuotaDeps = { credential: { credential: async () => undefined }, transport }
    const payload = await post(LOAD_ENDPOINT, { metadata: buildAntigravityLoadCodeAssistMetadata() }, accessToken, deps, signal)
    const projectId = managedProjectId(payload.cloudaicompanionProject)
    if (projectId) return projectId
    throw llmError('Вышестоящий API не вернул доступный проект; убедитесь, что аккаунт может использовать официальный Antigravity, и подключитесь снова', 'AGY_PROXY_PROJECT')
  }, signal, 30_000)
}

function managedProjectId(value: unknown): string | undefined {
  const candidate = isRecord(value) ? value.id : value
  if (typeof candidate !== 'string') return undefined
  const project = candidate.trim()
  return /^[a-z][a-z0-9-]{2,127}$/u.test(project) ? project : undefined
}

function failure(updatedAt: string, code: 'token-missing' | 'request-failed', message: string): QuotaSnapshot {
  return { status: 'error', updatedAt, groups: [], error: { code, message: redactSensitiveText(message) } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
