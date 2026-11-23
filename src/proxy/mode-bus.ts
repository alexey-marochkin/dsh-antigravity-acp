/**
 * Шина управления режимом прокси: строка хоста создаёт и предоставляет её
 * (provide), строка прокси и мониторинг квоты потребляют.
 *
 * Единственный источник истины: текущее значение `proxyMode` читается только из
 * volatile-ссылки конфигурации хоста; подписчики (регистрация строки прокси,
 * снятие с регистрации строки хоста, переключение источника квоты) реагируют
 * каждый идемпотентно.
 * Запрос режима прокси сразу отключает ACP; готовность маршрута прокси влияет
 * только на сам прокси и не должна приводить к запуску ACP.
 */
export interface ProxyModeBus {
  /** Текущий режим генерации; не зависит от готовности маршрута прокси. */
  current(): boolean
  requested(): boolean
  routerReady(): boolean
  setRouterReady(ready: boolean): void
  /** Подписка на смену режима; возвращает функцию отписки. */
  subscribe(listener: (mode: boolean) => void): () => void
  /** Настройки выхода в сеть для цепочки прокси (те же proxyUrl / proxyBypass, что у официального процесса). */
  proxySettings(): { url?: string; bypass?: string }
  modelSettings?(): { modelOverrides?: import('../settings.js').AntigravityHostConfig['modelOverrides'] }
}

export type GenerationMode = 'acp' | 'proxy'

export interface ModeRegistrationPlan {
  /** Должен ли маршрут ACP быть зарегистрирован. */
  acp: boolean
  /** Должен ли маршрут прокси быть зарегистрирован. */
  proxy: boolean
}

/**
 * Режим → план регистрации: выражает только «идеальный план», **точек вызова в
 * продакшене нет** (строка хоста и строка прокси синхронизируют маршруты своей
 * идемпотентной логикой sync, см. syncModeRoutes в `src/index.ts` и
 * syncRegistration в `src/proxy/index.ts`). Он нужен тестам для выражения
 * семантики режима; при правке двух мест синхронизации на него не опирайтесь.
 */
export function registrationPlan(mode: GenerationMode): ModeRegistrationPlan {
  return mode === 'proxy' ? { acp: false, proxy: true } : { acp: true, proxy: false }
}

export function modeFromFlag(proxyMode: boolean | undefined): GenerationMode {
  return proxyMode === true ? 'proxy' : 'acp'
}

/** Создаёт реализацию шины внутри процесса (общая для строки хоста и тестов). */
export function createProxyModeBus(read: {
  mode(): boolean | undefined
  proxySettings(): { url?: string; bypass?: string }
  modelSettings?(): { modelOverrides?: import('../settings.js').AntigravityHostConfig['modelOverrides'] }
}): ProxyModeBus & { notify(): void } {
  const listeners = new Set<(mode: boolean) => void>()
  let ready = false
  // Начальное значение обязано приходить из текущей конфигурации: при
  // монтировании строка хоста синхронизирует маршруты по current() (минуя
  // notify), а без строки прокси никто не вызовет setRouterReady и last не
  // поднимется. Если last всегда false, то при конфигурации «прокси включён с
  // загрузки» первое выключение proxyMode сочтут «без изменений» и проглотят
  // broadcast — маршрут ACP не восстановится никогда.
  let last = read.mode() === true
  const notify = (): void => {
    const next = read.mode() === true
    if (next === last) return
    last = next
    for (const listener of [...listeners]) listener(next)
  }
  return {
    current: () => read.mode() === true,
    requested: () => read.mode() === true,
    routerReady: () => ready,
    setRouterReady(value) { ready = value; notify() },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    proxySettings: () => read.proxySettings(),
    modelSettings: () => read.modelSettings?.() ?? {},
    notify,
  }
}
