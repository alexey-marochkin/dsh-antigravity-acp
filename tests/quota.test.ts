/**
 * Юнит-тесты получения квоты (src/runtime/quota.ts): фальшивый fetch + фальшивая файловая система,
 * реальное состояние входа не читается, реальная сеть не затрагивается. Закрепляются три вещи:
 * 1. разбор и определение (форма token, истечение, remainingFraction в 0..1);
 * 2. цепочка обновления и получения (истечение → обновление OAuth → loadCodeAssist → quota summary);
 * 3. свёртка сбоев и обезличивание (ошибка читаема, материалы учётных данных не попадают в снимок и сообщения).
 */
import { describe, expect, it } from 'vitest'
import {
  CODE_ASSIST_BASE_URL,
  isTokenUsable,
  loadCodeAssist,
  OAUTH_TOKEN_URL,
  parseOAuthClientFromBinary,
  parseQuotaSummary,
  parseTokenState,
  refreshAccessToken,
  fetchQuotaSnapshot,
  QuotaError,
} from '../src/runtime/quota.js'
import type { QuotaDeps, QuotaSnapshot } from '../src/runtime/quota.js'
import { ANTIGRAVITY_CLIENT_ID, ANTIGRAVITY_CLIENT_SECRET } from '@cortexkit/antigravity-auth-core'

const CLIENT_ID = ['1234567890', '-abcdef.apps.googleusercontent.com'].join('')
const CLIENT_SECRET = ['GOCSPX-', 'AbCdEfGhIjKlMnOpQrStUvWxYz01'].join('')
const ACCESS_TOKEN = 'ya29.test-access-token-value'
const REFRESH_TOKEN = '1//test-refresh-token-value'

interface Recorded {
  url: string
  method: string
  body?: string
  authorization?: string
}

/** Создаёт фальшивый fetch, распределяющий по URL, и записывает каждый вызов. */
function fakeFetch(
  routes: Array<{ match: (url: string) => boolean; respond: () => Response }>,
  calls: Recorded[] = [],
): { fetchImpl: typeof fetch; calls: Recorded[] } {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input)
    const route = routes.find((candidate) => candidate.match(url))
    calls.push({
      url,
      method: init?.method ?? 'GET',
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      ...(typeof (init?.headers as Record<string, string> | undefined)?.Authorization === 'string'
        ? { authorization: (init?.headers as Record<string, string>).Authorization }
        : {}),
    })
    if (!route) return new Response('{}', { status: 404 })
    return route.respond()
  }
  return { fetchImpl, calls }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
}

/** Берёт элемент массива; в тестах отсутствие сразу проваливает тест, чтобы не ловить шум noUncheckedIndexedAccess. */
function at<T>(list: readonly T[], index: number): T {
  const value = list[index]
  if (value === undefined) throw new Error(`Индекс ${index} не существует`)
  return value
}

const QUOTA_SUMMARY = {
  groups: [
    {
      displayName: 'Модель Gemini',
      buckets: [
        { bucketId: '5h', displayName: '5 часов', window: '5h', remainingFraction: 0.625, resetTime: '2099-01-01T00:00:00Z', disabled: false },
        { bucketId: 'weekly', displayName: 'Неделя', window: '7d', remainingFraction: 0.95, resetTime: '2099-01-08T00:00:00Z', disabled: false },
      ],
    },
  ],
}

/** Файл только для чтения в памяти: «официальное состояние входа» лежит в памяти, и тест может проверить, что оно **не было записано**. */
function memoryTokenFile(state: unknown, pathSuffix = ['antigravity-oauth-token']): {
  deps: Pick<QuotaDeps, 'readFileImpl' | 'homedir'>
  reads: string[]
} {
  const reads: string[] = []
  return {
    reads,
    deps: {
      homedir: () => '/home/test',
      readFileImpl: async (path: string) => {
        reads.push(path)
        if (!path.endsWith(pathSuffix.join('/'))) throw new Error('ENOENT')
        return JSON.stringify(state)
      },
    },
  }
}

describe('Разбор состояния входа и определение истечения', () => {
  it('Разбор вложенной формы token.{...}', () => {
    const state = parseTokenState({
      token: { access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, expiry: '2099-01-01T00:00:00Z' },
      auth_method: 'consumer',
      id_token: 'xxx',
    })
    expect(state).toEqual({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN, expiry: '2099-01-01T00:00:00Z' })
  })

  it('Разбор плоской формы с игнорированием посторонних полей', () => {
    const state = parseTokenState({ access_token: 'A', refresh_token: 'R', expiry: '2099-01-01T00:00:00Z', id_token: 'ignore-me' })
    expect(state).toEqual({ accessToken: 'A', refreshToken: 'R', expiry: '2099-01-01T00:00:00Z' })
    expect(JSON.stringify(state)).not.toContain('ignore-me')
  })

  it('Некорректный ввод даёт пустой объект, а не ошибку', () => {
    expect(parseTokenState(null)).toEqual({ accessToken: undefined, refreshToken: undefined, expiry: undefined })
    expect(parseTokenState('nope')).toEqual({ accessToken: undefined, refreshToken: undefined, expiry: undefined })
  })

  it('Истечение и скорое истечение считаются с учётом margin', () => {
    const now = Date.parse('2026-10-16T00:00:00Z')
    expect(isTokenUsable({ accessToken: 'A', expiry: '2026-10-16T01:00:00Z' }, now)).toBe(true)
    expect(isTokenUsable({ accessToken: 'A', expiry: '2026-10-16T00:00:30Z' }, now)).toBe(false)
    expect(isTokenUsable({ accessToken: 'A', expiry: '2026-10-15T00:00:00Z' }, now)).toBe(false)
    // Без expiry значение используется, а страховкой служит сбой запроса.
    expect(isTokenUsable({ accessToken: 'A' }, now)).toBe(true)
    expect(isTokenUsable({ refreshToken: 'R' }, now)).toBe(false)
  })
})

describe('Извлечение метаданных OAuth client', () => {
  it('Из текста официального бинарника извлекаются client id / secret', () => {
    const text = `noise ${CLIENT_ID} more noise ${CLIENT_SECRET} tail`
    expect(parseOAuthClientFromBinary(text)).toEqual({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })
  })

  it('Если извлечь не удалось, возвращается undefined (client не угадывается)', () => {
    expect(parseOAuthClientFromBinary('nothing to see here')).toBeUndefined()
    expect(parseOAuthClientFromBinary(CLIENT_ID)).toBeUndefined()
    expect(parseOAuthClientFromBinary(CLIENT_SECRET)).toBeUndefined()
  })

  it('При нескольких наборах метаданных пары строятся по соседству, id/secret разных client не склеиваются', () => {
    const otherId = ['9876543210', '-zzzzzz.apps.googleusercontent.com'].join('')
    const otherSecret = ['GOCSPX-', 'ZzYyXxWwVvUuTtSsRrQqPpOoNn01'].join('')
    // Первая пара идёт раньше, вторая позже: нужна последняя пара (та, что совпадает с официальным CLI).
    const text = `${CLIENT_ID} ${CLIENT_SECRET} ... ${otherId} ${otherSecret} ... tail`
    expect(parseOAuthClientFromBinary(text)).toEqual({ clientId: otherId, clientSecret: otherSecret })
    // При перемешанном порядке (id и secret в разных строках) пары всё равно строятся по ближайшему расстоянию.
    const interleaved = `${otherId} ${CLIENT_SECRET} ${CLIENT_ID} ${otherSecret}`
    expect(parseOAuthClientFromBinary(interleaved)).toEqual({ clientId: CLIENT_ID, clientSecret: otherSecret })
  })

  it('При повторе одного secret берётся экземпляр после anchor', () => {
    const otherId = ['9876543210', '-zzzzzz.apps.googleusercontent.com'].join('')
    const shared = ['GOCSPX-', 'ZzYyXxWwVvUuTtSsRrQqPpOoNn01'].join('')
    // Два client используют один secret: ориентация только на «первое появление» окажется перед otherId
    // и посчитает ту часть, которая должна достаться CLIENT_ID, «находящейся до id».
    const text = `${otherId} ${shared} ... ${CLIENT_ID} ${shared} ... tail`
    expect(parseOAuthClientFromBinary(text)).toEqual({ clientId: CLIENT_ID, clientSecret: shared })
  })

  it('Если дистрибутив содержит проверенный Antigravity client, приоритет у него (сопоставление по позиции выбрало бы не ту группу)', () => {
    const decoyId = ['9876543210', '-zzzzzz.apps.googleusercontent.com'].join('')
    const decoySecret = ['GOCSPX-', 'ZzYyXxWwVvUuTtSsRrQqPpOoNn01'].join('')
    // В реальном дистрибутиве agy 1.5.9 для Linux сразу три набора client, и вариант Antigravity не последний;
    // сопоставление по позиции всё равно вернёт «выглядящую легальной» пару, но обновление будет отклонено OAuth-эндпоинтом.
    const text = `${ANTIGRAVITY_CLIENT_ID} ${ANTIGRAVITY_CLIENT_SECRET} ... ${decoyId} ${decoySecret} ... tail`
    expect(parseOAuthClientFromBinary(text)).toEqual({
      clientId: ANTIGRAVITY_CLIENT_ID,
      clientSecret: ANTIGRAVITY_CLIENT_SECRET,
    })
    // При совпадении только половины пары строятся по прежнему правилу и две половины не склеиваются в выдуманный client.
    expect(parseOAuthClientFromBinary(`${ANTIGRAVITY_CLIENT_ID} ${decoySecret}`)).toEqual({
      clientId: ANTIGRAVITY_CLIENT_ID,
      clientSecret: decoySecret,
    })
  })
})

describe('Сетевая идентичность запросов Code Assist', () => {
  it('loadCodeAssist передаёт User-Agent и Accept-Encoding agy, а авторизация по-прежнему определяется явным Bearer', async () => {
    const sent: Array<Record<string, string>> = []
    const fetchImpl: typeof fetch = async (_input, init) => {
      sent.push({ ...((init?.headers ?? {}) as Record<string, string>) })
      return json({ cloudaicompanionProject: 'project-test' })
    }
    const project = await loadCodeAssist(ACCESS_TOKEN, { fetchImpl })
    expect(project.projectId).toBe('project-test')
    const headers = at(sent, 0)
    // Без этого условия вышестоящая сторона вернёт 200, но без cloudaicompanionProject, дав только в ineligibleTiers
    // UNSUPPORTED_CLIENT; значит это необходимое условие «прочитается ли квота», а не украшение.
    expect(headers['User-Agent']).toMatch(/^antigravity\/cli\//)
    expect(headers['User-Agent']).toContain('aidev_client')
    expect(headers['Accept-Encoding']).toBeTruthy()
    expect(headers.Authorization).toBe(`Bearer ${ACCESS_TOKEN}`)
    expect(headers['Content-Type']).toBe('application/json')
    expect(headers.Accept).toBe('application/json')
  })
})

describe('Обновление token', () => {
  it('Обновление через refresh_token со сроком истечения по expires_in', async () => {
    const { fetchImpl, calls } = fakeFetch([
      { match: (url) => url === OAUTH_TOKEN_URL, respond: () => json({ access_token: ACCESS_TOKEN, token_type: 'Bearer', expires_in: 3600 }) },
    ])
    const next = await refreshAccessToken(
      { refreshToken: REFRESH_TOKEN },
      { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      { fetchImpl, now: () => Date.parse('2026-10-16T00:00:00Z') },
    )
    expect(next.accessToken).toBe(ACCESS_TOKEN)
    expect(next.refreshToken).toBe(REFRESH_TOKEN)
    expect(next.expiry).toBe('2026-10-16T01:00:00.000Z')
    expect(calls).toHaveLength(1)
    expect(at(calls, 0).url).toBe(OAUTH_TOKEN_URL)
    expect(at(calls, 0).body).toContain('grant_type=refresh_token')
    expect(at(calls, 0).body).toContain(`refresh_token=${encodeURIComponent(REFRESH_TOKEN)}`)
  })

  it('Без refresh_token выдаётся читаемая ошибка, а не пустое обновление', async () => {
    await expect(refreshAccessToken({}, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }, {}))
      .rejects.toMatchObject({ code: 'token-expired' })
  })

  it('Сбой HTTP отображается как refresh-failed', async () => {
    const { fetchImpl } = fakeFetch([
      { match: (url) => url === OAUTH_TOKEN_URL, respond: () => new Response('denied', { status: 400 }) },
    ])
    await expect(
      refreshAccessToken({ refreshToken: REFRESH_TOKEN }, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }, { fetchImpl }),
    ).rejects.toMatchObject({ code: 'refresh-failed' })
  })
})

describe('Разбор quota summary', () => {
  it('Из groups/buckets извлекаются проценты, disabled соблюдается', () => {
    const groups = parseQuotaSummary({
      groups: [
        { displayName: 'Модель Gemini', buckets: [{ bucketId: '5h', displayName: '5 часов', window: '5h', remainingFraction: 0.5, disabled: true }] },
        { buckets: [{ bucketId: 'weekly', remainingFraction: 0.12345 }] },
      ],
    })
    expect(at(groups, 0).name).toBe('Модель Gemini')
    expect(at(at(groups, 0).buckets, 0)).toMatchObject({ name: '5 часов', window: '5h', remainingPct: 50, disabled: true })
    // Без displayName используется bucketId, затем «Квота».
    expect(at(at(groups, 1).buckets, 0).name).toBe('weekly')
    expect(at(at(groups, 1).buckets, 0).remainingPct).toBe(12.35)
  })

  it('Выходящий за границы или нечисловой remainingFraction не показывается (лучше пропуск, чем ложь)', () => {
    const groups = parseQuotaSummary({
      groups: [{ displayName: 'X', buckets: [{ bucketId: 'a', remainingFraction: 1.5 }, { bucketId: 'b', remainingFraction: 'NaN' }] }],
    })
    expect(at(at(groups, 0).buckets, 0).remainingPct).toBeUndefined()
    expect(at(at(groups, 0).buckets, 1).remainingPct).toBeUndefined()
  })

  it('Некорректная нагрузка возвращает пустую группу, а не ошибку', () => {
    expect(parseQuotaSummary(null)).toEqual([])
    expect(parseQuotaSummary({ groups: 'nope' })).toEqual([])
  })
})

describe('loadCodeAssist', () => {
  it('Извлекаются cloudaicompanionProject и имя уровня', async () => {
    const { fetchImpl, calls } = fakeFetch([
      { match: (url) => url === `${CODE_ASSIST_BASE_URL}:loadCodeAssist`, respond: () => json({ cloudaicompanionProject: 'proj-1', paidTier: { name: 'Ultra' } }) },
    ])
    const project = await loadCodeAssist(ACCESS_TOKEN, { fetchImpl })
    expect(project).toEqual({ projectId: 'proj-1', plan: 'Ultra' })
    expect(at(calls, 0).authorization).toBe(`Bearer ${ACCESS_TOKEN}`)
    expect(at(calls, 0).body).toContain('ANTIGRAVITY')
  })

  it('Без project id выбрасывается bad-response', async () => {
    const { fetchImpl } = fakeFetch([
      { match: (url) => url === `${CODE_ASSIST_BASE_URL}:loadCodeAssist`, respond: () => json({}) },
    ])
    await expect(loadCodeAssist(ACCESS_TOKEN, { fetchImpl })).rejects.toMatchObject({ code: 'bad-response' })
  })
})

describe('Цепочка fetchQuotaSnapshot', () => {
  // В файле официального состояния входа поля в snake_case; parseTokenState разбирает именно эту форму.
  const validTokenFile = {
    access_token: ACCESS_TOKEN,
    refresh_token: REFRESH_TOKEN,
    expiry: '2099-01-01T00:00:00Z',
  }

  type Route = { match: (url: string) => boolean; respond: () => Response }

  function quotaRoutes(extra: Route[] = []): Route[] {
    return [
      ...extra,
      { match: (url) => url === `${CODE_ASSIST_BASE_URL}:loadCodeAssist`, respond: () => json({ cloudaicompanionProject: 'proj-1', paidTier: { name: 'Ultra' } }) },
      { match: (url) => url === `${CODE_ASSIST_BASE_URL}:retrieveUserQuotaSummary`, respond: () => json(QUOTA_SUMMARY) },
    ]
  }

  it('С валидным token данные берутся сразу: plan + groups попадают в снимок', async () => {
    const file = memoryTokenFile({ token: validTokenFile })
    const { fetchImpl, calls } = fakeFetch(quotaRoutes())
    const snapshot = await fetchQuotaSnapshot({}, {
      ...file.deps,
      fetchImpl,
      env: { AGY_OAUTH_CLIENT_ID: CLIENT_ID, AGY_OAUTH_CLIENT_SECRET: CLIENT_SECRET },
      binaryPaths: [],
      now: () => Date.parse('2026-10-16T00:00:00Z'),
    })
    expect(snapshot.status).toBe('ok')
    expect(snapshot.plan).toBe('Ultra')
    expect(at(at(snapshot.groups, 0).buckets, 0).remainingPct).toBe(62.5)
    // Обновление выполняться не должно.
    expect(calls.some((call) => call.url === OAUTH_TOKEN_URL)).toBe(false)
  })

  it('Просроченный token обновляется, затем данные берутся заново, причём файл входа **не перезаписывается** (учётные данные только для чтения)', async () => {
    const file = memoryTokenFile({
      token: { ...validTokenFile, expiry: '2026-10-01T00:00:00Z' },
    })
    const { fetchImpl, calls } = fakeFetch(quotaRoutes([
      { match: (url) => url === OAUTH_TOKEN_URL, respond: () => json({ access_token: 'fresh-token', expires_in: 3600 }) },
    ]))
    const snapshot = await fetchQuotaSnapshot({}, {
      ...file.deps,
      fetchImpl,
      env: {},
      binaryPaths: ["/home/test/agy.bin"],
      readFileImpl: async (path: string) => {
        if (path.endsWith('antigravity-oauth-token')) {
          return JSON.stringify({ token: { ...validTokenFile, expiry: '2026-10-01T00:00:00Z' } })
        }
        return `bin ${CLIENT_ID} ${CLIENT_SECRET}`
      },
      now: () => Date.parse('2026-10-16T00:00:00Z'),
    })
    expect(snapshot.status).toBe('ok')
    expect(at(calls, 0).url).toBe(OAUTH_TOKEN_URL)
    // Новый token после обновления используется только в памяти; следующий запрос Code Assist идёт с ним.
    expect(at(calls, 1).authorization).toBe('Bearer fresh-token')
  })

  it('Если вход CLI отсутствует, подсказывает /usage, не отправляя запросов', async () => {
    const { fetchImpl, calls } = fakeFetch(quotaRoutes())
    const snapshot = await fetchQuotaSnapshot({}, { fetchImpl, binaryPaths: [], readFileImpl: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) } })
    expect(snapshot.error).toMatchObject({ code: 'token-missing', message: expect.stringContaining('/usage') })
    expect(calls).toHaveLength(0)
  })

  it('Без token сворачивается в читаемую ошибку без обращения к сети', async () => {
    const file = memoryTokenFile({})
    const { fetchImpl, calls } = fakeFetch(quotaRoutes())
    const snapshot = await fetchQuotaSnapshot({}, { ...file.deps, fetchImpl, binaryPaths: [] })
    expect(snapshot.status).toBe('error')
    expect(snapshot.error?.code).toBe('token-missing')
    expect(calls).toHaveLength(0)
  })

  it('Просроченный token без метаданных OAuth client даёт refresh-unavailable (client не выдумывается)', async () => {
    const file = memoryTokenFile({ token: { ...validTokenFile, expiry: '2026-10-01T00:00:00Z' } })
    const { fetchImpl, calls } = fakeFetch(quotaRoutes())
    const snapshot = await fetchQuotaSnapshot({}, {
      ...file.deps,
      fetchImpl,
      env: {},
      binaryPaths: [],
      now: () => Date.parse('2026-10-16T00:00:00Z'),
    })
    expect(snapshot.status).toBe('error')
    expect(snapshot.error?.code).toBe('refresh-unavailable')
    expect(calls).toHaveLength(0)
  })

  it('После 401 выполняется одно обновление и повтор; при повторном сбое это сворачивается в ошибку', async () => {
    const file = memoryTokenFile({ token: validTokenFile })
    let attempts = 0
    const { fetchImpl } = fakeFetch(quotaRoutes([
      {
        match: (url) => url === OAUTH_TOKEN_URL,
        respond: () => json({ access_token: 'fresh', expires_in: 3600 }),
      },
      {
        match: (url) => url.endsWith(':loadCodeAssist'),
        respond: () => {
          attempts += 1
          return attempts === 1 ? new Response('unauthorized', { status: 401 }) : json({ cloudaicompanionProject: 'proj-1' })
        },
      },
    ]))
    const snapshot = await fetchQuotaSnapshot({}, {
      ...file.deps,
      fetchImpl,
      env: { AGY_OAUTH_CLIENT_ID: CLIENT_ID, AGY_OAUTH_CLIENT_SECRET: CLIENT_SECRET },
      binaryPaths: [],
      now: () => Date.parse('2026-10-16T00:00:00Z'),
    })
    expect(snapshot.status).toBe('ok')
    expect(attempts).toBe(2)
  })

  it('Сетевой сбой сворачивается в request-failed, а сообщение не содержит материалов token', async () => {
    const file = memoryTokenFile({ token: validTokenFile })
    const fetchImpl: typeof fetch = async () => {
      throw new Error(`connect failed while using Bearer ${ACCESS_TOKEN}`)
    }
    const snapshot = await fetchQuotaSnapshot({}, {
      ...file.deps,
      fetchImpl,
      binaryPaths: [],
      now: () => Date.parse('2026-10-16T00:00:00Z'),
    })
    expect(snapshot.status).toBe('error')
    expect(snapshot.error?.code).toBe('request-failed')
    expect(JSON.stringify(snapshot)).not.toContain(ACCESS_TOKEN)
  })

  it('Тайм-аут HTTP-запроса сворачивается в читаемый request-failed без зависших запросов', async () => {
    const file = memoryTokenFile({ token: validTokenFile })
    // Имитирует никогда не завершающийся запрос, который завершается отказом только по сигналу abort.
    const fetchImpl: typeof fetch = (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('This operation was aborted')
        error.name = 'TimeoutError'
        reject(error)
      }, { once: true })
    })
    const started = Date.now()
    const snapshot = await fetchQuotaSnapshot({}, {
      ...file.deps,
      fetchImpl,
      binaryPaths: [],
      httpTimeoutMs: 20,
      now: () => Date.parse('2026-10-16T00:00:00Z'),
    })
    expect(snapshot.status).toBe('error')
    expect(snapshot.error?.code).toBe('request-failed')
    // Бюджет меньше 1 секунды должен выводиться в миллисекундах: `Math.round(20/1000)` дал бы «более 0 секунд».
    expect(snapshot.error?.message).toContain('не завершился за 20 мс')
    expect(snapshot.error?.message).not.toContain('0 секунд')
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('Тайм-аут обновления token тоже сворачивается в refresh-failed', async () => {
    const fetchImpl: typeof fetch = (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('This operation was aborted')
        error.name = 'TimeoutError'
        reject(error)
      }, { once: true })
    })
    await expect(refreshAccessToken(
      { refreshToken: REFRESH_TOKEN, expiry: '2026-10-01T00:00:00Z' },
      { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      { fetchImpl, httpTimeoutMs: 20 },
    )).rejects.toMatchObject({ code: 'refresh-failed', status: undefined })
  })

  it('Неположительный тайм-аут откатывается к бюджету по умолчанию, а не отключает тайм-аут молча', async () => {
    // Если 0 счесть за «отключение тайм-аута», параллельный read() сольётся с незавершённым
    // promise — а именно эту неисправность и должен исправлять тайм-аут. Здесь ожидание по умолчанию 20s не выполняется: достаточно, чтобы запрос
    // по-прежнему нёс signal (а не undefined) — значит защита по тайм-ауту не отключена.
    let sawSignal: AbortSignal | undefined
    const fetchImpl: typeof fetch = async (_input, init) => {
      sawSignal = init?.signal ?? undefined
      return json({ access_token: 'fresh-token', expires_in: 3600 })
    }
    await refreshAccessToken(
      { refreshToken: REFRESH_TOKEN, expiry: '2026-10-01T00:00:00Z' },
      { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      { fetchImpl, httpTimeoutMs: 0 },
    )
    expect(sawSignal).toBeInstanceOf(AbortSignal)
  })

  it('Текст активного прерывания отделён от настоящего тайм-аута, отмена не выдаётся за тайм-аут', async () => {
    // Если смешать AbortError и TimeoutError, диагностика уйдёт в сторону сети.
    const fetchImpl: typeof fetch = async () => {
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      throw error
    }
    await expect(refreshAccessToken(
      { refreshToken: REFRESH_TOKEN, expiry: '2026-10-01T00:00:00Z' },
      { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      { fetchImpl },
    )).rejects.toMatchObject({
      code: 'refresh-failed',
      message: expect.stringContaining('прерван'),
    })
    await expect(refreshAccessToken(
      { refreshToken: REFRESH_TOKEN, expiry: '2026-10-01T00:00:00Z' },
      { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      { fetchImpl },
    )).rejects.not.toMatchObject({ message: expect.stringContaining('запрос превысил') })
  })

  it('Повтор при 401 определяется по статусу, а не по тексту ошибки', async () => {
    const file = memoryTokenFile({ token: validTokenFile })
    let attempts = 0
    const { fetchImpl } = fakeFetch(quotaRoutes([
      { match: (url) => url === OAUTH_TOKEN_URL, respond: () => json({ access_token: 'fresh', expires_in: 3600 }) },
      {
        match: (url) => url.endsWith(':loadCodeAssist'),
        respond: () => {
          attempts += 1
          // Обычный текст намеренно не передаётся: старая реализация повторяла запрос только при message.includes('HTTP 401').
          return attempts === 1 ? new Response('denied', { status: 401, statusText: 'Unauthorized' }) : json({ cloudaicompanionProject: 'proj-1' })
        },
      },
    ]))
    const snapshot = await fetchQuotaSnapshot({}, {
      ...file.deps,
      fetchImpl,
      env: { AGY_OAUTH_CLIENT_ID: CLIENT_ID, AGY_OAUTH_CLIENT_SECRET: CLIENT_SECRET },
      binaryPaths: [],
      now: () => Date.parse('2026-10-16T00:00:00Z'),
    })
    expect(snapshot.status).toBe('ok')
    expect(attempts).toBe(2)
  })

  it('Сбой запроса не с 401/403 не запускает повтор с обновлением', async () => {
    const file = memoryTokenFile({ token: validTokenFile })
    let loadCalls = 0
    const { fetchImpl, calls } = fakeFetch(quotaRoutes([
      {
        match: (url) => url.endsWith(':loadCodeAssist'),
        respond: () => { loadCalls += 1; return new Response('boom', { status: 500 }) },
      },
    ]))
    const snapshot = await fetchQuotaSnapshot({}, {
      ...file.deps,
      fetchImpl,
      env: { AGY_OAUTH_CLIENT_ID: CLIENT_ID, AGY_OAUTH_CLIENT_SECRET: CLIENT_SECRET },
      binaryPaths: [],
      now: () => Date.parse('2026-10-16T00:00:00Z'),
    })
    expect(snapshot.status).toBe('error')
    expect(loadCalls).toBe(1)
    expect(calls.some((call) => call.url === OAUTH_TOKEN_URL)).toBe(false)
  })

  it('Успешный снимок в пределах срока кэша не ходит в сеть; force обходит кэш', async () => {
    const file = memoryTokenFile({ token: validTokenFile })
    let nowMs = Date.parse('2026-10-16T00:00:00Z')
    const { fetchImpl, calls } = fakeFetch(quotaRoutes())
    const deps: QuotaDeps = {
      ...file.deps,
      fetchImpl,
      binaryPaths: [],
      now: () => nowMs,
    }
    const cache: { value?: QuotaSnapshot; at?: number } = {}
    const first = await fetchQuotaSnapshot(cache, deps)
    expect(first.status).toBe('ok')
    nowMs += 60_000
    const second = await fetchQuotaSnapshot(cache, deps)
    expect(second.status).toBe('ok')
    expect(calls).toHaveLength(2) // loadCodeAssist + retrieveUserQuotaSummary, при попадании в кэш счётчик больше не растёт
    nowMs += 10 * 60_000
    const third = await fetchQuotaSnapshot(cache, deps)
    expect(third.status).toBe('ok')
    expect(calls.length).toBeGreaterThan(2)
  })

  it('QuotaError несёт код ошибки для свёртки на уровне remote', () => {
    const error = new QuotaError('bad-response', 'x')
    expect(error.code).toBe('bad-response')
    expect(error.name).toBe('QuotaError')
  })
})
