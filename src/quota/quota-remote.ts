/**
 * Remote квоты: снимок квоты тарифа из `src/runtime/quota.ts` публикуется через Typert Gateway для
 * браузерного индикатора квоты (`remote.agyQuota.read`).
 *
 * Способ подключения взят из dsh-subusage (проверен на этом же хосте): Service наследует
 * `TypertRemoteService` и передаёт в `typert.register` дескрипторы `invocations`
 * в форме generated-contribution. Дескрипторы написаны по фактическим типам
 * `InvocationDescriptor` / `TypertCodec` из `@deepseek-ai/dsh-typert-protocol`, поля не выдумываются.
 *
 * Форма contribution у `typert.register` (package/face/schemas/model/invocations)
 * определяется по `TypertContribution` установленной оболочки и фактическому вызову dsh-subusage 0.13.3;
 * зависимость рабочей области dsh-typert-protocol экспортирует только узкий контракт, поэтому здесь используются структурные
 * интерфейсы и type guards, без маскировки через `any`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { InvocationDescriptor, TypertCodec, TypertSchema } from '@deepseek-ai/dsh-typert-protocol'
import { fetchQuotaSnapshot, QuotaError, QUOTA_CACHE_MS } from '../runtime/quota.js'
import type { CreditsSnapshot, QuotaDeps, QuotaSnapshot } from '../runtime/quota.js'
import { fetchAgyCredits } from '../runtime/credits.js'
import { fetchAgyUsage } from '../runtime/agy-cli.js'
import type { CliRun } from '../runtime/agy-cli.js'
import type { SettingsControl, AccountSnapshot, ModelSnapshot } from './control.js'
import { redactSensitiveText } from '../runtime/redact.js'
import { fetchProxyQuotaSnapshot } from '../proxy/quota-source.js'
import type { ProxyCredentialSource } from '../proxy/adapter.js'
import type { ProxyTransport } from '../proxy/transport.js'
import { AGY_PROXY_ACCOUNT_INVOCATIONS } from '../proxy/account-remote.js'
import { cliQuotaIdentity, markQuotaAge, quotaIdentity, QuotaSnapshotStore } from './snapshot-store.js'
import type { QuotaMode } from './snapshot-store.js'

export const PACKAGE_NAME = 'dsh-bundle-antigravity-host'
/** Typert service / wire namespace. */
export const AGY_QUOTA_SERVICE = 'agyQuota'

/** Тело запроса для read и refresh квоты; force используется только в models. */
export interface AgYQuotaRequest {
  force?: boolean
  source?: 'acp' | 'proxy'
  model?: string
}

/** Структурная проверка: при сбое бросается TypeError, Gateway превращает его в RemoteError. */
function parseRequest(value: unknown): AgYQuotaRequest | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid AgYQuotaRequest')
  const record = value as Record<string, unknown>
  const force = record.force
  const source = record.source
  if (force !== undefined && typeof force !== 'boolean') throw new TypeError('Invalid AgYQuotaRequest.force')
  if (source !== undefined && source !== 'acp' && source !== 'proxy') throw new TypeError('Invalid AgYQuotaRequest.source')
  const model = record.model
  if (model !== undefined && (typeof model !== 'string' || !model.trim())) throw new TypeError('Invalid AgYQuotaRequest.model')
  return { ...(force === undefined ? {} : { force }), ...(source === undefined ? {} : { source }), ...(model === undefined ? {} : { model }) }
}

function parseResult(value: unknown): QuotaSnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('Invalid AgYQuotaResult')
  const record = value as Record<string, unknown>
  if (record.status !== 'ok' && record.status !== 'error') throw new TypeError('Invalid AgYQuotaResult.status')
  if (typeof record.updatedAt !== 'string') throw new TypeError('Invalid AgYQuotaResult.updatedAt')
  if (!Array.isArray(record.groups)) throw new TypeError('Invalid AgYQuotaResult.groups')
  return value as QuotaSnapshot
}

function strictCodec(typeSymbol: string, parse: (value: unknown) => unknown): TypertCodec {
  const schema: TypertSchema = { parse }
  return { mode: 'strict', typeSymbol, create: () => schema }
}

const requestCodec = strictCodec(`${PACKAGE_NAME}#AgYQuotaRequest`, parseRequest)
const resultCodec = strictCodec(`${PACKAGE_NAME}#AgYQuotaResult`, parseResult)

function parseAccountRequest(value: unknown): { action: 'status' | 'login' | 'warmup' | 'cancel' } {
  if (value === undefined) return { action: 'status' }
  if (!value || typeof value !== 'object' || !('action' in value)
    || !['status', 'login', 'warmup', 'cancel'].includes(String(value.action))) throw new TypeError('Invalid AgYAccountRequest')
  return { action: value.action as 'status' | 'login' | 'warmup' | 'cancel' }
}
function parseAccount(value: unknown): unknown {
  if (!value || typeof value !== 'object' || !('state' in value) || !('message' in value)
    || !['idle', 'connecting', 'cancelling', 'connected', 'cancelled', 'error'].includes(String(value.state))
    || typeof value.message !== 'string') throw new TypeError('Invalid AgYAccountResult')
  return value
}
function parseModels(value: unknown): unknown {
  if (!value || typeof value !== 'object' || !('models' in value) || !Array.isArray(value.models)
    || !('status' in value) || !['ok', 'error'].includes(String(value.status))) throw new TypeError('Invalid AgYModelsResult')
  return value
}

/** Дескрипторы invocation, добавляемые пакетом (прямой унарный вызов). */
export const AGY_QUOTA_INVOCATIONS: readonly InvocationDescriptor[] = [
  ...(['read', 'refresh'] as const).map((method): InvocationDescriptor => ({
    id: `${PACKAGE_NAME}#${AGY_QUOTA_SERVICE}/${method}`,
    service: AGY_QUOTA_SERVICE,
    namespace: AGY_QUOTA_SERVICE,
    method,
    invocation: { kind: 'direct' },
    parameters: [
      { name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: requestCodec },
    ],
    result: resultCodec,
  })),
  ...(['account', 'models'] as const).map((method): InvocationDescriptor => ({
    id: `${PACKAGE_NAME}#${AGY_QUOTA_SERVICE}/${method}`,
    service: AGY_QUOTA_SERVICE, namespace: AGY_QUOTA_SERVICE, method,
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true,
      codec: method === 'account' ? strictCodec(`${PACKAGE_NAME}#AgYAccountRequest`, parseAccountRequest) : requestCodec }],
    result: method === 'account' ? strictCodec(`${PACKAGE_NAME}#AgYAccountResult`, parseAccount) : strictCodec(`${PACKAGE_NAME}#AgYModelsResult`, parseModels),
  })),
]

/** Интерфейс регистрации typert хоста (в форме TypertContribution установленной оболочки). */
interface TypertContribution {
  readonly package: string
  readonly face: 'host' | 'client'
  readonly schemas: readonly unknown[]
  readonly model: {
    readonly services: readonly unknown[]
    readonly events: readonly unknown[]
    readonly objects: readonly unknown[]
  }
  readonly invocations: readonly InvocationDescriptor[]
}

interface HostTypertRegistrar {
  register(contribution: TypertContribution): () => void | Promise<void>
}

function isRegistrar(value: unknown): value is HostTypertRegistrar {
  return typeof value === 'object' && value !== null
    && typeof (value as { register?: unknown }).register === 'function'
}

/** Передаёт contribution в Gateway; при отсутствии службы typert молча пропускается (профиль без Web тоже загружается). */
export function registerAgYQuotaRemote(ctx: Context): void {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => {
      const candidate: unknown = scope.get('typert')
      if (!isRegistrar(candidate)) {
        // Нужен след: раньше при отсутствии typert было «молча пропустить», и при проблеме нельзя было отличить это от «регистрация прошла,
        // но клиент не подключился» (2026-10-17 разбор индикатора квоты упёрся именно в это).
        ctx.logger?.warn?.('antigravity-acp: служба typert недоступна, remote квоты не зарегистрирован')
        return () => undefined
      }
      let dispose: () => void | Promise<void>
      try {
        dispose = candidate.register({
          package: PACKAGE_NAME,
          face: 'host',
          schemas: [],
          model: { services: [], events: [], objects: [] },
          invocations: [...AGY_QUOTA_INVOCATIONS, ...AGY_PROXY_ACCOUNT_INVOCATIONS],
        })
      } catch (error) {
        ctx.logger?.warn?.('antigravity-acp: регистрация remote квоты не удалась', error)
        return () => undefined
      }
      ctx.logger?.info?.(
        `antigravity-acp: remote квоты зарегистрирован (package=${PACKAGE_NAME} service=${AGY_QUOTA_SERVICE} method=read)`,
      )
      return dispose
    }, 'antigravity-acp: quota remote')
  })
}

export interface AgYQuotaServiceOptions {
  control?: SettingsControl

  /** Точки внедрения для тестов (fetch, файлы, часы и т.п.), в продакшене не передаются. */
  deps?: QuotaDeps
  /**
   * Канал только для чтения официального CLI (`agy -p /usage` и `agy -p /credits`).
   * Используется только когда {@link cliQuotaEnabled} возвращает true; по умолчанию или при отключении
   * agy не запускается ни в одном режиме (квота тарифа идёт встроенным прямым запросом, AI Credits не запрашиваются).
   */
  cli?: { run: CliRun; cliPath: string }
  /** Re-detect installations without restarting the host. */
  resolveCli?: () => { run: CliRun; cliPath: string } | undefined
  /** Разрешено ли брать данные у локального agy CLI; по умолчанию нет (читается на месте, переключается сразу вместе с настройкой). */
  cliQuotaEnabled?: () => boolean
  /** Текущий режим генерации; в режиме прокси квота тарифа берётся у аккаунта прокси. */
  mode?: () => 'acp' | 'proxy'
  /** Сохранённое сопоставление официальных моделей, чтобы индикатор выбирал группу квоты по фактическому семейству. */
  modelTarget?: (model: string) => string | undefined
  /** Поверхность получения квоты в режиме прокси (учётные данные + передача линии agy); без неё режим прокси откатывается к схеме ACP. */
  proxyQuota?: { credential: ProxyCredentialSource & { revision?(): number }; transport: ProxyTransport }
  /** Stable, read-only proxy account fingerprint; never obtains or refreshes access. */
  proxyIdentity?: () => Promise<string | undefined>
  snapshotDirectory?: string
  background?: boolean
  onScopeChange?: (tick: () => void) => () => void
  /** Журнал хоста (`ctx.logger` подключается в index.ts); фиксирует источник и результат каждого получения данных. */
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

/**
 * Служба получения квоты: `read(request)` возвращает снимок, сбой сворачивается в `status: 'error'` без бросания.
 *
 * Поля намеренно объявлены TS `private`, а не ES `#private`: методы Cordis Service вызываются через Proxy,
 * `this` — это прокси, а не сам экземпляр, и `#x` бросит "Cannot read private member #x from an
 * object whose class did not declare it".
 */
export class AgYQuotaService extends TypertRemoteService {
  private readonly _snapshots: QuotaSnapshotStore
  private readonly _persistent: boolean
  private readonly _proxyIdentity: AgYQuotaServiceOptions['proxyIdentity']
  private readonly _lifetime = new AbortController()
  private readonly _deps: QuotaDeps
  private readonly _cli: { run: CliRun; cliPath: string } | undefined
  private readonly _resolveCli: AgYQuotaServiceOptions['resolveCli']
  private readonly _cliQuotaEnabled: AgYQuotaServiceOptions['cliQuotaEnabled']
  private readonly _mode: AgYQuotaServiceOptions['mode']
  private readonly _modelTarget: AgYQuotaServiceOptions['modelTarget']
  private readonly _proxyQuota: AgYQuotaServiceOptions['proxyQuota']
  private readonly _log: AgYQuotaServiceOptions['log']
  private readonly _control: SettingsControl | undefined
  private _inflight?: { key: string; result: Promise<boolean> }

  constructor(ctx: Context, options: AgYQuotaServiceOptions = {}) {
    super(ctx, AGY_QUOTA_SERVICE)
    this._deps = options.deps ?? {}
    this._snapshots = new QuotaSnapshotStore(options.snapshotDirectory)
    this._persistent = options.snapshotDirectory !== undefined
    this._proxyIdentity = options.proxyIdentity
    this._cli = options.cli
    this._resolveCli = options.resolveCli
    this._cliQuotaEnabled = options.cliQuotaEnabled
    this._mode = options.mode
    this._modelTarget = options.modelTarget
    this._proxyQuota = options.proxyQuota
    this._log = options.log
    this._control = options.control
    if (options.background) {
      ctx.effect(() => {
        const tick = () => { void this.refresh().catch(error => this._log?.warn('antigravity-acp: обновление квоты не удалось: ' + redactSensitiveText(String(error)))) }
        let start: ReturnType<typeof setTimeout> | undefined
        const schedule = () => { clearTimeout(start); start = setTimeout(tick, 0); start.unref() }
        const off = options.onScopeChange?.(schedule)
        schedule()
        const interval = setInterval(tick, QUOTA_CACHE_MS)
        interval.unref()
        return () => { off?.(); clearTimeout(start); clearInterval(interval); this._lifetime.abort() }
      }, 'antigravity: background quota refresh')
    }
  }

  account(request?: { action: 'status' | 'login' | 'warmup' | 'cancel' }): AccountSnapshot {
    if (!this._control) throw new Error('Служба управления аккаунтом не готова')
    return this._control.account(parseAccountRequest(request).action)
  }

  async models(request?: AgYQuotaRequest): Promise<ModelSnapshot> {
    if (!this._control) throw new Error('Служба управления моделями не готова')
    return this._control.models(parseRequest(request)?.force === true)
  }

  /** Pure snapshot read: no provider requests, CLI calls, or OAuth refresh. */
  async read(request?: AgYQuotaRequest): Promise<QuotaSnapshot> {
    const scope = await this.snapshotScope(request)
    const snapshot = await this._snapshots.read(scope.mode, scope.key, scope.persistent)
    if (scope.epoch !== this.epoch()) return this.read(request)
    const value = snapshot === undefined ? this.emptySnapshot() : markQuotaAge(snapshot, (this._deps.now ?? Date.now)())
    if (!scope.cliOn && value.credits === undefined) value.credits = this.creditsUnavailable(false, value.updatedAt)
    return request?.model ? { ...value, requestedModel: request.model, routeModel: this._modelTarget?.(request.model) || request.model } : value
  }

  /** Sole upstream entry point; host timer and explicit refresh share in-flight work. */
  async refresh(request?: AgYQuotaRequest): Promise<QuotaSnapshot> {
    return this.refreshCurrent(request, true)
  }

  private async refreshCurrent(request: AgYQuotaRequest | undefined, retry: boolean): Promise<QuotaSnapshot> {
    const scope = await this.snapshotScope(request)
    const flightKey = scope.epoch + ':' + scope.key
    if (this._inflight?.key === flightKey) {
      const committed = await this._inflight.result
      if (!committed && retry && !this._lifetime.signal.aborted) return this.refreshCurrent(request, false)
      return this.read(request)
    }
    if (this._inflight) {
      await this._inflight.result
      return this.refreshCurrent(request, retry)
    }
    if (this._lifetime.signal.aborted) return this.read(request)
    const result = this.pull(scope)
    this._inflight = { key: flightKey, result }
    let committed: boolean
    try { committed = await result }
    finally { if (this._inflight?.result === result) this._inflight = undefined }
    if (!committed && retry && !this._lifetime.signal.aborted) return this.refreshCurrent(request, false)
    return this.read(request)
  }

  private currentMode(): QuotaMode { return this._mode?.() ?? 'acp' }

  private epoch(): string {
    const mode = this.currentMode()
    return JSON.stringify([mode, mode === 'proxy' ? this._proxyQuota?.credential.revision?.() ?? 0 : 0, this._cliQuotaEnabled?.() === true])
  }

  private async snapshotScope(request?: AgYQuotaRequest): Promise<{ mode: QuotaMode; epoch: string; key: string; persistent: boolean; cliOn: boolean }> {
    const mode = this.currentMode()
    if (request?.source !== undefined && request.source !== mode) throw new Error('Режим выбранной модели не совпадает с текущим режимом генерации; выберите модель заново в сессии')
    const cliOn = this._cliQuotaEnabled?.() === true
    const epoch = this.epoch()
    const [cli, proxy] = await Promise.all([
      this._persistent && (mode === 'acp' || cliOn) ? cliQuotaIdentity(this._deps) : undefined,
      mode === 'proxy' ? this._proxyIdentity?.() : undefined,
    ])
    if (epoch !== this.epoch()) return this.snapshotScope(request)
    const persistent = mode === 'acp' ? cli !== undefined : proxy !== undefined && (!cliOn || cli !== undefined)
    const key = quotaIdentity(mode, cliOn ? 'cli-on' : 'cli-off', cli ?? '', proxy ?? '', persistent ? '' : epoch)
    return { mode, epoch, key, persistent, cliOn }
  }

  private emptySnapshot(): QuotaSnapshot {
    return { status: 'error', updatedAt: new Date((this._deps.now ?? Date.now)()).toISOString(), groups: [],
      error: { code: 'not-fetched', message: 'Снимка квоты пока нет; его можно запросить вручную' } }
  }

  private creditsUnavailable(cliOn: boolean, updatedAt: string): CreditsSnapshot {
    return { status: 'unavailable', updatedAt, error: { code: cliOn ? 'cli-unavailable' : 'cli-disabled',
      message: cliOn ? 'Официальный agy CLI не найден, запрос AI Credits невозможен' : 'Получение данных через agy CLI отключено, AI Credits не запрашиваются' } }
  }

  private async pull(scope: Awaited<ReturnType<AgYQuotaService['snapshotScope']>>): Promise<boolean> {
    const previous = await this._snapshots.read(scope.mode, scope.key, scope.persistent)
    if (scope.epoch !== this.epoch() || this._lifetime.signal.aborted) return false
    const [fresh, freshCredits] = await this.collect(scope)
    // The account may have changed outside DSH (official CLI), or in this host.
    const latest = await this.snapshotScope()
    if (this._lifetime.signal.aborted || scope.epoch !== latest.epoch || scope.key !== latest.key) return false
    const credits = freshCredits.status === 'error' && previous?.credits?.status === 'ok'
      ? { ...previous.credits, stale: true, staleReason: freshCredits.error?.message ?? 'Не удалось обновить баланс' } : freshCredits
    const snapshot = fresh.status === 'error' && previous?.status === 'ok'
      ? { ...previous, stale: true, staleReason: fresh.error?.message ?? 'Обновление не удалось' } : fresh
    try { await this._snapshots.put(scope.mode, scope.key, { ...snapshot, credits }, scope.persistent) }
    catch { this._log?.warn('antigravity-acp: не удалось записать снимок квоты; текущая квота всё ещё доступна в этом хосте') }
    return true
  }

  private async collect({ mode, cliOn }: { mode: QuotaMode; cliOn: boolean }): Promise<[QuotaSnapshot, CreditsSnapshot]> {
    const updatedAt = new Date((this._deps.now ?? Date.now)()).toISOString()
    try {
      const cli = cliOn ? (this._resolveCli?.() ?? this._cli) : undefined
      const proxy = this._proxyQuota
      this._log?.info('antigravity-acp: обновляем снимок квоты')
      return await Promise.all([
        mode === 'proxy'
          ? proxy === undefined ? Promise.resolve<QuotaSnapshot>({ status: 'error', updatedAt, groups: [], error: { code: 'request-failed', message: 'Служба квоты прокси не готова' } })
            : fetchProxyQuotaSnapshot({ credential: proxy.credential, transport: proxy.transport, log: this._log }, this._lifetime.signal)
          : cli ? fetchAgyUsage(cli.run, cli.cliPath) : fetchQuotaSnapshot({}, this._deps),
        cli ? fetchAgyCredits(cli.run, cli.cliPath) : Promise.resolve(this.creditsUnavailable(cliOn, updatedAt)),
      ])
    } catch (error) {
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      this._log?.warn('antigravity-acp: обновление квоты не удалось: ' + message)
      return [{ status: 'error', updatedAt, groups: [], error: { code: error instanceof QuotaError ? error.code : 'request-failed', message } },
        { status: 'error', updatedAt, error: { code: 'request-failed', message } }]
    }
  }
}
