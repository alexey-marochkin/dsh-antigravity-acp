/** Приватный для Host аккаунт прокси: импорт из CLI, OAuth, подключение проекта и отменяемая последовательная запись. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { createHash } from 'node:crypto'
import { llmError } from '../runtime/llm-error.js'
import { ProxyAccountStore, importCliCredential, isProxyCredentialUsable } from './account-store.js'
import type { ProxyCredential } from './account-store.js'
import { createProxyOAuthFlow, ProxyOAuthError, refreshProxyAccessToken } from './oauth.js'
import type { ProxyOAuthFlow, ProxyOAuthFlowOptions, ProxyOAuthStatus } from './oauth.js'
import type { ProxyCredentialSource } from './adapter.js'
import { TOKEN_SUBPATH } from '../runtime/quota.js'
import { redactSensitiveText } from '../runtime/redact.js'
import { resolveProxyProject } from './quota-source.js'
import { createProxyTransport } from './transport.js'
import type { ProxyTransport } from './transport.js'

export type ProxyAccountPhase = 'signed-out' | 'pending-login' | 'signed-in' | 'login-failed'
export interface ProxyAccountSnapshot {
  phase: ProxyAccountPhase
  message: string
  email?: string
  source?: ProxyCredential['source']
  updatedAt: string
  oauth?: ProxyOAuthStatus
  revision?: number
  connectionStage?: 'preparing' | 'authorizing' | 'finishing'
}
export interface ProxyAccountServiceOptions {
  cacheDir: string
  fetchImpl?: typeof fetch
  cliTokenPath?: string
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
  now?: () => number
  store?: ProxyAccountStore
  oauthFlow?: ProxyOAuthFlow
  /** Изолированные тесты подменяют слушатель и таймауты, но выполняют реальный OAuth-поток. */
  oauthOptions?: Pick<ProxyOAuthFlowOptions, 'listenerFactory' | 'ttlMs'>
  /** Линейный транспорт agy, осведомлённый о прокси, для общих запросов генерации. */
  projectTransport?: ProxyTransport
}

export class ProxyAccountService implements ProxyCredentialSource {
  private readonly store: ProxyAccountStore
  private readonly oauth: ProxyOAuthFlow
  private readonly options: ProxyAccountServiceOptions
  private readonly projectTransport: ProxyTransport
  private refreshing: Promise<ProxyCredential | undefined> | undefined
  private refreshAbort?: AbortController
  private loginAbort?: AbortController
  private generation = 0
  private signedOut = false
  private accountRevision = 0
  private publishedAccount = false
  private readonly listeners = new Set<() => void>()
  private writes: Promise<void> = Promise.resolve()
  private lastStatus: ProxyAccountSnapshot = { phase: 'signed-out', message: 'Режим прокси не авторизован', updatedAt: new Date().toISOString() }

  constructor(options: ProxyAccountServiceOptions) {
    this.options = options
    this.store = options.store ?? new ProxyAccountStore({ cacheDir: options.cacheDir })
    this.projectTransport = options.projectTransport ?? createProxyTransport()
    this.oauth = options.oauthFlow ?? createProxyOAuthFlow({
      ...options.oauthOptions,
      fetchImpl: options.fetchImpl ?? globalThis.fetch,
      commit: async (token, signal) => {
        const generation = this.generation
        this.setStatus({ phase: 'pending-login', connectionStage: 'finishing', message: 'Авторизация Google завершена: проверяем проект и сохраняем состояние входа…' })
        let projectId: string
        try { projectId = await resolveProxyProject(token.accessToken, this.projectTransport, signal) } catch (error) {
          signal.throwIfAborted()
          const status = error instanceof LlmError ? error.failure?.status : undefined
          const detail = error instanceof LlmError && error.code === 'AGY_PROXY_PROJECT'
            ? 'Вышестоящий API не вернул доступный проект; убедитесь, что аккаунт может использовать официальный Antigravity, и подключитесь снова'
            : status ? `Запрос к сервису проекта завершился ошибкой (HTTP ${status}); подключитесь снова` : 'Запрос к сервису проекта завершился ошибкой или по таймауту; проверьте сеть и подключитесь снова'
          throw new ProxyOAuthError('project-detection-failed', `Авторизация Google завершена, но ${detail}`)
        }
        const credential: ProxyCredential = {
          accessToken: token.accessToken, refreshToken: token.refreshToken, expiresAt: token.expiresAt,
          projectId, ...(token.email === undefined ? {} : { email: token.email }), source: 'login',
          updatedAt: new Date(this.now()).toISOString(),
        }
        try {
          if (!await this.saveCredential(credential, generation, signal) || signal.aborted || generation !== this.generation) throw new ProxyOAuthError('cancelled', 'Вход в режим прокси отменён')
        } catch (error) {
          signal.throwIfAborted()
          if (error instanceof ProxyOAuthError) throw error
          throw new ProxyOAuthError('credential-save-failed', 'Авторизация Google завершена, но сохранить состояние входа локально не удалось; проверьте права на каталог кэша и подключитесь снова')
        }
        this.setStatus({ phase: 'signed-in', message: 'Вход в режим прокси выполнен', ...(token.email ? { email: token.email } : {}), source: 'login' })
        // Явный OAuth каждый раз может привести другой аккаунт; поколение сохраняет только обычное обновление token.
        this.publishedAccount = false
        this.publishAccount()
        return credential
      },
    })
  }

  /** К моменту возврата access должен быть рабочим, а проект подключён; нерабочий CLI не отменяет явный OAuth. */
  async ensureCredential(signal?: AbortSignal): Promise<ProxyCredential | undefined> {
    signal?.throwIfAborted()
    if (this.signedOut) return undefined
    const generation = this.generation
    await this.writes
    if (generation !== this.generation || this.signedOut) return undefined
    const current = this.store.peek() ?? await this.store.load()
    if (generation !== this.generation) return undefined
    if (isProxyCredentialUsable(current, this.now())) return this.prepareCredential(current!, generation, signal)
    if (current?.refreshToken) {
      const refreshed = await this.refresh(signal)
      if (refreshed) return this.prepareCredential(refreshed, generation, signal)
    }
    // Импорт из CLI разрешён, только когда аккаунта прокси ещё нет. При сбое
    // обновления существующего аккаунта нельзя молча брать другой аккаунт из
    // CLI; явный повторный вход по-прежнему идёт через OAuth.
    const imported = current ? undefined : await importCliCredential(this.cliTokenPath(), this.now())
    if (imported && generation === this.generation) {
      let usable = imported
      if (!isProxyCredentialUsable(usable, this.now())) {
        if (!usable.refreshToken) return undefined
        try {
          const issued = await refreshProxyAccessToken(usable.refreshToken, this.options.fetchImpl ?? globalThis.fetch, () => this.now(), signal)
          usable = { ...usable, ...issued }
        } catch { signal?.throwIfAborted(); return undefined }
      }
      usable = { ...usable, projectId: await resolveProxyProject(usable.accessToken, this.projectTransport, signal) }
      if (!await this.saveCredential(usable, generation, signal) || generation !== this.generation || signal?.aborted) return undefined
      this.setStatus({ phase: 'signed-in', message: 'Состояние входа официального CLI импортировано', source: 'cli-import' })
      this.publishedAccount = false
      this.publishAccount()
      return usable
    }
    if (!current && generation === this.generation && this.lastStatus.phase !== 'pending-login') this.setStatus({ phase: 'signed-out', message: 'Режим прокси не авторизован: сначала подключите аккаунт прокси на странице настроек' })
    return undefined
  }

  async credential(signal?: AbortSignal, options?: { forceRefresh?: boolean }): Promise<ProxyCredential | undefined> {
    if (options?.forceRefresh) {
      const generation = this.generation
      const credential = await this.refresh(signal)
      return credential ? this.prepareCredential(credential, generation, signal) : undefined
    }
    return this.ensureCredential(signal)
  }

  async refresh(signal?: AbortSignal): Promise<ProxyCredential | undefined> {
    signal?.throwIfAborted()
    if (this.signedOut) return undefined
    if (this.refreshing) return settleShared(this.refreshing, signal)
    const generation = this.generation
    const controller = new AbortController()
    this.refreshAbort = controller
    // Общий перевыпуск прерывает только внутренний жизненный цикл (выход,
    // смена аккаунта, превышение бюджета). Подмешивание signal вызывающего
    // приводило бы к тому, что отмена одного запроса объявляла бы остальных
    // неавторизованными; свой отказ каждый выражает через settleShared.
    const refreshSignal = controller.signal
    const run = (async (): Promise<ProxyCredential | undefined> => {
      const current = this.store.peek() ?? await this.store.load()
      if (!current?.refreshToken || generation !== this.generation) return undefined
      try {
        const issued = await refreshProxyAccessToken(current.refreshToken, this.options.fetchImpl ?? globalThis.fetch, () => this.now(), refreshSignal)
        const next = { ...current, ...issued, updatedAt: new Date(this.now()).toISOString() }
        return await this.saveCredential(next, generation, refreshSignal) ? next : undefined
      } catch (error) {
        if (!refreshSignal.aborted) {
          this.options.log?.warn('antigravity-proxy: не удалось перевыпустить access token')
          // Учётные данные есть, но перевыпуск не удался (сеть/таймаут/отказ
          // вышестоящего API): оставляем в статусе читаемую причину, чтобы
          // сторона запроса не сообщала только «требуется вход».
          if (generation === this.generation && !this.signedOut) {
            this.setStatus({ phase: 'signed-in', message: `Не удалось обновить состояние входа: ${toProxyAccountError(error).message}` })
          }
        }
        return undefined
      }
    })()
    this.refreshing = run
    // Сначала catch: если run отклонится (например, бросит колбэк подписки на
    // статус), цепочка finally не должна дать rejection без handler (Node по
    // умолчанию завершит процесс).
    void run.catch(() => undefined).finally(() => {
      // Вызывающий может вернуться раньше из-за своей отмены; очистка должна
      // ждать фактического завершения общей операции, иначе следующий вызов
      // повторит тот же перевыпуск.
      if (this.refreshing === run) this.refreshing = undefined
      if (this.refreshAbort === controller) this.refreshAbort = undefined
    })
    return settleShared(run, signal)
  }

  async login(signal?: AbortSignal): Promise<{ authorizationUrl?: string; message: string }> {
    signal?.throwIfAborted()
    this.loginAbort?.abort(new ProxyOAuthError('cancelled', 'Вход в режим прокси отменён'))
    const controller = new AbortController()
    this.loginAbort = controller
    const loginSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    this.signedOut = false
    const generation = this.generation
    this.setStatus({ phase: 'pending-login', connectionStage: 'preparing', message: 'Проверяем существующее состояние входа и подключаем проект…' })
    try {
      let existing: ProxyCredential | undefined
      try {
        existing = await this.ensureCredential(loginSignal)
      } catch (error) {
        if (generation !== this.generation || loginSignal.aborted) return { message: 'Вход в режим прокси отменён' }
        const status = error instanceof LlmError ? error.failure?.status : undefined
        if (status !== 401 && status !== 403) {
          this.setStatus({ phase: 'login-failed', message: toProxyAccountError(error).message })
          throw error
        }
        // Импортированный access отклонён сервером — пользователь может перейти на новую авторизацию OAuth.
      }
      if (generation !== this.generation || loginSignal.aborted) return { message: 'Вход в режим прокси отменён' }
      if (isProxyCredentialUsable(existing, this.now())) return { message: existing!.source === 'cli-import' ? 'Состояние входа официального CLI импортировано, аккаунт прокси доступен' : 'Аккаунт прокси авторизован' }
      let started: Awaited<ReturnType<ProxyOAuthFlow['start']>>
      try { started = await this.oauth.start() } catch (error) {
        if (generation === this.generation && !loginSignal.aborted) this.setStatus({ phase: 'login-failed', message: toProxyAccountError(error).message })
        throw error
      }
      if (generation !== this.generation) return { message: 'Вход в режим прокси отменён' }
      this.setStatus({ phase: 'pending-login', connectionStage: 'authorizing', message: 'Ожидаем завершения авторизации Google в браузере…' })
      return { authorizationUrl: started.authorizationUrl, message: 'Завершите авторизацию Google в браузере; после этого вы автоматически вернётесь в плагин' }
    } finally {
      if (this.loginAbort === controller) this.loginAbort = undefined
    }
  }

  oauthStatus(): ProxyOAuthStatus {
    const { authorizationUrl: _authorizationUrl, ...status } = this.oauth.status()
    return status
  }

  async cancelLogin(): Promise<void> {
    this.setStatus({ phase: 'signed-out', message: 'Отменяем вход в режим прокси…' })
    this.invalidatePending()
    const clear = this.clearCredential()
    try {
      await Promise.all([this.oauth.cancel(), clear])
      this.setStatus({ phase: 'signed-out', message: 'Вход в режим прокси отменён' })
    } catch (error) {
      this.setStatus({ phase: 'signed-out', message: `Вход остановлен, но локальное состояние входа очистить не удалось: ${toProxyAccountError(error).message}` })
      throw error
    }
  }

  async logout(): Promise<void> {
    this.setStatus({ phase: 'signed-out', message: 'Выходим и очищаем состояние входа режима прокси…' })
    this.invalidatePending()
    const clear = this.clearCredential()
    try {
      await Promise.all([this.oauth.cancel(), clear])
      this.setStatus({ phase: 'signed-out', message: 'Состояние входа режима прокси очищено' })
    } catch (error) {
      this.setStatus({ phase: 'signed-out', message: `Аккаунт отключён, но локальное состояние входа очистить не удалось: ${toProxyAccountError(error).message}` })
      throw error
    }
  }

  status(): ProxyAccountSnapshot {
    const credential = this.store.peek()
    if (!this.signedOut && credential?.projectId && isProxyCredentialUsable(credential, this.now())) {
      return { ...this.lastStatus, phase: 'signed-in', connectionStage: undefined,
        message: this.lastStatus.phase === 'signed-in' ? this.lastStatus.message : 'Аккаунт прокси доступен',
        ...(credential.email === undefined ? {} : { email: credential.email }), source: credential.source,
        updatedAt: credential.updatedAt, revision: this.accountRevision }
    }
    const oauth = this.oauthStatus()
    if (!this.signedOut && this.lastStatus.phase === 'pending-login' && this.lastStatus.connectionStage !== 'preparing' && ['failed', 'expired', 'port-conflict'].includes(oauth.phase)) {
      return { ...this.lastStatus, phase: 'login-failed', connectionStage: undefined, message: oauthFailureMessage(oauth),
        revision: this.accountRevision, oauth }
    }
    if (!this.signedOut && this.lastStatus.phase === 'pending-login' && this.lastStatus.connectionStage !== 'preparing' && oauth.phase === 'finishing') {
      return { ...this.lastStatus, connectionStage: 'finishing', message: 'Завершаем авторизацию Google и подключаем проект…', revision: this.accountRevision, oauth }
    }
    if (!this.signedOut && this.lastStatus.phase === 'signed-in') {
      return { ...this.lastStatus, phase: 'login-failed', message: 'Учётные данные аккаунта прокси недействительны; подключитесь снова', revision: this.accountRevision, oauth }
    }
    return { ...this.lastStatus, revision: this.accountRevision, oauth }
  }

  email(): string | undefined { return this.signedOut ? undefined : this.store.peek()?.email }
  async quotaIdentity(): Promise<string | undefined> {
    const generation = this.generation
    if (this.signedOut) return undefined
    const account = this.store.peek() ?? await this.store.load()
    if (!account || this.signedOut || generation !== this.generation) return undefined
    const stable = account.email ?? account.refreshToken ?? account.accessToken
    return stable && account.projectId
      ? createHash('sha256').update(JSON.stringify([stable, account.projectId])).digest('hex') : undefined
  }
  revision(): number { return this.accountRevision }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  async dispose(): Promise<void> {
    this.invalidatePending()
    await this.oauth.dispose()
    await this.writes
    this.listeners.clear()
  }

  private now(): number { return (this.options.now ?? Date.now)() }
  private cliTokenPath(): string { return this.options.cliTokenPath ?? join(homedir(), ...TOKEN_SUBPATH) }

  private invalidatePending(): void {
    this.generation++
    this.signedOut = true
    this.publishedAccount = false
    this.refreshAbort?.abort()
    this.loginAbort?.abort(new ProxyOAuthError('cancelled', 'Вход в режим прокси отменён'))
    this.loginAbort = undefined
    this.refreshAbort = undefined
    this.refreshing = undefined
    this.accountChanged()
  }

  private async saveCredential(credential: ProxyCredential, generation: number, signal?: AbortSignal): Promise<boolean> {
    const write = this.writes.then(async () => {
      if (generation !== this.generation || signal?.aborted) return false
      await this.store.save(credential)
      if (generation !== this.generation || signal?.aborted) {
        await this.store.clear()
        return false
      }
      return true
    })
    this.writes = write.then(() => undefined, () => undefined)
    return write
  }

  private async clearCredential(): Promise<void> {
    const clear = this.writes.then(() => this.store.clear())
    this.writes = clear.catch(() => undefined)
    await clear
  }

  private async prepareCredential(credential: ProxyCredential, generation: number, signal?: AbortSignal): Promise<ProxyCredential | undefined> {
    let next = credential
    if (!next.projectId) {
      next = { ...next, projectId: await resolveProxyProject(next.accessToken, this.projectTransport, signal) }
      if (!await this.saveCredential(next, generation, signal)) return undefined
    }
    if (generation !== this.generation || this.signedOut || signal?.aborted) return undefined
    this.setStatus({ phase: 'signed-in', message: 'Аккаунт прокси доступен', source: next.source, ...(next.email ? { email: next.email } : {}) })
    this.publishAccount()
    return next
  }

  private publishAccount(): void {
    if (this.publishedAccount) return
    this.publishedAccount = true
    this.accountChanged()
  }
  private accountChanged(): void {
    this.accountRevision++
    for (const listener of this.listeners) {
      try { listener() } catch { this.options.log?.warn('antigravity-proxy: сбой слушателя изменений аккаунта') }
    }
  }
  private setStatus(patch: Partial<ProxyAccountSnapshot> & { phase: ProxyAccountPhase; message: string }): void {
    this.lastStatus = { phase: patch.phase, message: redactSensitiveText(patch.message),
      ...(patch.email === undefined ? {} : { email: patch.email }), ...(patch.source === undefined ? {} : { source: patch.source }),
      ...(patch.connectionStage === undefined ? {} : { connectionStage: patch.connectionStage }),
      updatedAt: new Date(this.now()).toISOString() }
  }
}

/**
 * Ждёт общую операцию в полёте, позволяя signal вызывающего влиять только на
 * **это ожидание**: при отмене вызывающего ожидание возвращает undefined, а
 * общая операция доходит до конца и записывает результат, не увлекая
 * остальных ожидающих в тот же сбой.
 */
function settleShared<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = (): void => { signal.removeEventListener('abort', onAbort); resolve(undefined) }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

function oauthFailureMessage(oauth: ProxyOAuthStatus): string {
  if (oauth.phase === 'expired') return 'Авторизация режима прокси истекла; подключитесь снова'
  if (oauth.phase === 'port-conflict') return 'Порт колбэка авторизации режима прокси занят; закройте занимающую его программу и повторите'
  if (oauth.errorCode === 'project-detection-failed' || oauth.errorCode === 'credential-save-failed') {
    return oauth.errorMessage ?? (oauth.errorCode === 'project-detection-failed' ? 'Авторизация Google завершена, но проверка проекта не удалась; подключитесь снова' : 'Не удалось сохранить локальное состояние входа; подключитесь снова')
  }
  if (oauth.errorCode === 'oauth-error') return 'Авторизация Google отклонена или не завершена; подключитесь снова и разрешите авторизацию'
  if (oauth.errorCode === 'missing-code') return 'В колбэке Google нет кода авторизации; подключитесь снова'
  if (oauth.errorCode === 'token-exchange-failed') return 'Обмен кода авторизации Google завершился ошибкой или по таймауту; проверьте сеть и подключитесь снова'
  return 'Авторизация режима прокси не завершена; подключитесь снова'
}

export function toProxyAccountError(error: unknown): LlmError {
  if (error instanceof LlmError) return error
  const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
  return llmError(`Операция с аккаунтом режима прокси не удалась: ${message}`, 'AGY_PROXY_ACCOUNT')
}
