/**
 * Browser settings section for the Antigravity ACP bundle.
 * Loaded by DSH ModuleLoader; React is provided by the shell (do not bundle Node).
 *
 * Transport notes (verified against the installed shell contract, not guessed):
 * - `remote.settings.describe()` returns `{ writable, namespaces: [{ ns, value, revision }] }`.
 * - `remote.settings.mutate(entryId, ops, revision)` writes; ops are `{ op: 'set', path, value }`.
 * - `remote.llm.listProviders()` exists. There is **no** `remote.llm.listModels` in the
 *   shell, so the model catalogue cannot be fetched from here; it is surfaced through
 *   the host adapter (see src/adapter/antigravity-adapter.ts) and the plugin's own
 *   settings form instead.
 *
 * Inject contract (verified against the installed shell, 2026-10-16): each
 * `remote.<namespace>` face is its own injectable service. Reading it without a
 * matching entry in `inject` throws `cannot get property "remote.<ns>" without
 * inject` (Cordis ReflectService), which crashes this card inside the
 * `settings.section` slot and blanks the settings page. The shell's own client
 * plugins declare it the same way (`inject = ["remote", "remote.settings"]`).
 */
window.__ModuleLoader__.load({
  id: 'dsh-bundle-antigravity-host',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    /* @include client-i18n/en-ui.js */
    /* @include client-i18n/en-host.js */
    /* @include client-i18n/core.js */
    const PROVIDER = 'antigravity-acp'
    const PROXY_PROVIDER = 'antigravity-proxy'
    /** Settings namespace projected from Config's volatile fields in src/settings.ts. */
    const ENTRY_ID = 'llm-antigravity-acp'
    /** Live fields owned by this card; ordinary fields stay in the host config editor. */
    const FIELDS = [
      { key: 'proxyMode', group: 'mode', checkbox: true, label: msg('Использовать режим прокси'), hint: msg('Прямое подключение к upstream; нужен включённый маршрутизатор прокси и подключённый прокси-аккаунт.') },
      { key: 'cliQuotaEnabled', group: 'quota', checkbox: true, label: msg('Дополнять квоту через agy CLI'), hint: msg('agy не запускается по умолчанию; AI Credits считываются только после включения.') },
      { key: 'autoWarmup', group: 'general', checkbox: true, defaultChecked: true, acpOnly: true, label: msg('Автоматический прогрев при запуске'), hint: msg('Сообщения не отправляются; вступит в силу при следующем включении плагина.') },
      { key: 'reuseSessions', group: 'general', checkbox: true, defaultChecked: true, acpOnly: true, label: msg('Переиспользовать ACP-сессии'), hint: msg('Отправляются только новые сообщения; при расхождении контекста сессия пересоздаётся автоматически.') },
      { key: 'proxyUrl', group: 'network', label: msg('Прокси для исходящих запросов'), placeholder: 'http://127.0.0.1:7890', hint: msg('Оставьте пустым, чтобы наследовать прокси-окружение хоста.') },
      { key: 'agyCliPath', group: 'network', label: msg('Путь к официальному CLI'), placeholder: msg('Оставьте пустым для автообнаружения agy'), hint: msg('Используется только для каталога моделей и необязательного запроса квоты через CLI.') },
      { key: 'resumeSessions', group: 'advanced', checkbox: true, acpOnly: true, label: msg('Восстанавливать ACP-сессии после перезапуска'), hint: msg('Требует включённого переиспользования сессий; при сбое восстановления сессия пересоздаётся.') },
      { key: 'keepProcessAfterCancel', group: 'advanced', checkbox: true, acpOnly: true, label: msg('Оставлять процесс после отмены'), hint: msg('Процесс остаётся только после подтверждённой остановки официального процесса.') },
      { key: 'cancelGraceMs', group: 'advanced', numeric: true, defaultValue: 30000, min: 0, max: 60000, acpOnly: true, label: msg('Задержка подтверждения отмены (мс)'), hint: msg('0 — немедленная очистка.') },
      { key: 'idleRecycleMs', group: 'advanced', numeric: true, defaultValue: 300000, min: 0, max: 3600000, acpOnly: true, label: msg('Очистка простаивающего процесса (мс)'), hint: msg('По умолчанию 5 минут; 0 — отключено.') },
    ]

    /**
     * Обычная (не volatile) конфигурация: параллельность, бинарник и тайм-ауты по этапам.
     *
     * Хост проецирует в settings.describe() только volatile-поля и отклоняет запись не-volatile
     * путей через mutate (Config field "X" is not volatile). Отрисовка их редактируемыми полями
     * даёт лишь «значение не является истинным значением, сохранение всей пачки завершается ошибкой»,
     * поэтому здесь только подсказка, а менять их нужно в обычном редакторе конфигурации.
     */
    const PLAIN_FIELD_LABELS = [
      msg('Максимум ACP-подключений (maxConcurrentSessions)'),
      msg('Тайм-аут очереди подключений (queueTimeoutMs)'),
      msg('Тайм-аут обычного запроса (requestTimeoutMs)'),
      msg('Тайм-аут рукопожатия (handshakeTimeoutMs)'),
      msg('Тайм-аут входа в браузере (authTimeoutMs)'),
      msg('Тайм-аут генерации одного хода (promptTimeoutMs)'),
      msg('Окно агрегации вызовов инструментов (bridgeParkSettleMs)'),
      msg('Путь к ACP Server (binaryPath)'),
      msg('Автозагрузка ACP Server (autoDownload)'),
      msg('Версия ACP Server (acpVersion)'),
      msg('Дополнительные параметры запуска ACP (extraArgs)'),
    ]

    /** Настройки по моделям: ключ — ID модели в выборе DSH, значение — переключатель, уровень по умолчанию, отображаемое имя и привязка к официальному ID. */
    const OVERRIDES_KEY = 'modelOverrides'
    const OVERRIDES_LABEL = msg('Настройки списка моделей')
    const EFFORT_OPTIONS = [
      { value: '', label: msg('Как у официального') },
      { value: 'low', label: msg('Низкий') },
      { value: 'medium', label: msg('Средний') },
      { value: 'high', label: msg('Высокий') },
    ]
    const EFFORT_IDS = new Set(EFFORT_OPTIONS.map((entry) => entry.value).filter(Boolean))
    const MODALITY_LABELS = { text: msg('Текст'), image: msg('Изображение'), audio: msg('Аудио'), video: msg('Видео'), file: msg('Файл') }

    /** Оставляем только значимые поля: включение — значение по умолчанию, пустая строка равна «не задано». */
    function canonicalOverride(row) {
      const source = row && typeof row === 'object' ? row : {}
      const result = {}
      if (source.enabled === false) result.enabled = false
      if (EFFORT_IDS.has(source.effort)) result.effort = source.effort
      const name = typeof source.name === 'string' ? source.name.trim() : ''
      if (name) result.name = name
      const target = typeof source.target === 'string' ? source.target.trim() : ''
      if (target) result.target = target
      return result
    }
    /** Стабильная сериализация: порядок ключей не влияет на определение изменений. */
    function canonicalOverrides(value) {
      const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
      const result = {}
      for (const key of Object.keys(source).sort()) {
        const row = canonicalOverride(source[key])
        if (Object.keys(row).length > 0) result[key] = row
      }
      return result
    }
    function sameOverrides(a, b) {
      return JSON.stringify(canonicalOverrides(a)) === JSON.stringify(canonicalOverrides(b))
    }
    function overrideFor(overrides, id) {
      const row = overrides && typeof overrides === 'object' ? overrides[id] : undefined
      return row && typeof row === 'object' ? row : {}
    }
    /** Записи каталога и настроенные ID, которых нет в текущем каталоге, — всё должно редактироваться здесь. */
    function modelRows(models, overrides) {
      const rows = models.map(({ id, name, inputModalities, contextWindow, maxOutputTokens }) => ({ id, name, inputModalities, contextWindow, maxOutputTokens, inCatalog: true }))
      const known = new Set(rows.map((row) => row.id))
      for (const id of Object.keys(canonicalOverrides(overrides))) {
        if (!known.has(id)) rows.push({ id, name: id, inCatalog: false })
      }
      return rows
    }

    function unwrap(result) {
      if (result && typeof result === 'object' && 'ok' in result) {
        if (result.ok) return result.value
        throw new Error(t(result.error?.message) || t('Неизвестная ошибка'))
      }
      return result
    }

    const RUNTIME_PHASES = {
      idle: msg('Ещё не запущено'), binary: msg('Подготовка исполняемого файла'), credentials: msg('Подготовка учётных данных'), spawn: msg('Запуск процесса'),
      initialize: msg('Ожидание рукопожатия'), authenticate: msg('Ожидание входа'), ready: msg('Подключение готово'), connection: msg('Подготовка подключения'),
      session: msg('Создание сессии'), model: msg('Выбор модели'), prompt: msg('Ожидание первого фрагмента от модели'), streaming: msg('Потоковая передача'),
      'waiting-tools': msg('Ожидание результатов инструментов DSH'), continuing: msg('Ожидание ответа после инструментов'), recycling: msg('Очистка процесса'),
      stopped: msg('Остановлено'), error: msg('Ошибка подключения'), disposed: msg('Плагин выгружен'),
    }
    const phaseName = (phase) => t(RUNTIME_PHASES[phase] ?? phase)
    function runtimeBusy(runtime) {
      if (runtime?.queue && (runtime.queue.active > 0 || runtime.queue.parked > 0 || runtime.queue.waiting > 0)) return true
      return runtime && !['idle', 'ready', 'stopped', 'error', 'disposed'].includes(runtime.phase)
    }
    function duration(ms) {
      if (!Number.isFinite(ms)) return '—'
      if (ms < 1000) return Math.round(ms) + ' ms'
      if (ms < 60000) return (ms / 1000).toFixed(2) + ' s'
      return t('{minutes} мин {seconds} с', { minutes: Math.floor(ms / 60000), seconds: Math.floor(ms % 60000 / 1000) })
    }
    /** Пока идёт подключение и процесс запускается, показываем этап, прошедшее время и подсказку о холодном старте (до 1 минуты). */
    function startupHint(account) {
      const runtime = account?.runtime
      if (account?.state !== 'connecting' || !runtime || !['binary', 'credentials', 'spawn', 'initialize', 'authenticate', 'session'].includes(runtime.phase)) return undefined
      const slow = ['spawn', 'initialize'].includes(runtime.phase) ? t('; при первом холодном запуске официального процесса может потребоваться около 1 минуты, пожалуйста, подождите') : ''
      return t('{phase}… прошло {time}{slow}', { phase: phaseName(runtime.phase), time: duration(runtime.phaseElapsedMs), slow })
    }
    function connectionStatus(account, registered) {
      const runtime = account?.runtime
      const ready = runtime?.phase === 'ready'
      const busy = runtimeBusy(runtime) || ['connecting', 'cancelling'].includes(account?.state)
      const error = account?.state === 'error' || runtime?.phase === 'error' || registered === false
      const label = t(registered === false ? 'Провайдер не зарегистрирован'
        : error ? 'Подключение требует внимания'
          : busy ? account?.state === 'cancelling' ? 'Отмена подключения' : 'Подготовка подключения'
            : ready ? account?.state === 'connected' ? 'Аккаунт подтверждён' : 'ACP прогрет'
              : account?.state === 'cancelled' || runtime?.phase === 'stopped' ? 'Подключение остановлено'
                : account?.state === 'connected' ? 'Аккаунт подтверждён' : 'Подключение ещё не проверено')
      const description = account?.runtime?.phase === 'stopped'
        ? t('ACP-подключение остановлено, можно выполнить прогрев заново.')
        : account?.runtime?.phase === 'error'
          ? t(account.runtime.error ?? account?.message ?? 'Ошибка ACP-подключения, повторите попытку.')
          : registered === false ? t('Убедитесь, что плагин включён и загружены и хост, и клиент.')
            : startupHint(account) ?? t(account?.message ?? 'После подключения каталог моделей можно прочитать, не отправляя сообщений.')
      return { label, description, ready, busy, error, color: error ? '#ef4444' : ready ? '#22c55e' : busy ? '#eab308' : '#94a3b8' }
    }
    function StatusDot({ color }) {
      return h('span', { 'aria-hidden': true, style: { width: '7px', height: '7px', flex: '0 0 auto', borderRadius: '50%', background: color } })
    }
    function StatusNotice({ status }) {
      if (!status) return null
      const error = status.kind === 'error'
      const tone = error ? '#ef4444' : status.kind === 'busy' ? '#eab308' : '#22c55e'
      return h('p', { role: error ? 'alert' : 'status', style: { margin: 0, padding: '8px 12px', borderRadius: '10px', border: '1px solid ' + tone + '47', fontSize: '12px', lineHeight: 1.5, overflowWrap: 'anywhere', color: error ? '#ef4444' : 'inherit', background: tone + '1a' } }, t(status.text))
    }
    function RuntimeDetails({ runtime }) {
      if (!runtime) return null
      const row = (label, value) => h('div', { key: label, style: { display: 'flex', justifyContent: 'space-between', gap: '16px' } },
        h('span', { style: { opacity: .65 } }, label), h('span', { style: { textAlign: 'right', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' } }, value))
      const round = runtime.round
      const queue = runtime.queue
      return h('div', { 'aria-label': t('Жизненный цикл и тайминги ACP'), style: { display: 'grid', gap: '8px', fontSize: '12px', lineHeight: 1.5 } },
        row(t('Текущее состояние'), phaseName(runtime.phase) + ' · ' + duration(runtime.phaseElapsedMs)),
        queue ? row(t('Планирование сессий'), t('Выполняется {active} · ждут инструментов {parked} · в очереди {waiting}', queue)) : null,
        queue ? row(t('Одновременные подключения'), queue.workers + ' / ' + queue.capacity) : null,
        runtime.processRunning ? row(t('Время работы процесса'), duration(runtime.uptimeMs)) : null,
        row(t('Статистика процесса'), t('Запусков {starts} · переиспользований {reuses} · очисток {recycles}', runtime)),
        runtime.startup ? row(t('Общее время последнего запуска'), duration(runtime.startup.elapsedMs)) : null,
        ...Object.entries(runtime.startup?.timings ?? {}).map(([name, ms]) => row(phaseName(name), duration(ms))),
        round ? row(t('Текущий / последний ход'), round.model + ' · ' + duration(round.elapsedMs)) : null,
        ...Object.entries(round?.timings ?? {}).map(([name, ms]) => row(phaseName(name), duration(ms))),
        round?.firstChunkMs !== undefined ? row(t('Отправка prompt → первый фрагмент'), duration(round.firstChunkMs)) : null,
        round?.firstToolMs !== undefined ? row(t('Отправка prompt → первый инструмент'), duration(round.firstToolMs)) : null,
        round?.continuations ? row(t('Продолжения с инструментами'), t('{count} раз · последний {last}', { count: round.continuations, last: duration(round.lastContinuationMs) })) : null,
        runtime.error ? h('p', { role: 'alert', style: { margin: '4px 0 0', color: '#ef4444', overflowWrap: 'anywhere' } }, t(runtime.error)) : null)
    }
    function SectionHeading({ eyebrow, title, description, action }) {
      return h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', marginBottom: '8px', minHeight: '24px' } },
        h('div', { style: { flex: 1, minWidth: 0 } },
          eyebrow ? h('div', { style: { fontSize: '10px', fontWeight: 600, letterSpacing: '.06em', opacity: .55, marginBottom: '2px' } }, eyebrow) : null,
          h('h3', { style: { fontSize: '12px', lineHeight: 1.4, fontWeight: 600, letterSpacing: '.01em', opacity: .72, margin: 0 } }, title),
          description ? h('p', { style: { fontSize: '11.5px', lineHeight: 1.45, opacity: .62, margin: '2px 0 0' } }, description) : null),
        action ?? null)
    }
    function TextField({ field, value, disabled, invalid, onChange }) {
      const inputId = 'agy-setting-' + (React.useId?.() ?? field.key) + '-' + field.key
      return h('div', { style: { display: 'grid', gap: '4px', minWidth: 0 } },
        h('label', { htmlFor: inputId, style: { fontSize: '12.5px', fontWeight: 550 } }, t(field.label)),
        h(field.lines ? 'textarea' : 'input', {
          id: inputId, name: field.key, type: field.numeric ? 'number' : 'text',
          ...(field.numeric ? { min: field.min, max: field.max, step: 1 } : {}),
          ...(field.lines ? { rows: 2 } : {}),
          disabled, value: value ?? '', placeholder: t(field.placeholder),
          'aria-invalid': invalid || undefined, 'aria-describedby': field.hint ? inputId + '-hint' : undefined,
          style: { ...ACTION, cursor: disabled ? 'not-allowed' : 'text', width: '100%', minHeight: '32px', boxSizing: 'border-box', background: 'transparent', opacity: disabled ? .55 : 1 },
          onChange: (event) => onChange(field.numeric && event.target.value !== '' ? Number(event.target.value) : event.target.value),
        }),
        field.hint ? h('small', { id: inputId + '-hint', style: { fontSize: '11px', lineHeight: 1.45, opacity: .6 } }, t(field.hint)) : null)
    }
    function SwitchField({ field, checked, disabled, onChange }) {
      return h('label', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', cursor: disabled ? 'default' : 'pointer', padding: '4px 0', opacity: disabled ? .55 : 1 } },
        h('span', { style: { display: 'grid', gap: '2px', minWidth: 0, flex: 1 } },
          h('span', { style: { fontSize: '13px', fontWeight: 550 } }, t(field.label)),
          field.hint ? h('small', { style: { fontSize: '11.5px', lineHeight: 1.45, opacity: .6 } }, t(field.hint)) : null),
        h('input', { className: 'agy-switch', name: field.key, type: 'checkbox', checked: checked === true, disabled, style: { accentColor: '#3b82f6' }, onChange: (event) => onChange(event.target.checked) }))
    }
    function SettingsFields({ fields, draft, dirtyKeys, conflicts, disabled, editField }) {
      const numericGrid = fields.length > 1 && fields.every((field) => field.numeric)
      return h('div', { style: { display: 'grid', gap: '10px', gridTemplateColumns: numericGrid ? 'repeat(auto-fit, minmax(180px, 1fr))' : undefined } }, ...fields.map((field) => {
        const onChange = (value) => editField(field.key, value)
        return field.checkbox
          ? h(SwitchField, { key: field.key, field, checked: draft[field.key], disabled, onChange })
          : h(TextField, { key: field.key, field, value: draft[field.key], disabled, invalid: dirtyKeys.includes(field.key) && field.numeric && !Number.isSafeInteger(draft[field.key]), onChange })
      }))
    }
    function PlainConfigDisclosure({ labels }) {
      const [open, setOpen] = React.useState(false)
      return h('div', { className: 'agy-fold', role: 'group', 'aria-label': t('Описание обычных настроек'), style: { border: '1px solid var(--agy-line)', borderRadius: '10px', background: 'color-mix(in srgb, currentColor 3%, transparent)', padding: '8px 12px', fontSize: '12px', lineHeight: 1.6 } },
        h('button', { type: 'button', 'aria-expanded': open, onClick: () => setOpen((v) => !v), style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', width: '100%', padding: 0, border: 0, background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer', textAlign: 'left' } },
          h('span', { style: { fontSize: '12.5px', fontWeight: 550 } }, (open ? '▾ ' : '▸ ') + t('Обычные настройки (параллельность / бинарник / тайм-ауты)')),
          h('small', { style: { fontSize: '11px', opacity: .58 } }, t('{count} шт.', { count: labels.length }))),
        h('div', { style: { display: open ? 'block' : 'none', marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--agy-line)' } },
          h('div', { style: { opacity: .75, fontSize: '11.5px' } }, t('Это не живые настройки: хост проецирует в эту карточку только живые поля и отклоняет запись обычных полей здесь. Изменяйте их в обычном редакторе конфигурации плагина; после сохранения хост перезагрузит плагин. Поля: ')),
          h('ul', { style: { margin: '6px 0 0', paddingLeft: '18px', opacity: .75, fontSize: '11.5px' } },
            ...labels.map((label) => h('li', { key: label }, t(label))))))
    }
    function SettingsGroup({ title, fields, fieldProps, open = false }) {
      return h('details', { className: 'agy-fold', style: { border: '1px solid var(--agy-line)', borderRadius: '10px', background: 'color-mix(in srgb, currentColor 3%, transparent)', padding: '8px 12px' }, 'aria-label': t('Настройки: {title}', { title }), open: open || undefined },
        h('summary', { style: SUMMARY },
          h('span', { style: { fontSize: '12.5px', fontWeight: 550 } }, title),
          h('small', { style: { fontSize: '11px', opacity: .58 } }, t('{count} шт.', { count: fields.length }))),
        h('div', { style: { marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--agy-line)' } },
          h(SettingsFields, { ...fieldProps, fields })))
    }

    /** Компактная строка списка; полный ID, входные возможности, переименование и привязка — в карточке отдельной модели. */
    function ModelOverrideRow({ row, override, disabled, onEdit }) {
      const enabled = override.enabled !== false
      const inputId = 'agy-model-' + row.id.replace(/[^\w.-]/g, '_')
      const labelStyle = { fontSize: '11.5px', opacity: .66 }
      const inputStyle = { ...ACTION, width: '100%', minWidth: 0, minHeight: '32px', boxSizing: 'border-box', background: 'transparent', cursor: disabled ? 'not-allowed' : 'text' }
      const displayName = override.name?.trim() || row.name
      const toggleId = inputId + '-enabled'
      return h('div', { role: 'listitem', style: { padding: '10px 14px', borderTop: '1px solid var(--agy-line)', opacity: enabled ? 1 : .54 } },
        h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto auto', alignItems: 'center', gap: '10px' } },
          h('label', { htmlFor: toggleId, title: displayName, style: { minWidth: 0, cursor: disabled ? 'default' : 'pointer' } },
            h('div', { title: displayName, style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '13px', fontWeight: 560 } }, displayName),
            h('div', { style: { fontSize: '11px', opacity: .55, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.id)),
          h('label', { htmlFor: inputId + '-effort', style: { display: 'flex', alignItems: 'center', gap: '5px', fontSize: '11.5px' } },
            h('span', { style: { opacity: .62 } }, t('Рассуждения')),
            h('select', { id: inputId + '-effort', name: 'model-effort-' + row.id, disabled, value: EFFORT_IDS.has(override.effort) ? override.effort : '',
              'aria-label': t('Уровень рассуждений по умолчанию для {name}', { name: displayName }),
              onChange: (event) => onEdit(row.id, { effort: event.target.value }),
              style: { ...inputStyle, width: 'auto', minHeight: '26px', padding: '2px 7px', fontSize: '12px', colorScheme: 'inherit', cursor: disabled ? 'not-allowed' : 'pointer' } },
              ...EFFORT_OPTIONS.map((option) => h('option', { key: option.value, value: option.value, style: { color: 'CanvasText', backgroundColor: 'Canvas' } }, t(option.label))))),
          h('input', { id: toggleId, className: 'agy-switch', name: 'model-enabled-' + row.id, type: 'checkbox', checked: enabled, disabled,
            'aria-label': displayName, style: { accentColor: '#3b82f6' },
            onChange: (event) => onEdit(row.id, { enabled: event.target.checked }) })),
        h('details', { style: { marginTop: '6px' } },
          h('summary', { style: { ...SUMMARY, justifyContent: 'flex-start', fontSize: '11px', opacity: .62 } }, t('Настройки модели')),
          h('div', { style: { display: 'grid', gap: '10px', marginTop: '8px', paddingLeft: '12px', borderLeft: '2px solid color-mix(in srgb, #3b82f6 55%, transparent)' } },
            h('div', { style: { display: 'grid', gap: '3px' } },
              h('span', { style: labelStyle }, t('ID модели')),
              h('code', { style: { fontSize: '11px', overflowWrap: 'anywhere', opacity: .78 } }, row.id),
              row.inCatalog ? h('span', { style: labelStyle }, Number.isSafeInteger(row.contextWindow)
                ? t('Контекстное окно {tokens} токенов (ёмкость upstream)', { tokens: row.contextWindow.toLocaleString() })
                : t('Контекстное окно: ещё не наблюдалось')) : null,
              Number.isSafeInteger(row.maxOutputTokens) ? h('span', { style: labelStyle }, t('Лимит вывода {tokens} токенов', { tokens: row.maxOutputTokens.toLocaleString() })) : null),
            h('div', { style: { display: 'grid', gap: '10px', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))' } },
              h('div', { style: { display: 'grid', gap: '4px', minWidth: 0 } },
                h('label', { htmlFor: inputId + '-name', style: labelStyle }, t('Отображаемое имя')),
                h('input', { id: inputId + '-name', name: 'model-name-' + row.id, type: 'text', disabled, value: override.name ?? '',
                  placeholder: row.name, onChange: (event) => onEdit(row.id, { name: event.target.value }), style: inputStyle })),
              h('div', { style: { display: 'grid', gap: '4px', minWidth: 0 } },
                h('label', { htmlFor: inputId + '-target', style: labelStyle }, t('Официальный ID модели')),
                h('input', { id: inputId + '-target', name: 'model-target-' + row.id, type: 'text', disabled, value: override.target ?? '',
                  placeholder: t('Оставьте пустым для автоматической маршрутизации'), onChange: (event) => onEdit(row.id, { target: event.target.value }), style: inputStyle }))),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px 12px', fontSize: '11px', opacity: .62 } },
              h('span', null, t(row.inCatalog ? 'В текущем каталоге' : 'Нет в текущем каталоге')),
              Array.isArray(row.inputModalities) && row.inputModalities.length
                ? h('span', null, row.inputModalities.map((modality) => t(MODALITY_LABELS[modality] ?? modality)).join(' · ')) : null))))
    }

    function ModelOverrideList({ rows, overrides, disabled, onEdit }) {
      const [query, setQuery] = React.useState('')
      const [filter, setFilter] = React.useState('all')
      if (rows.length === 0) {
        return h('p', { role: 'status', style: { margin: 0, fontSize: '12px', lineHeight: 1.5, opacity: .6 } }, t('Моделей пока нет. Сначала подключите аккаунт, затем обновите каталог.'))
      }
      const hidden = rows.filter((row) => overrideFor(overrides, row.id).enabled === false).length
      const keyword = query.trim().toLowerCase()
      const visible = rows.filter((row) => {
        const override = overrideFor(overrides, row.id)
        if (filter === 'enabled' && override.enabled === false) return false
        if (filter === 'hidden' && override.enabled !== false) return false
        return !keyword || (row.name + ' ' + row.id + ' ' + (override.name ?? '')).toLowerCase().includes(keyword)
      })
      const setVisible = (enabled) => { for (const row of visible) onEdit(row.id, { enabled }) }
      return h('div', { style: { display: 'grid', gap: '8px' } },
        h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: '8px' } },
          h('input', { type: 'search', value: query, onChange: (event) => setQuery(event.target.value), placeholder: t('Поиск моделей'), 'aria-label': t('Поиск моделей'),
            style: { ...ACTION, width: '100%', minWidth: 0, boxSizing: 'border-box', cursor: 'text' } }),
          h('select', { value: filter, onChange: (event) => setFilter(event.target.value), 'aria-label': t('Фильтр моделей'), style: ACTION },
            h('option', { value: 'all' }, t('Все {count}', { count: rows.length })),
            h('option', { value: 'enabled' }, t('Включено {count}', { count: rows.length - hidden })),
            h('option', { value: 'hidden' }, t('Скрыто {count}', { count: hidden })))),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '10px', opacity: .7 } },
          h('span', { style: { marginRight: 'auto' } }, t('Показано {shown} / {total}', { shown: visible.length, total: rows.length })),
          h('button', { type: 'button', disabled: disabled || visible.length === 0, onClick: () => setVisible(true), style: { ...ACTION, minHeight: '26px', padding: '2px 7px', fontSize: '10px' } }, t('Включить все')),
          h('button', { type: 'button', disabled: disabled || visible.length === 0, onClick: () => setVisible(false), style: { ...ACTION, minHeight: '26px', padding: '2px 7px', fontSize: '10px' } }, t('Скрыть все'))),
        hidden === rows.length
          ? h('p', { role: 'status', style: { margin: 0, fontSize: '11px', lineHeight: 1.5, color: '#946200' } }, t('После скрытия всех моделей Antigravity исчезнет из выбора моделей.'))
          : null,
        visible.length
          ? h('div', { role: 'list', className: 'agy-list' }, ...visible.map((row) => h(ModelOverrideRow, {
            key: row.id, row, override: overrideFor(overrides, row.id), disabled, onEdit,
          })))
          : h('p', { role: 'status', style: { margin: 0, fontSize: '12px', opacity: .6 } }, t('Нет моделей, подходящих под условия.')))
    }

    /**
     * Панель прокси-аккаунта: отдельное состояние входа режима прокси (независимо от ACP и официального CLI).
     * Состояние и URL авторизации читаются через remote.agyProxyAccount хоста; URL авторизации
     * возвращается один раз после нажатия «Подключить прокси-аккаунт» и показывается как ссылка.
     */
    function ProxyAccountPanel({ control, disabled, connectDisabled, onAccountChanged }) {
      const [snapshot, setSnapshot] = React.useState(undefined)
      const [authUrl, setAuthUrl] = React.useState(undefined)
      const [message, setMessage] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const alive = React.useRef(true)
      const version = React.useRef(0)
      const polling = React.useRef(false)
      const actionVersion = React.useRef(0)
      const status = React.useCallback(async () => {
        if (!control || polling.current) return
        polling.current = true
        const current = ++version.current
        try {
          const value = unwrap(await control('account', { action: 'status' }))
          if (alive.current && current === version.current) setSnapshot(value.snapshot)
        } catch (error) {
          if (alive.current && current === version.current) setSnapshot({ phase: 'signed-out', message: error instanceof Error ? error.message : String(error), updatedAt: new Date().toISOString() })
        } finally { polling.current = false }
      }, [control])
      React.useEffect(() => {
        alive.current = true
        void status()
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void status()
        }, 3000)
        return () => { alive.current = false; ++version.current; clearInterval(timer) }
      }, [status])
      React.useEffect(() => {
        if (!snapshot) return
        setMessage('')
        if (snapshot.phase !== 'pending-login') setAuthUrl(undefined)
        onAccountChanged?.(snapshot)
      }, [snapshot?.phase, snapshot?.connectionStage, snapshot?.message, snapshot?.revision, onAccountChanged])
      const act = async (action) => {
        if (!control || (busy && action === 'login')) return
        const operation = ++actionVersion.current
        ++version.current
        setBusy(true)
        setMessage(action === 'login' ? t('Подготовка авторизации…') : '')
        try {
          const value = unwrap(await control('account', { action }))
          if (!alive.current || operation !== actionVersion.current) return
          setSnapshot(value.snapshot)
          setMessage(value.message ?? '')
          if (value.authorizationUrl) setAuthUrl(value.authorizationUrl)
          else if (action !== 'login') setAuthUrl(undefined)
        } catch (error) {
          if (alive.current && operation === actionVersion.current) setMessage(error instanceof Error ? error.message : String(error))
        } finally { if (alive.current && operation === actionVersion.current) setBusy(false) }
      }
      const phase = snapshot?.phase
      const stage = snapshot?.connectionStage
      const connecting = busy || stage === 'preparing' || stage === 'finishing' || phase === 'pending-login'
      const dotColor = phase === 'signed-in' ? '#22c55e' : connecting ? '#eab308' : phase === 'login-failed' ? '#ef4444' : '#94a3b8'
      const phaseLabel = t(phase === 'signed-in' ? 'Прокси-аккаунт подключён' : stage === 'finishing' ? 'Завершение входа…' : stage === 'preparing' ? 'Проверка состояния входа…' : phase === 'pending-login' ? 'Ожидание авторизации в браузере…' : phase === 'login-failed' ? 'Ошибка входа' : busy ? 'Подключение…' : 'Не подключено')
      return h('div', { style: { display: 'grid', gap: '12px' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', padding: '12px 14px', borderRadius: '12px', background: dotColor + '1a', border: '1px solid ' + dotColor + '47' } },
          h('span', { 'aria-hidden': true, style: { width: '30px', height: '30px', borderRadius: '50%', background: dotColor, color: phase === 'pending-login' ? '#1f1300' : '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '14px', fontWeight: 700, flex: 'none' } }, phase === 'signed-in' ? '✓' : phase === 'login-failed' ? '×' : '!'),
          h('div', { style: { minWidth: 0, flex: 1 } },
            h('div', { style: { fontSize: '14px', fontWeight: 700, lineHeight: 1.25 } }, phaseLabel + (snapshot?.email ? ` (${snapshot.email})` : '') + (snapshot?.source === 'cli-import' ? t(' · импортировано из официального CLI') : '')),
            h('p', { role: 'status', style: { fontSize: '11.5px', lineHeight: 1.45, opacity: .75, margin: '2px 0 0', overflowWrap: 'anywhere' } }, t(message || snapshot?.message || '')))),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
          h('button', { type: 'button', style: phase === 'signed-in' ? ACTION : PRIMARY, disabled: disabled || connectDisabled || connecting || phase === 'signed-in', onClick: () => act('login') }, t(connecting ? 'Подключение…' : 'Подключить прокси-аккаунт')),
          connecting ? h('button', { type: 'button', style: ACTION, disabled, onClick: () => act('cancel') }, t('Отменить вход')) : null,
          phase === 'signed-in' ? h('button', { type: 'button', style: ACTION, disabled: disabled || busy, onClick: () => act('logout') }, t('Выйти')) : null),
        authUrl && stage !== 'finishing' ? h('div', { style: { display: 'grid', gap: '6px', justifyItems: 'start' } },
          h('a', { href: authUrl, target: '_blank', rel: 'noopener noreferrer', style: { ...PRIMARY, textDecoration: 'none', display: 'inline-flex', alignItems: 'center' } }, t('Открыть страницу авторизации Google')),
          h('small', { style: { fontSize: '11px', opacity: .65, lineHeight: 1.5 } }, t('Выполните авторизацию на устройстве, где запущен DSH (действует 5 минут).'))) : null,
        phase === 'pending-login' && stage !== 'finishing' && !authUrl && !busy ? h('p', { role: 'status', style: { fontSize: '11.5px', margin: 0, opacity: .7 } }, t('Страница авторизации открыта; если её не видно, отмените и повторите.')) : null,
        h('p', { style: { opacity: .6, fontSize: '11.5px', lineHeight: 1.5, margin: 0 } }, t('Генерация и квота тарифа идут через этот аккаунт · agy CLI не нужен · ACP отключён')))
    }

    function AntigravitySettingsCard(props) {
      const remote = props.remote
      const [account, setAccount] = React.useState(undefined)
      const [models, setModels] = React.useState([])
      const [modelBusy, setModelBusy] = React.useState(false)
      const [modelMessage, setModelMessage] = React.useState('')
      const alive = React.useRef(true)
      const modelVersion = React.useRef(0)
      const accountVersion = React.useRef(0)
      const polling = React.useRef(false)
      const manualModelPull = React.useRef(false)
      const pullModels = React.useCallback(async (force = false) => {
        if (!props.control || manualModelPull.current) return
        if (force) manualModelPull.current = true
        const version = ++modelVersion.current
        setModelBusy(true)
        if (force) setModelMessage(t('Загрузка каталога моделей…'))
        try {
          const value = unwrap(await props.control('models', force ? { force: true } : undefined))
          if (!alive.current || version !== modelVersion.current) return
          setModels(value.models ?? [])
          setModelMessage(value.status === 'error' ? t(value.message) : '')
        } catch (error) { if (alive.current && version === modelVersion.current) setModelMessage(error instanceof Error ? error.message : String(error)) }
        finally {
          if (force) manualModelPull.current = false
          if (alive.current && version === modelVersion.current) setModelBusy(false)
        }
      }, [props.control])
      const accountAction = React.useCallback(async (action = 'status') => {
        if (!props.control) return
        if (action === 'status' && polling.current) return
        polling.current = true
        const version = ++accountVersion.current
        try {
          const value = unwrap(await props.control('account', { action }))
          if (alive.current && version === accountVersion.current) setAccount(value)
        } catch (error) { if (alive.current && version === accountVersion.current) setAccount({ state: 'error', message: error instanceof Error ? error.message : String(error) }) }
        finally { polling.current = false }
      }, [props.control])
      React.useEffect(() => {
        alive.current = true
        void accountAction('status')
        void pullModels(false)
        return () => { alive.current = false; ++modelVersion.current; ++accountVersion.current }
      }, [accountAction, pullModels])
      React.useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void accountAction('status')
        }, 2000)
        return () => clearInterval(timer)
      }, [accountAction])
      React.useEffect(() => {
        if (account?.state === 'connected' || account?.runtime?.modelCatalogRevision !== undefined) void pullModels(false)
      }, [account?.state, account?.runtime?.modelCatalogRevision, pullModels])
      const [view, setView] = React.useState(undefined)
      const [registered, setRegistered] = React.useState(undefined)
      const [draft, setDraft] = React.useState({})
      const [status, setStatus] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [writable, setWritable] = React.useState(false)
      const [saving, setSaving] = React.useState(false)
      const [dirtyKeys, setDirtyKeys] = React.useState([])
      const [conflicts, setConflicts] = React.useState([])
      const [savedProxyMode, setSavedProxyMode] = React.useState(false)
      // Разделы настроек. Неактивные страницы только скрываются, но не размонтируются: черновик, сохранение и тесты покрытия зависят от постоянно смонтированных полей.
      const [settingsPage, setSettingsPage] = React.useState('connection')
      const settingsVersion = React.useRef(0)
      const savingRef = React.useRef(false)
      const refreshAfterSave = React.useRef(false)
      const baseline = React.useRef({})
      const dirty = React.useRef(new Set())
      const draftRef = React.useRef(draft)
      draftRef.current = draft
      const effectiveProxyMode = account?.generationMode ? account.generationMode.requested === 'proxy' : savedProxyMode
      const activeModeRef = React.useRef(effectiveProxyMode)
      activeModeRef.current = effectiveProxyMode
      React.useEffect(() => { props.readQuota?.observeMode?.(effectiveProxyMode ? PROXY_PROVIDER : PROVIDER) }, [effectiveProxyMode, props.readQuota])
      const proxyUnavailable = savedProxyMode && account?.generationMode?.proxyRouterReady === false
      const previousProxyAccount = React.useRef(undefined)
      const onProxyAccountChanged = React.useCallback((snapshot) => {
        const previous = previousProxyAccount.current
        previousProxyAccount.current = snapshot
        const identityChanged = previous?.revision !== snapshot.revision
        const connected = snapshot.phase === 'signed-in' && previous?.phase !== 'signed-in'
        const signedOut = snapshot.phase === 'signed-out' && previous?.phase === 'signed-in'
        props.readQuota?.observeProxyAccount?.(snapshot)
        if (savedProxyMode && (connected || signedOut || (identityChanged && !snapshot.connectionStage))) void pullModels(true)
        void accountAction('status')
      }, [savedProxyMode, pullModels, accountAction, props.readQuota])
      React.useEffect(() => {
        let current = true
        Promise.resolve().then(() => remote?.llm?.listProviders?.()).then(unwrap).then((providers) => {
          if (current && alive.current && Array.isArray(providers)) setRegistered(providers.some((row) => row?.id === (effectiveProxyMode ? PROXY_PROVIDER : PROVIDER)))
        }).catch(() => { if (current && alive.current) setRegistered(false) })
        return () => { current = false }
      }, [effectiveProxyMode, remote])

      const editField = React.useCallback((key, value) => {
        if (savingRef.current) return
        const next = { ...draftRef.current, [key]: value }
        draftRef.current = next
        if (value === baseline.current[key]) dirty.current.delete(key)
        else dirty.current.add(key)
        setDirtyKeys([...dirty.current])
        setConflicts((previous) => previous.filter((field) => field !== key))
        setDraft(next)
      }, [])

      /**
       * Настройка одной модели: собирается в целый modelOverrides и передаётся общему пути редактирования,
       * поэтому черновик, конфликты и отправка только изменённых полей ведут себя так же, как у остальных полей.
       */
      const editOverride = React.useCallback((id, patch) => {
        if (savingRef.current) return
        const current = overrideFor(draftRef.current[OVERRIDES_KEY], id)
        const merged = canonicalOverride({ ...current, ...patch })
        const overrides = canonicalOverrides(draftRef.current[OVERRIDES_KEY])
        if (Object.keys(merged).length === 0) delete overrides[id]
        else overrides[id] = merged
        const value = overrides
        const next = { ...draftRef.current, [OVERRIDES_KEY]: value }
        draftRef.current = next
        if (sameOverrides(value, baseline.current[OVERRIDES_KEY])) dirty.current.delete(OVERRIDES_KEY)
        else dirty.current.add(OVERRIDES_KEY)
        setDirtyKeys([...dirty.current])
        setConflicts((previous) => previous.filter((field) => field !== OVERRIDES_KEY))
        setDraft(next)
      }, [])

      const reload = React.useCallback(async (preserveStatus = false) => {
        const version = ++settingsVersion.current
        // Общая страховка синхронной части: remote.<ns> — прокси-свойство, и без inject бросает даже чтение;
        // здесь это превращается в читаемую ошибку внутри карточки и не выходит наружу в settings.section.
        try {
          if (!remote?.settings?.describe) {
            setStatus({ kind: 'error', text: t('Хост не предоставляет settings.describe — редактирование настроек здесь недоступно') })
            setLoading(false)
            return
          }
          setLoading(true)
          const described = Promise.resolve(remote.settings.describe()).then(unwrap)
          const providers = Promise.resolve(remote.llm?.listProviders?.())
            .then((value) => unwrap(value))
            .catch(() => [])
            .then((rows) => (Array.isArray(rows) ? rows : []))
          const [settings, rows] = await Promise.all([described, providers])
          if (!alive.current || version !== settingsVersion.current) return
          const namespaces = Array.isArray(settings?.namespaces) ? settings.namespaces : []
          // Сопоставляем только по точному namespace: откат по полям попадёт в чужую конфигурацию, а
          // revision для сохранения должен быть из того же документа (как в dsh-proxy того же профиля).
          const found = namespaces.find((item) => item?.ns === ENTRY_ID)
          setView(found ?? null)
          const current = found?.value && typeof found.value === 'object' ? found.value : {}
          const activeProvider = activeModeRef.current ? PROXY_PROVIDER : PROVIDER
          setSavedProxyMode(current.proxyMode === true)
          const server = Object.fromEntries(FIELDS.map((field) => [field.key, field.checkbox
            ? (field.defaultChecked ? current[field.key] !== false : current[field.key] === true)
            : field.lines ? (Array.isArray(current[field.key]) ? current[field.key].join('\n') : current[field.key] ?? '')
              : current[field.key] ?? field.defaultValue ?? '']))
          // Вся map участвует как одно поле; сравнение после нормализации, чтобы порядок ключей или
          // «явная запись значения по умолчанию» не считались несохранёнными изменениями.
          server[OVERRIDES_KEY] = canonicalOverrides(current[OVERRIDES_KEY])
          const changed = []
          const next = { ...server }
          for (const key of dirty.current) {
            const same = key === OVERRIDES_KEY
              ? sameOverrides(draftRef.current[key], server[key])
              : draftRef.current[key] === server[key]
            if (same) dirty.current.delete(key)
            else {
              next[key] = draftRef.current[key]
              const beforeSame = key === OVERRIDES_KEY
                ? sameOverrides(baseline.current[key], server[key])
                : baseline.current[key] === server[key]
              if (!beforeSame) changed.push(key)
            }
          }
          baseline.current = server
          draftRef.current = next
          setDraft(next)
          setDirtyKeys([...dirty.current])
          setConflicts((previous) => [...new Set([...previous.filter((key) => dirty.current.has(key)), ...changed])])
          setWritable(settings?.writable === true)
          setRegistered(rows.some((row) => row?.id === activeProvider))
          if (!found) setStatus({ kind: 'error', text: t('Хост пока не предоставил редактируемые настройки Antigravity ACP. Убедитесь, что версии плагинов хоста и клиента совпадают, перезагрузите плагин и обновите настройки.') })
          else if (!preserveStatus) setStatus(null)
        } catch (cause) {
          if (alive.current && version === settingsVersion.current) setStatus({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) })
        } finally {
          if (alive.current && version === settingsVersion.current) setLoading(false)
        }
      }, [remote])

      const save = React.useCallback(async () => {
        if (!view || !writable || loading || savingRef.current || dirty.current.size === 0) return
        const invalid = FIELDS.find((field) => field.numeric && dirty.current.has(field.key)
          && (!Number.isSafeInteger(draftRef.current[field.key]) || draftRef.current[field.key] < (field.min ?? 0) || (field.max !== undefined && draftRef.current[field.key] > field.max)))
        if (invalid) {
          setStatus({ kind: 'error', text: invalid.max === undefined
            ? t('{label}: целое число не меньше {min}.', { label: t(invalid.label), min: invalid.min ?? 0 })
            : t('{label}: целое число от {min} до {max}.', { label: t(invalid.label), min: invalid.min, max: invalid.max }) })
          return
        }
        savingRef.current = true
        setSaving(true)
        setStatus({ kind: 'busy', text: t('Сохранение…') })
        // Отправляются только изменённые пользователем поля, пустая строка — тоже изменение; нередактированные берут свежее значение сервера.
        // modelOverrides — одно поле-целиком-map, отправляется так же.
        const ops = [...FIELDS.map((field) => field.key), OVERRIDES_KEY]
          .filter((key) => dirty.current.has(key))
          .map((key) => {
            const field = FIELDS.find((entry) => entry.key === key)
            const value = field?.lines ? String(draftRef.current[key] ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : draftRef.current[key]
            return { op: 'set', path: [key], value }
          })
        try {
          unwrap(await remote.settings.mutate(ENTRY_ID, ops, view.revision))
          if (!alive.current) return
          for (const operation of ops) {
            const key = operation.path[0]
            const field = FIELDS.find((entry) => entry.key === key)
            const currentValue = field?.lines ? String(draftRef.current[key] ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : draftRef.current[key]
            if (JSON.stringify(currentValue) === JSON.stringify(operation.value)) dirty.current.delete(key)
          }
          setDirtyKeys([...dirty.current])
          setConflicts([])
          setStatus({ kind: 'ok', text: ops.some((operation) => operation.path[0] === 'proxyMode')
            ? t('Сохранено, режим переключён; выберите соответствующую модель в диалоге.')
            : t('Сохранено; текущие сессии не прерываются.') })
          await reload(true)
          void accountAction('status')
          void pullModels(true)
        } catch (cause) {
          if (!alive.current) return
          setStatus({ kind: 'error', text: cause instanceof Error ? cause.message : String(cause) })
          // При конфликте ревизии синхронизируем новую базу, но сохраняем черновик, чтобы пользователь проверил и сохранил снова.
          await reload(true)
        } finally {
          savingRef.current = false
          if (alive.current) {
            setSaving(false)
            if (refreshAfterSave.current) { refreshAfterSave.current = false; void reload(true) }
          }
        }
      }, [loading, writable, remote, reload, view, accountAction, pullModels])

      React.useEffect(() => {
        reload()
        const off = remote?.$on?.('settings/document-updated', (ns) => {
          if (!ns || ns === ENTRY_ID) {
            if (savingRef.current) refreshAfterSave.current = true
            else void reload()
          }
        })
        return () => {
          ++settingsVersion.current
          if (typeof off === 'function') off()
        }
      }, [reload, remote])

      // Записи каталога и настроенные ID, которых временно нет в каталоге: редактируемая привязка не должна исчезать при обновлении каталога.
      const rows = modelRows(models, draft[OVERRIDES_KEY])
      const editingDisabled = loading || saving || !view || !writable
      const connectionSettingsDirty = dirtyKeys.some(key => key === 'proxyUrl' || key === 'proxyBypass')
      const discardDraft = () => {
        if (savingRef.current) return
        dirty.current.clear()
        draftRef.current = { ...baseline.current }
        setDraft(draftRef.current)
        setDirtyKeys([])
        setConflicts([])
        setStatus({ kind: 'ok', text: t('Несохранённые изменения отменены.') })
      }

      const connection = connectionStatus(account, registered)
      const fieldsFor = (group) => FIELDS.filter((field) => field.group === group
        && (!effectiveProxyMode || !field.acpOnly)
        && (effectiveProxyMode || !field.proxyOnly))
      const fieldProps = { draft, dirtyKeys, conflicts, disabled: editingDisabled, editField }
      const pageStyle = (id) => ({ display: settingsPage === id ? 'flex' : 'none', flexDirection: 'column', gap: '14px' })
      const pageButton = (id, label) => h('button', {
        type: 'button', role: 'tab', 'aria-selected': settingsPage === id, 'aria-controls': 'agy-settings-page-' + id,
        className: 'agy-tab',
        onClick: () => setSettingsPage(id),
      }, label)
      const busy = ['connecting', 'cancelling'].includes(account?.state) || runtimeBusy(account?.runtime)
      const readonly = !loading && view && !writable
      const saveVisible = dirtyKeys.length > 0 || loading || readonly || conflicts.length > 0 || Boolean(status)
      const modeColor = registered === false ? '#ef4444' : effectiveProxyMode ? '#eab308' : connection.color

      return h('div', { className: 'antigravity-settings-card', style: { padding: '6px 2px 24px', display: 'flex', flexDirection: 'column', gap: '14px', maxWidth: '760px', margin: '0 auto', boxSizing: 'border-box', lineHeight: 1.5 } },
        h('header', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 } },
            h('h2', { style: { margin: 0, fontSize: '20px', fontWeight: 700, lineHeight: 1.2, letterSpacing: '-.02em' } }, 'Antigravity ACP'),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '12px', opacity: .68 } },
              h(StatusDot, { color: modeColor }),
              h('span', null, t(registered === false ? 'Маршрут не зарегистрирован' : effectiveProxyMode ? 'Режим прокси' : 'Режим ACP')),
              !effectiveProxyMode ? h('span', null, '· ' + connection.label) : null))),
        h('div', { role: 'region', 'aria-label': t('Действия сохранения настроек'), style: { position: 'sticky', top: 0, zIndex: 20, flexShrink: 0, margin: '-6px -6px 0', padding: '6px 0', display: saveVisible ? 'grid' : 'none', gap: '6px', background: 'var(--dsh-surface, Canvas)' } },
          h('div', { style: { display: 'grid', gap: '6px', padding: '10px 14px', borderRadius: '12px', backdropFilter: 'blur(12px)', border: dirtyKeys.length ? '1px solid rgba(59,130,246,.35)' : '1px solid var(--agy-line)', background: dirtyKeys.length ? 'rgba(59,130,246,.12)' : 'color-mix(in srgb, currentColor 6%, transparent)' } },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' } },
            h('button', { type: 'button', onClick: save, disabled: editingDisabled || dirtyKeys.length === 0, style: { ...PRIMARY, minHeight: '30px', padding: '4px 12px' } }, t(saving ? 'Сохранение…' : 'Сохранить')),
            dirtyKeys.length ? h('button', { type: 'button', disabled: loading || saving, onClick: discardDraft, style: { ...ACTION, minHeight: '30px', padding: '4px 10px' } }, t('Отменить')) : null,
            h('span', { role: 'status', 'aria-live': 'polite', style: { fontSize: '12px', opacity: .72 } }, dirtyKeys.length ? t('{count} не сохранено', { count: dirtyKeys.length }) : loading ? t('Чтение…') : readonly ? t('Настройки только для чтения') : ''),
            h('button', { type: 'button', title: t('Перечитать настройки, сохранив черновик'), disabled: loading || saving, onClick: () => reload(), style: { ...ACTION, minHeight: '30px', padding: '4px 9px', borderColor: 'transparent', background: 'transparent', opacity: .72, marginLeft: 'auto' } }, t(loading ? 'Обновление…' : 'Обновить'))),
          conflicts.length ? h('p', { role: 'alert', style: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--agy-warn-text, #ca8a04)' } }, t('Следующее было обновлено в другом месте, ваш ввод сохранён: ') + conflicts.map((key) => t(key === OVERRIDES_KEY ? OVERRIDES_LABEL : FIELDS.find((field) => field.key === key)?.label ?? key)).join(t(', '))) : null,
          h(StatusNotice, { status }))),

        connectionSettingsDirty ? h(StatusNotice, { status: { kind: 'busy', text: t('Сначала сохраните сетевые настройки, затем подключайтесь или входите.') } }) : null,
        proxyUnavailable ? h(StatusNotice, { status: { kind: 'error', text: t('Маршрутизатор прокси не готов, ACP остаётся отключённым. Включите компонент Antigravity Proxy Router.') } }) : null,
        h('div', { role: 'tablist', 'aria-label': t('Разделы настроек'), className: 'agy-tabs' },
          pageButton('connection', t('Подключение')),
          pageButton('models', t('Модели')),
          pageButton('quota', t('Квота')),
          pageButton('advanced', t('Дополнительно'))),

        h('div', { id: 'agy-settings-page-connection', role: 'tabpanel', style: pageStyle('connection') },
          h('section', { 'aria-label': t('Режим работы') },
            h(SectionHeading, { title: t('Режим работы') }),
            h('div', { style: PANEL },
              h(SettingsFields, { ...fieldProps, fields: fieldsFor('mode') }),
              dirtyKeys.includes('proxyMode') ? h('p', { role: 'status', style: { margin: '8px 0 0', fontSize: '11.5px', color: 'var(--agy-warn-text, #ca8a04)' } }, t('После сохранения переключится в режим «{mode}»', { mode: t(draft.proxyMode ? 'Режим прокси' : 'Режим ACP') })) : null)),
          effectiveProxyMode
            ? h('section', { 'aria-label': t('Прокси-аккаунт') },
              h(SectionHeading, { title: t('Прокси-аккаунт') }),
              h('div', { style: PANEL },
                h(ProxyAccountPanel, { control: props.proxyControl, onAccountChanged: onProxyAccountChanged, disabled: !props.proxyControl || !view || !writable, connectDisabled: editingDisabled || connectionSettingsDirty })))
            : h('section', { 'aria-label': t('Подключение аккаунта') },
              h(SectionHeading, { title: t('Аккаунт и подключение ACP') }),
              h('div', { style: PANEL },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', padding: '12px 14px', borderRadius: '12px', background: connection.color + '1a', border: '1px solid ' + connection.color + '47', marginBottom: '12px' } },
                  h('span', { 'aria-hidden': true, style: { width: '30px', height: '30px', borderRadius: '50%', background: connection.color, color: connection.busy ? '#1f1300' : '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '14px', fontWeight: 700, flex: 'none' } }, connection.ready ? '✓' : connection.error ? '×' : '!'),
                  h('div', { style: { minWidth: 0, flex: 1 } },
                    h('div', { style: { fontSize: '14px', fontWeight: 700, lineHeight: 1.25 } }, connection.label),
                    h('p', { role: 'status', style: { fontSize: '11.5px', lineHeight: 1.45, opacity: .75, overflowWrap: 'anywhere', margin: '2px 0 0' } }, connection.description))),
                h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
                  h('button', { type: 'button', style: PRIMARY, disabled: !props.control || busy || connectionSettingsDirty, onClick: () => accountAction('login') }, t(account?.state === 'connecting' ? 'Подключение…' : 'Подключиться / войти в ACP')),
                  h('button', { type: 'button', style: ACTION, disabled: !props.control || busy || connection.ready || connectionSettingsDirty, onClick: () => accountAction('warmup') }, t(connection.ready ? 'Прогрет' : 'Прогреть сейчас')),
                  ['connecting', 'cancelling'].includes(account?.state) ? h('button', { type: 'button', style: ACTION, disabled: account?.state === 'cancelling', onClick: () => accountAction('cancel') }, t(account?.state === 'cancelling' ? 'Отмена…' : 'Отменить подключение')) : null)))),

        h('div', { id: 'agy-settings-page-models', role: 'tabpanel', style: pageStyle('models') },
          h('section', { 'aria-label': t('Список моделей') },
            h(SectionHeading, { title: t('Модели'),
              action: h('button', { type: 'button', title: t('Обновить каталог моделей'), 'aria-label': t('Обновить каталог моделей'), 'aria-busy': modelBusy || undefined, style: { ...ACTION, minHeight: '26px', padding: '3px 10px', flex: '0 0 auto', whiteSpace: 'nowrap' }, disabled: modelBusy || !props.control, onClick: () => pullModels(true) }, t(modelBusy ? 'Обновление…' : 'Обновить')) }),
            h(ModelOverrideList, { rows, overrides: draft[OVERRIDES_KEY], disabled: editingDisabled, onEdit: editOverride }),
            modelMessage ? h('p', { role: 'status', style: { fontSize: '11.5px', lineHeight: 1.5, opacity: .66, margin: '6px 0 0', overflowWrap: 'anywhere' } }, t(modelMessage)) : null)),

        h('div', { id: 'agy-settings-page-quota', role: 'tabpanel', style: pageStyle('quota') },
          h(SettingsQuotaPanel, { readQuota: props.readQuota, source: effectiveProxyMode ? PROXY_PROVIDER : PROVIDER,
            accountRevision: effectiveProxyMode ? previousProxyAccount.current?.revision : undefined,
            cliQuotaOn: (dirtyKeys.includes('cliQuotaEnabled') ? baseline.current.cliQuotaEnabled : draft.cliQuotaEnabled) === true,
            cliQuotaDirty: dirtyKeys.includes('cliQuotaEnabled') }),
          h('section', { 'aria-label': t('Источник квоты') },
            h(SectionHeading, { title: t('Квота CLI (необязательно)') }),
            h('div', { style: PANEL },
              h(SettingsFields, { ...fieldProps, fields: fieldsFor('quota') })))),

        h('div', { id: 'agy-settings-page-advanced', role: 'tabpanel', style: pageStyle('advanced') },
          !effectiveProxyMode ? h('section', { 'aria-label': t('Основные настройки') },
            h(SectionHeading, { title: t('Предпочтения сессий') }),
            h('div', { style: PANEL },
              h(SettingsFields, { ...fieldProps, fields: fieldsFor('general') }))) : null,
          h(SettingsGroup, { title: t('Сеть и CLI'), fields: fieldsFor('network'), fieldProps, open: effectiveProxyMode }),
          !effectiveProxyMode ? h(SettingsGroup, { title: t('Сессии и процесс'), fields: fieldsFor('advanced'), fieldProps }) : null,
          !effectiveProxyMode ? h(PlainConfigDisclosure, { labels: PLAIN_FIELD_LABELS }) : null,
          !effectiveProxyMode ? h('details', { className: 'agy-fold', style: { border: '1px solid var(--agy-line)', borderRadius: '10px', background: 'color-mix(in srgb, currentColor 3%, transparent)', padding: '8px 12px' }, 'aria-label': t('Диагностика подключения') },
            h('summary', { style: SUMMARY },
              h('span', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                h(StatusDot, { color: connection.color }),
                h('span', { style: { fontSize: '12.5px', fontWeight: 550 } }, t('Диагностика подключения'))),
              h('small', { style: { fontSize: '11px', opacity: .58 } }, t('Состояние, параллельность и тайминги'))),
            h('div', { style: { marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--agy-line)' } },
              account?.runtime ? RuntimeDetails({ runtime: account.runtime }) : h('p', { style: { margin: 0, fontSize: '12px', opacity: .6 } }, t('Детали работы появятся после подключения.')))) : null))
    }

    /**
     * Индикатор квоты: появляется, только когда модель текущей сессии относится к antigravity-acp; позиция —
     * `conversation.input.right` (в InputBar хоста он рендерится перед выбором модели,
     * то есть слева от выбора провайдера). Данные читаются через remote.agyQuota.read хоста.
     */
    const PILL_ID = 'antigravity-quota'

    const TRACK = 'rgba(128,128,128,.22)'
    const CARD = { padding: '10px 12px', borderRadius: '10px', background: 'rgba(128,128,128,.07)' }
    const PANEL = { padding: '12px 14px', borderRadius: '12px', border: '1px solid color-mix(in srgb, currentColor 12%, transparent)', background: 'color-mix(in srgb, currentColor 4%, transparent)' }
    const SUMMARY = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', cursor: 'pointer', listStyle: 'none' }
    const ACTION = { padding: '4px 12px', minHeight: '30px', borderRadius: '8px', border: '1px solid color-mix(in srgb, currentColor 20%, transparent)', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '12.5px', fontWeight: 500, cursor: 'pointer' }
    const PRIMARY = { ...ACTION, background: '#3b82f6', border: '1px solid #3b82f6', color: '#fff', fontWeight: 500 }
    const GROUPS = [{ key: 'gemini', name: 'Gemini' }, { key: 'claude', name: 'Claude / GPT' }, { key: 'argon', name: 'Gemini 4 Argon' }]
    function groupKey(name) {
      const text = String(name ?? '').toLowerCase()
      if (/\bargon\b/.test(text)) return 'argon'
      if (/\bgemini\b/.test(text)) return 'gemini'
      if (/\b(claude|gpt)\b/.test(text)) return 'claude'
      return undefined
    }
    function modelGroup(model) {
      const id = String(model ?? '').toLowerCase().replace(/^antigravity-/, '')
      if (/^gemini-/.test(id) && /(?:^|-)argon(?:-|$)/.test(id)) return 'argon'
      if (/^gemini-/.test(id)) return 'gemini'
      if (/^(claude|gpt)-/.test(id)) return 'claude'
      return undefined
    }
    function quotaGroups(data) {
      const groups = Array.isArray(data?.groups) ? data.groups : []
      return GROUPS.map((entry) => ({ ...entry, buckets: groups.filter((g) => groupKey(g.name) === entry.key).flatMap((g) => g.buckets ?? []) }))
        .concat(groups.filter((g) => !groupKey(g.name)).map((g, i) => ({ ...g, key: 'other-' + i })))
    }
    function percentage(bucket) {
      return Number.isFinite(bucket?.remainingPct) ? Math.max(0, Math.min(100, bucket.remainingPct)) : undefined
    }
    function tone(bucket, stale) {
      const value = percentage(bucket)
      if (bucket?.disabled || value === undefined) return '#94a3b8'
      if (value <= 10) return '#ef4444'
      if (value <= 25) return '#f97316'
      if (value <= 50 || stale) return '#eab308'
      return '#22c55e'
    }
    function windowName(bucket) {
      return t(({ '5h': '5 часов', weekly: 'Неделя', '7d': 'Неделя' })[bucket.window] ?? bucket.window ?? bucket.name ?? 'Окно квоты')
    }
    function resetCountdown(value) {
      const seconds = Math.ceil((Date.parse(value) - Date.now()) / 1000)
      if (!Number.isFinite(seconds)) return t('Время сброса не указано')
      if (seconds <= 0) return t('Время сброса прошло, ожидается обновление')
      const minutes = Math.ceil(seconds / 60)
      if (minutes >= 1440) return t('Сброс через {days} д {hours} ч', { days: Math.floor(minutes / 1440), hours: Math.floor(minutes % 1440 / 60) })
      if (minutes >= 60) return t('Сброс через {hours} ч {minutes} мин', { hours: Math.floor(minutes / 60), minutes: minutes % 60 })
      return t('Сброс через {minutes} мин', { minutes })
    }
    function remainingBar(bucket, compact, stale, label, compactHeight = 4) {
      const pct = percentage(bucket)
      const unknown = pct === undefined || bucket.disabled
      return h('span', {
        role: 'progressbar', 'aria-label': label,
        'aria-valuemin': 0, 'aria-valuemax': 100,
        ...(unknown ? { 'aria-valuetext': t(bucket.disabled ? 'Отключено' : 'Квота неизвестна') } : { 'aria-valuenow': pct }),
        style: { display: 'block', width: compact ? '34px' : '100%', height: compact ? compactHeight + 'px' : '4px', borderRadius: '99px', overflow: 'hidden', background: TRACK },
      }, h('span', { style: { display: 'block', height: '100%', width: unknown ? '100%' : pct + '%', opacity: unknown ? .35 : 1, borderRadius: '99px', background: tone(bucket, stale) } }))
    }
    function useQuota(readQuota, enabled = true, source, model, accountRevision) {
      const [data, setData] = React.useState(null)
      const [refreshing, setRefreshing] = React.useState(false)
      const version = React.useRef(0)
      const currentSource = React.useRef(source)
      const currentModel = React.useRef(model)
      const manual = React.useRef(false)
      currentModel.current = model
      const update = React.useCallback((value) => setData(value), [])
      const load = React.useCallback((force = false) => {
        if (!enabled || !readQuota || manual.current) return Promise.resolve()
        const current = ++version.current
        manual.current = force
        if (force) setRefreshing(true)
        return Promise.resolve().then(() => readQuota(force, source, model)).then(unwrap).then((value) => {
          if (current === version.current) update(value)
        }).catch((error) => {
          if (current === version.current) {
            const message = error instanceof Error ? error.message : String(error)
            setData((previous) => previous?.status === 'ok'
              ? { ...previous, stale: true, staleReason: message }
              : { status: 'error', groups: [], error: { message } })
          }
        }).finally(() => { if (current === version.current) { manual.current = false; setRefreshing(false) } })
      }, [readQuota, enabled, update, source, model])
      React.useEffect(() => {
        currentSource.current = source
        manual.current = false
        setData(null)
        setRefreshing(false)
        if (!enabled || !readQuota) { setData(null); return undefined }
        void load(false)
        const off = readQuota.subscribe?.((value, origin) => {
          if (origin !== undefined && origin !== source) return
          if (value?.requestedModel !== undefined && value.requestedModel !== currentModel.current) return
          if (value === null) {
            ++version.current; manual.current = false; update(null); setRefreshing(false)
            void load(false)
            return
          }
          if (manual.current) return
          ++version.current; update(value); setRefreshing(false)
        })
        const timer = setInterval(() => { if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void load(false) }, 15_000)
        return () => { ++version.current; clearInterval(timer); off?.() }
      }, [load, enabled, readQuota, update, source, model, accountRevision])
      return { data: currentSource.current === source ? data : null, refreshing, load }
    }
    function CreditsDetails({ credits, pending }) {
      // Скрываем только состояние «не включено»; если переключатель включён, а CLI нет, он не поддерживается или upstream не дал данных —
      // это диагностируемая неисправность: её нужно показывать, а не глотать молча.
      if (credits?.error?.code === 'cli-disabled') return null
      const valid = credits?.status === 'ok' && Number.isSafeInteger(credits.remainingCredits) && credits.remainingCredits >= 0
      const label = valid ? credits.remainingCredits.toLocaleString() : t(pending ? 'Чтение…' : credits?.status === 'error' ? 'Ошибка запроса' : 'Нет данных')
      return h('section', { style: { padding: '9px 0', borderTop: '1px solid color-mix(in srgb, currentColor 12%, transparent)' }, 'aria-label': t('Баланс AI Credits') },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '12px' } },
          h('strong', { style: { fontSize: '12px' } }, 'AI Credits'),
          h('strong', { style: { fontSize: valid ? '17px' : '12px', fontVariantNumeric: 'tabular-nums', color: credits?.stale ? 'var(--agy-warn-text, #ca8a04)' : 'inherit' } }, label)),
        credits?.planName || credits?.updatedAt ? h('div', { style: { display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: '3px 10px', fontSize: '10.5px', opacity: .6, marginTop: '3px' } },
          credits?.planName ? h('span', null, credits.planName) : null,
          credits?.updatedAt ? h('span', null, t(valid ? 'Баланс обновлён {time}' : 'Последний запрос {time}', { time: new Date(credits.updatedAt).toLocaleString() })) : null) : null,
        credits?.stale ? h('p', { role: 'status', style: { margin: '4px 0 0', fontSize: '10.5px', color: 'var(--agy-warn-text, #ca8a04)' } }, t('Кэш баланса · {reason}', { reason: t(credits.staleReason ?? 'Ошибка обновления баланса') })) : null,
        credits?.error?.message ? h('p', { role: credits.status === 'error' ? 'alert' : 'status', style: { margin: '4px 0 0', fontSize: '10.5px', overflowWrap: 'anywhere' } }, t(credits.error.message)) : null)
    }
    function SettingsQuotaPanel({ readQuota, source, accountRevision, cliQuotaOn, cliQuotaDirty }) {
      const { data, refreshing, load } = useQuota(readQuota, true, source, undefined, accountRevision)
      return h('section', { 'aria-label': t('Запрос квоты тарифа') },
        h(SectionHeading, { title: t('Квота тарифа'), description: t(source === PROXY_PROVIDER ? 'Прокси-аккаунт' : 'Аккаунт ACP') + (cliQuotaDirty ? t(' · переключатель CLI не сохранён') : cliQuotaOn ? t(' · доп. запрос через CLI') : ''),
          action: h('button', { type: 'button', style: { ...ACTION, minHeight: '26px', padding: '3px 10px' }, disabled: !readQuota || refreshing, 'aria-busy': refreshing || undefined, onClick: () => load(true) }, t(refreshing ? 'Загрузка…' : 'Запросить квоту')) }),
        h('div', { style: PANEL },
          data && (data.error?.code !== 'not-fetched' || data.credits?.status === 'ok') ? QuotaDetails({ data, refreshing, source }) : h('p', { role: 'status', style: { margin: 0, fontSize: '12px', lineHeight: 1.5, opacity: .65 } }, t(refreshing ? 'Загрузка…' : 'Снимка квоты пока нет'))))
    }
    function QuotaDetails({ data, refreshing, load, model, source, onClose }) {
      const groups = quotaGroups(data)
      const allBuckets = groups.flatMap((g) => g.buckets ?? [])
      const worstPill = quotaPillStatus(data, allBuckets)
      const bannerColor = data?.status === 'error' ? (data.error?.code === 'not-fetched' ? '#94a3b8' : '#ef4444') : data?.stale ? '#eab308' : worstPill.color
      const headerStyle = onClose
        ? { position: 'sticky', top: -14, zIndex: 2, margin: '-14px -14px 0', padding: '14px 14px 8px', background: 'var(--dsh-surface, var(--dsw-alias-bg-layer-1, Canvas))', display: 'flex', gap: '8px', alignItems: 'center', borderBottom: '1px solid color-mix(in srgb, currentColor 12%, transparent)' }
        : { display: 'flex', gap: '8px', alignItems: 'center', paddingBottom: '10px', borderBottom: '1px solid color-mix(in srgb, currentColor 12%, transparent)' }
      return h('div', { style: { display: 'grid', gap: 0 } },
        h('div', { style: headerStyle },
          h('strong', { style: { fontSize: '14px', flex: 1 } }, t('Antigravity · квота тарифа')),
          data?.plan ? h('span', { style: { fontSize: '11px', padding: '2px 8px', background: 'rgba(128,128,128,.12)', borderRadius: '99px' } }, data.plan) : null,
          onClose ? h('button', { type: 'button', 'aria-label': t('Закрыть детали квоты'), onClick: onClose, style: { ...ACTION, padding: '2px 7px', minHeight: '26px', minWidth: '26px', borderColor: 'transparent' } }, '×') : null),
        data?.stale ? h('p', { role: 'status', style: { margin: '8px 0 0', padding: '8px 10px', borderRadius: '10px', background: 'rgba(234,179,8,.10)', border: '1px solid rgba(234,179,8,.28)', color: 'var(--agy-warn-text, #ca8a04)', fontSize: '11.5px' } }, t('Кэшированные данные · {reason}', { reason: t(data.staleReason ?? 'Ошибка обновления') })) : null,
        data?.status === 'error' ? h('p', { role: data.error?.code === 'not-fetched' ? 'status' : 'alert', style: { margin: '8px 0 0', padding: '8px 10px', borderRadius: '10px', background: bannerColor + '1a', border: '1px solid ' + bannerColor + '47', color: data.error?.code === 'not-fetched' ? 'inherit' : '#ef4444', fontSize: '11.5px', overflowWrap: 'anywhere' } }, t(data.error?.message ?? data.error?.text ?? 'Не удалось прочитать квоту')) : null,
        ...groups.map((group) => h('section', { key: group.key, style: { padding: '9px 0', borderBottom: '1px solid color-mix(in srgb, currentColor 12%, transparent)' }, 'aria-label': t('Квота: {name}', { name: group.name }) },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', marginBottom: '7px' } },
            h('strong', { style: { fontSize: '12px' } }, group.name),
            group.key === modelGroup(model) ? h('span', { style: { fontSize: '10px', padding: '1px 6px', borderRadius: '99px', color: '#22c55e', background: 'rgba(34,197,94,.12)', fontWeight: 560 } }, t('Текущая модель')) : null),
          group.buckets.length ? h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '8px' } }, ...group.buckets.map((bucket, index) => {
            const pct = percentage(bucket)
            return h('div', { key: index, style: CARD },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '6px', marginBottom: '4px' } },
                h('span', { style: { fontSize: '11.5px', fontWeight: 600 } }, windowName(bucket)),
                h('strong', { style: { fontSize: bucket.disabled ? '12px' : '16px', fontVariantNumeric: 'tabular-nums' } }, bucket.disabled ? t('Отключено') : pct === undefined ? t('Неизвестно') : Math.round(pct) + '%')),
              remainingBar(bucket, false, data?.stale, t('{name}: остаток квоты за {window}', { name: group.name, window: windowName(bucket) })),
              h('div', { title: bucket.disabled ? bucket.description : bucket.resetTime, style: { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', fontSize: '10.5px', lineHeight: 1.35, opacity: .62, marginTop: '5px' } }, bucket.disabled ? t(bucket.description ?? 'Это окно недоступно') : resetCountdown(bucket.resetTime)))
          })) : h('span', { style: { opacity: .55, fontSize: '11px' } }, t(data ? 'Данные о квоте отсутствуют' : 'Чтение…')))),
        CreditsDetails({ credits: data?.credits, pending: !data }),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', paddingTop: '10px' } },
          h('small', { style: { flex: 1, opacity: .55, minWidth: 0, fontSize: '11px' } }, data?.status === 'ok' && data.updatedAt ? t('Обновлено {time}', { time: new Date(data.updatedAt).toLocaleString() }) : t('Успешных снимков пока нет')),
          load ? h('button', { type: 'button', disabled: refreshing, onClick: () => load(true), style: { padding: '4px 12px', borderRadius: '8px', border: 'none', background: 'rgba(59,130,246,.14)', color: '#3b82f6', font: 'inherit', fontSize: '12px', fontWeight: 500, cursor: 'pointer' } }, t(refreshing ? 'Обновление…' : 'Обновить квоту')) : null))
    }
    /** Компактная полоска остатка и краткий статус повторяют dsh-subusage; данные по-прежнему получает этот плагин. */
    function quotaPillStatus(data, buckets) {
      if (!data) return { short: '', icon: '…', color: '#94a3b8' }
      if (data.error?.code === 'not-fetched') return { short: t('Нет'), icon: '?', color: '#94a3b8' }
      if (data.status === 'error') return { short: t('Ошибка'), icon: '!', color: '#ef4444', tint: true }
      if (data.stale) return { short: t('Кэш'), icon: '!', color: '#eab308', tint: true }
      const usable = buckets.filter(bucket => !bucket.disabled && percentage(bucket) !== undefined)
      if (!usable.length) return { short: t(buckets.some(bucket => bucket.disabled) ? 'Ограничено' : 'Неизвестно'), icon: '?', color: '#94a3b8' }
      const minimum = Math.min(...usable.map(percentage))
      if (minimum === 0) return { short: t('Исчерпано'), color: '#ef4444', tint: true }
      if (minimum <= 10) return { short: t('Мало'), color: '#ef4444', tint: true }
      if (minimum <= 25) return { short: t('Заканчивается'), color: '#f97316', tint: true }
      return { short: '', color: '#22c55e' }
    }
    function AgYQuotaPill({ store, readQuota, proxyControl }) {
      const state = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
      const isAcp = state?.current?.provider === PROVIDER
      const isProxy = state?.current?.provider === PROXY_PROVIDER
      const enabled = isAcp || isProxy
      const model = state?.current?.model
      const quota = useQuota(readQuota, enabled, state?.current?.provider, model)
      const [expanded, setExpanded] = React.useState(false)
      const [position, setPosition] = React.useState(null)
      const root = React.useRef(null)
      const button = React.useRef(null)
      React.useEffect(() => {
        if (!isProxy || !proxyControl) return
        let active = true
        let pending = false
        const check = async () => {
          if (pending) return
          pending = true
          try {
            const value = unwrap(await proxyControl('account', { action: 'status' }))
            if (active) readQuota?.observeProxyAccount?.(value.snapshot)
          } catch { /* Сбой опроса аккаунта не перекрывает результат самого запроса квоты. */ }
          finally { pending = false }
        }
        void check()
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void check()
        }, 3000)
        return () => { active = false; clearInterval(timer) }
      }, [isProxy, proxyControl, readQuota])
      React.useEffect(() => { setExpanded(false) }, [enabled])
      React.useEffect(() => {
        if (!expanded) { setPosition(null); return undefined }
        const reposition = () => {
          if (!button.current?.getBoundingClientRect) return
          const rect = button.current.getBoundingClientRect()
          const viewport = document.documentElement.clientWidth
          const height = window.innerHeight
          const width = Math.min(340, viewport - 24)
          const above = rect.top - 20
          const below = height - rect.bottom - 20
          setPosition({ position: 'fixed', right: 'auto', width,
            left: Math.max(12, Math.min(rect.right - width, viewport - width - 12)),
            ...(above >= Math.min(480, below)
              ? { bottom: height - rect.top + 8, maxHeight: Math.max(32, above) }
              : { bottom: 'auto', top: rect.bottom + 8, maxHeight: Math.max(32, below) }),
          })
        }
        reposition()
        window.addEventListener('resize', reposition)
        window.addEventListener('scroll', reposition, true)
        const outside = (event) => { if (!root.current?.contains(event.target)) setExpanded(false) }
        const key = (event) => { if (event.key === 'Escape') { setExpanded(false); button.current?.focus() } }
        document.addEventListener('pointerdown', outside)
        document.addEventListener('keydown', key)
        return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', key); window.removeEventListener('resize', reposition); window.removeEventListener('scroll', reposition, true) }
      }, [expanded])
      if (!enabled) return null
      const groups = quotaGroups(quota.data)
      const family = modelGroup(quota.data?.routeModel ?? model)
      // Официальный /usage может сообщать только общую квоту Gemini; отдельная группа Argon привязывается, только если она реально есть,
      // чтобы не попасть в заранее созданную пустую группу и не показать ложное «неизвестно».
      const group = groups.find((g) => g.key === family && (family !== 'argon' || g.buckets.length > 0))
        ?? (family === 'argon' ? groups.find((g) => g.key === 'gemini') : undefined)
      const buckets = group?.buckets ?? []
      const pillStatus = quotaPillStatus(quota.data, buckets)
      const miniBuckets = buckets.slice(0, 5)
      const miniHeight = miniBuckets.length <= 1 ? 6 : miniBuckets.length === 2 ? 5 : miniBuckets.length === 3 ? 4 : miniBuckets.length === 4 ? 3 : 2
      const modeTag = t(isProxy ? 'Прокси' : 'ACP')
      const label = quota.data?.error?.code === 'not-fetched' ? t('Снимка квоты пока нет') : quota.data?.status === 'error' ? t('Не удалось прочитать квоту') : !quota.data ? t('Чтение квоты') : !group ? t('Квота не сопоставлена; выберите конкретную модель') : !buckets.length ? t('Квота неизвестна') : buckets.map((b) => windowName(b) + ' ' + (b.disabled ? t('Отключено') : percentage(b) === undefined ? t('Квота неизвестна') : t('Осталось {pct}%', { pct: Math.round(percentage(b)) }))).join(' · ')
      const title = modeTag + ' · ' + String(model ?? t('Модель не выбрана')) + ' · ' + label + (quota.data?.stale ? t(' · кэшированные данные') : '')
      return h('span', { ref: root, className: 'antigravity-usage-pill', 'data-expanded': String(expanded), style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
        h('button', { ref: button, type: 'button', title, 'aria-label': title, 'aria-expanded': expanded, 'aria-haspopup': 'dialog', onClick: () => setExpanded((value) => !value),
          style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '8px', padding: pillStatus.short ? '4px 11px 4px 9px' : '5px 10px', minHeight: '26px', boxSizing: 'border-box', borderRadius: '99px', border: '1px solid ' + (pillStatus.tint ? pillStatus.color + '73' : 'rgba(128,128,128,.3)'), background: pillStatus.tint ? pillStatus.color + '1a' : 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', fontSize: '12px', fontWeight: 600, whiteSpace: 'nowrap', maxWidth: 'min(46vw, 240px)' } },
          miniBuckets.length ? h('span', { style: { display: 'grid', gap: miniBuckets.length <= 2 ? '3px' : '2px', opacity: quota.data?.stale ? .5 : 1 } }, ...miniBuckets.map((b, i) => h('span', { key: i }, remainingBar(b, true, quota.data?.stale, t('{name}: остаток квоты за {window}', { name: group.name, window: windowName(b) }), miniHeight))))
            : h('span', { 'aria-hidden': true, style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '16px', height: '16px', borderRadius: '50%', background: pillStatus.color, color: '#fff', fontSize: '11px' } }, pillStatus.icon),
          pillStatus.short ? h('span', null, pillStatus.short) : null),
        expanded ? h('div', { className: 'antigravity-quota-popover', role: 'dialog', 'aria-label': t('Детали квоты Antigravity'), style: { position: 'absolute', bottom: 'calc(100% + 6px)', right: 0, zIndex: 50, width: 'min(340px, calc(100vw - 24px))', maxHeight: 'min(70vh, calc(100vh - 72px))', overflowY: 'auto', boxSizing: 'border-box', overflowWrap: 'anywhere', padding: '14px', borderRadius: '14px', background: 'var(--dsh-surface, var(--dsw-alias-bg-layer-1, Canvas))', color: 'var(--dsh-text, var(--dsw-alias-label-primary, CanvasText))', border: '1px solid rgba(128,128,128,.28)', boxShadow: '0 12px 32px rgba(0,0,0,.28)', font: '12px/1.5 sans-serif', ...position } },
          QuotaDetails({ ...quota, model, source: state?.current?.provider, onClose: () => { setExpanded(false); button.current?.focus?.() } })) : null)
    }

    /** Тайм-аут для promise: при сбое хоста интерфейс должен показать читаемую ошибку, а не висеть вечно. */
    function withTimeout(promise, ms, message) {
      let timer
      return Promise.race([
        Promise.resolve(promise),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(message)), ms)
        }),
      ]).finally(() => clearTimeout(timer))
    }

    /** Сборка читателя квоты: remote.agyQuota появляется только после регистрации хостом, поэтому короткий опрос ждёт готовности. */
    function makeQuotaReader(scope) {
      const listeners = new Set()
      const epochs = new Map()
      const modelsBySource = new Map()
      let proxyAccountKey
      let mode
      const read = async (force, source, model) => {
        const deadline = Date.now() + 20_000
        for (;;) {
          // **Только `get()`**: обращение `scope.remote.agyQuota` к не-inject-нутому
          // namespace cordis бросит «cannot get property "remote.<ns>" without
          // inject», а это ровно случай этого индикатора (вкладной remote монтируется через $mount и не входит в inject).
          // Эталонная реализация dsh-subusage делает так же: `ctx.get("remote.subUsage")`.
          const service = scope.get('remote.agyQuota')
          const method = force ? 'refresh' : 'read'
          if (service && typeof service[method] === 'function') {
            return await withTimeout(
              service[method]({
                ...(source === PROVIDER ? { source: 'acp' } : source === PROXY_PROVIDER ? { source: 'proxy' } : {}),
                ...(model ? { model } : {}),
              }),
              force ? 60_000 : 5_000,
              t(force ? 'Тайм-аут запроса квоты' : 'Тайм-аут чтения снимка квоты'),
            )
          }
          if (Date.now() >= deadline) {
            throw new Error(t('Служба квоты не готова (на хосте не смонтирован remote.agyQuota)'))
          }
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
      }
      const reader = async (force, source, model) => {
        if (model) modelsBySource.set(source, model)
        const requestedModel = model ?? modelsBySource.get(source)
        const epoch = epochs.get(source) ?? 0
        const value = unwrap(await read(force, source, requestedModel))
        if (epoch !== (epochs.get(source) ?? 0)) throw new Error(t('Аккаунт изменился; запросите квоту заново'))
        for (const listener of listeners) {
          if (source === undefined) listener(value)
          else listener(value, source)
        }
        return value
      }
      reader.subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener) }
      reader.invalidate = (source) => {
        epochs.set(source, (epochs.get(source) ?? 0) + 1)
        for (const listener of listeners) listener(null, source)
      }
      reader.observeProxyAccount = (snapshot) => {
        if (!snapshot) return
        const key = JSON.stringify([snapshot.revision, snapshot.phase === 'signed-in', snapshot.email])
        if (proxyAccountKey !== undefined && key !== proxyAccountKey) {
          proxyAccountKey = key
          reader.invalidate(PROXY_PROVIDER)
        } else proxyAccountKey = key
      }
      reader.observeMode = (source) => {
        if (mode !== undefined && mode !== source) {
          mode = source
          reader.invalidate(PROVIDER)
          reader.invalidate(PROXY_PROVIDER)
        } else mode = source
      }
      return reader
    }

    function makeControlReader(scope) {
      return async (method, request) => {
        if (!['account', 'models'].includes(method)) throw new Error(t('Неподдерживаемая операция с настройками'))
        const deadline = Date.now() + 20_000
        for (;;) {
          const service = scope.get('remote.agyQuota')
          if (typeof service?.[method] === 'function') {
            const pending = service[method](request)
            // Обнаружение каталога может включать холодный старт; тайм-ауты этапов ведёт хост, клиент не вводит более короткий общий предел.
            return method === 'models' ? await pending : await withTimeout(pending, 60_000, t('Тайм-аут операции с настройками, повторите'))
          }
          if (Date.now() >= deadline) throw new Error(t('Служба управления настройками не готова; убедитесь, что версии хоста и клиента совпадают'))
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
      }
    }

    /** Читатель управления прокси-аккаунтом: remote.agyProxyAccount регистрирует строка прокси хоста. */
    function makeProxyControlReader(scope) {
      return async (method, request) => {
        if (method !== 'account') throw new Error(t('Неподдерживаемая операция с прокси-аккаунтом'))
        const deadline = Date.now() + 20_000
        for (;;) {
          const service = scope.get('remote.agyProxyAccount')
          if (typeof service?.account === 'function') {
            return await withTimeout(service.account(request), 60_000, t('Тайм-аут операции с прокси-аккаунтом, повторите'))
          }
          if (Date.now() >= deadline) throw new Error(t('Служба прокси-аккаунта не готова: убедитесь, что включён компонент маршрутизатора прокси (antigravity-proxy-router)'))
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
      }
    }

    /**
     * Объявление remote квоты на стороне клиента.
     *
     * **Вкладной remote нужно один раз явно смонтировать на клиенте** (`ctx.remote.$mount(...)`),
     * иначе `remote.agyQuota` не станет доступным клиенту сервисом — работающий на том же хосте
     * `dsh-subusage` сделан именно так (после `ctx.remote.$mount(subUsageRemote)`
     * вызывается `ctx.get("remote.subUsage")`). Без клиентского монтирования сервис никогда не найдётся.
     *
     * Объявление должно совпадать с `AGY_QUOTA_INVOCATIONS` хоста по полям: id / service / namespace /
     * method / codec параметров и результата (клиент кодирует и декодирует тем же codec).
     */
    const AGY_QUOTA_PACKAGE = 'dsh-bundle-antigravity-host'
    const AGY_QUOTA_SERVICE = 'agyQuota'
    const AGY_PROXY_ACCOUNT_SERVICE = 'agyProxyAccount'

    function strictCodec(typeSymbol, parse) {
      const schema = { parse }
      return { mode: 'strict', typeSymbol, create: () => schema }
    }

    function parseProxyAccountRequest(value) {
      if (value === undefined || value === null) return {}
      if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid AgYProxyAccountRequest')
      if (value.action !== undefined && !['status', 'login', 'cancel', 'logout'].includes(value.action)) throw new TypeError('Invalid AgYProxyAccountRequest.action')
      return value
    }

    function parseProxyAccountResult(value) {
      if (!value || typeof value !== 'object' || typeof value.message !== 'string' || !value.snapshot || typeof value.snapshot !== 'object') throw new TypeError('Invalid AgYProxyAccountResult')
      return value
    }

    function parseQuotaRequest(value) {
      if (value === undefined || value === null) return undefined
      if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid AgYQuotaRequest')
      if (value.force !== undefined && typeof value.force !== 'boolean') throw new TypeError('Invalid AgYQuotaRequest.force')
      if (value.source !== undefined && !['acp', 'proxy'].includes(value.source)) throw new TypeError('Invalid AgYQuotaRequest.source')
      if (value.model !== undefined && (typeof value.model !== 'string' || !value.model.trim())) throw new TypeError('Invalid AgYQuotaRequest.model')
      return value
    }

    function parseQuotaResult(value) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('Invalid AgYQuotaResult')
      if (value.status !== 'ok' && value.status !== 'error') throw new TypeError('Invalid AgYQuotaResult.status')
      if (!Array.isArray(value.groups)) throw new TypeError('Invalid AgYQuotaResult.groups')
      return value
    }

    const AGY_QUOTA_REMOTE = {
      package: AGY_QUOTA_PACKAGE,
      descriptors: [
        ...['read', 'refresh'].map((method) => ({
          id: `${AGY_QUOTA_PACKAGE}#${AGY_QUOTA_SERVICE}/${method}`,
          service: AGY_QUOTA_SERVICE,
          namespace: AGY_QUOTA_SERVICE,
          method,
          invocation: { kind: 'direct' },
          parameters: [
            {
              name: 'request',
              wire: 'request',
              source: 'json',
              acceptsUndefined: true,
              codec: strictCodec(`${AGY_QUOTA_PACKAGE}#AgYQuotaRequest`, parseQuotaRequest),
            },
          ],
          result: strictCodec(`${AGY_QUOTA_PACKAGE}#AgYQuotaResult`, parseQuotaResult),
        })),
        ...['account', 'models'].map((method) => ({
          id: `${AGY_QUOTA_PACKAGE}#${AGY_QUOTA_SERVICE}/${method}`, service: AGY_QUOTA_SERVICE, namespace: AGY_QUOTA_SERVICE, method,
          invocation: { kind: 'direct' },
          parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true,
            codec: method === 'models' ? strictCodec(`${AGY_QUOTA_PACKAGE}#AgYQuotaRequest`, parseQuotaRequest)
              : strictCodec(`${AGY_QUOTA_PACKAGE}#AgYAccountRequest`, (value) => {
                if (value === undefined) return { action: 'status' }
                if (!value || typeof value !== 'object' || !['status', 'login', 'warmup', 'cancel'].includes(value.action)) throw new TypeError('Invalid AgYAccountRequest')
                return value
              }) }],
          result: strictCodec(`${AGY_QUOTA_PACKAGE}#${method === 'models' ? 'AgYModelsResult' : 'AgYAccountResult'}`, (value) => {
            if (!value || typeof value !== 'object') throw new TypeError('Invalid settings result')
            if (method === 'models' ? !Array.isArray(value.models) || !['ok', 'error'].includes(value.status)
              : !['idle', 'connecting', 'cancelling', 'connected', 'cancelled', 'error'].includes(value.state) || typeof value.message !== 'string') throw new TypeError('Invalid settings result')
            return value
          }),
        })),
      ],
    }

    const AGY_PROXY_REMOTE = {
      package: AGY_QUOTA_PACKAGE,
      descriptors: [
        {
          id: `${AGY_QUOTA_PACKAGE}#${AGY_PROXY_ACCOUNT_SERVICE}/account`,
          service: AGY_PROXY_ACCOUNT_SERVICE,
          namespace: AGY_PROXY_ACCOUNT_SERVICE,
          method: 'account',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: strictCodec(`${AGY_QUOTA_PACKAGE}#AgYProxyAccountRequest`, parseProxyAccountRequest) }],
          result: strictCodec(`${AGY_QUOTA_PACKAGE}#AgYProxyAccountResult`, parseProxyAccountResult),
        },
      ],
    }

    return {
      name: 'dsh-bundle-antigravity-host',
      // remote.settings / remote.llm объявляются по одному: каждый namespace remote — отдельный сервис,
      // пропуск объявления бросает «without inject» при чтении свойства и ломает карточку settings.section.
      inject: ['slots', 'remote', 'remote.settings', 'remote.llm'],
      apply(ctx) {
        ctx.effect(() => {
          if (typeof document === 'undefined' || !document.head || !document.createElement) return () => {}
          const style = document.createElement('style')
          style.textContent = [
            ':where(.antigravity-settings-card,.antigravity-usage-pill,.antigravity-quota-popover){--agy-accent:#3b82f6;--agy-warn-text:#ca8a04;--agy-line:color-mix(in srgb,currentColor 12%,transparent);--agy-line-strong:color-mix(in srgb,currentColor 20%,transparent);--agy-surface:color-mix(in srgb,currentColor 4%,transparent);--agy-surface-2:color-mix(in srgb,currentColor 7%,transparent);color-scheme:light}',
            ':where(body[data-ds-dark-theme],.dark,[data-theme=dark],[data-color-scheme=dark]) :is(.antigravity-settings-card,.antigravity-quota-popover),:is(.antigravity-settings-card,.antigravity-quota-popover):where(.dark,[data-theme=dark],[data-color-scheme=dark]){--agy-warn-text:#eab308;color-scheme:dark}',
            '@media (prefers-color-scheme:dark){:where(:root:not(.light,[data-theme=light],[data-color-scheme=light],[data-ds-theme-source=light],[data-ds-dark-theme=false])) :is(.antigravity-settings-card,.antigravity-quota-popover){--agy-warn-text:#eab308;color-scheme:dark}}',
            '.antigravity-settings-card select option,.antigravity-quota-popover select option{color:CanvasText;background:Canvas}',
            '.antigravity-settings-card .agy-tabs{display:flex;gap:2px;overflow-x:auto;border-bottom:1px solid var(--agy-line)}',
            '.antigravity-settings-card .agy-tab{flex:none;min-height:34px;padding:6px 12px;margin-bottom:-1px;border:0;border-bottom:2px solid transparent;border-radius:8px 8px 0 0;background:transparent;color:inherit;opacity:.68;font:inherit;font-size:13px;font-weight:500;cursor:pointer;white-space:nowrap}',
            '.antigravity-settings-card .agy-tab:hover{opacity:.95;background:var(--agy-surface)}',
            '.antigravity-settings-card .agy-tab[aria-selected=true]{opacity:1;font-weight:600;border-bottom-color:var(--agy-accent)}',
            '.antigravity-settings-card .agy-list{display:flex;flex-direction:column;border:1px solid var(--agy-line);border-radius:12px;background:var(--agy-surface);overflow:hidden}',
            '.antigravity-settings-card .agy-list>[role=listitem]:first-child{border-top:0!important}',
            '.antigravity-settings-card .agy-switch{appearance:none;-webkit-appearance:none;position:relative;flex:none;width:36px;height:20px;margin:0;border:0;border-radius:999px;background:var(--agy-line-strong);cursor:pointer;transition:background .15s ease}',
            '.antigravity-settings-card .agy-switch::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .15s ease}',
            '.antigravity-settings-card .agy-switch:checked{background:var(--agy-accent)}',
            '.antigravity-settings-card .agy-switch:checked::after{transform:translateX(16px)}',
            '.antigravity-settings-card .agy-switch:disabled{opacity:.85;cursor:not-allowed}',
            '.antigravity-settings-card .agy-fold summary::-webkit-details-marker{display:none}',
            '.antigravity-settings-card .agy-fold summary::before{content:"▸";font-size:11px;margin-right:6px;display:inline-block;transition:transform .15s ease}',
            '.antigravity-settings-card .agy-fold[open] summary::before{transform:rotate(90deg)}',
            '.antigravity-usage-pill>button:hover{background:color-mix(in srgb,currentColor 7%,transparent)}',
            '.antigravity-usage-pill button:focus-visible,.antigravity-settings-card button:focus-visible,.antigravity-settings-card input:focus-visible,.antigravity-settings-card select:focus-visible,.antigravity-settings-card a:focus-visible{outline:2px solid var(--agy-accent,#3b82f6);outline-offset:2px}',
            '.antigravity-settings-card button:disabled{cursor:not-allowed;opacity:.45}',
            'html[data-dsh-go-island][data-dsh-go-island-form="panel"] .antigravity-quota-popover{position:static!important;top:auto!important;bottom:auto!important;left:auto!important;right:auto!important;width:100%!important;max-height:none!important;overflow:visible!important;margin-top:8px;box-shadow:none!important;background:transparent!important;border-color:rgba(128,128,128,.2)!important}',
          ].join('')
          document.head.appendChild(style)
          return () => style.remove()
        }, 'antigravity: scoped control styles')
        const readQuota = makeQuotaReader(ctx)
        const control = makeControlReader(ctx)
        const proxyControl = makeProxyControlReader(ctx)
        // Монтируем remote этого пакета (идемпотентно, освобождается вместе с fiber). Сбой монтирования не влияет на другие карточки:
        // индикатор сам истечёт по тайм-ауту и покажет причину «служба квоты не готова».
        try {
          const mounted = ctx.remote.$mount({
            package: AGY_QUOTA_PACKAGE,
            descriptors: [...AGY_QUOTA_REMOTE.descriptors, ...AGY_PROXY_REMOTE.descriptors],
          })
          ctx.effect(() => mounted, 'antigravity-acp: mount quota remote')
        } catch (error) {
          console.error('[dsh-bundle-antigravity-host] Не удалось смонтировать клиент remote квоты:', error)
        }
        ctx.effect(
          () =>
            ctx.slots.inject('settings.section', () =>
              ctx.slots.register(
                {
                  name: 'settings.section',
                  id: 'antigravity-acp',
                  order: 42,
                  label: () => 'Antigravity ACP',
                  inject: () => ({ remote: ctx.remote, control, proxyControl, readQuota }),
                },
                AntigravitySettingsCard,
              ),
            ),
          'antigravity-acp: settings section',
        )
        // Индикатор квоты: сразу слева от выбора модели (хост рендерит conversation.input.right
        // перед conversation.input.model). modelDirectories — сервис каталога моделей сессии.
        //
        // Внимание: здесь **нельзя** писать `remote.agyQuota` в inject. Клиентский сервис вкладного remote
        // появляется только после `ctx.remote.$mount(...)` (см. раздел в apply), и запись в inject
        // заставит весь колбэк регистрации ждать — на практике **индикатор полностью исчезает** (проверено 2026-10-17).
        // Правильно — зарегистрировать slot как обычно, а появления сервиса дождётся читатель коротким опросом.
        ctx.inject(['slots', 'modelDirectories'], (scope) => {
          // Читатель создаётся один раз на scope: effect получения данных зависит от идентичности readQuota, и если
          // при каждом inject создавать новую функцию, смена идентичности перезапустит effect и повторно вызовет CLI хоста.
          scope.effect(
            () =>
              scope.slots.inject('conversation.input.right', () =>
                scope.slots.register(
                  {
                    name: 'conversation.input.right',
                    id: PILL_ID,
                    order: 1002,
                    inject: (sessionId) => ({
                      store: scope.modelDirectories.directoryFor(sessionId).store,
                      readQuota,
                      proxyControl,
                    }),
                  },
                  AgYQuotaPill,
                ),
              ),
            'antigravity-acp: quota pill',
          )
        })
      },
    }
  },
})
