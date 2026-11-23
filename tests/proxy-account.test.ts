import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ProxyAccountService } from '../src/proxy/account-service.js'
import { ProxyAccountStore } from '../src/proxy/account-store.js'
import type { ProxyCredential } from '../src/proxy/account-store.js'
import { createProxyOAuthFlow, refreshProxyAccessToken } from '../src/proxy/oauth.js'
import type { ProxyOAuthFlow, ProxyOAuthToken } from '../src/proxy/oauth.js'
import { AgYProxyAccountService, AGY_PROXY_ACCOUNT_SERVICE } from '../src/proxy/account-remote.js'
import { fetchProxyQuotaSnapshot, resolveProxyProject } from '../src/proxy/quota-source.js'

const cli = vi.hoisted(() => ({ raw: '' }))
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return { ...original, readFile: vi.fn((path, ...args) => {
    if (path === '/synthetic-cli') return Promise.resolve(cli.raw)
    // Тест службы допускает только этот синтетический путь и явно несуществующий путь.
    if (String(path).includes('nonexistent-review-token')) return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }))
    throw new Error('Unexpected file read in isolated account test')
  }) }
})
afterEach(() => { cli.raw = ''; vi.useRealTimers() })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
const expired: ProxyCredential = { accessToken: 'synthetic-old', refreshToken: 'synthetic-refresh', expiresAt: 0, source: 'login', updatedAt: 'x' }
const token: ProxyOAuthToken = { accessToken: 'synthetic-new', refreshToken: 'synthetic-refresh', expiresAt: Date.now() + 3600_000 }
const projectTransport = { request: vi.fn(async () => new Response(JSON.stringify({ cloudaicompanionProject: { id: 'synthetic-project' } }))) }
const oauth: ProxyOAuthFlow = {
  start: async () => ({ authorizationUrl: 'https://example.invalid', expiresAt: 'x' }),
  status: () => ({ phase: 'idle' }), cancel: async () => ({ phase: 'cancelled' }),
  dispose: async () => {}, completeCallbackUrl: async () => ({ completed: false }),
}
function memoryStore() {
  let value: ProxyCredential | undefined = { ...expired }
  const save = vi.fn(async (next: ProxyCredential) => { value = next })
  const clear = vi.fn(async () => { value = undefined })
  const store = { peek: () => value, load: async () => value, save, clear } as unknown as ProxyAccountStore
  return { store, save, clear }
}

describe('Выход и отмена в аккаунте прокси', () => {
  it.each(['refresh', 'project'] as const)('Отмена CLI-запроса %s до OAuth прерывает фактический signal, после чего повторное подключение возможно', async stage => {
    cli.raw = JSON.stringify({ access_token: 'synthetic-cli', refresh_token: 'synthetic-refresh',
      expiry: stage === 'refresh' ? '2000-01-01T00:00:00Z' : new Date(Date.now() + 3600_000).toISOString() })
    const memory = memoryStore(); await memory.clear()
    const entered = deferred<void>()
    let observed: AbortSignal | undefined
    const start = vi.fn(oauth.start)
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      observed = init!.signal as AbortSignal; entered.resolve()
      return new Promise<Response>(() => {})
    })
    const request = vi.fn(async (input: { signal?: AbortSignal }) => {
      observed = input.signal; entered.resolve()
      return new Promise<Response>(() => {})
    })
    const service = new ProxyAccountService({ cacheDir: '/unused', cliTokenPath: '/synthetic-cli', store: memory.store,
      oauthFlow: { ...oauth, start }, fetchImpl, projectTransport: stage === 'project' ? { request } : projectTransport })
    try {
      const login = service.login()
      await entered.promise
      expect(service.status()).toMatchObject({ phase: 'pending-login', connectionStage: 'preparing', revision: 0 })
      await service.cancelLogin()
      expect(observed?.aborted).toBe(true)
      expect(await login).toEqual({ message: 'Вход в режим прокси отменён' })
      expect(start).not.toHaveBeenCalled()
      expect(memory.save).not.toHaveBeenCalled()
      expect(service.status().phase).toBe('signed-out')
      cli.raw = ''
      expect((await service.login()).authorizationUrl).toBeDefined()
      expect(service.status()).toMatchObject({ phase: 'pending-login', connectionStage: 'authorizing' })
    } finally { await service.dispose() }
  })

  it('Если отмена пришлась на середину save, после её возврата не остаётся старой фиксации и состояние остаётся «выход»', async () => {
    const memory = memoryStore()
    const entered = deferred<void>()
    const release = deferred<void>()
    memory.save.mockImplementationOnce(async next => {
      entered.resolve(); await release.promise
      memory.store.peek = () => next
    })
    const service = new ProxyAccountService({ cacheDir: '/unused', store: memory.store, oauthFlow: oauth,
      fetchImpl: async () => new Response(JSON.stringify({ access_token: 'synthetic-new' })) })
    const refresh = service.refresh()
    await entered.promise
    const cancel = service.cancelLogin()
    expect(service.status().phase).toBe('signed-out')
    release.resolve()
    await cancel
    expect(await refresh).toBeUndefined()
    expect(memory.clear).toHaveBeenCalled()
    expect(await service.credential()).toBeUndefined()
    expect(service.status().phase).toBe('signed-out')
    await service.dispose()
  })

  it('Сбой clear на диске сообщается как ошибка, но в этом жизненном цикле состояние остаётся «выход»', async () => {
    const memory = memoryStore()
    memory.clear.mockRejectedValueOnce(Object.assign(new Error('synthetic denied'), { code: 'EACCES' }))
    const service = new ProxyAccountService({ cacheDir: '/unused', store: memory.store, oauthFlow: oauth })
    await expect(service.logout()).rejects.toThrow('synthetic denied')
    expect(service.status().phase).toBe('signed-out')
    expect(service.status().message).toContain('локальное состояние входа очистить не удалось')
    expect(await service.credential()).toBeUndefined()
    await service.dispose()
  })
  it('Запоздалое обновление после выхода не восстанавливает состояние входа, а последующее автоматическое получение учётных данных по-прежнему считает, что выход выполнен', async () => {
    const memory = memoryStore()
    const entered = deferred<void>()
    const response = deferred<Response>()
    const service = new ProxyAccountService({ cacheDir: '/unused', store: memory.store, oauthFlow: oauth,
      fetchImpl: async () => { entered.resolve(); return response.promise },
    })
    const refresh = service.refresh()
    await entered.promise
    await service.logout()
    response.resolve(new Response(JSON.stringify({ access_token: 'synthetic-new', expires_in: 3600 })))
    expect(await refresh).toBeUndefined()
    expect(memory.save).not.toHaveBeenCalled()
    expect(service.status().phase).toBe('signed-out')
    expect(await service.credential()).toBeUndefined()
    await service.dispose()
  })

  it('Выход дожидается уже начатого сохранения, затем очищает: диск и память остаются в состоянии «выход»', async () => {
    const memory = memoryStore()
    const entered = deferred<void>()
    const release = deferred<void>()
    memory.save.mockImplementationOnce(async () => { entered.resolve(); await release.promise })
    const service = new ProxyAccountService({ cacheDir: '/unused', store: memory.store, oauthFlow: oauth,
      fetchImpl: async () => new Response(JSON.stringify({ access_token: 'synthetic-new', expires_in: 3600 })),
    })
    const refresh = service.refresh()
    await entered.promise
    const logout = service.logout()
    await Promise.resolve()
    expect(memory.clear).not.toHaveBeenCalled()
    release.resolve()
    await logout
    expect(await refresh).toBeUndefined()
    expect(memory.store.peek()).toBeUndefined()
    expect(service.status().phase).toBe('signed-out')
    await service.dispose()
  })

  it('После выхода аккаунт всё ещё можно подключить заново явно', async () => {
    const memory = memoryStore()
    const start = vi.fn(oauth.start)
    const service = new ProxyAccountService({ cacheDir: '/unused', cliTokenPath: '/nonexistent-review-token', store: memory.store, oauthFlow: { ...oauth, start } })
    await service.logout()
    expect((await service.login()).authorizationUrl).toBe('https://example.invalid')
    expect(start).toHaveBeenCalledOnce()
    expect(service.status().phase).toBe('pending-login')
    await service.dispose()
  })
})

describe('Этап обмена OAuth можно отменить', () => {
  it('Запоздалый сбой старого listen не переводит pending нового входа в failed', async () => {
    const oldListen = deferred<{ close(): void }>()
    const listen = vi.fn().mockImplementationOnce(() => oldListen.promise).mockResolvedValue({ close() {} })
    const flow = createProxyOAuthFlow({ listenerFactory: { listen } })
    const first = flow.start().catch(error => error)
    await Promise.resolve()
    const second = await flow.start()
    oldListen.reject(new Error('late failure'))
    await first
    expect(flow.status()).toMatchObject({ phase: 'pending', authorizationUrl: second.authorizationUrl })
    await flow.dispose()
  })
  it.each(['cancel', 'dispose'] as const)('%s может прервать обмен token, по которому уже получен колбэк', async action => {
    const entered = deferred<void>()
    const release = deferred<ProxyOAuthToken>()
    const commit = vi.fn(async () => ({ ...expired }))
    const flow = createProxyOAuthFlow({
      listenerFactory: { listen: async () => ({ close: async () => {} }) },
      exchangeCode: async () => { entered.resolve(); return release.promise }, commit,
    })
    const started = await flow.start()
    const state = new URL(started.authorizationUrl).searchParams.get('state')!
    const completion = flow.completeCallbackUrl(`http://localhost:51121/oauth-callback?state=${state}&code=synthetic`)
    await entered.promise
    await flow[action]()
    release.resolve(token)
    expect(await completion).toEqual({ completed: false, errorCode: 'cancelled' })
    expect(commit).not.toHaveBeenCalled()
    expect(flow.status().phase).toBe('cancelled')
    await flow.dispose()
  })

  it('После повторного начала входа результат старого обмена не фиксируется и не перекрывает состояние нового процесса', async () => {
    const entered = deferred<void>()
    const release = deferred<ProxyOAuthToken>()
    const commit = vi.fn(async () => ({ ...expired }))
    const flow = createProxyOAuthFlow({
      listenerFactory: { listen: async () => ({ close: async () => {} }) },
      exchangeCode: async () => { entered.resolve(); return release.promise }, commit,
    })
    const started = await flow.start()
    const state = new URL(started.authorizationUrl).searchParams.get('state')!
    const completion = flow.completeCallbackUrl(`http://localhost:51121/oauth-callback?state=${state}&code=synthetic`)
    await entered.promise
    const restarted = await flow.start()
    release.resolve(token)
    expect((await completion).completed).toBe(false)
    expect(commit).not.toHaveBeenCalled()
    expect(flow.status()).toMatchObject({ phase: 'pending', authorizationUrl: restarted.authorizationUrl })
    await flow.dispose()
  })
})

describe('Процесс подключения аккаунта прокси', () => {
  it.each(['failed', 'expired', 'port-conflict'] as const)('OAuth %s отображается как сбой без раскрытия URL авторизации', async phase => {
    const memory = memoryStore(); await memory.clear()
    let oauthPhase: 'pending' | typeof phase = 'pending'
    const service = new ProxyAccountService({ cacheDir: '/unused', cliTokenPath: '/synthetic-cli', store: memory.store,
      oauthFlow: { ...oauth, status: () => ({ phase: oauthPhase, authorizationUrl: 'https://example.invalid/synthetic-url' }) } })
    await service.login()
    expect(JSON.stringify(service.status())).not.toContain('https://example.invalid')
    oauthPhase = phase
    expect(service.status().phase).toBe('login-failed')
    await service.dispose()
  })

  it.each([401, 403, 503])('Проверка проекта HTTP %s переходит к OAuth только при сбое аутентификации', async status => {
    cli.raw = JSON.stringify({ access_token: 'synthetic-access', expiry: new Date(Date.now() + 3600_000).toISOString() })
    const memory = memoryStore(); await memory.clear()
    const start = vi.fn(oauth.start)
    const service = new ProxyAccountService({ cacheDir: '/unused', cliTokenPath: '/synthetic-cli', store: memory.store,
      oauthFlow: { ...oauth, start }, projectTransport: { request: async () => new Response('{}', { status }) } })
    if (status === 503) {
      await expect(service.login()).rejects.toThrow('HTTP 503')
      expect(service.status().phase).toBe('login-failed')
      expect(start).not.toHaveBeenCalled()
    } else {
      expect((await service.login()).authorizationUrl).toBeDefined()
      expect(start).toHaveBeenCalledOnce()
    }
    await service.dispose()
  })

  it('Во время очистки после выхода повторное подключение ждёт её завершения', async () => {
    const memory = memoryStore()
    const entered = deferred<void>(); const gate = deferred<void>()
    memory.clear.mockImplementationOnce(async () => { entered.resolve(); await gate.promise; memory.store.peek = () => undefined })
    const start = vi.fn(oauth.start)
    // Изоляция сети: во время очистки load всё ещё возвращает устаревшие учётные данные, и fetchImpl по умолчанию реально пошёл бы
    // на endpoint token Google, из-за чего результат зависел бы от сети окружения.
    const service = new ProxyAccountService({ cacheDir: '/unused', cliTokenPath: '/synthetic-cli', store: memory.store,
      fetchImpl: async () => { throw new Error('synthetic token endpoint unreachable') },
      oauthFlow: { ...oauth, start } })
    const exiting = service.logout()
    await entered.promise
    const reconnect = service.login()
    await Promise.resolve()
    expect(start).not.toHaveBeenCalled()
    gate.resolve()
    await exiting
    expect((await reconnect).authorizationUrl).toBeDefined()
    expect(service.status().phase).toBe('pending-login')
    await service.dispose()
  })

  it('Проверка проекта ограничена по времени и отменяема; она завершается, даже если бэкенд не отвечает', async () => {
    vi.useFakeTimers()
    const request = vi.fn(() => new Promise<Response>(() => {}))
    const controller = new AbortController()
    const result = resolveProxyProject('synthetic', { request }, controller.signal).catch(error => error)
    await vi.advanceTimersByTimeAsync(0)
    expect(request).toHaveBeenCalledOnce()
    controller.abort(new Error('synthetic cancelled'))
    expect(await result).toMatchObject({ message: 'synthetic cancelled' })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(request).toHaveBeenCalledOnce()
  })
  it.each(['expired', 'refresh-only'])('После импорта учётных данных CLI %s успех возможен только после обновления и разбора проекта', async kind => {
    cli.raw = JSON.stringify({ access_token: kind === 'expired' ? 'synthetic-expired' : '', refresh_token: 'synthetic-refresh', expiry: '2000-01-01T00:00:00Z' })
    const memory = memoryStore()
    await memory.clear()
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ access_token: 'synthetic-fresh', expires_in: 3600 })))
    const start = vi.fn(oauth.start)
    const service = new ProxyAccountService({ cacheDir: '/unused', cliTokenPath: '/synthetic-cli', store: memory.store,
      oauthFlow: { ...oauth, start }, fetchImpl, projectTransport })
    const listener = vi.fn()
    const unsubscribe = service.subscribe(listener)
    expect((await service.login()).authorizationUrl).toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
    expect(await service.credential()).toMatchObject({ accessToken: 'synthetic-fresh', projectId: 'synthetic-project' })
    expect(service.status()).toMatchObject({ phase: 'signed-in', revision: 1 })
    await service.refresh()
    expect(service.revision()).toBe(1)
    expect(listener).toHaveBeenCalledOnce()
    unsubscribe()
    await service.dispose()
  })

  it('При сбое обновления существующего аккаунта другой аккаунт CLI молча не импортируется', async () => {
    cli.raw = JSON.stringify({ access_token: 'cli-account-b', expiry: new Date(Date.now() + 3600_000).toISOString() })
    const memory = memoryStore()
    const project = vi.fn(async () => new Response('{}'))
    const service = new ProxyAccountService({ cacheDir: '/unused', cliTokenPath: '/synthetic-cli', store: memory.store,
      oauthFlow: oauth, fetchImpl: async () => new Response('{}', { status: 500 }), projectTransport: { request: project } })
    expect(await service.credential()).toBeUndefined()
    expect(memory.save).not.toHaveBeenCalled()
    expect(memory.store.peek()).toMatchObject({ accessToken: 'synthetic-old', refreshToken: 'synthetic-refresh' })
    expect(project).not.toHaveBeenCalled()
    await service.dispose()
  })

  it('Сбой обновления CLI допускает OAuth: невалидный импорт не сохраняется, а успех не объявляется циклически', async () => {
    cli.raw = JSON.stringify({ access_token: 'synthetic-expired', refresh_token: 'synthetic-bad', expiry: '2000-01-01T00:00:00Z' })
    const memory = memoryStore()
    await memory.clear()
    const start = vi.fn(oauth.start)
    const service = new ProxyAccountService({ cacheDir: '/unused', cliTokenPath: '/synthetic-cli', store: memory.store,
      oauthFlow: { ...oauth, start }, fetchImpl: async () => new Response('{}', { status: 400 }), projectTransport })
    expect((await service.login()).authorizationUrl).toBe('https://example.invalid')
    expect(memory.save).not.toHaveBeenCalled()
    expect(start).toHaveBeenCalledOnce()
    expect(service.status().phase).toBe('pending-login')
    await service.dispose()
  })

  it('Если вышестоящий API не вернул проект, сообщается читаемая причина, а подключение делает только одну проверку только для чтения', async () => {
    const request = vi.fn(async (_input: { url: string; body: string }) => new Response(JSON.stringify({ allowedTiers: [{ id: 'synthetic-tier', isDefault: true }] })))
    await expect(resolveProxyProject('synthetic-access', { request })).rejects.toMatchObject({ code: 'AGY_PROXY_PROJECT' })
    expect(request).toHaveBeenCalledOnce()
    expect(request.mock.calls[0]![0].url).toMatch(/:loadCodeAssist$/)
    expect(JSON.parse(request.mock.calls[0]![0].body)).toEqual({ metadata: { ideType: 'ANTIGRAVITY' } })
  })
})

describe('Согласованность хранилища аккаунта', () => {
  function storeDeps() {
    return { cacheDir: '/unused', mkdirImpl: async () => {}, writeFileImpl: async () => {}, renameImpl: async () => {},
      chmodImpl: async () => {}, removeImpl: async () => {} }
  }
  it('Параллельный load использует общее чтение, запоздалый load не перекрывает clear', async () => {
    const read = deferred<string>()
    const readFileImpl = vi.fn(() => read.promise)
    const store = new ProxyAccountStore({ ...storeDeps(), readFileImpl })
    const first = store.load(); const second = store.load()
    expect(readFileImpl).toHaveBeenCalledOnce()
    await store.clear()
    read.resolve(JSON.stringify(expired))
    expect(await first).toBeUndefined()
    expect(await second).toBeUndefined()
    expect(store.peek()).toBeUndefined()
  })
  it('Запоздалый load не перекрывает save, а сбой записи не публикует новые учётные данные в память', async () => {
    const read = deferred<string>()
    const store = new ProxyAccountStore({ ...storeDeps(), readFileImpl: () => read.promise })
    const loading = store.load()
    await store.save({ ...expired, accessToken: 'synthetic-saved' })
    read.resolve(JSON.stringify(expired))
    expect((await loading)?.accessToken).toBe('synthetic-saved')
    const failed = new ProxyAccountStore({ ...storeDeps(), writeFileImpl: async () => { throw new Error('write failed') } })
    await expect(failed.save(expired)).rejects.toThrow('write failed')
    expect(failed.peek()).toBeUndefined()
  })
  it('clear игнорирует только ENOENT; EACCES пробрасывается, а память остаётся в состоянии «выход»', async () => {
    for (const code of ['ENOENT', 'EACCES']) {
      const store = new ProxyAccountStore({ ...storeDeps(), removeImpl: async () => { throw Object.assign(new Error(code), { code }) } })
      await store.save(expired)
      const clear = store.clear()
      if (code === 'ENOENT') await clear
      else await expect(clear).rejects.toThrow('EACCES')
      expect(store.peek()).toBeUndefined()
    }
  })
})

describe('Управление remote аккаунта можно перехватить', () => {
  it.each(['cancel', 'logout'] as const)('%s не переиспользует незавершённый login Promise', async action => {
    const ctx = new Context()
    const login = deferred<{ message: string }>()
    const auth = { login: vi.fn(() => login.promise), cancelLogin: vi.fn(async () => {}), logout: vi.fn(async () => {}),
      status: () => ({ phase: 'signed-out', message: 'synthetic', updatedAt: 'x' }) } as unknown as ProxyAccountService
    const fiber = await ctx.plugin(AgYProxyAccountService, auth)
    try {
      const remote = ctx.get(AGY_PROXY_ACCOUNT_SERVICE) as AgYProxyAccountService
      const pending = remote.account({ action: 'login' })
      await remote.account({ action })
      expect(action === 'cancel' ? auth.cancelLogin : auth.logout).toHaveBeenCalledOnce()
      login.resolve({ message: 'synthetic cancelled' })
      await pending
    } finally { await fiber.dispose(); await ctx.fiber.dispose() }
  })
})

describe('Ограниченные по времени запросы OAuth и квоты', () => {
  it('Превышение предела потокового token сразу отменяет чтение', async () => {
    const cancel = vi.fn()
    const response = new Response(new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(70 * 1024)) }, cancel }))
    await expect(refreshProxyAccessToken('synthetic', async () => response)).rejects.toThrow(/превысил лимит/)
    expect(cancel).toHaveBeenCalled()
  })
  it('token fetch, игнорирующий signal, тоже завершается по дедлайну', async () => {
    vi.useFakeTimers()
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}))
    const result = refreshProxyAccessToken('synthetic', fetchImpl).catch(error => error)
    await vi.advanceTimersByTimeAsync(15_001)
    expect(await result).toMatchObject({ message: 'Таймаут запроса к аккаунту прокси' })
  })
  it('Никогда не возвращающаяся передача квоты завершается по общему бюджету', async () => {
    vi.useFakeTimers()
    const result = fetchProxyQuotaSnapshot({ credential: { credential: async () => ({ ...expired, ...token }) },
      transport: { request: () => new Promise<Response>(() => {}) } })
    await vi.advanceTimersByTimeAsync(45_001)
    expect(await result).toMatchObject({ status: 'error', groups: [], error: { code: 'request-failed' } })
  })
})
