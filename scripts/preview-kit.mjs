/** Общий модуль офлайн-превью: статический HTML с имитацией данных из настоящих клиентских компонентов; без входа, сети и доступа к хосту. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { buildClientSource } from './client-bundle.mjs'
import { runInNewContext } from 'node:vm'
const source = buildClientSource()
const quota = { status: 'ok', updatedAt: '2026-10-22T03:00:00+08:00', plan: 'Пример тарифа', groups: [
  { name: 'Gemini Models', buckets: [{ window: '5h', remainingPct: 86, resetTime: new Date(Date.now() + 2 * 3600_000).toISOString() }, { window: 'weekly', remainingPct: 72 }] },
  { name: 'Claude and GPT models', buckets: [{ window: '5h', remainingPct: 42 }, { window: 'weekly', remainingPct: 24 }] },
  { name: 'Gemini 4 Argon', buckets: [{ window: '5h', remainingPct: 8 }, { window: 'weekly', remainingPct: 31 }] },
], credits: { status: 'ok', remainingCredits: 1234, planName: 'Пример тарифа', updatedAt: '2026-10-22T03:00:00+08:00' } }
let plugin
// Клиентские стили в браузере внедряет ctx.effect в document.head; у офлайн-стенда нет DOM,
// поэтому ниже минимальная заглушка document, перехватывающая ту же строку стилей для статических превью.
let injectedStyles = ''
const documentStub = {
  visibilityState: 'visible',
  documentElement: { clientWidth: 1024 },
  createElement: () => ({ textContent: '', style: {}, remove() {}, setAttribute() {} }),
  head: { appendChild(element) { injectedStyles = String(element.textContent ?? '') } },
  querySelector: () => null,
  addEventListener() {},
  removeEventListener() {},
}
runInNewContext(source, { window: { __ModuleLoader__: { load(value) { plugin = value } } }, document: documentStub, navigator: { language: 'ru-RU', languages: ['ru-RU'] } })
let index = 0
let states = {}
const React = {
  createElement: (type, props, ...children) => typeof type === 'function' ? type({ ...(props ?? {}), children: children.flat() }) : ({ type, props: props ?? {}, children: children.flat() }),
  useState: (initial) => [index in states ? states[index++] : (index++, initial), () => {}],
  useRef: (value) => ({ current: value }), useCallback: (fn) => fn, useEffect() {}, useId: () => 'preview',
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
}
const components = new Map()
const ctx = {
  effect(fn) { fn(); return () => {} }, inject(_deps, fn) { fn(ctx) }, get() {},
  remote: { $mount() { return () => {} } },
  slots: { inject(_name, fn) { fn(); return () => {} }, register(row, component) { components.set(row.id, component); return () => {} } },
}
plugin.factory(() => React).apply(ctx)
const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const booleanAttributes = new Set(['disabled', 'checked', 'selected', 'multiple', 'readOnly', 'required'])
const unitlessStyles = new Set(['opacity', 'zIndex', 'fontWeight', 'lineHeight', 'flex', 'flexGrow', 'flexShrink', 'order'])
function html(node) {
  if (node === undefined || node === null || typeof node === 'boolean') return ''
  if (typeof node !== 'object') return escape(node)
  const { type, props, children } = node
  let attrs = ''
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || key === 'ref' || key === 'key' || key.startsWith('on')) continue
    if (key === 'style') {
      attrs += ' style="' + escape(Object.entries(value).map(([k, v]) => k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()) + ':' + (typeof v === 'number' && v !== 0 && !unitlessStyles.has(k) ? v + 'px' : v)).join(';')) + '"'
    } else if (booleanAttributes.has(key)) { if (value) attrs += ' ' + key.toLowerCase(); }
    else attrs += ' ' + key + '="' + escape(value) + '"'
  }
  const content = type === 'select' ? children.map((child) => child?.type === 'option' && child.props.value === props.value ? { ...child, props: { ...child.props, selected: true } } : child) : children
  return '<' + type + attrs + '>' + content.map(html).join('') + '</' + type + '>'
}
function render(id, values, props) { index = 0; states = values; return html(components.get(id)(props)) }
function pill(model, open = false) {
  return render('antigravity-quota', { 0: quota, 2: open },
    { store: { subscribe() {}, getSnapshot: () => ({ current: { provider: 'antigravity-acp', model } }) } })
}
const models = [{ id: 'gemini-3.8-flash', name: 'Gemini Flash', inputModalities: ['text', 'image'] }, { id: 'claude-sonnet-5-5', name: 'Claude Sonnet', inputModalities: ['text'] }, { id: 'gemini-4-argon', name: 'Gemini 4 Argon', inputModalities: ['text', 'image'] }]
const settings = render('antigravity-acp', {
  0: { state: 'connected', message: 'ACP прогрет, подключение сохраняется для диалога (симуляция)', runtime: {
    phase: 'ready', phaseElapsedMs: 800, processRunning: true, uptimeMs: 183400,
    starts: 1, reuses: 4, recycles: 0,
    queue: { active: 0, parked: 0, waiting: 0, workers: 1, capacity: 2 },
    startup: { elapsedMs: 7120, timings: { binary: 20, credentials: 2100, spawn: 10, initialize: 4990 } },
    round: { model: 'gemini-3.8-flash-low', elapsedMs: 4800, timings: { connection: 1, session: 1200, model: 10 }, firstChunkMs: 1800, firstToolMs: 2100, continuations: 2, lastContinuationMs: 1200 },
  } }, 1: models,
  4: { revision: 1 }, 5: true, 6: { autoWarmup: true, reuseSessions: true, proxyUrl: '', agyCliPath: '', cliQuotaEnabled: false, modelOverrides: { 'gemini-4-argon': { effort: 'high' }, 'claude-sonnet-5-5': { name: 'Claude Sonnet (длинный контекст)' } } }, 8: false, 9: true, 14: 'connection', 15: '', 16: 'all', 17: quota,
}, { remote: {}, control() {}, readQuota() {} })
const proxySettings = render('antigravity-acp', {
  0: { state: 'idle', message: 'Режим прокси готов (симуляция)', generationMode: { requested: 'proxy', active: 'proxy', proxyRouterReady: true } },
  1: [...models.map(model => ({ ...model, id: 'antigravity-' + model.id })),
    { id: 'antigravity-gemini-4-neon', name: 'Gemini 4 Neon', inputModalities: ['text', 'image'], contextWindow: 1048576, maxOutputTokens: 262144 }],
  4: { revision: 1 }, 5: true, 6: { proxyMode: true, proxyUrl: '', agyCliPath: '', cliQuotaEnabled: false, modelOverrides: {} },
  8: false, 9: true, 13: true,
  14: 'connection',
  15: { phase: 'signed-in', message: 'Прокси-аккаунт и проект upstream готовы (симуляция)', source: 'cli-import', revision: 1 },
  16: undefined, 17: '', 18: false, 19: '', 20: 'all', 21: quota,
}, { remote: {}, control() {}, proxyControl() {}, readQuota() {} })
const proxyLoginSettings = render('antigravity-acp', {
  0: { state: 'idle', generationMode: { requested: 'proxy', active: 'proxy', proxyRouterReady: true } },
  1: [], 4: { revision: 1 }, 5: true, 6: { proxyMode: true, proxyUrl: 'http://127.0.0.1:7890', cliQuotaEnabled: false, modelOverrides: {} },
  8: false, 9: true, 11: ['proxyUrl'], 13: true,
  14: 'connection',
  15: { phase: 'pending-login', connectionStage: 'authorizing', message: 'Авторизуйтесь в браузере через аккаунт Google (симуляция)', revision: 0 },
  16: 'https://accounts.google.com/o/oauth2/v2/auth?synthetic=offline-preview',
  17: '', 18: false, 19: '', 20: 'all',
}, { remote: {}, control() {}, proxyControl() {}, readQuota() {} })
export { quota, models, settings, proxySettings, proxyLoginSettings, pill, render, escape, injectedStyles }
