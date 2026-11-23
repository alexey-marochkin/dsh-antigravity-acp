/**
 * Направляет собственные HTTPS-запросы плагина (загрузка бинарника, обновление OAuth, квота Cloud Code Assist)
 * через настроенный в плагине `proxyUrl`.
 *
 * Контекст: `fetch` Node не читает `HTTP_PROXY`. Хост (dsh-http-proxy) ставит прокси глобальному undici dispatcher
 * только по **окружению запуска**; `proxyUrl` из настроек плагина раньше передавался только дочернему процессу,
 * а собственный `fetch` плагина его не использовал — на машинах без прямого доступа к Google загрузка и обновление зависали.
 *
 * При явно настроенном прокси ошибки загрузки зависимости, протокола или соединения сообщаются без отката на другой выход.
 * Хостовый fetch используется только когда прокси не настроен или цель явно в списке bypass.
 */
import type { ResolvedProxy } from './proxy-env.js'
import { ProxyConfigError } from './proxy-env.js'

/** Описывает только используемую часть API undici, чтобы не зависеть от её типов. */
export interface UndiciLike {
  ProxyAgent: new (options: { uri: string; token?: string; username?: string; password?: string }) => { close?(): Promise<void>; destroy?(): Promise<void> }
  fetch: (input: string, init?: Record<string, unknown>) => Promise<Response>
}

export type ManagedFetch = typeof fetch & { close(): Promise<void> }
export const PROXY_CLOSE_TIMEOUT_MS = 2_000

export interface ProxiedFetchDeps {
  /** Загружает undici; при сбое undefined. В тестах подставляется заглушка. */
  loadUndici?: () => Promise<UndiciLike | undefined>
  /** fetch для прямого или хостового маршрута; по умолчанию глобальный fetch. */
  fallback?: typeof fetch
}

async function defaultLoadUndici(): Promise<UndiciLike | undefined> {
  try {
    const module = (await import('undici')) as unknown as Partial<UndiciLike>
    if (typeof module.ProxyAgent === 'function' && typeof module.fetch === 'function') return module as UndiciLike
    return undefined
  } catch {
    return undefined
  }
}

/** undici 8 поддерживает SOCKS5, домен разрешает прокси, поэтому socks5h можно сводить к socks5. */
function isSupportedProxy(url: string): boolean {
  return /^(https?|socks5h?):\/\//i.test(url)
}

/**
 * Сопоставление со списком исключений: точный хост, суффиксы `*.x` / `.x`. Сложные формы вроде CIDR не поддерживаются (здесь цели —
 * только фиксированные домены Google, список служит в основном для разрешения loopback).
 */
export function matchesBypass(hostname: string, bypass: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  for (const raw of bypass.split(',')) {
    let entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    // Не принимать последний сегмент IPv6 за порт; IPv6 с портом обязан быть в квадратных скобках.
    if (entry.startsWith('[')) entry = /^\[([^\]]+)\](?::\d+)?$/.exec(entry)?.[1] ?? entry
    else if (entry.split(':').length === 2) entry = entry.replace(/:\d+$/, '')
    if (entry === host) return true
    if (entry.startsWith('*.') && host.endsWith(entry.slice(1))) return true
    if (entry.startsWith('.') && host.endsWith(entry)) return true
  }
  return false
}

/** Resolve routing at request boundaries; keep old agents until unload so an
 * in-flight response is never destroyed by a settings save. */
export function createLiveProxiedFetch(readProxy: () => ResolvedProxy | undefined, deps: ProxiedFetchDeps = {}): ManagedFetch {
  const routes = new Map<string, ManagedFetch>()
  let closed = false
  const request: typeof fetch = (input, init) => {
    if (closed) return Promise.reject(new ProxyConfigError('Передача через прокси закрыта; запрос не отправлен'))
    let proxy: ResolvedProxy | undefined
    try {
      proxy = readProxy()
    } catch (error) {
      // readProxy переразбирает текущие настройки; при испорченном адресе по контракту fetch возвращается отклонённый
      // promise, а не синхронный бросок, чтобы вызывающий не получил undefined в `.catch()`.
      return Promise.reject(error)
    }
    const key = JSON.stringify(proxy ?? null)
    let route = routes.get(key)
    if (!route) { route = createProxiedFetch(proxy, deps); routes.set(key, route) }
    return route(input, init)
  }
  return Object.assign(request, { close: async () => {
    closed = true
    const results = await Promise.allSettled([...routes.values()].map(route => route.close()))
    routes.clear()
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failed) throw failed.reason
  } })
}

export function createProxiedFetch(proxy: ResolvedProxy | undefined, deps: ProxiedFetchDeps = {}): ManagedFetch {
  const fallback = deps.fallback ?? ((input, init) => globalThis.fetch(input, init))
  if (!proxy) return Object.assign(((input, init) => fallback(input, init)) as typeof fetch, { close: async () => undefined })
  if (!isSupportedProxy(proxy.url)) throw new ProxyConfigError('Запросы плагина поддерживают прокси HTTP, HTTPS, SOCKS5; SOCKS4 не поддерживается')
  const load = deps.loadUndici ?? defaultLoadUndici
  let closed = false
  let prepared: Promise<{ undici: UndiciLike; agent: { close?(): Promise<void>; destroy?(): Promise<void> } }> | undefined
  const prepare = (): NonNullable<typeof prepared> => {
    prepared ??= load().catch(() => undefined).then((undici) => {
      if (!undici) throw new ProxyConfigError('Не удалось загрузить зависимость передачи через прокси undici; запрос не отправлен, переустановите плагин')
      try {
        const uri = new URL(proxy.url)
        if (uri.protocol === 'socks5h:') uri.protocol = 'socks5:'
        // Аутентификацию SOCKS5 undici берёт из URL и не использует HTTP Proxy-Authorization.
        if (uri.protocol === 'socks5:') return { undici, agent: new undici.ProxyAgent({
          uri: uri.href, username: decodeURIComponent(uri.username), password: decodeURIComponent(uri.password),
        }) }
        const token = uri.username || uri.password
          ? `Basic ${Buffer.from(`${decodeURIComponent(uri.username)}:${decodeURIComponent(uri.password)}`).toString('base64')}`
          : undefined
        uri.username = ''
        uri.password = ''
        return { undici, agent: new undici.ProxyAgent({ uri: uri.href, ...(token ? { token } : {}) }) }
      } catch {
        throw new ProxyConfigError('Не удалось инициализировать передачу через прокси; запрос не отправлен, проверьте настройки прокси')
      }
    })
    return prepared
  }
  const doFetch: typeof fetch = async (input, init) => {
    if (closed) throw new ProxyConfigError('Передача через прокси закрыта; запрос не отправлен')
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    let hostname = ''
    try {
      hostname = new URL(url).hostname
    } catch {
      throw new ProxyConfigError('Адрес запроса недопустим; запрос не отправлен')
    }
    if (matchesBypass(hostname, proxy.bypass)) return fallback(input, init)
    const route = await prepare()
    if (closed) throw new ProxyConfigError('Передача через прокси закрыта; запрос не отправлен')
    const requestInit = input instanceof Request ? {
      method: input.method, headers: input.headers, body: input.body,
      signal: input.signal, redirect: input.redirect, credentials: input.credentials,
      cache: input.cache, integrity: input.integrity, keepalive: input.keepalive,
      referrer: input.referrer, referrerPolicy: input.referrerPolicy, duplex: 'half',
    } : {}
    return route.undici.fetch(url, { ...requestInit, ...(init as Record<string, unknown> | undefined), dispatcher: route.agent })
  }
  let closing: Promise<void> | undefined
  return Object.assign(doFetch, { close: () => {
    closed = true
    closing ??= (async () => {
      const stop = (async () => {
        const route = await prepared?.catch(() => undefined)
        if (!route) return
        // close() ждёт полного вычитывания тела; тело ответа с ошибкой обычно не вычитано, поэтому соединение уничтожается явно.
        await (route.agent.destroy ? route.agent.destroy() : route.agent.close?.())
      })()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          stop,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new ProxyConfigError('Таймаут освобождения прокси-соединения')), PROXY_CLOSE_TIMEOUT_MS)
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    })()
    return closing
  } })
}
