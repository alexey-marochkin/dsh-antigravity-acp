/**
 * Юнит-тесты канала только для чтения официального agy CLI (src/runtime/agy-cli.ts):
 * Фальшивый CliRun, процессы не запускаются. Фикстуры повторяют **форму** реального вывода зонда от 2026-10-16,
 * значения вымышлены и не содержат учётных данных.
 */
import { describe, expect, it } from 'vitest'
import {
  agyCliCandidates,
  AgyCliError,
  AGY_CLI_TIMEOUT_MS,
  AGY_MODEL_EXCLUDED_FAMILIES,
  cliEnv,
  fetchAgyModels,
  fetchAgyUsage,
  foldAgyModelFamilies,
  modelFamilyId,
  parseAgyModels,
  parseAgyUsage,
  routeTieredModelId,
  tierForModelId,
} from '../src/runtime/agy-cli.js'
import type { CliRun, CliRunResult } from '../src/runtime/agy-cli.js'

/** Форма реального вывода `agy models` (id<TAB>имя). */
const MODELS_TSV = [
  'gemini-4-argon-medium\tGemini 4 Argon (Medium)',
  'gemini-4-argon-high\tGemini 4 Argon (High)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
  'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
].join('\n')

/** Форма реального вывода `-p /usage --output-format json` (имена полей совпадают с официальными). */
const USAGE_JSON = {
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t99%\t2026-10-23T04:27:25Z',
  duration_seconds: 0,
  num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini Flash, Gemini Pro',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              description: 'it will fully refresh in 6 days, 23 hours.',
              window: 'weekly',
              remaining_fraction: 0.9914575219154358,
              reset_time: '2026-10-23T04:27:25Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.9883878827095032,
              reset_time: '2026-10-16T09:27:25Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '2026-10-23T04:29:48Z' },
          ],
        },
      ],
    },
  },
}

/** Берёт элемент массива; в тестах отсутствие сразу проваливает тест, чтобы не ловить шум noUncheckedIndexedAccess. */
function at<T>(list: readonly T[], index: number): T {
  const value = list[index]
  if (value === undefined) throw new Error(`Индекс ${index} не существует`)
  return value
}

function fakeRun(responses: Record<string, Partial<CliRunResult>>): { run: CliRun; calls: string[][] } {
  const calls: string[][] = []
  const run: CliRun = async ({ argv }) => {
    calls.push([...argv])
    const key = argv.slice(1).join(' ')
    const hit = responses[key] ?? Object.entries(responses).find(([k]) => key.startsWith(k))?.[1]
    return { exitCode: 0, stdout: '', stderr: '', ...hit }
  }
  return { run, calls }
}

describe('Разбор agy models', () => {
  it('Разбор id/имени с дедупликацией; при отсутствии имени используется id', () => {
    const models = parseAgyModels(`${MODELS_TSV}\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\nno-tab-id\n`)
    expect(models.map((m) => m.id)).toEqual([
      'gemini-4-argon-medium',
      'gemini-4-argon-high',
      'claude-opus-5-5-low',
      'claude-sonnet-5-5-medium',
      'gpt-oss-120b-medium',
      'no-tab-id',
    ])
    expect(models.at(2)?.name).toBe('Claude Opus 5.5 (Low)')
    expect(models.at(-1)?.name).toBe('no-tab-id')
  })

  it('Opus 5.5 / Sonnet 5.5 / Argon есть в официальном списке (модели, которые пользователь просил включить в селектор)', () => {
    const ids = parseAgyModels(MODELS_TSV).map((m) => m.id)
    expect(ids).toContain('claude-opus-5-5-low')
    expect(ids).toContain('claude-sonnet-5-5-medium')
    expect(ids).toContain('gemini-4-argon-high')
  })

  it('Пустой вывод даёт пустой массив', () => {
    expect(parseAgyModels('')).toEqual([])
    expect(parseAgyModels('\n  \n')).toEqual([])
  })
})

describe('Разбор agy /usage', () => {
  it('Группы и окна квоты отображаются из command.data.groups', () => {
    const groups = parseAgyUsage(USAGE_JSON)
    expect(groups).toHaveLength(2)
    expect(at(groups, 0).name).toBe('Gemini Models')
    const weekly = at(at(groups, 0).buckets, 0)
    expect(weekly).toMatchObject({ name: 'Weekly Limit Remaining', window: 'weekly', resetTime: '2026-10-23T04:27:25Z' })
    expect(weekly.remainingPct).toBe(99.15)
    expect(at(at(groups, 0).buckets, 1).window).toBe('5h')
  })

  it('При выходе remaining_fraction за границы или его отсутствии процент не выдумывается', () => {
    const groups = parseAgyUsage({
      command: { data: { groups: [{ name: 'G', buckets: [{ id: 'a', remaining_fraction: 1.5 }, { id: 'b' }] }] } },
    })
    expect(at(at(groups, 0).buckets, 0).remainingPct).toBeUndefined()
    expect(at(at(groups, 0).buckets, 1).remainingPct).toBeUndefined()
  })

  it('Некорректная нагрузка возвращает пустую группу, а не ошибку', () => {
    expect(parseAgyUsage(null)).toEqual([])
    expect(parseAgyUsage({})).toEqual([])
    expect(parseAgyUsage({ command: {} })).toEqual([])
  })
})

describe('fetchAgyUsage', () => {
  it('Успешный путь: groups разбираются, снимок остаётся ok', async () => {
    const { run } = fakeRun({ '-p /usage --output-format json': { stdout: JSON.stringify(USAGE_JSON) } })
    const snapshot = await fetchAgyUsage(run, 'C:\\agy\\bin\\agy.exe')
    expect(snapshot.status).toBe('ok')
    expect(at(at(snapshot.groups, 0).buckets, 0).window).toBe('weekly')
  })

  it('Сбой уровня приложения или ошибочная локальная команда не считаются валидной квотой', async () => {
    for (const payload of [
      { ...USAGE_JSON, status: 'ERROR' },
      { ...USAGE_JSON, command: { ...USAGE_JSON.command, name: 'credits' } },
    ]) {
      const { run } = fakeRun({ '-p /usage --output-format json': { stdout: JSON.stringify(payload) } })
      const snapshot = await fetchAgyUsage(run, 'x')
      expect(snapshot.status).toBe('error')
      expect(snapshot.groups).toEqual([])
      expect(snapshot.error?.message).toContain('не вернул успешный локальный отчёт')
    }
  })

  it('Ненулевой код выхода сворачивается в читаемую ошибку', async () => {
    const { run } = fakeRun({ '-p /usage --output-format json': { exitCode: 2, stderr: 'boom' } })
    const snapshot = await fetchAgyUsage(run, 'C:\\agy\\bin\\agy.exe')
    expect(snapshot.status).toBe('error')
    expect(snapshot.error?.code).toBe('request-failed')
    expect(snapshot.error?.message).toContain('boom')
  })

  it('Если вывод не JSON или в нём нет групп квоты, это сворачивается в ошибку', async () => {
    const { run } = fakeRun({ '-p /usage --output-format json': { stdout: '<html>oops</html>' } })
    expect((await fetchAgyUsage(run, 'x')).status).toBe('error')
    const { run: empty } = fakeRun({ '-p /usage --output-format json': { stdout: '{"command":{"data":{"groups":[]}}}' } })
    expect((await fetchAgyUsage(empty, 'x')).status).toBe('error')
  })

  it('Исключение spawn сворачивается в ошибку (с обезличиванием)', async () => {
    const run: CliRun = async () => {
      throw new Error('spawn Bearer ya29.secret-token-value failed')
    }
    const snapshot = await fetchAgyUsage(run, 'x')
    expect(snapshot.status).toBe('error')
    expect(JSON.stringify(snapshot)).not.toContain('ya29.secret-token-value')
  })
})

describe('fetchAgyModels', () => {
  it('Успешный разбор официального списка', async () => {
    const { run, calls } = fakeRun({ models: { stdout: MODELS_TSV } })
    const models = await fetchAgyModels(run, 'C:\\agy\\bin\\agy.exe')
    expect(models.map((m) => m.id)).toContain('claude-opus-5-5-low')
    expect(at(calls, 0)).toEqual(['C:\\agy\\bin\\agy.exe', 'models'])
  })

  it('Сбой или пустой вывод выбрасывают AgyCliError', async () => {
    const { run } = fakeRun({ models: { exitCode: 1, stderr: 'nope' } })
    await expect(fetchAgyModels(run, 'x')).rejects.toBeInstanceOf(AgyCliError)
    const { run: empty } = fakeRun({ models: { stdout: '' } })
    await expect(fetchAgyModels(empty, 'x')).rejects.toMatchObject({ code: 'cli-bad-output' })
  })
})

describe('Свёртка в семейства и маршрутизация силы рассуждений', () => {
  const RAW = parseAgyModels([
    'gemini-4-argon-medium\tGemini 4 Argon (Medium)',
    'gemini-4-argon-high\tGemini 4 Argon (High)',
    'gemini-4-argon-low\tGemini 4 Argon (Low)',
    'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
    'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
    'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
    'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
    'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
    'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
    'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
    'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
  ].join('\n'))

  it('id уровней сворачиваются в семейства: селектор показывает только семьи, сила рассуждений не выносится в модель', () => {
    const { models } = foldAgyModelFamilies(RAW)
    expect(models.map((m) => m.id)).toEqual([
      'gemini-4-argon',
      'gemini-3.8-flash',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ])
    expect(models.map((m) => m.name)).toEqual([
      'Gemini 4 Argon',
      'Gemini 3.8 Flash',
      'Claude Opus 5.5',
      'Claude Sonnet 5.5',
    ])
  })

  it('Всё семейство gpt-oss-120b исключено (близко к снятию, пользователь просил не включать в селектор)', () => {
    expect(AGY_MODEL_EXCLUDED_FAMILIES.has('gpt-oss-120b')).toBe(true)
    const { models, tiers } = foldAgyModelFamilies(RAW)
    expect(models.some((m) => m.id.includes('gpt-oss'))).toBe(false)
    expect(tiers.has('gpt-oss-120b')).toBe(false)
  })

  it('Фиксируются поддерживаемые уровни каждого семейства', () => {
    const { tiers } = foldAgyModelFamilies(RAW)
    expect([...(tiers.get('claude-opus-5-5') ?? [])]).toEqual(['low', 'medium', 'high'])
  })

  it('Маршрут: семейство + сила рассуждений → соответствующая модель уровня', () => {
    expect(routeTieredModelId('claude-opus-5-5', 'high')).toBe('claude-opus-5-5-high')
    expect(routeTieredModelId('gemini-4-argon', 'low')).toBe('gemini-4-argon-low')
    const onlyMedium = new Set(['medium'] as const)
    expect(routeTieredModelId('x', 'high', onlyMedium)).toBe('x-medium')
  })

  it('Распознавание семейства/уровня: id без суффикса считается семейством как есть', () => {
    expect(tierForModelId('claude-opus-5-5-high')).toBe('high')
    expect(tierForModelId('claude-opus-5-5')).toBeUndefined()
    expect(modelFamilyId('gemini-3.8-flash-low')).toBe('gemini-3.8-flash')
    expect(modelFamilyId('server-default')).toBe('server-default')
  })
})

describe('Поверхность вызовов CLI', () => {
  it('argv — команды только для чтения (slash-команда квоты + список models), тайм-аут по умолчанию задан', () => {
    expect(AGY_CLI_TIMEOUT_MS).toBeGreaterThan(10_000)
    const { run, calls } = fakeRun({ '-p /usage --output-format json': { stdout: JSON.stringify(USAGE_JSON) } })
    void fetchAgyUsage(run, 'agy')
    expect(at(calls, 0).slice(1)).toEqual(['-p', '/usage', '--output-format', 'json'])
  })

  it('cliEnv передаёт только системные/пользовательские/прокси-ключи, без внутренних ключей DSH_*', () => {
    const env = cliEnv({
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\system32\\cmd.exe',
      PATH: 'C:\\bin',
      USERPROFILE: 'C:\\Users\\x',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      DSH_HOME: 'C:\\secret',
      DSH_TOKEN: 'leak',
      RANDOM_KEY: 'nope',
    })
    expect(env).toMatchObject({
      SystemRoot: 'C:\\Windows',
      // В Windows CLI может читать ComSpec в таком написании регистра.
      ComSpec: 'C:\\Windows\\system32\\cmd.exe',
      PATH: 'C:\\bin',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
    })
    expect(Object.keys(env)).not.toContain('DSH_HOME')
    expect(Object.keys(env)).not.toContain('DSH_TOKEN')
    expect(Object.keys(env)).not.toContain('RANDOM_KEY')
  })

  it('Кандидаты путей: переопределение AGY_CLI_BIN в приоритете', () => {
    expect(agyCliCandidates({ AGY_CLI_BIN: 'D:\\custom\\agy.exe' })).toEqual(['D:\\custom\\agy.exe'])
    const candidates = agyCliCandidates({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }, 'C:\\Users\\x', undefined, 'win32')
    expect(candidates[0]).toContain('AppData\\Local\\agy\\bin\\agy.exe')
  })

  it('Явная конфигурация приоритетнее переменных окружения; PATH включает Homebrew и системные каталоги и исключает относительные пути рабочей области', () => {
    expect(agyCliCandidates({ AGY_CLI_BIN: '/env/agy' }, '/home/u', '/configured/agy', 'linux')).toEqual(['/configured/agy'])
    expect(agyCliCandidates({ PATH: '/opt/homebrew/bin:/usr/local/bin:.:relative:' }, '/home/u', undefined, 'darwin')).toEqual([
      '/opt/homebrew/bin/agy', '/usr/local/bin/agy', '/home/u/.local/bin/agy', '/home/u/bin/agy',
    ])
    expect(agyCliCandidates({ Path: '"C:\\Tools";.;C:\\Windows' }, 'C:\\Users\\u', undefined, 'win32').slice(0, 2)).toEqual(['C:\\Tools\\agy.exe', 'C:\\Windows\\agy.exe'])
  })
})

/**
 * Дополнение прокси в cliEnv (регрессия 2026-10-16).
 *
 * На практике: при запуске `agy -p /usage` обновляет вход/конфигурацию; **без прокси он зависает в сети**
 * (вариант без прокси не вернулся за 60s, с прокси вернул таблицу квоты за 5–8s). А subprocess DSH
 * вычищает родительское окружение, и процесс хоста не обязательно экспортирует прокси-переменные — авторитетный источник именно proxyUrl из конфигурации плагина.
 * Правило должно совпадать с официальным процессом ACP: **сначала конфигурация, затем окружение хоста**.
 */
describe('Дополнение прокси в cliEnv', () => {
  const parent = {
    SystemRoot: 'C:\Windows',
    PATH: 'C:\Windows\system32',
    USERPROFILE: 'C:\Users\tester',
    LOCALAPPDATA: 'C:\Users\tester\AppData\Local',
    HTTPS_PROXY: 'http://ambient:8080',
    NO_PROXY: 'example.com',
    UNRELATED_SECRET: 'should-not-pass',
  }

  it('При заданном proxyUrl прокси вставляется в обе регистровые формы, loopback всегда исключается', () => {
    const env = cliEnv(parent, { url: 'http://127.0.0.1:7890' })
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(env.https_proxy).toBe('http://127.0.0.1:7890')
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:7890')
    // Настроенный прокси перекрывает одноимённое значение из окружения хоста.
    expect(env.HTTPS_PROXY).not.toBe(parent.HTTPS_PROXY)
    // loopback должен обходиться (приватный мост MCP и колбэк OAuth находятся на этой машине).
    expect(env.NO_PROXY).toContain('127.0.0.1')
  })

  it('Без proxyUrl передаётся прокси из окружения хоста', () => {
    const env = cliEnv(parent)
    expect(env.HTTPS_PROXY).toBe('http://ambient:8080')
    expect(env.NO_PROXY).toContain('127.0.0.1')
    expect(env.NO_PROXY).toContain('example.com')
  })

  it('Если прокси нет ни там, ни там, прокси-ключи не вставляются', () => {
    const env = cliEnv({ SystemRoot: 'C:\Windows' })
    expect(Object.keys(env).filter((key) => /proxy/i.test(key))).toEqual([])
  })

  it('Переменные окружения вне белого списка не передаются никогда', () => {
    expect(cliEnv(parent)).not.toHaveProperty('UNRELATED_SECRET')
    expect(cliEnv(parent).SystemRoot).toBe('C:\Windows')
    expect(cliEnv(parent).USERPROFILE).toBe('C:\Users\tester')
  })
})
