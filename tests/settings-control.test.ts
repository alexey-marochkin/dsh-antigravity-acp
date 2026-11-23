import { describe, expect, it, vi } from 'vitest'
import { SettingsControl } from '../src/quota/control.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

describe('Управление аккаунтом и каталогом на странице настроек', () => {
  it('После смены источника каталога сбой не показывает каталог старого режима, и незавершённые старые результаты не перекрывают новый режим', async () => {
    let source = 'acp'
    let release!: (value: Array<{ id: string; name: string }>) => void
    const gate = new Promise<Array<{ id: string; name: string }>>(resolve => { release = resolve })
    let pending = false
    const control = new SettingsControl({
      connect: async () => {}, modelSource: () => source,
      models: async () => {
        if (source === 'proxy') throw new Error('proxy unavailable')
        return pending ? gate : [{ id: 'acp', name: 'ACP' }]
      },
    })
    expect((await control.models()).models).toHaveLength(1)
    pending = true
    const old = control.models()
    source = 'proxy'
    expect(await control.models()).toMatchObject({ status: 'error', models: [] })
    release([{ id: 'old', name: 'Old' }])
    expect(await old).toMatchObject({ status: 'error', models: [] })
    await control.dispose()
  })
  it('После смены поколения аккаунта прокси старый каталог очищается, и сбой обновления не откатывает к прежнему аккаунту', async () => {
    let revision = 1
    const control = new SettingsControl({
      connect: async () => {}, modelSource: () => `proxy:${revision}`,
      models: async () => {
        if (revision !== 1) throw new Error('signed out')
        return [{ id: 'account-a', name: 'Account A' }]
      },
    })
    expect((await control.models()).models[0]?.id).toBe('account-a')
    revision = 2
    expect(await control.models(true)).toMatchObject({ status: 'error', models: [] })
    await control.dispose()
  })

  it('Прогрев вызывает общую точку подключения, чтение состояния может нести актуальный снимок и не перезапускается', async () => {
    const gate = deferred()
    const warmup = vi.fn(async () => gate.promise)
    const connect = vi.fn(async () => {})
    const control = new SettingsControl({ warmup, connect, models: async () => [],
      runtime: () => ({ phase: 'ready', phaseElapsedMs: 20, processRunning: true, starts: 1, reuses: 0, recycles: 0 }) })
    expect(control.account().runtime?.starts).toBe(1)
    expect(warmup).not.toHaveBeenCalled()
    expect(control.account('warmup').state).toBe('connecting')
    control.account('warmup')
    await Promise.resolve()
    expect(warmup).toHaveBeenCalledTimes(1)
    expect(connect).not.toHaveBeenCalled()
    gate.resolve()
    await vi.waitFor(() => expect(control.account().message).toContain('сохранено'))
    await control.dispose()
  })
  it('Чтение состояния не выполняет вход; явное подключение идёт single-flight и до завершения не считается успешным', async () => {
    const gate = deferred()
    const connect = vi.fn(async () => gate.promise)
    const control = new SettingsControl({ connect, models: async () => [] })
    expect(control.account().state).toBe('idle')
    expect(connect).not.toHaveBeenCalled()
    expect(control.account('login').state).toBe('connecting')
    control.account('login')
    await Promise.resolve()
    expect(connect).toHaveBeenCalledTimes(1)
    expect(control.account().state).toBe('connecting')
    gate.resolve()
    await vi.waitFor(() => expect(control.account().state).toBe('connected'))
    await control.dispose()
  })

  it('Отмена дожидается фактической очистки; при выгрузке подключение прерывается и последующие операции отклоняются', async () => {
    let stopped = false
    const control = new SettingsControl({
      connect: async (signal) => new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { stopped = true; resolve() }, { once: true })
      }), models: async () => [],
    })
    control.account('login')
    await Promise.resolve()
    expect(control.account('cancel').state).toBe('cancelling')
    expect(stopped).toBe(true)
    await vi.waitFor(() => expect(control.account().state).toBe('cancelled'))
    control.account('login')
    await Promise.resolve()
    await control.dispose()
    expect(() => control.account()).toThrow('Служба настроек выгружена')
    await expect(control.models()).rejects.toThrow('Служба настроек выгружена')
  })

  it('Сбой входа сохраняет читаемую ошибку без возврата учётных данных и допускает повтор', async () => {
    let calls = 0
    const secret = ['test', 'secret', 'value'].join('-')
    const control = new SettingsControl({
      connect: async () => { if (++calls === 1) throw new Error('access_token=' + secret) }, models: async () => [],
    })
    control.account('login')
    await vi.waitFor(() => expect(control.account().state).toBe('error'))
    expect(JSON.stringify(control.account())).not.toContain(secret)
    control.account('login')
    await vi.waitFor(() => expect(control.account().state).toBe('connected'))
    await control.dispose()
  })

  it('Отмена до начала подключения не вызывает официальную функцию запуска', async () => {
    const connect = vi.fn(async () => {})
    const control = new SettingsControl({ connect, models: async () => [] })
    control.account('login')
    control.account('cancel')
    await vi.waitFor(() => expect(control.account().state).toBe('cancelled'))
    expect(connect).not.toHaveBeenCalled()
    await control.dispose()
  })

  it('В режиме прокси вход и прогрев ACP отклоняются на уровне управления', async () => {
    const connect = vi.fn(async () => {})
    const warmup = vi.fn(async () => {})
    const control = new SettingsControl({ connect, warmup, acpEnabled: () => false, models: async () => [] })
    expect(() => control.account('login')).toThrow('подключение ACP и прогрев отключены')
    expect(() => control.account('warmup')).toThrow('подключение ACP и прогрев отключены')
    expect(connect).not.toHaveBeenCalled()
    expect(warmup).not.toHaveBeenCalled()
    await control.dispose()
  })

  it('Явное обновление моделей передаёт force; при сбое сохраняется прошлый каталог', async () => {
    const forced: boolean[] = []
    const control = new SettingsControl({ connect: async () => {}, models: async (force) => {
      forced.push(force)
      if (force) throw new Error('catalog unavailable')
      return [{ id: 'gemini-test', name: 'Test Gemini' }]
    } })
    expect((await control.models()).models).toHaveLength(1)
    const failed = await control.models(true)
    expect(failed).toMatchObject({ status: 'error', models: [{ id: 'gemini-test' }], message: 'catalog unavailable' })
    expect(forced).toEqual([false, true])
    await control.dispose()
  })
})
