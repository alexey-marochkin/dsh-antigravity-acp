/**
 * Ядро клиентской i18n (инлайнится скриптом scripts/client-bundle.mjs в область фабрики client.js).
 *
 * Соглашение: исходный язык — упрощённый китайский, ключ `t('中文原文', { параметры })` — сам оригинал.
 * - zh возвращает оригинал; en ищет в EN_MESSAGES, ru — в RU_MESSAGES; при отсутствии перевода
 *   возвращается оригинал (лучше показать китайский текст, чем пустоту).
 * - Модульные константы нельзя переводить при загрузке: их помечают `msg()` (тождественная функция
 *   для тестового извлечения), а t() вызывают в рендере.
 * - Фиксированные статусы от Host тоже идут через t(): есть в словаре — переводятся, нет — как есть.
 */
const EN_MESSAGES = { ...EN_UI, ...EN_HOST }
let dshLocale
function subscribeLocale(listener) { return dshLocale?.subscribe(listener) ?? (() => {}) }
const RU_MESSAGES = { ...RU_UI, ...RU_HOST }
const MESSAGES = { en: EN_MESSAGES, ru: RU_MESSAGES }
function resolveLocale() {
  const tag = dshLocale?.getSnapshot().active
    || (typeof document !== 'undefined' && document.documentElement?.lang)
    || (typeof navigator !== 'undefined' && (navigator.languages?.[0] || navigator.language))
    || ''
  if (!tag || /^zh(?:-|$)/i.test(tag)) return 'zh'
  return /^ru/i.test(tag) ? 'ru' : 'en'
}
function msg(source) { return source }
function t(source, params) {
  if (typeof source !== 'string') return source
  const dict = MESSAGES[resolveLocale()]
  const template = (dict && dict[source]) ?? source
  return params ? template.replace(/\{(\w+)\}/g, (whole, key) => (key in params ? String(params[key]) : whole)) : template
}
