/**
 * Импорт официального состояния входа (оригинальные регрессионные тесты).
 *
 * Покрывает явно запрошенный пользователем путь без входа: из состояния входа локального официального CLI получается access token,
 * который записывается в понятные ACP server `acp_token.json` + `settings.json`. Все зависимости внедрены, реальная
 * сеть, настоящий home и настоящие учётные данные не затрагиваются.
 */
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import {
  ACP_AUTH_TYPE,
  ACP_SETTINGS_FILENAME,
  ACP_TOKEN_FILENAME,
  ACP_TOKEN_URI,
  buildAcpCredentialDocument,
  buildAcpSettingsDocument,
  ensureAcpCredentials,
  readAcpCredentialState,
  readSettingsAuthType,
} from '../src/runtime/credentials.js'
import type { AcpCredentialDeps } from '../src/runtime/credentials.js'
import type { OAuthClientMeta, QuotaTokenState } from '../src/runtime/quota.js'

const HOME = '/home/tester'
// Путь строится через join хоста: плагин на реальных платформах делает так же (в Windows — обратная косая).
const ACP_DIR = join(HOME, '.gemini', 'antigravity-acp')
const TOKEN_PATH = join(ACP_DIR, ACP_TOKEN_FILENAME)
const SETTINGS_PATH = join(ACP_DIR, ACP_SETTINGS_FILENAME)
const CLI_TOKEN_PATH = join(HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')

const CLIENT: OAuthClientMeta = { clientId: '1234-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-secret' }
const REFRESHED: QuotaTokenState = {
  accessToken: 'ya29.fresh-access-token',
  refreshToken: '1//refresh-token',
  expiry: '2026-10-16T12:00:00.000Z',
}
const EXISTING_DOC = {
  client_id: CLIENT.clientId,
  client_secret: CLIENT.clientSecret,
  refresh_token: '1//refresh-token',
  token_uri: ACP_TOKEN_URI,
  scopes: ['scope'],
  project_id: 'inherited-project',
}

/** Двойник файловой системы в памяти: записывает записи, чтобы проверять «что записано и было ли перезаписано». */
function createFs(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial))
  const writes: string[] = []
  const dirs: string[] = []
  return {
    files,
    writes,
    dirs,
    readFileImpl: async (path: string) => {
      const value = files.get(path)
      if (value === undefined) throw new Error(`ENOENT: ${path}`)
      return value
    },
    writeFileImpl: async (path: string, data: string) => {
      files.set(path, data)
      writes.push(path)
    },
    mkdirImpl: async (path: string) => {
      dirs.push(path)
    },
  }
}

function makeDeps(fs: ReturnType<typeof createFs>, overrides: Partial<AcpCredentialDeps> = {}): AcpCredentialDeps {
  return {
    homedir: () => HOME,
    env: {},
    readFileImpl: fs.readFileImpl,
    writeFileImpl: fs.writeFileImpl,
    mkdirImpl: fs.mkdirImpl,
    resolveClient: async () => CLIENT,
    refresh: async () => REFRESHED,
    now: () => Date.parse('2026-10-16T11:00:00.000Z'),
    ...overrides,
  }
}

describe('buildAcpCredentialDocument', () => {
  it('Формируются шесть полей официального CredentialInfo + access token/expiry', () => {
    const doc = buildAcpCredentialDocument({ client: CLIENT, state: REFRESHED })
    expect(doc).toEqual({
      client_id: CLIENT.clientId,
      client_secret: CLIENT.clientSecret,
      refresh_token: '1//refresh-token',
      token_uri: ACP_TOKEN_URI,
      scopes: expect.arrayContaining(['https://www.googleapis.com/auth/cloud-platform']),
      token: 'ya29.fresh-access-token',
      expiry: REFRESHED.expiry,
    })
  })

  it('При неизвестном project_id поле опускается (идентификатор аккаунта не хардкодится)', () => {
    expect(buildAcpCredentialDocument({ client: CLIENT, state: REFRESHED })).not.toHaveProperty('project_id')
    expect(buildAcpCredentialDocument({ client: CLIENT, state: REFRESHED, projectId: 'p-1' })).toHaveProperty('project_id', 'p-1')
  })

  it('Без refresh_token сразу выдаётся ошибка, полуготовый результат не создаётся', () => {
    expect(() => buildAcpCredentialDocument({ client: CLIENT, state: { accessToken: 'x' } })).toThrow(/refresh_token/)
  })

  it('Документ settings объявляет только способ аутентификации', () => {
    expect(buildAcpSettingsDocument()).toEqual({ auth: { type: ACP_AUTH_TYPE } })
  })
})

describe('readAcpCredentialState / readSettingsAuthType', () => {
  it('Наличие всех шести полей считается пригодностью, а project_id и состояние token читаются', () => {
    const state = readAcpCredentialState(EXISTING_DOC)
    expect(state.usable).toBe(true)
    expect(state.projectId).toBe('inherited-project')
    expect(state.state.refreshToken).toBe('1//refresh-token')
  })

  it('Отсутствие полей или не-объект считаются непригодными', () => {
    expect(readAcpCredentialState({ refresh_token: 'x' }).usable).toBe(false)
    expect(readAcpCredentialState(undefined).usable).toBe(false)
    expect(readAcpCredentialState('nope').usable).toBe(false)
  })

  it('Разбор способа аутентификации в settings', () => {
    expect(readSettingsAuthType({ auth: { type: 'oauth-personal' } })).toBe('oauth-personal')
    expect(readSettingsAuthType({ auth: {} })).toBeUndefined()
    expect(readSettingsAuthType({})).toBeUndefined()
    expect(readSettingsAuthType(null)).toBeUndefined()
  })
})

describe('ensureAcpCredentials', () => {
  it('Без существующего состояния входа оно импортируется из файла входа CLI и дописывается settings.json', async () => {
    const fs = createFs({ [CLI_TOKEN_PATH]: JSON.stringify({ token: { refresh_token: '1//from-cli' } }) })
    const result = await ensureAcpCredentials(makeDeps(fs))
    expect(result).toMatchObject({ ready: true, status: 'imported', settingsWritten: true, authType: ACP_AUTH_TYPE })
    expect(fs.writes).toContain(SETTINGS_PATH)
    expect(fs.writes).toContain(TOKEN_PATH)
    const written = JSON.parse(fs.files.get(TOKEN_PATH)!) as Record<string, unknown>
    expect(written).toMatchObject({ token_uri: ACP_TOKEN_URI, token: 'ya29.fresh-access-token' })
    // Источник — refresh_token из CLI, а идентификатор клиента берётся из резолвера.
    expect(written.client_id).toBe(CLIENT.clientId)
  })

  it('refresh_token существующих учётных данных приоритетнее файла входа CLI', async () => {
    const fs = createFs({
      [TOKEN_PATH]: JSON.stringify(EXISTING_DOC),
      [CLI_TOKEN_PATH]: JSON.stringify({ token: { refresh_token: '1//from-cli' } }),
    })
    let seen: QuotaTokenState | undefined
    const result = await ensureAcpCredentials(
      makeDeps(fs, {
        refresh: async (state) => {
          seen = state
          return REFRESHED
        },
      }),
    )
    expect(result.status).toBe('refreshed')
    expect(seen?.refreshToken).toBe('1//refresh-token')
  })

  it('Если существующий token ещё свеж, ничего не пишется (идемпотентно, без сетевых запросов при каждом запуске)', async () => {
    const fs = createFs({
      [TOKEN_PATH]: JSON.stringify(EXISTING_DOC),
      [SETTINGS_PATH]: JSON.stringify({ auth: { type: ACP_AUTH_TYPE } }),
    })
    const result = await ensureAcpCredentials(
      makeDeps(fs, {
        refresh: async () => {
          throw new Error('не должен вызываться')
        },
      }),
    )
    expect(result).toMatchObject({ ready: true, status: 'existing', settingsWritten: false })
    expect(fs.writes).toEqual([])
  })

  it('Сбой обновления, но на диске есть пригодные учётные данные: считается готовым (официальный server сам молча обновит)', async () => {
    const fs = createFs({ [TOKEN_PATH]: JSON.stringify(EXISTING_DOC) })
    const result = await ensureAcpCredentials(
      makeDeps(fs, {
        refresh: async () => {
          throw new Error('Сеть недоступна')
        },
      }),
    )
    expect(result.ready).toBe(true)
    expect(result.note).toContain('Сеть недоступна')
  })

  it('Сбой обновления и нет пригодных учётных данных на диске: не готово, вызывающая сторона переходит к входу через браузер', async () => {
    const fs = createFs({ [CLI_TOKEN_PATH]: JSON.stringify({ token: { refresh_token: '1//from-cli' } }) })
    const result = await ensureAcpCredentials(
      makeDeps(fs, {
        refresh: async () => {
          throw new Error('Сеть недоступна')
        },
      }),
    )
    expect(result).toMatchObject({ ready: false, status: 'unavailable' })
    expect(result.note).toContain('Не удалось обновить access token')
  })

  it('Без метаданных client состояние не готово, и указывается точка переопределения', async () => {
    const fs = createFs({ [CLI_TOKEN_PATH]: JSON.stringify({ token: { refresh_token: '1//from-cli' } }) })
    const result = await ensureAcpCredentials(makeDeps(fs, { resolveClient: async () => undefined }))
    expect(result.ready).toBe(false)
    expect(result.note).toContain('AGY_OAUTH_CLIENT_ID')
  })

  it('Без refresh_token состояние не готово', async () => {
    const fs = createFs({})
    const result = await ensureAcpCredentials(makeDeps(fs))
    expect(result).toMatchObject({ ready: false, status: 'unavailable' })
    expect(result.note).toContain('Не найдено импортируемое официальное состояние входа')
  })

  it('Сбой записи: при существующих учётных данных готово, иначе нет', async () => {
    const failingWrite = {
      writeFileImpl: async () => {
        throw new Error('EACCES: процесс низкой целостности не может писать')
      },
    }
    const withExisting = await ensureAcpCredentials(
      makeDeps(
        createFs({
          [TOKEN_PATH]: JSON.stringify(EXISTING_DOC),
          [SETTINGS_PATH]: JSON.stringify({ auth: { type: ACP_AUTH_TYPE } }),
        }),
        failingWrite,
      ),
    )
    expect(withExisting.ready).toBe(true)
    expect(withExisting.note).toContain('Не удалось записать acp_token.json')

    const withoutExisting = await ensureAcpCredentials(
      makeDeps(createFs({ [CLI_TOKEN_PATH]: JSON.stringify({ token: { refresh_token: '1//from-cli' } }) }), failingWrite),
    )
    expect(withoutExisting.ready).toBe(false)
  })

  it('Соблюдается другой настроенный пользователем способ аутентификации: ничего не перезаписывается, и плагин не отвечает за учётные данные', async () => {
    const fs = createFs({ [SETTINGS_PATH]: JSON.stringify({ auth: { type: 'gemini-api-key' }, gcp: { project: 'keep-me' } }) })
    const result = await ensureAcpCredentials(makeDeps(fs))
    expect(result).toMatchObject({ ready: true, authType: 'gemini-api-key', settingsWritten: false })
    expect(fs.writes).toEqual([])
    expect(fs.files.get(SETTINGS_PATH)).toContain('keep-me')
  })

  it('project_id наследуется из существующего файла, поля не теряются', async () => {
    const fs = createFs({ [TOKEN_PATH]: JSON.stringify(EXISTING_DOC) })
    await ensureAcpCredentials(makeDeps(fs))
    expect(JSON.parse(fs.files.get(TOKEN_PATH)!)).toHaveProperty('project_id', 'inherited-project')
  })

  it('При успешном обновлении project_id дописывается внедрённым резолвером', async () => {
    const fs = createFs({ [CLI_TOKEN_PATH]: JSON.stringify({ token: { refresh_token: '1//from-cli' } }) })
    await ensureAcpCredentials(makeDeps(fs, { resolveProjectId: async () => 'resolved-project' }))
    expect(JSON.parse(fs.files.get(TOKEN_PATH)!)).toHaveProperty('project_id', 'resolved-project')
  })

  it('В причине сбоя нет исходных access/refresh token', async () => {
    const fs = createFs({ [TOKEN_PATH]: JSON.stringify(EXISTING_DOC) })
    const result = await ensureAcpCredentials(
      makeDeps(fs, {
        refresh: async () => {
          throw new Error(`refresh rejected {"refresh_token":"${EXISTING_DOC.refresh_token}","access_token":"ya29.SENSITIVE_TEST_VALUE"}`)
        },
      }),
    )
    expect(result.note ?? '').not.toContain('ya29.')
    expect(result.note ?? '').not.toContain(EXISTING_DOC.refresh_token)
    expect(result.note).toContain('***')
  })
})
