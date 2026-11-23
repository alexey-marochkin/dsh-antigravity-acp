/** Панель управления страницы настроек: не входит автоматически и не возвращает клиенту учётные данные или URL авторизации. */
import { redactSensitiveText } from '../runtime/redact.js'
import type { AcpLifecycleSnapshot } from '../runtime/lifecycle.js'
import type { ModelCapacity } from '../adapter/model-settings.js'

export interface AccountSnapshot {
  state: 'idle' | 'connecting' | 'cancelling' | 'connected' | 'cancelled' | 'error'
  message: string
  updatedAt: string
  runtime?: AcpLifecycleSnapshot
  generationMode?: { requested: 'acp' | 'proxy'; active: 'acp' | 'proxy'; proxyRouterReady: boolean }
}
export interface ModelSnapshot {
  status: 'ok' | 'error'
  models: ModelRow[]
  message?: string
}
type ModelRow = { id: string; name: string; inputModalities?: readonly string[] } & ModelCapacity
export interface ControlOptions {
  connect(signal: AbortSignal): Promise<void>
  warmup?(signal: AbortSignal): Promise<void>
  runtime?(): AcpLifecycleSnapshot
  modelSource?(): unknown
  generationMode?(): AccountSnapshot['generationMode']
  /** В режиме прокси слой управления Host отклоняет вход в ACP и прогрев, чтобы старые клиенты не запускали официальный процесс. */
  acpEnabled?(): boolean
  models(force: boolean): Promise<readonly ModelRow[]>
}

export class SettingsControl {
  private controller?: AbortController
  private pending?: Promise<void>
  private closed = false
  private snapshot: AccountSnapshot = { state: 'idle', message: 'Соединение ACP ещё не проверено', updatedAt: new Date().toISOString() }
  private rows: ModelSnapshot['models'] = []
  private modelSource: unknown
  constructor(private readonly options: ControlOptions) {}

  account(action: 'status' | 'login' | 'warmup' | 'cancel' = 'status'): AccountSnapshot {
    if (this.closed) throw new Error('Служба настроек выгружена')
    if (action === 'cancel' && this.controller) {
      this.set('cancelling', 'Отменяем официальное подключение…')
      this.controller.abort()
    }
    if ((action === 'login' || action === 'warmup') && this.options.acpEnabled?.() === false) {
      throw new Error('Режим прокси включён: подключение ACP и прогрев отключены')
    }
    if ((action === 'login' || action === 'warmup') && !this.pending) {
      const warmup = action === 'warmup'
      const controller = new AbortController()
      this.controller = controller
      this.set('connecting', warmup ? 'Прогрев подключения ACP…' : 'Подключаемся к официальному ACP; если нужна авторизация, завершите её в браузере, открытом официальным процессом')
      const pending = Promise.resolve().then(() => {
        controller.signal.throwIfAborted()
        if (warmup && !this.options.warmup) throw new Error('Текущий Host не поддерживает прогрев; обновите плагин')
        return (warmup ? this.options.warmup! : this.options.connect)(controller.signal)
      })
        .then(() => {
          if (!this.closed) this.set(controller.signal.aborted ? 'cancelled' : 'connected', controller.signal.aborted ? 'Соединение отменено' : warmup ? 'Подключение ACP прогрето и сохранено; доступность моделей и аккаунта проверится при создании сессии' : 'Сессия ACP проверена, каталог моделей прочитан, можно начинать диалог')
        }, (error: unknown) => {
          if (!this.closed) this.set(controller.signal.aborted ? 'cancelled' : 'error', controller.signal.aborted ? 'Соединение отменено' : redactSensitiveText(error instanceof Error ? error.message : String(error)))
        }).finally(() => {
          if (this.pending === pending) { this.pending = undefined; this.controller = undefined }
        })
      this.pending = pending
    }
    return { ...this.snapshot, ...(this.options.runtime ? { runtime: this.options.runtime() } : {}),
      ...(this.options.generationMode ? { generationMode: this.options.generationMode() } : {}) }
  }

  async models(force = false): Promise<ModelSnapshot> {
    if (this.closed) throw new Error('Служба настроек выгружена')
    const source = this.options.modelSource?.()
    if (source !== this.modelSource) {
      this.rows = []
      this.modelSource = source
    }
    try {
      const models = await this.options.models(force)
      if (source !== this.options.modelSource?.()) return this.models(force)
      this.rows = models.map(({ id, name, inputModalities, contextWindow, maxOutputTokens }) => ({ id, name,
        ...(inputModalities ? { inputModalities } : {}),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      }))
      return { status: 'ok', models: this.rows }
    } catch (error) {
      if (source !== this.options.modelSource?.()) return this.models(force)
      return { status: 'error', models: this.rows, message: redactSensitiveText(error instanceof Error ? error.message : String(error)) }
    }
  }

  async dispose(): Promise<void> {
    this.closed = true
    this.controller?.abort()
    await this.pending
  }

  private set(state: AccountSnapshot['state'], message: string): void {
    this.snapshot = { state, message, updatedAt: new Date().toISOString() }
  }
}
