import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { fetchAgyCredits, parseAgyCredits } from '../src/runtime/credits.js'
import type { CliRun } from '../src/runtime/agy-cli.js'
import { AgYQuotaService, AGY_QUOTA_SERVICE } from '../src/quota/quota-remote.js'

// Форма полей взята из фактического зонда только для чтения; все суммы в тестах вымышлены, данных аккаунта нет.
const envelope = (remaining: unknown = 123) => ({ status: 'SUCCESS', num_turns: 0,
  usage: { total_tokens: 0 }, command: { name: 'credits', data: { remaining_credits: remaining } } })
const success = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' })
const usage = () => success({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ name: '5h', window: '5h', remaining_fraction: .7 }] }] } } })

async function service(run?: CliRun) {
  const ctx = new Context()
  ctx.plugin(AgYQuotaService, run ? { cli: { run, cliPath: '/fake/agy' }, cliQuotaEnabled: () => true } : {
    deps: { homedir: () => '/fake/home', readFileImpl: async () => { throw new Error('ENOENT') }, fetchImpl: async () => { throw new Error('unexpected network') } },
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  return ctx.get(AGY_QUOTA_SERVICE) as AgYQuotaService
}

describe('Контракт официального AI Credits', () => {
  it('Читается проверенный command.data; реальный ноль сохраняется, ссылка на улучшение и неизвестные поля игнорируются', () => {
    expect(parseAgyCredits(envelope(0))).toEqual({ remainingCredits: 0 })
    const payload = envelope(123)
    Object.assign(payload.command.data, { plan_name: 'Example plan', upgrade_uri: 'javascript:bad', unrelated: 'ignored' })
    expect(parseAgyCredits(payload)).toEqual({ remainingCredits: 123, planName: 'Example plan' })
  })

  it.each([undefined, null, -1, 1.25, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '42'])('Отказ при отсутствующей или некорректной сумме %s без превращения в ноль', (value) => {
    const payload = envelope(1)
    payload.command.data.remaining_credits = value
    expect(() => parseAgyCredits(payload)).toThrow('remaining_credits')
  })

  it('Отклоняются ошибочный конверт и другие команды', () => {
    expect(() => parseAgyCredits({ ...envelope(), status: 'ERROR' })).toThrow()
    expect(() => parseAgyCredits({ ...envelope(), command: { name: 'usage', data: { remaining_credits: 5 } } })).toThrow()
  })

  it.each([undefined, 0, 1])('При валидном балансе отчёт не отклоняется из-за постороннего счётчика ходов %s', (turns) => {
    const { num_turns: _turns, ...payload } = envelope(123)
    expect(parseAgyCredits(turns === undefined ? payload : { ...payload, num_turns: turns }))
      .toEqual({ remainingCredits: 123 })
  })

  it('Вызывается только /credits; чтение ограничено, ошибки обезличены', async () => {
    const run = vi.fn<CliRun>(async () => success(envelope()))
    expect(await fetchAgyCredits(run, '/fake/agy')).toMatchObject({ status: 'ok', remainingCredits: 123 })
    expect(run).toHaveBeenCalledWith({ argv: ['/fake/agy', '-p', '/credits', '--output-format', 'json'], timeoutMs: 45000 })
    const failed = await fetchAgyCredits(async () => ({ exitCode: 1, stdout: '', stderr: 'access_token=fake-sensitive-value' }), 'fake')
    expect(failed.status).toBe('error')
    expect(JSON.stringify(failed)).not.toContain('fake-sensitive-value')
  })

  it.each(['no credits info found', 'no credit information is available for this account', 'unsupported command /credits'])('Отсутствующий или старый CLI не выдаёт нулевой баланс за реальный: %s', async (stderr) => {
    const snapshot = await fetchAgyCredits(async () => ({ exitCode: 1, stdout: '', stderr }), 'fake')
    expect(snapshot.status).toBe('unavailable')
    expect(snapshot.remainingCredits).toBeUndefined()
  })

  it('Повреждённый JSON, отсутствующие поля и тайм-аут — это сбой, а не ноль', async () => {
    for (const run of [
      async () => ({ exitCode: 0, stdout: 'not JSON', stderr: '' }),
      async () => success({ status: 'SUCCESS', num_turns: 0, command: { name: 'credits', data: {} } }),
      async () => { throw new Error('query timeout') },
    ]) {
      const snapshot = await fetchAgyCredits(run, 'fake')
      expect(snapshot.status).toBe('error')
      expect(snapshot.remainingCredits).toBeUndefined()
    }
  })
})

describe('Независимые состояние и кэш квоты тарифа и баланса', () => {
  it('Сбой баланса сохраняет прошлое значение и время, чтение не повторяет запрос', async () => {
    let quotaCalls = 0, creditCalls = 0, failing = false
    const api = await service(async ({ argv }) => {
      if (argv.includes('/usage')) { quotaCalls++; return usage() }
      creditCalls++
      return failing ? { exitCode: 1, stdout: '', stderr: 'network down' } : success(envelope(42))
    })
    const first = await api.refresh()
    failing = true
    const second = await api.refresh()
    expect(second.stale).not.toBe(true)
    expect(second.credits).toMatchObject({ status: 'ok', remainingCredits: 42, stale: true, updatedAt: first.credits!.updatedAt })
    expect(second.credits!.staleReason).toContain('network down')
    failing = false
    expect((await api.read()).credits?.stale).toBe(true)
    expect([quotaCalls, creditCalls]).toEqual([2, 2])
    expect((await api.refresh()).credits?.stale).toBeUndefined()
    expect([quotaCalls, creditCalls]).toEqual([3, 3])
  })

  it('Сбой квоты не скрывает валидный нулевой баланс; чтение не повторяет запрос', async () => {
    let quotaCalls = 0, creditCalls = 0
    const api = await service(async ({ argv }) => {
      if (argv.includes('/credits')) { creditCalls++; return success(envelope(0)) }
      quotaCalls++
      return { exitCode: 1, stdout: '', stderr: 'usage unavailable' }
    })
    expect(await api.refresh()).toMatchObject({ status: 'error', credits: { status: 'ok', remainingCredits: 0 } })
    expect(await api.read()).toMatchObject({ status: 'error', credits: { status: 'ok', remainingCredits: 0 } })
    expect([quotaCalls, creditCalls]).toEqual([1, 1])
  })

  it('Когда баланс явно больше не предоставляется, старый снимается, а данные другого аккаунта не выдаются за новое значение', async () => {
    let missing = false
    const api = await service(async ({ argv }) => argv.includes('/usage') ? usage() : missing
      ? { exitCode: 1, stdout: '', stderr: 'no credits info found' } : success(envelope(42)))
    await api.refresh()
    missing = true
    const result = await api.refresh()
    expect(result.credits?.status).toBe('unavailable')
    expect(result.credits?.remainingCredits).toBeUndefined()
  })

  it('Чтение во время следующего обновления возвращает прошлый снимок', async () => {
    let quotaCalls = 0, creditCalls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const api = await service(async ({ argv }) => {
      if (argv.includes('/usage')) { quotaCalls++; return usage() }
      const n = ++creditCalls
      if (n === 2) return { exitCode: 1, stdout: '', stderr: 'network down' }
      if (n === 3) await gate
      return success(envelope(42))
    })
    await api.refresh()
    await api.refresh()
    const pulling = api.refresh()
    expect((await api.read()).credits?.remainingCredits).toBe(42)
    release()
    await pulling
    expect([quotaCalls, creditCalls]).toEqual([3, 3])
  })

  it('Без CLI баланс явно unavailable и не выводится из HTTP-квоты', async () => {
    // Фикстура не передаёт cliQuotaEnabled, переключатель по умолчанию выключен, получается cli-disabled (клиент скрывает).
    const result = await (await service()).refresh()
    expect(result.credits).toMatchObject({ status: 'unavailable', error: { code: 'cli-disabled' } })
    expect(result.credits?.remainingCredits).toBeUndefined()
  })

  it('Переключатель включён, но CLI нет — cli-unavailable, клиент может разобраться', async () => {
    // Объявлен только переключатель без внедрения cli: он включён, но официальный agy не находится — это диагностируемый сбой.
    const ctx = new Context()
    ctx.plugin(AgYQuotaService, { cliQuotaEnabled: () => true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const api = ctx.get(AGY_QUOTA_SERVICE) as AgYQuotaService
    const result = await api.refresh()
    expect(result.credits).toMatchObject({ status: 'unavailable', error: { code: 'cli-unavailable' } })
    expect(result.credits?.error?.message).toContain('Официальный agy CLI не найден')
  })
})
