/**
 * Ядро клиентской i18n (инлайнится скриптом scripts/client-bundle.mjs в область фабрики client.js).
 *
 * Соглашение: исходный язык — русский, ключ `t('русский текст', { параметры })` — сам оригинал.
 * - Английская локаль ищет перевод в EN_MESSAGES; русская и любая другая возвращают оригинал.
 * - Модульные константы нельзя переводить при загрузке: их помечают `msg()` (тождественная функция
 *   для тестового извлечения), а t() вызывают в рендере.
 * - Фиксированные статусы от хоста тоже идут через t(): есть в словаре — переводятся, нет — как есть.
 */
const EN_MESSAGES = { ...EN_UI, ...EN_HOST }
function resolveLocale() {
  const tag = (typeof navigator !== 'undefined' && (navigator.languages?.[0] || navigator.language))
    || (typeof document !== 'undefined' && document.documentElement?.lang)
    || ''
  return tag && /^en/i.test(tag) ? 'en' : 'ru'
}
function msg(source) { return source }
function t(source, params) {
  if (typeof source !== 'string') return source
  const template = resolveLocale() === 'en' ? EN_MESSAGES[source] ?? source : source
  return params ? template.replace(/\{(\w+)\}/g, (whole, key) => (key in params ? String(params[key]) : whole)) : template
}
