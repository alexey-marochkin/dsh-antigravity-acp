import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProxyAccountService } from '../src/proxy/account-service.js'
import { ProxyAccountStore } from '../src/proxy/account-store.js'
import { AntigravityProxyAdapter } from '../src/proxy/adapter.js'
import { createProxyLoopbackListenerFactory } from '../src/proxy/oauth.js'
import type { ProxyLoopbackListenerFactory } from '../src/proxy/oauth.js'
import type { ProxyTransport } from '../src/proxy/transport.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

async function isolated() {
  const cacheDir = await mkdtemp(join(tmpdir(), 'agy-oauth-flow-'))
  cleanups.push(async () => {
    // Очищается только отдельный каталог, созданный этим тестом и проверенно находящийся в системном временном каталоге.
    if (resolve(cacheDir).startsWith(resolve(tmpdir()) + '\\') || resolve(cacheDir).startsWith(resolve(tmpdir()) + '/')) {
      await rm(cacheDir, { recursive: true, force: true })
    } else throw new Error('Unexpected test directory')
  })
  const factory = createProxyLoopbackListenerFactory(0)
  let port = 0
  const listenerFactory: ProxyLoopbackListenerFactory = {
    listen: async handler => {
      const listener = await factory.listen(handler)
      port = listener.port!
      expect(port).toBeGreaterThan(0)
      return listener
    },
  }
  let now = Date.now()
  const tokenFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
    access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 3600,
  })))
  const project = vi.fn<ProxyTransport['request']>(async () => new Response(JSON.stringify({ cloudaicompanionProject: { id: 'synthetic-project' } })))
  const options = { cacheDir, cliTokenPath: join(cacheDir, 'missing-cli-token'), fetchImpl: tokenFetch, now: () => now,
    projectTransport: { request: project }, oauthOptions: { listenerFactory } }
  const service = new ProxyAccountService(options)
  cleanups.push(() => service.dispose())
  const callback = (url: string, query: Record<string, string> = { code: 'synthetic-code' }) => {
    const state = new URL(url).searchParams.get('state')!
    return sendCallback(port, new URLSearchParams({ state, ...query }).toString())
  }
  return { cacheDir, options, service, callback, tokenFetch, project, port: () => port, advanceTime: (ms: number) => { now += ms } }
}

function sendCallback(port: number, query: string, host = 'localhost:51121') {
  return new Promise<{ status: number; body: string }>((resolveResponse, reject) => {
    // Сетевое соединение использует случайный порт, Host по-прежнему соответствует производственному официальному redirect, проверка host не ослаблена.
    const req = request({ host: '127.0.0.1', port, path: `/oauth-callback?${query}`, headers: { Host: host, Connection: 'close' } }, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', value => { body += value })
      response.on('end', () => resolveResponse({ status: response.statusCode!, body }))
      response.on('error', reject)
    })
    req.setTimeout(2000, () => req.destroy(new Error('Synthetic callback timed out')))
    req.on('error', reject)
    req.end()
  })
}

describe('Реальный цикл OAuth и loopback-аккаунта без CLI', () => {
  it('URL авторизации / PKCE → реальный HTTP-колбэк → token → проект → диск → каталог адаптера и пересоздание', async () => {
    const fixture = await isolated()
    const { service, tokenFetch, project } = fixture
    const changed = vi.fn()
    service.subscribe(changed)
    const started = await service.login()
    const authorization = new URL(started.authorizationUrl!)
    expect(authorization.origin + authorization.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(authorization.searchParams.get('redirect_uri')).toBe('http://localhost:51121/oauth-callback')
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authorization.searchParams.get('state')).toMatch(/^[\w-]{43}$/)
    expect(service.status()).toMatchObject({ phase: 'pending-login', connectionStage: 'authorizing', revision: 0 })
    expect(await service.credential()).toBeUndefined()
    expect(service.status()).toMatchObject({ phase: 'pending-login', connectionStage: 'authorizing', revision: 0 })
    expect(JSON.stringify(service.status())).not.toContain('https://accounts.google.com')
    expect((await fixture.callback(started.authorizationUrl!)).status).toBe(200)
    expect(tokenFetch).toHaveBeenCalledOnce()
    const [endpoint, init] = tokenFetch.mock.calls[0]!
    expect(endpoint).toBe('https://oauth2.googleapis.com/token')
    const params = init!.body as URLSearchParams
    expect(params.get('grant_type')).toBe('authorization_code')
    expect(params.get('code')).toBe('synthetic-code')
    expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toBe(authorization.searchParams.get('code_challenge'))
    expect(project).toHaveBeenCalledOnce()
    expect(service.status()).toMatchObject({ phase: 'signed-in', source: 'login', revision: 1 })
    expect(service.status().connectionStage).toBeUndefined()
    expect(await service.credential()).toMatchObject({ accessToken: 'synthetic-access', projectId: 'synthetic-project' })
    const modelsRequest = vi.fn<ProxyTransport['request']>(async () => new Response(JSON.stringify({ models: {
      'gemini-3.8-flash': {}, 'synthetic-unaudited-model': {},
    } })))
    const log = { info: vi.fn(), warn: vi.fn() }
    const adapter = new AntigravityProxyAdapter({ credential: service, transport: { request: modelsRequest }, log })
    const models = await adapter.discoverModels(true)
    expect(models.some(model => model.id === 'antigravity-gemini-3.8-flash')).toBe(true)
    expect(models.some(model => model.id.includes('synthetic-unaudited-model'))).toBe(false)
    expect(modelsRequest).toHaveBeenCalledOnce()
    const modelsInput = modelsRequest.mock.calls[0]![0]
    expect(modelsInput.url).toBe('https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels')
    expect(modelsInput.accessToken).toBe('synthetic-access')
    expect(modelsInput.body).toBe(JSON.stringify({ project: 'synthetic-project' }))
    expect(log.info).not.toHaveBeenCalled()
    expect(log.warn).not.toHaveBeenCalled()
    for (let index = 0; index < 3; index++) service.status()
    expect(changed).toHaveBeenCalledOnce()
    expect(JSON.stringify(service.status())).not.toMatch(/synthetic-access|synthetic-refresh|synthetic-code|code_verifier/)
    await service.dispose()
    const reloaded = new ProxyAccountService(fixture.options)
    cleanups.push(() => reloaded.dispose())
    expect(await reloaded.credential()).toMatchObject({ accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', projectId: 'synthetic-project' })
    expect(reloaded.status().phase).toBe('signed-in')
    expect(tokenFetch).toHaveBeenCalledOnce()
    expect(project).toHaveBeenCalledOnce()
  })

  it('Повторный вход через OAuth без предварительного выхода после истечения тоже публикует новое поколение аккаунта', async () => {
    const fixture = await isolated()
    const changed = vi.fn()
    fixture.service.subscribe(changed)
    const first = await fixture.service.login()
    expect((await fixture.callback(first.authorizationUrl!)).status).toBe(200)
    expect(fixture.service.revision()).toBe(1)

    fixture.advanceTime(2 * 3600_000)
    fixture.tokenFetch.mockImplementationOnce(async () => new Response('{}', { status: 500 }))
    const second = await fixture.service.login()
    expect(second.authorizationUrl).toBeDefined()
    expect((await fixture.callback(second.authorizationUrl!)).status).toBe(200)
    expect(fixture.service.revision()).toBe(2)
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('Неверный Host и старый state не расходуют процесс; после отказа или без кода авторизации можно авторизоваться заново', async () => {
    const fixture = await isolated()
    const started = await fixture.service.login()
    expect((await sendCallback(fixture.port(), 'state=wrong&code=synthetic', 'example.invalid')).status).toBe(400)
    expect((await fixture.callback(started.authorizationUrl!, { state: 'wrong', code: 'synthetic' })).status).toBe(400)
    expect(fixture.service.status().phase).toBe('pending-login')
    expect((await fixture.callback(started.authorizationUrl!, { error: 'access_denied' })).status).toBe(400)
    expect(fixture.service.status()).toMatchObject({ phase: 'login-failed', oauth: { errorCode: 'oauth-error' } })
    expect(fixture.service.status().message).toContain('отклонена')
    const missing = await fixture.service.login()
    expect((await fixture.callback(missing.authorizationUrl!, {})).status).toBe(400)
    expect(fixture.service.status().message).toContain('В колбэке Google нет кода авторизации')
    const retry = await fixture.service.login()
    expect((await fixture.callback(retry.authorizationUrl!)).status).toBe(200)
  })

  it.each(['token', 'project-missing', 'project-http', 'store'] as const)('%s: сбой с конкретной причиной и возможностью повтора, полуготовый результат не фиксируется', async failure => {
    const fixture = await isolated()
    let failWrite = failure === 'store'
    let service = fixture.service
    if (failWrite) {
      await service.dispose()
      service = new ProxyAccountService({ ...fixture.options, store: new ProxyAccountStore({ cacheDir: fixture.cacheDir,
        writeFileImpl: async (path, data) => {
          if (failWrite) throw new Error('synthetic write failure')
          const { writeFile } = await import('node:fs/promises')
          await writeFile(path, data)
        } }) })
      cleanups.push(() => service.dispose())
    }
    if (failure === 'token') fixture.tokenFetch.mockResolvedValueOnce(new Response('{}', { status: 400 }))
    if (failure === 'project-missing') fixture.project.mockResolvedValueOnce(new Response('{}'))
    if (failure === 'project-http') fixture.project.mockResolvedValueOnce(new Response('{}', { status: 503 }))
    const started = await service.login()
    expect((await fixture.callback(started.authorizationUrl!)).status).toBe(400)
    const snapshot = service.status()
    expect(snapshot.phase).toBe('login-failed')
    expect(snapshot.connectionStage).toBeUndefined()
    expect(snapshot.oauth?.errorCode).toBe(failure === 'token' ? 'token-exchange-failed' : failure === 'store' ? 'credential-save-failed' : 'project-detection-failed')
    expect(snapshot.message).toContain(failure === 'token' ? 'Обмен кода авторизации' : failure === 'store' ? 'сохранить состояние входа локально не удалось' : failure === 'project-http' ? 'HTTP 503' : 'не вернул доступный проект')
    expect(await new ProxyAccountStore({ cacheDir: fixture.cacheDir }).load()).toBeUndefined()
    failWrite = false
    const retrying = service.login()
    expect(service.status()).toMatchObject({ phase: 'pending-login', connectionStage: 'preparing' })
    const retry = await retrying
    expect((await fixture.callback(retry.authorizationUrl!)).status).toBe(200)
    expect(service.status().phase).toBe('signed-in')
  })

  it.each(['token', 'project'] as const)('Отмена на этапе %s не ждёт вышестоящую сторону, игнорирующую signal; текущий HTTP-ответ и повтор завершаются', async stage => {
    const fixture = await isolated()
    let entered!: () => void
    const entering = new Promise<void>(done => { entered = done })
    let observed: AbortSignal | undefined
    if (stage === 'token') fixture.tokenFetch.mockImplementationOnce(async (_url, init) => {
      observed = init!.signal as AbortSignal; entered(); return new Promise<Response>(() => {})
    })
    else fixture.project.mockImplementationOnce(async input => {
      observed = input.signal; entered(); return new Promise<Response>(() => {})
    })
    const started = await fixture.service.login()
    const callback = fixture.callback(started.authorizationUrl!)
    await entering
    expect(fixture.service.status()).toMatchObject({ phase: 'pending-login', connectionStage: 'finishing' })
    await fixture.service.cancelLogin()
    expect(observed?.aborted).toBe(true)
    expect((await callback).status).toBe(409)
    expect(fixture.service.status().phase).toBe('signed-out')
    const retry = await fixture.service.login()
    expect((await fixture.callback(retry.authorizationUrl!)).status).toBe(200)
  })

  it('Истечение освобождает фактический слушатель, после чего повтор возможен', async () => {
    const fixture = await isolated()
    await fixture.service.dispose()
    const service = new ProxyAccountService({ ...fixture.options, oauthOptions: { ...fixture.options.oauthOptions, ttlMs: 100 } })
    cleanups.push(() => service.dispose())
    await service.login()
    await vi.waitFor(() => expect(service.status()).toMatchObject({ phase: 'login-failed', oauth: { phase: 'expired' } }))
    const retry = await service.login()
    expect((await fixture.callback(retry.authorizationUrl!)).status).toBe(200)
  })

  it('Истечение после получения HTTP-колбэка прерывает обмен и завершает ответ, после чего повтор возможен', async () => {
    const fixture = await isolated()
    await fixture.service.dispose()
    const service = new ProxyAccountService({ ...fixture.options, oauthOptions: { ...fixture.options.oauthOptions, ttlMs: 150 } })
    cleanups.push(() => service.dispose())
    let entered!: () => void
    const entering = new Promise<void>(done => { entered = done })
    let signal: AbortSignal | undefined
    fixture.tokenFetch.mockImplementationOnce(async (_url, init) => {
      signal = init!.signal as AbortSignal; entered(); return new Promise<Response>(() => {})
    })
    const started = await service.login()
    const response = fixture.callback(started.authorizationUrl!)
    await entering
    expect(service.status().connectionStage).toBe('finishing')
    expect((await response).status).toBe(400)
    expect(signal?.aborted).toBe(true)
    expect(service.status()).toMatchObject({ phase: 'login-failed', oauth: { phase: 'expired' } })
    const retry = await service.login()
    expect((await fixture.callback(retry.authorizationUrl!)).status).toBe(200)
  })

  it('Реальный конфликт порта сообщает причину; после освобождения занятости повтор возможен', async () => {
    const fixture = await isolated()
    const blocker = await createProxyLoopbackListenerFactory(0).listen(async () => ({ status: 200, headers: {}, body: '' }))
    cleanups.push(async () => { await blocker.close() })
    await fixture.service.dispose()
    const conflictFactory = createProxyLoopbackListenerFactory(blocker.port)
    let port = blocker.port!
    const service = new ProxyAccountService({ ...fixture.options, oauthOptions: { listenerFactory: {
      listen: async handler => { const listener = await conflictFactory.listen(handler); port = listener.port!; return listener },
    } } })
    cleanups.push(() => service.dispose())
    await expect(service.login()).rejects.toMatchObject({ code: 'port-conflict' })
    expect(service.status().message).toContain('занят')
    await blocker.close()
    const retry = await service.login()
    const state = new URL(retry.authorizationUrl!).searchParams.get('state')!
    expect((await sendCallback(port, `state=${state}&code=synthetic`)).status).toBe(200)
  })
})
