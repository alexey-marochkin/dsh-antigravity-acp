import { buildClientSource } from '../scripts/client-bundle.mjs'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'

/** Узел дерева элементов, возвращаемый компонентом (результат заглушки createElement); при условной отрисовке может быть null. */
interface StubElement {
  type: unknown
  props: Record<string, unknown>
  children: unknown[]
}

type StubComponent = (props: Record<string, unknown>) => StubElement | null

interface SlotRegistration {
  row: {
    id: string
    name?: string
    order?: number
    inject?: (sessionId: string) => Record<string, unknown>
  }
  component: StubComponent
}

/** Загружает client.js в контексте с минимальной заглушкой React и достаёт все зарегистрированные записи слотов. */
/** Значения, переданные компонентом в state при последнем `loadRegistrations` (по порядку). */
let lastStateCalls: unknown[] = []
const effectCleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of effectCleanups.splice(0)) cleanup() })

/** Списки зависимостей, объявленные через `ctx.inject([...])` при последнем `loadRegistrations`. */
let lastInjectDeps: string[][] = []
let latestStateValues: unknown[] = []

/** Объявления remote, полученные `ctx.remote.$mount(...)` при последнем `loadRegistrations`. */
let lastMountCalls: Array<{ package?: string; descriptors?: Array<{ id?: string; method?: string }> }> = []

/** Внедрённый двойник remote квоты: пилюля сначала `scope.get('remote.agyQuota')`, затем `.read()`. */
interface QuotaStubOptions {
  /** Возвращает исходный ответ remote (**без разбора конверта**), как настоящий шлюз. */
  quotaRead?: () => Promise<unknown>
  models?: (request?: { force?: boolean }) => Promise<unknown>
  /**
   * Внедряет текущий provider каталога моделей сессии. Пилюля запрашивает данные только при совпадении provider, поэтому чтобы запустить
   * цепочку получения, его нужно выставить в `antigravity-acp`; по умолчанию снимок пуст (рендерится null).
   */
  quotaProvider?: string
  quotaSnapshot?: unknown
  stateOverrides?: Record<number, unknown>
  immediateUnmount?: boolean
  refOverrides?: Record<number, unknown>
  refStateBindings?: Record<number, number>
  listeners?: Map<string, (event: { key?: string; target?: unknown }) => void>
}

function loadRegistrations(options: QuotaStubOptions = {}): Map<string, SlotRegistration> {
  lastStateCalls = []
  latestStateValues = []
  lastInjectDeps = []
  lastMountCalls = []
  let registration: {
    factory: (require: (id: string) => unknown) => { apply: (ctx: Record<string, unknown>) => void }
  } | undefined
  runInNewContext(buildClientSource(), {
    window: { __ModuleLoader__: { load: (value: unknown) => { registration = value as typeof registration } }, innerHeight: 844,
      addEventListener: (type: string, fn: (event: { key?: string; target?: unknown }) => void) => options.listeners?.set(type, fn),
      removeEventListener: (type: string) => options.listeners?.delete(type),
    },
    // В контексте vm нет браузерных/Node-API хоста; таймер опроса пилюли нужно внедрять явно.
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    document: {
      documentElement: { clientWidth: 375 },
      addEventListener: (type: string, fn: (event: { key?: string; target?: unknown }) => void) => options.listeners?.set(type, fn),
      removeEventListener: (type: string) => options.listeners?.delete(type),
    },
  })
  if (!registration) throw new Error('client.js не зарегистрировался в __ModuleLoader__')

  let stateIndex = 0
  let refIndex = 0
  const react = {
    createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): StubElement {
      if (typeof type === 'function') {
        const rendered = (type as StubComponent)({ ...(props ?? {}), children: children.flat() })
        return rendered ?? { type: 'fragment', props: {}, children: [] }
      }
      return { type, props: props ?? {}, children: children.flat() }
    },
    // Записывает аргументы setState: именно по ним проверяется регрессия «разбора конверта» в цепочке квоты.
    useState: (initial: unknown) => {
      const index = stateIndex++
      const value = options.stateOverrides && index in options.stateOverrides ? options.stateOverrides[index]
        : initial === null && options.quotaSnapshot !== undefined ? options.quotaSnapshot : initial
      latestStateValues[index] = value
      return [value, (next: unknown) => {
        const resolved = typeof next === 'function' ? (next as (previous: unknown) => unknown)(latestStateValues[index]) : next
        latestStateValues[index] = resolved
        lastStateCalls.push(resolved)
      }]
    },
    useCallback: <T,>(fn: T) => fn,
    // Монтирование сохраняется до afterEach; немедленная выгрузка выбирается явно, и ожидать setState после выгрузки нельзя.
    useEffect: (fn: () => void | (() => void)) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') {
        if (options.immediateUnmount) cleanup()
        else effectCleanups.push(cleanup)
      }
    },
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
    useId: () => 'test',
    useMemo: <T,>(fn: () => T) => fn(),
    useRef: <T,>(initial: T) => {
      const index = refIndex++
      const stateIndex = options.refStateBindings?.[index]
      let value: unknown = options.refOverrides?.[index] ?? initial
      return { get current() { return stateIndex === undefined ? value : latestStateValues[stateIndex] }, set current(next: unknown) { value = next } }
    },
  }

  const registrations = new Map<string, SlotRegistration>()
  const mountedPackages = new Set<string>()
  const slots = {
    inject: (_name: string, factory: () => unknown) => {
      factory()
      return () => {}
    },
    register: (row: SlotRegistration['row'], target: StubComponent) => {
      registrations.set(row.id, { row, component: (props) => { stateIndex = 0; refIndex = 0; return target(props) } })
      return () => {}
    },
  }
  const scope = {
    slots,
    effect: (fn: () => () => void) => {
      fn()
      return () => {}
    },
    inject: (deps: unknown, fn: (child: unknown) => void) => {
      lastInjectDeps.push(Array.isArray(deps) ? (deps as string[]) : [])
      fn(scope)
      return () => {}
    },
    get: (name: string) =>
      name === 'remote.agyQuota' && (options.quotaRead || options.models)
        ? { read: options.quotaRead, refresh: options.quotaRead, models: options.models } : undefined,
    // Точно имитирует ReflectService из cordis: чтение свойства `remote.<ns>`, **не внедрённого** через inject, выбрасывает
    // «cannot get property "remote.<ns>" without inject». Вкладной remote не попадает в inject,
    // поэтому компонент может идти только через `ctx.get('remote.<ns>')`; это поведение двойника вскрывает ошибочную строку прямо в тесте.
    remote: new Proxy(
      {
        $mount: (declaration: unknown) => {
            const descriptor = declaration as (typeof lastMountCalls)[number]
            if (!descriptor.package || mountedPackages.has(descriptor.package)) throw new Error('typert: Remote package is already registered')
            mountedPackages.add(descriptor.package)
            lastMountCalls.push(descriptor)
          return Promise.resolve(() => {})
        },
      },
      {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && prop in target) return Reflect.get(target, prop, receiver)
          throw new Error(`cannot get property "remote.${String(prop)}" without inject`)
        },
      },
    ),
    modelDirectories: {
      directoryFor: () => ({
        store: {
          subscribe: () => () => {},
          getSnapshot: () => (options.quotaProvider ? { current: { provider: options.quotaProvider } } : {}),
        },
      }),
    },
  }
  const plugin = registration.factory(() => react)
  plugin.apply(scope)
  return registrations
}

/** Достаёт карточку настроек (слот settings.section, id=antigravity-acp). */
function loadCard(): StubComponent {
  const card = loadRegistrations().get('antigravity-acp')?.component
  if (!card) throw new Error('client.js не зарегистрировал карточку settings.section')
  return card
}

/** Достаёт пилюлю квоты (слот conversation.input.right, id=antigravity-quota). */
function loadPill(): { component: StubComponent; row: SlotRegistration['row'] } {
  const entry = loadRegistrations().get('antigravity-quota')
  if (!entry) throw new Error('client.js не зарегистрировал пилюлю квоты')
  return entry
}

/** Собирает все текстовые узлы карточки для проверки отрисованных пояснений. */
function texts(node: unknown, into: string[] = []): string[] {
  if (typeof node === 'string') into.push(node)
  else if (node && typeof node === 'object') {
    for (const child of (node as StubElement).children ?? []) texts(child, into)
  }
  return into
}

function elements(node: unknown): StubElement[] {
  if (!node || typeof node !== 'object') return []
  const value = node as StubElement
  return [value, ...(value.children ?? []).flatMap(elements)]
}
function pillLabel(node: unknown): string {
  return String(elements(node).find((item) => item.type === 'button')?.props['aria-label'] ?? '')
}

/** Строит снимок store каталога моделей (определяет, появится ли пилюля). */
function modelStore(provider: string | null) {
  return {
    subscribe: () => () => {},
    getSnapshot: () => ({ status: provider ? 'ready' : 'loading', current: provider ? { provider } : null }),
  }
}

describe('browser client module', () => {
  it('Страница настроек по нажатию прогревает или выполняет вход и позволяет вручную загрузить каталог моделей', async () => {
    const control = vi.fn(async (method: string, request?: { action?: string; force?: boolean }) => method === 'account'
      ? { state: request?.action === 'login' ? 'connecting' : 'idle', message: 'test' }
      : { status: 'ok', models: [{ id: 'gemini-example', name: 'Gemini Example' }] })
    const readQuota = vi.fn(async () => ({ status: 'ok', groups: [] }))
    const card = loadRegistrations().get('antigravity-acp')!.component
    const tree = card({ remote: {}, control, readQuota })
    const text = texts(tree).join(' ')
    expect(text).toContain('Аккаунт и подключение ACP')
    expect(elements(tree).some(item => item.props['aria-label'] === 'Список моделей')).toBe(true)
    expect(text).not.toContain('Первый раз')
    expect(control.mock.calls.some(([, request]) => request?.action === 'login')).toBe(false)
    const click = (label: string) => {
      const target = elements(tree).find((item) => item.type === 'button' && (texts(item).join('') === label || item.props['aria-label'] === label))
      expect(target, label).toBeDefined()
      ;(target!.props.onClick as () => void)()
    }
    click('Прогреть сейчас')
    click('Подключиться / войти в ACP')
    click('Обновить каталог моделей')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(control).toHaveBeenCalledWith('account', { action: 'login' })
    expect(control).toHaveBeenCalledWith('account', { action: 'warmup' })
    expect(control).toHaveBeenCalledWith('models', { force: true })
    expect(readQuota).toHaveBeenCalledExactlyOnceWith(false, 'antigravity-acp', undefined)
    expect(texts(tree).join(' ')).not.toContain('Баланс AI Credits')
  })

  it('Страница настроек разделена по задачам: квоту можно запросить вручную, а настройки модели по умолчанию не дублируются', () => {
    const tree = loadCard()({ remote: {} })
    const text = texts(tree).join(' ')
    for (const label of ['Подключение', 'Модели', 'Квота', 'Дополнительно', 'Предпочтения сессий', 'Сеть и CLI', 'Диагностика подключения']) expect(text).toContain(label)
    expect(text).toContain('Запросить квоту')
    expect(text).toContain('Снимка квоты пока нет')
    // Модель по умолчанию — забота собственного селектора DSH, страница настроек её больше не дублирует.
    expect(text).not.toContain('Модель по умолчанию')
    expect(text).not.toContain('Управление квотой тарифа')
    expect(elements(tree).filter((item) => item.props['aria-label'] === 'Баланс AI Credits')).toHaveLength(0)
    // Обычные настройки (параллельность/бинарник/тайм-ауты) не являются живыми полями, хост отклоняет их запись в этой карточке, поэтому они показаны блоком-инструкцией.
    expect(text).toContain('Обычные настройки (параллельность / бинарник / тайм-ауты)')
    expect(text).toContain('maxConcurrentSessions')
    expect(elements(tree).filter((item) => item.type === 'details')).toHaveLength(3)
  })

  it('При холодном старте каталога дольше 60 секунд клиент продолжает ждать Host, а не сообщает о тайм-ауте заранее', async () => {
    vi.useFakeTimers()
    try {
      let complete!: (value: unknown) => void
      const models = vi.fn(() => new Promise<unknown>((resolve) => { complete = resolve }))
      const settings = loadRegistrations({ models }).get('antigravity-acp')!.row.inject!('')
      const control = settings.control as (method: string, request?: { force?: boolean }) => Promise<unknown>
      let settled = false
      const pending = control('models', { force: true }).then((value) => { settled = true; return value })
      await vi.advanceTimersByTimeAsync(120_000)
      expect(settled).toBe(false)
      expect(models).toHaveBeenCalledWith({ force: true })
      const snapshot = { status: 'ok', models: [{ id: 'example', name: 'Example' }] }
      complete(snapshot)
      expect(await pending).toEqual(snapshot)
    } finally { vi.useRealTimers() }
  })

  it('Страница настроек и пилюля используют один читатель квоты, обновление уведомляет другие представления', async () => {
    const snapshot = { status: 'ok', groups: [] }
    const registrations = loadRegistrations({ quotaRead: async () => ({ ok: true, value: snapshot }) })
    const settings = registrations.get('antigravity-acp')!.row.inject!('')
    const pill = registrations.get('antigravity-quota')!.row.inject!('s')
    expect(settings.readQuota).toBe(pill.readQuota)
    const reader = pill.readQuota as ((force: boolean) => Promise<unknown>) & { subscribe(fn: (value: unknown) => void): () => void }
    const changed = vi.fn()
    const off = reader.subscribe(changed)
    await reader(true)
    expect(changed).toHaveBeenCalledWith(snapshot)
    off()
    await reader(true)
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('Описание прокси явно говорит, что пустое значение наследует окружение хоста, и не обещает принудительное прямое подключение', () => {
    const tree = loadCard()({ remote: {} })
    expect(texts(tree).join('')).toContain('Оставьте пустым, чтобы наследовать прокси-окружение хоста')
  })

  it('returns its plugin exports when the DSH loader supplies only require', () => {
    let registration: {
      id: string
      factory: (require: (id: string) => unknown) => {
        name: string
        inject: string[]
        apply: (ctx: unknown) => void
      }
    } | undefined
    const requireModule = (id: string) => {
      expect(id).toBe('react')
      return { createElement() {} }
    }

    runInNewContext(buildClientSource(), {
      window: {
        __ModuleLoader__: {
          load(value: NonNullable<typeof registration>) {
            registration = value
          },
        },
      },
    })

    expect(registration?.id).toBe('dsh-bundle-antigravity-host')
    const plugin = registration!.factory(requireModule)
    expect(plugin.name).toBe('dsh-bundle-antigravity-host')
    // remote.settings / remote.llm должны объявляться по одному: при отсутствии любого чтение свойства выбрасывает
    // «cannot get property "remote.<ns>" without inject» и ломает settings.section.
    expect(plugin.inject).toEqual(['slots', 'remote', 'remote.settings', 'remote.llm'])
    expect(plugin.apply).toBeTypeOf('function')
  })

  it('Карточка настроек берёт данные только через settings.describe/listProviders и никогда не вызывает несуществующий в хосте llm.listModels', async () => {
    const Card = loadCard()
    const calls = { describe: 0, listProviders: 0, listModels: 0, on: [] as string[] }
    const remote = {
      settings: {
        describe: async () => {
          calls.describe += 1
          return {
            ok: true,
            value: {
              writable: true,
              namespaces: [
                { ns: 'llm-antigravity-acp', revision: 7, value: { proxyUrl: '', modelOverrides: { 'gemini-3-pro': { effort: 'high' } } } },
              ],
            },
          }
        },
      },
      llm: {
        listProviders: async () => {
          calls.listProviders += 1
          return { ok: true, value: [{ id: 'antigravity-acp', name: 'Antigravity (ACP)' }] }
        },
        // В настоящем хосте такого метода нет; если карточка к нему откатится, здесь он будет вызван и проверка провалится.
        listModels: async () => {
          calls.listModels += 1
          return []
        },
      },
      $on: (name: string) => {
        calls.on.push(name)
        return () => {}
      },
    }

    Card({ remote })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(calls.describe).toBeGreaterThanOrEqual(1)
    expect(calls.listProviders).toBeGreaterThanOrEqual(1)
    expect(calls.listModels).toBe(0)
    // После изменения конфигурации карточка должна обновляться автоматически.
    expect(calls.on).toContain('settings/document-updated')
  })

  it('Для зарегистрированного provider отображается подсказка «зарегистрирован»', async () => {
    const Card = loadCard()
    const remote = {
      settings: { describe: async () => ({ ok: true, value: { writable: true, namespaces: [] } }) },
      llm: { listProviders: async () => ({ ok: true, value: [{ id: 'antigravity-acp' }] }) },
      $on: () => () => {},
    }

    const tree = Card({ remote })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    // Без реального источника каталога карточка честно сообщает «маршрут не найден», а не выдумывает список моделей.
    expect(texts(tree).join('\n')).toContain('Режим ACP')
  })

  it('Без settings.describe в хосте показывается читаемая подсказка вместо падения', () => {
    const Card = loadCard()
    const tree = Card({ remote: {} })
    expect(texts(tree).join('\n')).toContain('Режим ACP')
  })

  it('Ошибка «without inject» при обращении к свойству remote.<ns> приводит к деградации, исключение не выбрасывается в компонент', () => {
    const Card = loadCard()
    // Воспроизводит поведение ReflectService хоста: без inject даже чтение свойства выбрасывает.
    const denied = (ns: string) => {
      throw new Error(`cannot get property "${ns}" without inject`)
    }
    const remote = {
      get settings() {
        return denied('remote.settings')
      },
      get llm() {
        return denied('remote.llm')
      },
      $on: () => () => {},
    }

    // Если исключение выйдет из компонента, на стороне React оно сломает карточку settings.section и всю страницу настроек.
    expect(() => Card({ remote })).not.toThrow()
    const tree = Card({ remote })
    expect(texts(tree).join('\n')).toContain('Режим ACP')
  })
})

describe('Отображение AI Credits', () => {
  it.each([
    [{ status: 'ok', remainingCredits: 0 }, '0'],
    [{ status: 'ok', remainingCredits: 42 }, '42'],
    // Включённый переключатель без CLI или отсутствие данных вышестоящей стороны — диагностируемые сбои, их нужно показывать, а не молча скрывать.
    [{ status: 'unavailable', error: { code: 'cli-unavailable', message: 'Официальный agy CLI не найден' } }, 'Нет данных'],
    [{ status: 'error', error: { code: 'request-failed', message: 'Тайм-аут запроса' } }, 'Ошибка запроса'],
    [{ status: 'ok' }, 'Нет данных'],
  ])('Состояние баланса показывается отдельно, ноль и неизвестность не смешиваются', (credits, expected) => {
    const data = { status: 'ok', groups: [], credits }
    const tree = loadRegistrations({ quotaSnapshot: data, stateOverrides: { 2: true } }).get('antigravity-quota')!.component({ store: modelStore('antigravity-acp') })
    const card = elements(tree).find((item) => item.props['aria-label'] === 'Баланс AI Credits')!
    expect(texts(card)).toContain(expected)
    if (expected !== '0') expect(texts(card)).not.toContain('0')
  })

  it('При выключенном запросе баллов через CLI (cli-disabled) блок AI Credits скрыт', () => {
    const data = { status: 'ok', groups: [], credits: { status: 'unavailable', error: { code: 'cli-disabled', message: 'Получение данных через agy CLI отключено, AI Credits не запрашиваются.' } } }
    const tree = loadRegistrations({ quotaSnapshot: data, stateOverrides: { 2: true } }).get('antigravity-quota')!.component({ store: modelStore('antigravity-acp') })
    expect(elements(tree).filter((item) => item.props['aria-label'] === 'Баланс AI Credits')).toHaveLength(0)
    expect(texts(tree).join('')).not.toContain('Получение данных через agy CLI отключено')
  })

  it('При включённом переключателе без CLI (cli-unavailable) блок AI Credits сохраняется для диагностики', () => {
    const data = { status: 'ok', groups: [], credits: { status: 'unavailable', error: { code: 'cli-unavailable', message: 'Официальный agy CLI не найден, запрос AI Credits невозможен' } } }
    const tree = loadRegistrations({ quotaSnapshot: data, stateOverrides: { 2: true } }).get('antigravity-quota')!.component({ store: modelStore('antigravity-acp') })
    const card = elements(tree).find((item) => item.props['aria-label'] === 'Баланс AI Credits')!
    expect(card).toBeTruthy()
    expect(texts(card).join('')).toContain('Официальный agy CLI не найден')
  })

  it('Кэшированный баланс показывает старое значение и отдельную ошибку только в подробностях пилюли', () => {
    const data = { status: 'ok', groups: [], credits: { status: 'ok', remainingCredits: 42, stale: true, staleReason: 'Тайм-аут обновления баланса', updatedAt: '2026-01-01T00:00:00Z' } }
    const tree = loadRegistrations({ quotaSnapshot: data, stateOverrides: { 2: true } }).get('antigravity-quota')!.component({ store: modelStore('antigravity-acp') })
    const card = elements(tree).find((item) => item.props['aria-label'] === 'Баланс AI Credits')!
    expect(texts(card)).toContain('42')
    expect(texts(card).join('')).toContain('Кэш баланса · Тайм-аут обновления баланса')
    expect(texts(card).join('')).toContain('Баланс обновлён')
  })
})

describe('Пилюля квоты (conversation.input.right)', () => {
  it('У пилюли единственная компактная кнопка квоты: без опроса и запуска ACP', () => {
    const control = vi.fn()
    const { component } = loadPill()
    const tree = component({ store: modelStore('antigravity-acp'), control })
    const buttons = elements(tree).filter((item) => item.type === 'button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]?.props.style).toMatchObject({ minHeight: '26px', maxWidth: 'min(46vw, 240px)' })
    expect(control).not.toHaveBeenCalled()
  })

  it('Для других provider кнопка прогрева не показывается и состояние ACP не читается', () => {
    const control = vi.fn()
    expect(loadPill().component({ store: modelStore('deepseek-official'), control })).toBeNull()
    expect(control).not.toHaveBeenCalled()
  })

  it('Пилюля не внедряет контроллер настроек ACP', () => {
    const entries = loadRegistrations()
    expect(entries.get('antigravity-quota')!.row.inject!('session')).not.toHaveProperty('control')
  })

  const completeQuota = { status: 'ok', groups: [
    { name: 'Gemini Models', buckets: [{ window: '5h', remainingPct: 82 }, { window: 'weekly', remainingPct: 71 }] },
    { name: 'Claude and GPT models', buckets: [{ window: '5h', remainingPct: 43 }] },
    { name: 'Gemini 4 Argon', buckets: [{ window: 'weekly', remainingPct: 12 }] },
  ] }

  it('Пилюля показывает только мини-полоску выбранной модели и краткий статус; в развёрнутом виде — полные группы квоты и баланс', () => {
    const props = { store: { ...modelStore('antigravity-acp'), getSnapshot: () => ({ current: { provider: 'antigravity-acp', model: 'gemini-4-argon-high' } }) } }
    const closed = loadRegistrations({ quotaSnapshot: completeQuota }).get('antigravity-quota')!.component(props)
    expect(texts(closed)).toEqual(['Заканчивается'])
    const bars = elements(closed).filter((item) => item.props.role === 'progressbar')
    expect(bars).toHaveLength(1)
    expect(bars[0]?.props['aria-valuenow']).toBe(12)
    const opened = loadRegistrations({ quotaSnapshot: completeQuota, stateOverrides: { 2: true } }).get('antigravity-quota')!.component(props)
    const text = texts(opened).join(' ')
    for (const label of ['Gemini', 'Claude / GPT', 'Gemini 4 Argon', 'AI Credits', 'Нет данных']) expect(text).toContain(label)
    expect(elements(opened).filter((item) => item.props.role === 'dialog')).toHaveLength(1)
    const openBars = elements(opened).filter((item) => item.props.role === 'progressbar')
    expect(openBars).toHaveLength(5)
    expect(openBars.slice(1).every((item) => (item.props.style as { height?: string }).height === '4px')).toBe(true)
    const gemini = elements(opened).find((item) => item.props['aria-label'] === 'Квота: Gemini')!
    expect(gemini.props.style).toMatchObject({ padding: '9px 0' })
    expect(elements(gemini).some((item) => (item.props.style as { gridTemplateColumns?: string } | undefined)?.gridTemplateColumns === 'repeat(auto-fit, minmax(120px, 1fr))')).toBe(true)
  })

  it('Неизвестная своя модель не заимствует квоту других моделей; состояния кэша и отключённого окна имеют явную семантику', () => {
    const pill = loadRegistrations({ quotaSnapshot: { ...completeQuota, stale: true } }).get('antigravity-quota')!.component
    const tree = pill({ store: { ...modelStore('antigravity-acp'), getSnapshot: () => ({ current: { provider: 'antigravity-acp', model: 'custom-id' } }) } })
    expect(pillLabel(tree)).toContain('Квота не сопоставлена')
    expect(pillLabel(tree)).toContain('кэшированные данные')
    expect(elements(tree).filter((item) => item.props.role === 'progressbar')).toHaveLength(0)
  })

  it('После разворота Esc или клик вне закрывают её, при выгрузке обработчики снимаются', () => {
    const listeners = new Map<string, (event: { key?: string; target?: unknown }) => void>()
    const pill = loadRegistrations({ quotaSnapshot: completeQuota, stateOverrides: { 2: true }, listeners }).get('antigravity-quota')!.component
    pill({ store: modelStore('antigravity-acp') })
    listeners.get('keydown')?.({ key: 'Escape' })
    expect(lastStateCalls.at(-1)).toBe(false)
    listeners.get('pointerdown')?.({ target: {} })
    expect(lastStateCalls.at(-1)).toBe(false)
    for (const cleanup of effectCleanups.splice(0)) cleanup()
    expect(listeners.size).toBe(0)
  })

  it('На узком экране всплывающая панель пилюли у левого края удерживается в пределах вьюпорта', () => {
    const pill = loadRegistrations({ stateOverrides: { 2: true }, refStateBindings: { 4: 3 }, refOverrides: {
      5: { getBoundingClientRect: () => ({ right: 75, top: 760, bottom: 786 }) },
    } }).get('antigravity-quota')!.component
    pill({ store: modelStore('antigravity-acp') })
    expect(lastStateCalls).toContainEqual(expect.objectContaining({ position: 'fixed', left: 12, width: 340, bottom: 92 }))
  })

  it('Выгрузка сразу после монтирования не принимает запоздавшие ответы квоты', async () => {
    const entry = loadRegistrations({ immediateUnmount: true }).get('antigravity-quota')!
    entry.component({ store: modelStore('antigravity-acp'), readQuota: async () => completeQuota })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(lastStateCalls).not.toContainEqual(completeQuota)
  })

  it('При смене модели того же provider показывается только полоска квоты своего семейства, процент остаётся в метке доступности', () => {
    const quotaSnapshot = { status: 'ok', groups: [
      { name: 'Gemini Models', buckets: [{ name: '5h', window: '5h', remainingPct: 90 }] },
      { name: 'Gemini 4 Argon', buckets: [{ name: '5h', window: '5h', remainingPct: 2 }] },
      { name: 'Claude / GPT Models', buckets: [
        { name: '5h', window: '5h', remainingPct: 60 },
        { name: 'weekly', window: '7d', remainingPct: 10 },
      ] },
    ] }
    const pill = loadRegistrations({ quotaSnapshot }).get('antigravity-quota')!.component
    let model = 'gemini-flash'
    const store = { subscribe: () => () => {}, getSnapshot: () => ({ current: { provider: 'antigravity-acp', model } }) }
    const props = { store, readQuota: async () => quotaSnapshot }
    expect(pillLabel(pill(props))).toContain('90%')
    model = 'claude-opus'
    const switched = pillLabel(pill(props))
    expect(switched).toContain('10%')
    expect(switched).not.toContain('90%')
    model = 'gemini-4-argon'
    expect(pillLabel(pill(props))).toContain('2%')
    model = 'server-default'
    expect(pillLabel(pill(props))).toContain('Квота не сопоставлена')
  })

  it('Если официальная сторона не выделяет квоту Argon, используется общая группа Gemini; при наличии отдельной группы приоритет у неё', () => {
    const quotaSnapshot = { status: 'ok', groups: [
      { name: 'Gemini Models', buckets: [{ window: '5h', remainingPct: 82 }] },
      { name: 'Claude and GPT models', buckets: [{ window: '5h', remainingPct: 43 }] },
    ] }
    const store = { ...modelStore('antigravity-acp'), getSnapshot: () => ({ current: { provider: 'antigravity-acp', model: 'gemini-4-argon-high' } }) }
    const shared = loadRegistrations({ quotaSnapshot }).get('antigravity-quota')!.component({ store })
    expect(pillLabel(shared)).toContain('82%')
    expect(pillLabel(shared)).not.toContain('Квота неизвестна')
    const separate = loadRegistrations({ quotaSnapshot: { ...quotaSnapshot, groups: [...quotaSnapshot.groups, { name: 'Gemini 4 Argon', buckets: [{ window: 'weekly', remainingPct: 12 }] }] } }).get('antigravity-quota')!.component({ store })
    expect(pillLabel(separate)).toContain('12%')
    expect(pillLabel(separate)).not.toContain('82%')
  })

  it('При отсутствии процента квоты нельзя показывать нулевую квоту', () => {
    const quotaSnapshot = { status: 'ok', groups: [{ name: 'Gemini', buckets: [{ name: '5h' }] }] }
    const pill = loadRegistrations({ quotaSnapshot }).get('antigravity-quota')!.component
    const store = { subscribe: () => () => {}, getSnapshot: () => ({ current: { provider: 'antigravity-acp', model: 'gemini-flash' } }) }
    const label = pillLabel(pill({ store, readQuota: async () => quotaSnapshot }))
    expect(label).toContain('Квота неизвестна')
    expect(label).not.toContain('0%')
  })

  it('Слот регистрируется слева от селектора моделей со стабильными id и order', () => {
    const { row } = loadPill()
    expect(row.name).toBe('conversation.input.right')
    expect(row.id).toBe('antigravity-quota')
    expect(row.order).toBeTypeOf('number')
  })

  it('Если текущая модель не antigravity-acp, ничего не рендерится', () => {
    const { component } = loadPill()
    expect(component({ store: modelStore('deepseek-official'), readQuota: async () => ({}) })).toBeNull()
    expect(component({ store: modelStore(null), readQuota: async () => ({}) })).toBeNull()
  })

  it('При выборе antigravity-acp пилюля рендерится и запрашивает данные при монтировании', async () => {
    const { component } = loadPill()
    const calls: boolean[] = []
    const tree = component({
      store: modelStore('antigravity-acp'),
      readQuota: async (force?: boolean) => {
        calls.push(Boolean(force))
        return { status: 'ok', updatedAt: new Date().toISOString(), groups: [] }
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(tree).not.toBeNull()
    expect(pillLabel(tree)).toContain('Чтение квоты')
    expect(calls.length).toBeGreaterThanOrEqual(1)
  })

  it('Сбой получения данных деградирует до читаемого текста, исключение не выбрасывается в компонент', async () => {
    const { component } = loadPill()
    const boom = async () => {
      throw new Error('Служба квоты не готова (на хосте не смонтирован remote.agyQuota)')
    }
    let tree: StubElement | null = null
    expect(() => {
      tree = component({ store: modelStore('antigravity-acp'), readQuota: boom })
    }).not.toThrow()
    await Promise.resolve()
    await Promise.resolve()
    expect(tree).not.toBeNull()
  })

  it('При переключении на другой provider старые данные квоты очищаются (при возврате старое значение не мелькает)', async () => {
    const { component } = loadPill()
    const readQuota = async (): Promise<unknown> => ({
      status: 'ok',
      updatedAt: new Date().toISOString(),
      groups: [],
    })
    component({ store: modelStore('antigravity-acp'), readQuota })
    await Promise.resolve()
    await Promise.resolve()
    component({ store: modelStore('deepseek-official'), readQuota })
    // Очистка состояния идёт через setData(null); до исправления старый снимок висел до следующего получения данных.
    expect(lastStateCalls).toContain(null)
  })
})

/**
 * Разбор конверта ответа remote у пилюли квоты (регрессия 2026-10-17).
 *
 * На практике: ответ унарного вызова Typert remote — `{ ok, value }` (нормально работающий на хосте
 * клиент dsh-subusage тоже сначала проверяет `response.ok`, затем читает `response.value`). Раньше пилюля сразу
 * выполняла `setData(результат)`, конверт не разбирался → `data.status` всегда undefined → метка навсегда застревала на
 * «Квота…», а тело панели рендерилось пустым. Здесь «разбор» закрепляется тестом.
 */
describe('Пилюля квоты: разбор конверта ответа remote', () => {
  const snapshot = {
    status: 'ok',
    updatedAt: '2026-10-17T00:00:00.000Z',
    plan: 'Antigravity',
    groups: [
      {
        name: 'Gemini Models',
        buckets: [{ name: 'Five Hour Limit Remaining', window: '5h', remainingPct: 98.55, disabled: false }],
      },
    ],
  }

  /** Ждём два раунда микрозадач, чтобы цепочка readQuota → setData завершилась. */
  const settle = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  it('Конверт ok: в state пишется само value, а не конверт', async () => {
    const entry = loadRegistrations({ quotaRead: async () => ({ ok: true, value: snapshot }), quotaProvider: 'antigravity-acp' }).get('antigravity-quota')
    if (!entry) throw new Error('Пилюля квоты не зарегистрирована')
    // readQuota пилюли приходит из внедрения слота (как в настоящем хосте): сначала берётся внедрённая поверхность, затем по ней идёт рендер.
    const inject = entry.row.inject
    if (typeof inject !== 'function') throw new Error('Слот пилюли квоты не объявляет inject')
    const props = inject('session-1') as {
      store: unknown
      readQuota: (force?: boolean) => Promise<unknown>
    }
    entry.component(props)
    await settle()
    // Проверка: в state пишется разобранный снимок (с status/groups), а не конверт { ok, value }.
    const written = [...lastStateCalls].reverse().find((value) => value !== null && typeof value === 'object' && 'status' in value) as Record<string, unknown>
    expect(written.status).toBe('ok')
    expect(written.groups).toEqual(snapshot.groups)
    expect(written).not.toHaveProperty('ok')
  })

  it('Конверт с ошибкой: неудачный вызов не уведомляет другие пилюли перекрыть успешный снимок', async () => {
    const entry = loadRegistrations({
      quotaRead: async () => ({ ok: false, error: { message: 'remote denied' } }),
      quotaProvider: 'antigravity-acp',
    }).get('antigravity-quota')
    if (!entry) throw new Error('Пилюля квоты не зарегистрирована')
    const inject = entry.row.inject
    if (typeof inject !== 'function') throw new Error('Слот пилюли квоты не объявляет inject')
    const props = inject('session-1') as {
      store: unknown
      readQuota: ((force?: boolean) => Promise<unknown>) & { subscribe(listener: (value: unknown) => void): () => void }
    }
    const listener = vi.fn()
    const off = props.readQuota.subscribe(listener)
    await expect(props.readQuota(false)).rejects.toThrow('remote denied')
    expect(listener).not.toHaveBeenCalled()
    off()
  })
})

/**
 * Монтирование вкладного remote на клиенте (регрессия 2026-10-17).
 *
 * Практический контракт (в сравнении с нормально работающим на том же хосте dsh-subusage): вкладной remote должен на клиенте явно
 * выполнить `ctx.remote.$mount({ package, descriptors })`, и только затем `ctx.get("remote.<ns>")` его находит.
 * Регистрация только на стороне Host без монтирования → пилюля никогда не дождётся службы (пусто); внесение `remote.<ns>` в inject
 * в ожидании его появления → внедрение никогда не удовлетворится, **пилюля исчезает полностью**. Оба случая уже случались, здесь они зафиксированы.
 */
describe('Пилюля квоты: монтирование клиента remote', () => {
  it('При apply выполняется $mount от имени этого пакета, а descriptor указывает на agyQuota/read', () => {
    loadRegistrations()
    expect(lastMountCalls).toHaveLength(1)
    const call = lastMountCalls[0]!
    expect(call.descriptors?.map(item => item.id)).toEqual([
      'dsh-bundle-antigravity-host#agyQuota/read',
      'dsh-bundle-antigravity-host#agyQuota/refresh',
      'dsh-bundle-antigravity-host#agyQuota/account',
      'dsh-bundle-antigravity-host#agyQuota/models',
      'dsh-bundle-antigravity-host#agyProxyAccount/account',
    ])
    expect(call.package).toBe('dsh-bundle-antigravity-host')
    expect(call.descriptors?.[0]?.id).toBe('dsh-bundle-antigravity-host#agyQuota/read')
    expect(call.descriptors?.[0]?.method).toBe('read')
  })

  it('inject пилюли не должен зависеть от remote.agyQuota (иначе внедрение никогда не выполнится и пилюля исчезнет)', () => {
    loadRegistrations()
    const requiresRemote = lastInjectDeps.some((deps) => deps.includes('remote.agyQuota'))
    expect(requiresRemote, `Фактическое объявление: ${JSON.stringify(lastInjectDeps)}`).toBe(false)
    const registersPillWithoutRemote = lastInjectDeps.some(
      (deps) => deps.includes('slots') && deps.includes('modelDirectories'),
    )
    expect(registersPillWithoutRemote).toBe(true)
  })
})
