/**
 * Точка входа строки режима прокси (второй компонент bundle `antigravity-proxy-router`).
 *
 * Границы ответственности:
 * - регистрирует только маршрут `antigravity-proxy` и Typert remote аккаунта прокси;
 * - не запускает официальный процесс и не трогает цепочку ACP; снятие с регистрации
 *   официального ACP выполняет строка хоста по тому же признаку режима;
 * - сервис учётных данных `antigravityProxyAuth` и шину режима `antigravityProxyMode`
 *   предоставляет (provide) строка хоста (хранилище аккаунта, OAuth-поток и
 *   прокси-осведомлённый fetch — всё в строке хоста). Эта строка через
 *   `ctx.inject` ждёт их неблокирующе (слабо): без строки хоста она молча не
 *   регистрирует маршруты, а не зависает.
 *
 * Режим по умолчанию выключен: при `proxyMode` = false маршрут не регистрируется; страница настроек всё равно может заранее выполнить вход в аккаунт прокси.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { LlmError } from '@deepseek-ai/dsh-llm'
import { llmError } from '../runtime/llm-error.js'
import type {} from '@deepseek-ai/dsh-llm'
import { AntigravityProxyAdapter, PROXY_PROVIDER_ID } from './adapter.js'
import { createProxyTransport } from './transport.js'
import type { ProxyTransport } from './transport.js'
import { ProxyConfigError, resolveHttpsProxy } from '../runtime/proxy-env.js'
import { redactSensitiveText } from '../runtime/redact.js'
import type { ProxyModeBus } from './mode-bus.js'
import type { ProxyAccountService } from './account-service.js'
import type { ProxyAttachmentReader } from './image.js'

export const name = 'antigravity-proxy-router'
export const inject = ['llm']

export interface ProxyRouterConfig {
  responseHeaderTimeoutMs?: number
}

export function apply(ctx: Context, _config: ProxyRouterConfig = {}): void {
  // Сервис вложений — необязательная зависимость: при его наличии режим прокси
  // принимает изображения, без него текстовая возможность не страдает.
  // Читающая сторона передаётся в adapter лениво через getter, поэтому позднее
  // появление или выгрузка сервиса не требуют пересоздания маршрута.
  let attachments: ProxyAttachmentReader | undefined
  ctx.inject(['attachments'], (scope) => {
    const store = scope.get('attachments') as ProxyAttachmentReader | undefined
    attachments = store
    scope.effect(() => () => { if (attachments === store) attachments = undefined })
  })
  // Неблокирующе ждём два provide строки хоста: пока строка хоста не загружена, эта строка не регистрирует маршруты (семантика «выключено по умолчанию»).
  ctx.inject(['antigravityProxyAuth', 'antigravityProxyMode'], (scope) => {
    const auth = scope.get('antigravityProxyAuth') as ProxyAccountService | undefined
    const bus = scope.get('antigravityProxyMode') as (ProxyModeBus & { proxySettings(): { url?: string; bypass?: string } }) | undefined
    if (!auth || !bus) return
    mountProxyRouter(scope, auth, bus, () => attachments)
  })
}

function mountProxyRouter(
  ctx: Context,
  auth: ProxyAccountService,
  bus: ProxyModeBus & { proxySettings(): { url?: string; bypass?: string } },
  readAttachments: () => ProxyAttachmentReader | undefined,
): void {
  // Выход в сеть цепочки прокси настраивается теми же настройками, что и у официального процесса; некорректный адрес не блокирует загрузку (страница настроек может его исправить).
  const transport: ProxyTransport = createProxyTransport({
    resolveProxy: () => {
      try {
        const settings = bus.proxySettings()
        return resolveHttpsProxy({ url: settings.url, bypass: settings.bypass })
      } catch (error) {
        if (error instanceof ProxyConfigError) {
          throw llmError(`Некорректная конфигурация прокси: режим прокси не может выйти в сеть: ${error.message}`, 'AGY_INVALID_PROXY')
        }
        throw error
      }
    },
  })

  const adapter = new AntigravityProxyAdapter({
    credential: auth,
    transport,
    attachments: readAttachments,
    readSettings: () => bus.modelSettings?.() ?? {},
    log: {
      info: (message) => ctx.logger?.info?.(message),
      warn: (message, error) => ctx.logger?.warn?.(redactSensitiveText(`${message}${error ? `: ${error instanceof Error ? error.message : String(error)}` : ''}`)),
    },
  })

  ctx.provide('antigravityProxyCatalog', { models: (force: boolean) => adapter.discoverModels(force) })

  let registration: (() => void) | undefined
  const syncRegistration = (mode: boolean): void => {
    const want = mode && ctx.llm !== undefined
    if (want && registration === undefined) {
      registration = ctx.llm.registerAdapter([PROXY_PROVIDER_ID], adapter)
      ctx.logger?.info?.('antigravity-proxy: маршрут прокси зарегистрирован (маршрут ACP снимает строка хоста)')
      try { ctx.emit('llm/adapters-updated') } catch { /* наблюдатель не может отменить обновление каталога */ }
    } else if (!want && registration !== undefined) {
      registration()
      registration = undefined
      adapter.invalidateModelCatalog()
      ctx.logger?.info?.('antigravity-proxy: маршрут прокси снят с регистрации')
      try { ctx.emit('llm/adapters-updated') } catch { /* то же самое */ }
    }
  }

  // Начальное состояние и последующие переключения идут одним и тем же идемпотентным путём.
  syncRegistration(bus.current())
  const unsubscribe = bus.subscribe((mode) => {
    try { syncRegistration(mode) } catch (error) {
      bus.setRouterReady(false)
      ctx.logger?.warn?.(`antigravity-proxy: не удалось зарегистрировать маршрут, ACP остаётся отключённым: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  const unsubscribeAccount = auth.subscribe(() => {
    adapter.invalidateModelCatalog()
    try { ctx.emit('llm/adapters-updated') } catch { /* наблюдатель не может отменить обновление каталога */ }
  })
  try {
    // Сначала получаем маршрут прокси и только потом позволяем хосту снять ACP: сбой регистрации не должен оставлять пустой маршрут.
    syncRegistration(bus.requested())
    bus.setRouterReady(true)
  } catch (error) {
    unsubscribe()
    unsubscribeAccount()
    if (registration) registration()
    bus.setRouterReady(false)
    throw error
  }

  ctx.effect(function* () {
    yield () => {
      unsubscribe()
      unsubscribeAccount()
      if (registration !== undefined) { registration(); registration = undefined }
      bus.setRouterReady(false)
    }
  }, 'очистка жизненного цикла маршрута antigravity-proxy')
}
