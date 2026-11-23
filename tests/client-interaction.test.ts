import { buildClientSource } from '../scripts/client-bundle.mjs'
import { runInNewContext } from 'node:vm'
import React from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Config, LIVE_SETTING_KEYS, liveHostConfig } from '../src/settings.js'

type SettingsDocument = { writable: boolean; namespaces: Array<{ ns: string; revision: number; value: Record<string, unknown> }> }

function document(value: Record<string, unknown> = {}, revision = 1, writable = true): SettingsDocument {
  return { writable, namespaces: [{ ns: 'llm-antigravity-acp', revision, value }] }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const renderers: ReactTestRenderer[] = []
afterEach(async () => {
  await act(async () => { for (const renderer of renderers.splice(0)) renderer.unmount() })
})

/** Настоящие хуки и повторные рендеры React; подменяются только загрузчик/транспорт DSH и таймеры браузера. */
type SharedQuotaReader = ((force: boolean, source?: string) => Promise<unknown>) & {
  observeProxyAccount(snapshot: { phase: string; revision: number }): void
  observeMode(source: string): void
}
function loadCard(quotaRead?: () => Promise<unknown>) {
  let registration: { factory(require: (id: string) => unknown): { apply(ctx: unknown): void } } | undefined
  const components = new Map<string, React.ComponentType<Record<string, unknown>>>()
  const injections = new Map<string, () => Record<string, unknown>>()
  const intervals = new Map<number, { callback: () => void; delay: number }>()
  let timerId = 0
  runInNewContext(buildClientSource(), {
    window: { __ModuleLoader__: { load: (value: typeof registration) => { registration = value } }, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {} },
    document: { documentElement: { clientWidth: 1200 }, addEventListener: () => {}, removeEventListener: () => {} },
    setInterval: (callback: () => void, delay: number) => { intervals.set(++timerId, { callback, delay }); return timerId },
    clearInterval: (id: number) => intervals.delete(id),
    setTimeout, clearTimeout,
  })
  const slots = {
    inject: (_name: string, callback: () => void) => { callback(); return () => {} },
    register: (row: { id: string; inject?: () => Record<string, unknown> }, component: React.ComponentType<Record<string, unknown>>) => {
      components.set(row.id, component)
      if (row.inject) injections.set(row.id, row.inject)
      return () => {}
    },
  }
  const ctx = {
    slots,
    remote: { $mount: () => () => {} },
    get: (name: string) => name === 'remote.agyQuota' ? { read: quotaRead, refresh: quotaRead } : undefined,
    effect: (callback: () => unknown) => callback(),
    inject: (_names: string[], callback: (scope: unknown) => void) => callback(ctx),
  }
  registration!.factory(() => React).apply(ctx)
  return { Card: components.get('antigravity-acp')!, Pill: components.get('antigravity-quota')!, intervals,
    reader: injections.get('antigravity-acp')!().readQuota as SharedQuotaReader }
}

function transport(initial = document()) {
  let current = initial
  let listener: ((namespace: string) => void) | undefined
  const describe = vi.fn(async () => current)
  const mutate = vi.fn(async (_namespace: string, _ops: unknown[], _revision: number) => ({ ok: true, value: undefined }))
  return {
    describe, mutate,
    remote: {
      settings: { describe, mutate },
      llm: { listProviders: async () => [{ id: 'antigravity-acp' }] },
      $on: (_event: string, callback: (namespace: string) => void) => { listener = callback; return () => { listener = undefined } },
    },
    change(next: SettingsDocument) { current = next; listener?.('llm-antigravity-acp') },
    set(next: SettingsDocument) { current = next },
    notify() { listener?.('llm-antigravity-acp') },
  }
}

async function mount(remote: unknown, control?: unknown, proxyControl?: unknown, readQuota?: unknown) {
  const { Card, intervals } = loadCard()
  let renderer!: ReactTestRenderer
  await act(async () => { renderer = create(React.createElement(Card, { remote, control, proxyControl, readQuota })) })
  renderers.push(renderer)
  return { renderer, intervals }
}

async function mountPill(readQuota: unknown) {
  const { Pill } = loadCard()
  const modelSnapshot = { current: { provider: 'antigravity-acp', model: 'gemini-flash' } }
  const store = {
    subscribe: () => () => {},
    getSnapshot: () => modelSnapshot,
  }
  let renderer!: ReactTestRenderer
  await act(async () => { renderer = create(React.createElement(Pill, { store, readQuota })) })
  renderers.push(renderer)
  return renderer
}

function button(renderer: ReactTestRenderer, label: string): ReactTestInstance {
  return renderer.root.findAllByType('button').find((node) => node.children.join('') === label || node.props['aria-label'] === label)!
}
function fieldInput(renderer: ReactTestRenderer, name: string): ReactTestInstance {
  return renderer.root.findByProps({ name })
}
/** Элементы управления одной строки списка по моделям. */
function modelControl(renderer: ReactTestRenderer, kind: 'enabled' | 'effort' | 'target' | 'name', id: string): ReactTestInstance {
  return renderer.root.findByProps({ name: `model-${kind}-${id}` })
}
function renderedText(renderer: ReactTestRenderer): string { return JSON.stringify(renderer.toJSON()) }

describe('quota pill with real React state and effects', () => {
  it('При закрытии страницы настроек общий читатель всё равно очищается при выходе из прокси и смене аккаунта и обновляет пилюлю', async () => {
    let snapshot = { phase: 'signed-in', revision: 1 }
    const quotaRead = vi.fn(async () => snapshot.phase === 'signed-in'
      ? { status: 'ok', groups: [{ name: 'Gemini', buckets: [{ window: '5h', remainingPct: snapshot.revision === 1 ? 81 : 34 }] }] }
      : { status: 'error', groups: [], error: { message: 'Аккаунт прокси не авторизован' } })
    const { Pill, intervals, reader } = loadCard(quotaRead)
    const proxyControl = async () => ({ snapshot })
    const store = { subscribe: () => () => {}, getSnapshot: () => state }
    const state = { current: { provider: 'antigravity-proxy', model: 'antigravity-gemini-3.8-flash' } }
    let renderer!: ReactTestRenderer
    await act(async () => { renderer = create(React.createElement(Pill, { store, readQuota: reader, proxyControl })) })
    renderers.push(renderer)
    expect(renderer.root.findByProps({ role: 'progressbar' }).props['aria-valuenow']).toBe(81)
    snapshot = { phase: 'signed-out', revision: 2 }
    await act(async () => { for (const timer of intervals.values()) if (timer.delay === 3000) timer.callback() })
    expect(renderer.root.findAllByProps({ role: 'progressbar' })).toHaveLength(0)
    snapshot = { phase: 'signed-in', revision: 3 }
    await act(async () => { for (const timer of intervals.values()) if (timer.delay === 3000) timer.callback() })
    expect(renderer.root.findByProps({ role: 'progressbar' }).props['aria-valuenow']).toBe(34)
    expect(quotaRead).toHaveBeenCalledTimes(3)
  })
  it('Когда общий читатель квоты уведомляет сам себя, обновление тоже завершается и ручное обновление снова доступно', async () => {
    const listeners = new Set<(value: unknown, source: unknown) => void>()
    const snapshot = { status: 'ok', groups: [{ name: 'Gemini', buckets: [{ window: '5h', remainingPct: 82 }] }] }
    const readQuota = Object.assign(vi.fn(async (_force: boolean, source: unknown) => {
      for (const listener of listeners) listener(snapshot, source)
      return snapshot
    }), { subscribe: (listener: (value: unknown, source: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener) } })
    const renderer = await mountPill(readQuota)
    await act(async () => { await renderer.root.findByProps({ 'aria-haspopup': 'dialog' }).props.onClick() })
    expect(button(renderer, 'Обновить квоту').props.disabled).toBe(false)
    await act(async () => { await button(renderer, 'Обновить квоту').props.onClick() })
    expect(readQuota).toHaveBeenCalledTimes(2)
    expect(button(renderer, 'Обновить квоту').props.disabled).toBe(false)
    await act(async () => { renderer.root.findByProps({ 'aria-label': 'Закрыть детали квоты' }).props.onClick() })
    expect(renderer.root.findAllByProps({ role: 'dialog' })).toHaveLength(0)
  })
  it('При переключении ACP и прокси старая квота очищается и сразу запрашиваются новые данные; модель прокси сопоставляется с группой квоты', async () => {
    const { Pill } = loadCard()
    const pending = deferred<unknown>()
    let snapshot = { current: { provider: 'antigravity-acp', model: 'gemini-flash' } }
    const listeners = new Set<() => void>()
    const store = { subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }, getSnapshot: () => snapshot }
    const readQuota = vi.fn(async () => ({ status: 'ok', groups: [{ name: 'Gemini', buckets: [{ window: '5h', remainingPct: 82 }] }] }) as unknown)
    readQuota.mockImplementationOnce(async () => ({ status: 'ok', groups: [{ name: 'Gemini', buckets: [{ window: '5h', remainingPct: 82 }] }] }))
    readQuota.mockImplementationOnce(() => pending.promise)
    let renderer!: ReactTestRenderer
    await act(async () => { renderer = create(React.createElement(Pill, { store, readQuota })) })
    renderers.push(renderer)
    expect(renderer.root.findByProps({ role: 'progressbar' }).props['aria-valuenow']).toBe(82)
    await act(async () => {
      snapshot = { current: { provider: 'antigravity-proxy', model: 'antigravity-gemini-3.8-flash' } }
      for (const listener of listeners) listener()
    })
    expect(readQuota).toHaveBeenCalledTimes(2)
    expect(renderer.root.findAllByProps({ role: 'progressbar' })).toHaveLength(0)
    await act(async () => { pending.resolve({ status: 'ok', groups: [{ name: 'Gemini', buckets: [{ window: '5h', remainingPct: 42 }] }] }) })
    expect(renderer.root.findByProps({ role: 'progressbar' }).props['aria-valuenow']).toBe(42)
  })

  it('Официальное сопоставление между семействами использует группу квоты фактически выбранной модели', async () => {
    const renderer = await mountPill(async () => ({
      status: 'ok', requestedModel: 'gemini-flash', routeModel: 'claude-opus-5-5-low',
      groups: [
        { name: 'Gemini', buckets: [{ window: '5h', remainingPct: 81 }] },
        { name: 'Claude and GPT models', buckets: [{ window: '5h', remainingPct: 42 }] },
      ],
    }))
    expect(renderer.root.findByProps({ role: 'progressbar' }).props['aria-valuenow']).toBe(42)
  })

  it('Конверт с ошибкой превращается в читаемую ошибку, исключение не выбрасывается в компонент', async () => {
    const renderer = await mountPill(async () => ({ ok: false, error: { message: 'remote denied' } }))
    expect(renderer.root.findByProps({ 'aria-haspopup': 'dialog' }).props['aria-label']).toContain('Не удалось прочитать квоту')
    await act(async () => { await renderer.root.findByProps({ 'aria-haspopup': 'dialog' }).props.onClick() })
    expect(renderedText(renderer)).toContain('remote denied')
  })

  it('Исключение обновления сохраняет успешный снимок со статусом кэша; последующий успех снимает признак кэша', async () => {
    let fail = false
    const snapshot = { status: 'ok', updatedAt: '2026-10-25T00:00:00Z', groups: [
      { name: 'Gemini Models', buckets: [{ window: '5h', remainingPct: 82 }] },
    ] }
    const readQuota = vi.fn(async () => {
      if (fail) throw new Error('refresh timeout')
      return snapshot
    })
    const renderer = await mountPill(readQuota)
    await act(async () => { await renderer.root.findByProps({ 'aria-haspopup': 'dialog' }).props.onClick() })
    expect(renderedText(renderer)).toContain('82')
    fail = true
    await act(async () => { await button(renderer, 'Обновить квоту').props.onClick() })
    expect(renderedText(renderer)).toContain('Кэшированные данные · Error: refresh timeout')
    expect(renderedText(renderer)).toContain('82')
    fail = false
    await act(async () => { await button(renderer, 'Обновить квоту').props.onClick() })
    expect(renderedText(renderer)).not.toContain('Кэшированные данные')
    expect(renderedText(renderer)).toContain('82')
  })
})

describe('settings card with real React state and effects', () => {
  it('Общий читатель отбрасывает запоздалое оповещение старого аккаунта и не перекрывает успешную квоту нового', async () => {
    const pending = deferred<unknown>()
    const quotaRead = vi.fn(async () => ({ status: 'ok', groups: [{ name: 'CURRENT-B', buckets: [{ remainingPct: 34 }] }] }) as unknown)
    quotaRead.mockImplementationOnce(() => pending.promise)
    const { reader } = loadCard(quotaRead)
    const service = transport(document({ proxyMode: true }))
    let snapshot = { phase: 'signed-in', revision: 1, message: 'A' }
    const proxyControl = async () => ({ snapshot })
    const { renderer, intervals } = await mount(service.remote, undefined, proxyControl, reader)
    let first: Promise<void> | undefined
    await act(async () => { first = button(renderer, 'Запросить квоту').props.onClick() })
    snapshot = { phase: 'signed-in', revision: 3, message: 'B' }
    await act(async () => { for (const timer of intervals.values()) if (timer.delay === 3000) timer.callback() })
    await act(async () => { await button(renderer, 'Запросить квоту').props.onClick() })
    expect(renderedText(renderer)).toContain('CURRENT-B')
    await act(async () => { pending.resolve({ status: 'error', groups: [], error: { message: 'STALE-A-ACCOUNT-CHANGED' } }); await first })
    expect(renderedText(renderer)).toContain('CURRENT-B')
    expect(renderedText(renderer)).not.toContain('STALE-A-ACCOUNT-CHANGED')
  })
  it('Панель сохранения постоянно сверху и даёт единственную точку сохранения; правки и отмена обновляют счётчик несохранённого', async () => {
    const service = transport(document())
    const { renderer } = await mount(service.remote)
    const bar = renderer.root.findByProps({ 'aria-label': 'Действия сохранения настроек' })
    expect(bar.props.style).toMatchObject({ position: 'sticky', top: 0, display: 'none' })
    expect(bar.findAllByType('button').filter(node => node.children.join('') === 'Сохранить')).toHaveLength(1)
    expect(button(renderer, 'Сохранить').props.disabled).toBe(true)
    await act(async () => { fieldInput(renderer, 'proxyUrl').props.onChange({ target: { value: 'http://127.0.0.1:7890' } }) })
    expect(renderedText(renderer)).toContain('1 не сохранено')
    expect(bar.props.style.display).toBe('grid')
    expect(button(renderer, 'Сохранить').props.disabled).toBe(false)
    await act(async () => { button(renderer, 'Отменить').props.onClick() })
    expect(renderedText(renderer)).not.toContain('не сохранено')
    expect(button(renderer, 'Сохранить').props.disabled).toBe(true)
  })

  it('Несохранённые сетевые настройки мешают подключению со старыми, но отмена входа доступна', async () => {
    const service = transport(document({ proxyMode: true }))
    const proxyControl = vi.fn(async () => ({ snapshot: { phase: 'pending-login', connectionStage: 'authorizing', revision: 0, message: 'Ожидание авторизации' } }))
    const { renderer } = await mount(service.remote, undefined, proxyControl)
    await act(async () => { fieldInput(renderer, 'proxyUrl').props.onChange({ target: { value: 'http://127.0.0.1:7890' } }) })
    expect(renderedText(renderer)).toContain('Сначала сохраните сетевые настройки')
    expect(button(renderer, 'Отменить вход').props.disabled).toBe(false)
    await act(async () => { await button(renderer, 'Отменить вход').props.onClick() })
    expect(proxyControl).toHaveBeenCalledWith('account', { action: 'cancel' })
  })

  it('Ожидание авторизации и завершение колбэка хорошо видны, опрос этапов не повторяет загрузку каталога', async () => {
    const service = transport(document({ proxyMode: true }))
    let snapshot = { phase: 'signed-out', connectionStage: '', message: 'Не авторизован', revision: 0 }
    const proxyControl = vi.fn(async (_method: string, request: { action: string }) => {
      if (request.action === 'login') snapshot = { phase: 'pending-login', connectionStage: 'authorizing', message: 'Авторизуйтесь в браузере', revision: 0 }
      return { snapshot, message: snapshot.message, ...(request.action === 'login' ? { authorizationUrl: 'https://accounts.google.com/synthetic' } : {}) }
    })
    const { renderer, intervals } = await mount(service.remote, controlWith(), proxyControl)
    expect(renderedText(renderer)).toContain('agy CLI не нужен')
    await act(async () => { await button(renderer, 'Подключить прокси-аккаунт').props.onClick() })
    const link = renderer.root.findByType('a')
    expect(link.children.join('')).toBe('Открыть страницу авторизации Google')
    expect(link.props.rel).toContain('noopener')
    const calls = proxyControl.mock.calls.length
    snapshot = { phase: 'pending-login', connectionStage: 'finishing', message: 'Авторизация получена, проверяем проект', revision: 0 }
    await act(async () => { for (const timer of intervals.values()) if (timer.delay === 3000) timer.callback() })
    expect(proxyControl.mock.calls.length).toBeGreaterThan(calls)
    expect(renderedText(renderer)).toContain('Завершение входа')
    expect(renderedText(renderer)).toContain('Авторизация получена, проверяем проект')
    expect(renderer.root.findAllByType('a')).toHaveLength(0)
    expect(button(renderer, 'Отменить вход').props.disabled).toBe(false)
  })

  it('Страница настроек сама читает снимок и запрашивает обновление только по нажатию', async () => {
    const service = transport(document({ proxyMode: true }))
    const readQuota = vi.fn(async (_force: boolean, _source?: string, _model?: string) => ({ status: 'ok', groups: [{ name: 'Gemini', buckets: [{ window: '5h', remainingPct: 73 }] }] }) as unknown)
    const { renderer, intervals } = await mount(service.remote, undefined, undefined, readQuota)
    expect(readQuota).toHaveBeenCalledWith(false, 'antigravity-proxy', undefined)
    expect(renderedText(renderer)).toContain('73')
    await act(async () => { for (const timer of intervals.values()) timer.callback() })
    expect(readQuota.mock.calls.every(([force]) => force === false)).toBe(true)
    await act(async () => { await button(renderer, 'Запросить квоту').props.onClick() })
    expect(readQuota).toHaveBeenCalledWith(true, 'antigravity-proxy', undefined)
    expect(renderedText(renderer)).toContain('73')
    readQuota.mockRejectedValueOnce(new Error('Тайм-аут сети при запросе квоты'))
    await act(async () => { await button(renderer, 'Запросить квоту').props.onClick() })
    expect(renderedText(renderer)).toContain('73')
    expect(renderedText(renderer)).toContain('Кэшированные данные · Error: Тайм-аут сети при запросе квоты')
    expect(button(renderer, 'Запросить квоту').props.disabled).toBe(false)
  })

  it('При смене источника квоты на странице настроек старый результат очищается, запоздалые запросы старого режима не принимаются', async () => {
    const service = transport(document({ proxyMode: true }))
    const pending = deferred<unknown>()
    const readQuota = vi.fn((force: boolean) => force ? pending.promise : Promise.resolve({ status: 'error', groups: [], error: { code: 'not-fetched' } }))
    const { renderer } = await mount(service.remote, undefined, undefined, readQuota)
    let request: Promise<void> | undefined
    await act(async () => { request = button(renderer, 'Запросить квоту').props.onClick() })
    await act(async () => { service.change(document({ proxyMode: false }, 2)) })
    await act(async () => { pending.resolve({ status: 'ok', groups: [{ name: 'former-account', buckets: [{ remainingPct: 99 }] }] }); await request })
    expect(renderedText(renderer)).not.toContain('former-account')
    expect(renderedText(renderer)).toContain('Снимка квоты пока нет')
    expect(button(renderer, 'Запросить квоту').props.disabled).toBe(false)
  })
  it('Черновик режима не выдаёт себя за действующий: после сохранения прокси-режима показываются соответствующие элементы подключения', async () => {
    const service = transport(document())
    const control = vi.fn(async (method: string) => method === 'account'
      ? { state: 'idle', message: 'ready' }
      : { status: 'ok', models: [] })
    const { renderer } = await mount(service.remote, control)
    await act(async () => { fieldInput(renderer, 'proxyMode').props.onChange({ target: { checked: true } }) })
    expect(service.mutate).not.toHaveBeenCalled()
    expect(renderedText(renderer)).toContain('После сохранения переключится в режим')
    expect(renderedText(renderer)).not.toContain('Генерация и квота тарифа идут через этот аккаунт')
    expect(button(renderer, 'Подключиться / войти в ACP')).toBeDefined()
    await act(async () => { service.change(document({ proxyMode: true }, 2)) })
    expect(button(renderer, 'Подключиться / войти в ACP')).toBeUndefined()
    expect(button(renderer, 'Прогреть сейчас')).toBeUndefined()
    expect(renderedText(renderer)).toContain('Генерация и квота тарифа идут через этот аккаунт')
  })

  it('Без компонента прокси ACP всё равно отключён, никаких операций подключения ACP не предлагается', async () => {
    const service = transport(document({ proxyMode: true }))
    const control = vi.fn(async (method: string) => method === 'account'
      ? { state: 'idle', message: 'ready', generationMode: { requested: 'proxy', active: 'acp', proxyRouterReady: false } }
      : { status: 'ok', models: [] })
    const { renderer } = await mount(service.remote, control)
    expect(renderedText(renderer)).toContain('Маршрутизатор прокси не готов, ACP остаётся отключённым')
    expect(renderedText(renderer)).toContain('не зарегистрирован')
    expect(renderedText(renderer)).toContain('Генерация и квота тарифа идут через этот аккаунт')
    expect(button(renderer, 'Подключиться / войти в ACP')).toBeUndefined()
    expect(renderer.root.findAllByProps({ name: 'agyCliPath' })).toHaveLength(1)
    expect(renderer.root.findAllByProps({ name: 'binaryPath' })).toHaveLength(0)
  })

  it('После завершения OAuth прокси и выхода каталог обновляется автоматически, в конечном состоянии старые подсказка и ссылка авторизации убираются', async () => {
    const service = transport(document({ proxyMode: true }))
    let snapshot = { phase: 'signed-out', message: 'Подключите аккаунт прокси', revision: 0 }
    const proxyControl = vi.fn(async (_method: string, request: { action: string }) => {
      if (request.action === 'login') {
        snapshot = { phase: 'pending-login', message: 'Ожидание авторизации в браузере', revision: 1 }
        return { snapshot, message: snapshot.message, authorizationUrl: 'https://accounts.google.com/synthetic' }
      }
      if (request.action === 'logout') snapshot = { phase: 'signed-out', message: 'Выход выполнен', revision: 3 }
      return { snapshot, message: snapshot.message }
    })
    const control = vi.fn(async (method: string) => method === 'account'
      ? { state: 'idle', message: 'ready' }
      : snapshot.phase === 'signed-in'
        ? { status: 'ok', models: [{ id: 'antigravity-gemini-3.8-flash', name: 'Gemini Flash' }] }
        : { status: 'error', models: [], message: 'Аккаунт прокси не подключён' })
    const { renderer, intervals } = await mount(service.remote, control, proxyControl)
    await act(async () => { await button(renderer, 'Подключить прокси-аккаунт').props.onClick() })
    expect(renderer.root.findAllByType('a')).toHaveLength(1)
    const pulls = control.mock.calls.filter(([method]) => method === 'models').length
    snapshot = { phase: 'signed-in', message: 'Аккаунт прокси готов', revision: 2 }
    await act(async () => { for (const timer of intervals.values()) if (timer.delay === 3000) timer.callback() })
    expect(control.mock.calls.filter(([method]) => method === 'models').length).toBeGreaterThan(pulls)
    expect(renderedText(renderer)).toContain('Gemini Flash')
    expect(renderedText(renderer)).not.toContain('Ожидание авторизации в браузере')
    expect(renderer.root.findAllByType('a')).toHaveLength(0)
    await act(async () => { await button(renderer, 'Выйти').props.onClick() })
    expect(renderedText(renderer)).not.toContain('Gemini Flash')
    expect(renderedText(renderer)).toContain('Аккаунт прокси не подключён')
  })

  it('Сбой авторизации прокси показывает конкретную причину из опроса и очищает старую ссылку авторизации', async () => {
    const service = transport(document({ proxyMode: true }))
    let snapshot = { phase: 'signed-out', message: 'Не подключено', revision: 0 }
    const proxyControl = vi.fn(async (_method: string, request: { action: string }) => {
      if (request.action === 'login') snapshot = { phase: 'pending-login', message: 'Ожидание авторизации в браузере', revision: 1 }
      return { snapshot, message: snapshot.message, ...(snapshot.phase === 'pending-login' ? { authorizationUrl: 'https://accounts.google.com/synthetic' } : {}) }
    })
    const { renderer, intervals } = await mount(service.remote, undefined, proxyControl)
    await act(async () => { await button(renderer, 'Подключить прокси-аккаунт').props.onClick() })
    snapshot = { phase: 'login-failed', message: 'Не удалось инициализировать проект вышестоящей стороны, подключитесь заново', revision: 2 }
    await act(async () => { for (const timer of intervals.values()) if (timer.delay === 3000) timer.callback() })
    expect(renderedText(renderer)).toContain('Не удалось инициализировать проект вышестоящей стороны, подключитесь заново')
    expect(renderedText(renderer)).not.toContain('Ожидание авторизации в браузере')
    expect(renderer.root.findAllByType('a')).toHaveLength(0)
  })

  it('Пока запрос подключения не вернулся, его можно отменить; запоздалый результат авторизации не возвращает экран входа', async () => {
    const service = transport(document({ proxyMode: true }))
    const pending = deferred<unknown>()
    const proxyControl = vi.fn(async (_method: string, request: { action: string }) => request.action === 'login'
      ? pending.promise
      : { snapshot: { phase: 'signed-out', message: 'Вход в режим прокси отменён', revision: 1 }, message: 'Вход в режим прокси отменён' })
    const { renderer } = await mount(service.remote, undefined, proxyControl)
    let login: Promise<void> | undefined
    await act(async () => { login = button(renderer, 'Подключить прокси-аккаунт').props.onClick() })
    expect(button(renderer, 'Отменить вход').props.disabled).toBe(false)
    await act(async () => { await button(renderer, 'Отменить вход').props.onClick() })
    expect(proxyControl).toHaveBeenCalledWith('account', { action: 'cancel' })
    await act(async () => {
      pending.resolve({ snapshot: { phase: 'pending-login', message: 'Ожидание авторизации', revision: 0 }, authorizationUrl: 'https://accounts.google.com/stale' })
      await login
    })
    expect(renderer.root.findAllByType('a')).toHaveLength(0)
    expect(button(renderer, 'Подключить прокси-аккаунт').props.disabled).toBe(false)
    expect(renderedText(renderer)).not.toContain('Ожидание авторизации')
  })

  /** Заглушка каталога: две модели для отрисовки настроек по каждой модели. */
  const catalog = () => ({ status: 'ok' as const, models: [
    { id: 'gemini-3-pro', name: 'Gemini 3 Pro', inputModalities: ['text', 'image'] },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet' },
  ] })
  const controlWith = (models: unknown = catalog(), account: Record<string, unknown> = { state: 'idle', message: 'ready' }) =>
    vi.fn(async (method: string) => method === 'account' ? account : models)

  it('Карточка настроек отправляет только живые поля, обычная конфигурация показывается как инструкция по перезагрузке', async () => {
    const liveKeys: readonly string[] = [...LIVE_SETTING_KEYS]
    const fields = liveKeys.filter(key => key !== 'modelOverrides' && key !== 'proxyBypass')
    // Обычная (не volatile) конфигурация: хост её не проецирует и не принимает запись, поэтому она не должна попадать в редактируемые элементы.
    const plainFields = Object.keys(Config.dict ?? {}).filter(key => !liveKeys.includes(key))
    expect(plainFields).toEqual(expect.arrayContaining(['binaryPath', 'autoDownload', 'acpVersion', 'extraArgs', 'maxConcurrentSessions', 'queueTimeoutMs', 'requestTimeoutMs', 'handshakeTimeoutMs', 'authTimeoutMs', 'promptTimeoutMs', 'bridgeParkSettleMs']))
    expect(fields).not.toContain('proxyBypass')
    const values = liveHostConfig(Config({ autoWarmup: false }))
    const projected: Record<string, unknown> = Object.fromEntries(fields.map(key => [key, Reflect.get(values, key)]))
    const service = transport(document(projected))
    service.mutate.mockImplementation(async (_ns, ops, revision) => {
      expect(revision).toBe(1)
      for (const value of ops) {
        const op = value as { path: string[]; value: unknown }
        expect([...fields, 'modelOverrides']).toContain(op.path[0])
        projected[op.path[0]!] = op.value
      }
      service.change(document(projected, 2))
      return { ok: true, value: undefined }
    })
    const { renderer } = await mount(service.remote, controlWith())
    // modelOverrides отрисовывается строками по моделям, а не обычным полем ввода.
    const renderable = fields
    const inputs = [...renderer.root.findAllByType('input'), ...renderer.root.findAllByType('textarea')]
      .filter(input => fields.includes(input.props.name))
    expect(inputs).toHaveLength(renderable.length)
    expect(inputs.every(input => input.props.disabled === false)).toBe(true)
    // Ни одна обычная настройка не должна становиться полем ввода (иначе хост обязательно отклонит сохранение).
    for (const key of plainFields) expect(renderer.root.findAllByProps({ name: key })).toHaveLength(0)
    expect(renderedText(renderer)).toContain('Обычные настройки (параллельность / бинарник / тайм-ауты)')
    expect(renderedText(renderer)).toContain('maxConcurrentSessions')
    await act(async () => {
      for (const input of inputs) input.props.onChange({ target: input.props.type === 'checkbox'
        ? { checked: !input.props.checked }
        : { value: input.props.type === 'number' ? String(input.props.min ?? 0) : 'test-value' } })
      modelControl(renderer, 'enabled', 'gemini-3-pro').props.onChange({ target: { checked: false } })
      modelControl(renderer, 'effort', 'claude-sonnet-5-5').props.onChange({ target: { value: 'high' } })
    })
    expect(button(renderer, 'Сохранить').props.disabled).toBe(false)
    await act(async () => { await button(renderer, 'Сохранить').props.onClick() })
    expect(service.mutate).toHaveBeenCalledTimes(1)
    const ops = service.mutate.mock.calls[0]![1] as Array<{ path: string[]; value: unknown }>
    expect(ops.map(op => op.path[0]).sort()).toEqual([...renderable, 'modelOverrides'].sort())
    expect(ops.find(op => op.path[0] === 'modelOverrides')!.value).toEqual({
      'claude-sonnet-5-5': { effort: 'high' },
      'gemini-3-pro': { enabled: false },
    })
    expect(button(renderer, 'Сохранить').props.disabled, renderedText(renderer)).toBe(true)
    expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('test-value')
    expect(fieldInput(renderer, 'cliQuotaEnabled').props.type).toBe('checkbox')
    expect(renderedText(renderer)).toContain('Сохранено, режим переключён')
  })

  it('Настройки по каждой модели отправляют только значимые поля, очищенные записи удаляются из конфигурации', async () => {
    const service = transport(document({
      modelOverrides: { 'gemini-3-pro': { enabled: false, effort: 'low', name: 'Старое имя', target: 'gemini-3-pro-high' } },
    }))
    const { renderer } = await mount(service.remote, controlWith())
    expect(modelControl(renderer, 'enabled', 'gemini-3-pro').props.checked).toBe(false)
    expect(modelControl(renderer, 'effort', 'gemini-3-pro').props.value).toBe('low')
    expect(modelControl(renderer, 'name', 'gemini-3-pro').props.value).toBe('Старое имя')
    await act(async () => {
      modelControl(renderer, 'enabled', 'gemini-3-pro').props.onChange({ target: { checked: true } })
      modelControl(renderer, 'effort', 'gemini-3-pro').props.onChange({ target: { value: '' } })
      modelControl(renderer, 'name', 'gemini-3-pro').props.onChange({ target: { value: '  ' } })
      modelControl(renderer, 'target', 'gemini-3-pro').props.onChange({ target: { value: '' } })
    })
    await act(async () => { await button(renderer, 'Сохранить').props.onClick() })
    expect(service.mutate).toHaveBeenCalledWith('llm-antigravity-acp', [{ op: 'set', path: ['modelOverrides'], value: {} }], 1)
  })

  it('Страница настроек показывает наблюдённый контекст и предел вывода и не считает ёмкость полем черновика', async () => {
    const service = transport(document())
    const models = catalog()
    const control = controlWith({ ...models, models: models.models.map((row, i) => i === 0
      ? { ...row, contextWindow: 1048576, maxOutputTokens: 262144 } : row) })
    const { renderer } = await mount(service.remote, control)
    const text = renderedText(renderer)
    expect(text).toContain(`Контекстное окно ${(1048576).toLocaleString()} токенов (ёмкость upstream)`)
    expect(text).toContain(`Лимит вывода ${(262144).toLocaleString()} токенов`)
    expect(text).toContain('Контекстное окно: ещё не наблюдалось')
    expect(service.mutate).not.toHaveBeenCalled()
  })

  it('Когда все модели скрыты, показывается подсказка, что provider исчезнет из селектора; после повторного включения подсказка пропадает', async () => {
    const service = transport(document({ modelOverrides: { 'gemini-3-pro': { enabled: false }, 'claude-sonnet-5-5': { enabled: false } } }))
    const { renderer } = await mount(service.remote, controlWith())
    expect(renderedText(renderer)).toContain('После скрытия всех')
    await act(async () => { modelControl(renderer, 'enabled', 'gemini-3-pro').props.onChange({ target: { checked: true } }) })
    expect(renderedText(renderer)).not.toContain('После скрытия всех')
    expect(renderedText(renderer)).toContain('Скрыто 1')
  })

  it('Сохранённый ID модели, отсутствующий в текущем каталоге, остаётся редактируемым и помечается как отсутствующий в каталоге', async () => {
    const service = transport(document({ modelOverrides: { 'retired-model': { target: 'retired-model-high' } } }))
    const { renderer } = await mount(service.remote, controlWith())
    expect(modelControl(renderer, 'target', 'retired-model').props.value).toBe('retired-model-high')
    expect(renderedText(renderer)).toContain('Нет в текущем каталоге')
    expect(renderedText(renderer)).toContain('Все 3')
  })

  it('Модели ищутся и фильтруются по включению, свёрнутое расширенное сопоставление остаётся редактируемым', async () => {
    const service = transport(document({ modelOverrides: { 'gemini-3-pro': { enabled: false } } }))
    const { renderer } = await mount(service.remote, controlWith())
    const search = renderer.root.findByProps({ 'aria-label': 'Поиск моделей' })
    await act(async () => { search.props.onChange({ target: { value: 'claude' } }) })
    expect(renderer.root.findAllByProps({ name: 'model-enabled-gemini-3-pro' })).toHaveLength(0)
    expect(modelControl(renderer, 'enabled', 'claude-sonnet-5-5')).toBeDefined()
    await act(async () => { search.props.onChange({ target: { value: '' } }) })
    const filter = renderer.root.findByProps({ 'aria-label': 'Фильтр моделей' })
    await act(async () => { filter.props.onChange({ target: { value: 'hidden' } }) })
    expect(modelControl(renderer, 'enabled', 'gemini-3-pro').props.checked).toBe(false)
    expect(renderer.root.findAllByProps({ name: 'model-enabled-claude-sonnet-5-5' })).toHaveLength(0)
    await act(async () => { button(renderer, 'Включить все').props.onClick() })
    await act(async () => { filter.props.onChange({ target: { value: 'all' } }) })
    expect(modelControl(renderer, 'enabled', 'gemini-3-pro').props.checked).toBe(true)
  })

  it('Без namespace настроек объясняется причина блокировки; после восстановления хоста элементы снова включаются', async () => {
    const service = transport({ writable: true, namespaces: [] })
    const { renderer } = await mount(service.remote)
    expect(fieldInput(renderer, 'proxyUrl').props.disabled).toBe(true)
    expect(renderedText(renderer)).toContain('Хост пока не предоставил редактируемые настройки Antigravity ACP')
    await act(async () => { service.change(document({ proxyUrl: 'http://restored:7890' })) })
    expect(fieldInput(renderer, 'proxyUrl').props.disabled).toBe(false)
    expect(renderedText(renderer)).not.toContain('Хост пока не предоставил редактируемые настройки Antigravity ACP')
  })

  it('respects read-only settings instead of offering a save that will fail', async () => {
    const service = transport(document({ proxyUrl: 'http://old:7890' }, 1, false))
    const { renderer } = await mount(service.remote, controlWith())
    expect(fieldInput(renderer, 'proxyUrl').props.disabled).toBe(true)
    expect(modelControl(renderer, 'enabled', 'gemini-3-pro').props.disabled).toBe(true)
    expect(button(renderer, 'Сохранить').props.disabled).toBe(true)
    expect(renderedText(renderer)).toContain('Настройки только для чтения')
    await act(async () => { await button(renderer, 'Сохранить').props.onClick() })
    expect(service.mutate).not.toHaveBeenCalled()
  })

  it('preserves edited fields and merges untouched fields after an external update', async () => {
    const service = transport(document({ proxyUrl: 'http://old:7890', modelOverrides: { 'gemini-3-pro': { effort: 'low' } } }))
    const { renderer } = await mount(service.remote, controlWith())
    await act(async () => { modelControl(renderer, 'target', 'gemini-3-pro').props.onChange({ target: { value: 'custom-target' } }) })
    // Извне одновременно изменены прокси и уровень той же модели: сопоставление в черновике должно сохраниться, а конфликт — быть показан.
    await act(async () => { service.change(document({ proxyUrl: 'http://new:7890', modelOverrides: { 'gemini-3-pro': { effort: 'high' } } }, 2)) })
    expect(modelControl(renderer, 'target', 'gemini-3-pro').props.value).toBe('custom-target')
    expect(modelControl(renderer, 'effort', 'gemini-3-pro').props.value).toBe('low')
    expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('http://new:7890')
    expect(renderedText(renderer)).toContain('ваш ввод сохранён')
    expect(renderedText(renderer)).toContain('Настройки списка моделей')
    expect(renderedText(renderer)).toContain('1 не сохранено')
    expect(button(renderer, 'Сохранить').props.disabled).toBe(false)
  })

  it('ignores an old settings request that resolves after the latest revision', async () => {
    const service = transport()
    const first = deferred<SettingsDocument>()
    service.describe.mockImplementationOnce(() => first.promise)
    const { renderer } = await mount(service.remote, controlWith())
    await act(async () => { service.change(document({ proxyUrl: 'http://latest:7890' }, 3)) })
    await act(async () => { first.resolve(document({ proxyUrl: 'http://stale:7890' }, 1)) })
    expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('http://latest:7890')
    expect(button(renderer, 'Сохранить').props.disabled).toBe(true)
  })

  it('can discard a conflicted draft and restore the latest server settings', async () => {
    const service = transport(document({ modelOverrides: { 'gemini-3-pro': { effort: 'low' } } }))
    const { renderer } = await mount(service.remote, controlWith())
    await act(async () => { modelControl(renderer, 'effort', 'gemini-3-pro').props.onChange({ target: { value: 'high' } }) })
    await act(async () => { service.change(document({ modelOverrides: { 'gemini-3-pro': { effort: 'medium' } } }, 2)) })
    await act(async () => { button(renderer, 'Отменить').props.onClick() })
    expect(modelControl(renderer, 'effort', 'gemini-3-pro').props.value).toBe('medium')
    expect(button(renderer, 'Сохранить').props.disabled).toBe(true)
    expect(renderedText(renderer)).not.toContain('В другом месте обновлены следующие настройки')
    expect(service.mutate).not.toHaveBeenCalled()
  })

  it('serializes save clicks and submits only edited fields, including a cleared value', async () => {
    const service = transport(document({ proxyUrl: 'http://proxy:7890' }))
    const saved = deferred<{ ok: boolean; value: undefined }>()
    service.mutate.mockImplementationOnce(() => saved.promise)
    const { renderer } = await mount(service.remote, controlWith())
    await act(async () => { fieldInput(renderer, 'proxyUrl').props.onChange({ target: { value: '' } }) })
    const save = button(renderer, 'Сохранить').props.onClick as () => Promise<void>
    await act(async () => { void save(); void save() })
    expect(service.mutate).toHaveBeenCalledTimes(1)
    expect(service.mutate).toHaveBeenCalledWith('llm-antigravity-acp', [{ op: 'set', path: ['proxyUrl'], value: '' }], 1)
    expect(button(renderer, 'Сохранение…').props.disabled).toBe(true)
    expect(fieldInput(renderer, 'proxyUrl').props.disabled).toBe(true)
    await act(async () => {
      service.change(document({ proxyUrl: '' }, 2))
      saved.resolve({ ok: true, value: undefined })
    })
    expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('')
    expect(button(renderer, 'Сохранить').props.disabled).toBe(true)
    expect(renderedText(renderer)).not.toContain('несохранённых изменений')
  })

  it('preserves the draft and refreshes the revision after a rejected mutation', async () => {
    const service = transport(document({ proxyUrl: 'http://old:7890' }))
    service.mutate.mockRejectedValueOnce(new Error('revision conflict'))
    const { renderer } = await mount(service.remote, controlWith())
    await act(async () => { fieldInput(renderer, 'proxyUrl').props.onChange({ target: { value: 'http://mine:7890' } }) })
    service.set(document({ proxyUrl: 'http://other:7890' }, 2))
    await act(async () => { await button(renderer, 'Сохранить').props.onClick() })
    expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('http://mine:7890')
    expect(renderedText(renderer)).toContain('revision conflict')
    expect(renderedText(renderer)).toContain('ваш ввод сохранён')
    expect(button(renderer, 'Сохранить').props.disabled).toBe(false)
    service.set(document({ proxyUrl: 'http://mine:7890' }, 3))
    await act(async () => { await button(renderer, 'Сохранить').props.onClick() })
    expect(service.mutate.mock.calls[1]?.[2]).toBe(2)
  })

  it('При изменении каталога список по моделям обновляется, ручное перечисление тоже видит новые записи', async () => {
    const service = transport()
    let revision = 1
    const control = vi.fn(async (method: string, request?: { force?: boolean }) => {
      if (method === 'account') return { state: 'idle', message: 'ready', runtime: { phase: 'ready', modelCatalogRevision: revision } }
      if (request?.force) return { status: 'ok', models: [{ id: 'fresh-model', name: 'Fresh' }] }
      return revision === 1 ? { status: 'ok', models: [] } : catalog()
    })
    const { renderer, intervals } = await mount(service.remote, control)
    expect(renderedText(renderer)).toContain('Моделей пока нет')
    revision = 2
    await act(async () => { for (const timer of intervals.values()) if (timer.delay === 2000) timer.callback() })
    expect(modelControl(renderer, 'target', 'gemini-3-pro').props.value).toBe('')
    expect(renderedText(renderer)).toContain('Текст · Изображение')
    await act(async () => { await button(renderer, 'Обновить каталог моделей').props.onClick() })
    expect(modelControl(renderer, 'enabled', 'fresh-model')).toBeDefined()
  })

  it('Фоновое уведомление каталога не перекрывает состояние ожидания и причину сбоя ручной загрузки; повторное нажатие возможно', async () => {
    const service = transport()
    const pending = deferred<unknown>()
    let revision = 1
    let fail = true
    const control = vi.fn(async (method: string, request?: { force?: boolean }) => {
      if (method === 'account') return { state: 'idle', runtime: { modelCatalogRevision: revision } }
      if (request?.force) return fail ? pending.promise : { status: 'ok', models: [{ id: 'new-model', name: 'New Model' }] }
      return { status: 'ok', models: [{ id: 'old-model', name: 'Old Model' }] }
    })
    const { renderer, intervals } = await mount(service.remote, control)
    await act(async () => { void button(renderer, 'Обновить каталог моделей').props.onClick() })
    expect(renderedText(renderer)).toContain('Загрузка каталога моделей')
    const calls = control.mock.calls.filter(([method]) => method === 'models').length
    revision++
    await act(async () => { for (const timer of intervals.values()) if (timer.delay === 2000) timer.callback() })
    expect(control.mock.calls.filter(([method]) => method === 'models')).toHaveLength(calls)
    expect(button(renderer, 'Обновление…').props.disabled).toBe(true)
    await act(async () => { pending.resolve({ status: 'error', models: [{ id: 'old-model', name: 'Old Model' }], message: 'Не удалось получить каталог, повторите попытку' }) })
    expect(renderedText(renderer)).toContain('Не удалось получить каталог, повторите попытку')
    expect(button(renderer, 'Обновить каталог моделей').props.disabled).toBe(false)
    fail = false
    await act(async () => { await button(renderer, 'Обновить каталог моделей').props.onClick() })
    expect(modelControl(renderer, 'enabled', 'new-model')).toBeDefined()
  })

  it('shows session switches and submits timers as numbers, preserving zero', async () => {
    const service = transport()
    const { renderer } = await mount(service.remote)
    expect(renderer.root.findByProps({ name: 'reuseSessions' }).props.checked).toBe(true)
    expect(renderer.root.findByProps({ name: 'resumeSessions' }).props.checked).toBe(false)
    expect(renderer.root.findByProps({ name: 'keepProcessAfterCancel' }).props.checked).toBe(false)
    expect(renderer.root.findByProps({ name: 'cancelGraceMs' }).props.value).toBe(30000)
    expect(renderer.root.findByProps({ name: 'idleRecycleMs' }).props.value).toBe(300000)
    await act(async () => {
      renderer.root.findByProps({ name: 'keepProcessAfterCancel' }).props.onChange({ target: { checked: true } })
      renderer.root.findByProps({ name: 'cancelGraceMs' }).props.onChange({ target: { value: '12000' } })
      renderer.root.findByProps({ name: 'idleRecycleMs' }).props.onChange({ target: { value: '0' } })
    })
    await act(async () => { await button(renderer, 'Сохранить').props.onClick() })
    expect(service.mutate).toHaveBeenCalledWith('llm-antigravity-acp', [
      { op: 'set', path: ['keepProcessAfterCancel'], value: true },
      { op: 'set', path: ['cancelGraceMs'], value: 12000 },
      { op: 'set', path: ['idleRecycleMs'], value: 0 },
    ], 1)
  })

  for (const invalid of ['', '-1', '0.5', '60001', 'NaN']) {
    it(`rejects invalid cancel grace ${JSON.stringify(invalid)} without losing the draft`, async () => {
      const service = transport()
      const { renderer } = await mount(service.remote)
      await act(async () => { renderer.root.findByProps({ name: 'cancelGraceMs' }).props.onChange({ target: { value: invalid } }) })
      await act(async () => { await button(renderer, 'Сохранить').props.onClick() })
      expect(service.mutate).not.toHaveBeenCalled()
      expect(renderedText(renderer)).toContain('целое число от 0 до 60000')
      expect(button(renderer, 'Сохранить').props.disabled).toBe(false)
    })
  }

  it('displays pool pressure and clears subscriptions and polling on unmount', async () => {
    const service = transport()
    const control = vi.fn(async (method: string) => method === 'account'
      ? { state: 'connected', message: 'ready', runtime: { phase: 'prompt', queue: { active: 2, parked: 1, waiting: 3, workers: 2, capacity: 2 } } }
      : { status: 'ok', models: [] })
    const { renderer, intervals } = await mount(service.remote, control)
    expect(renderedText(renderer)).toContain('Выполняется 2 · ждут инструментов 1 · в очереди 3')
    expect(button(renderer, 'Подключиться / войти в ACP').props.disabled).toBe(true)
    expect(button(renderer, 'Прогреть сейчас').props.disabled).toBe(true)
    const before = service.describe.mock.calls.length
    await act(async () => { renderer.unmount() })
    expect(intervals.size).toBe(0)
    service.notify()
    expect(service.describe.mock.calls.length).toBe(before)
  })
})
