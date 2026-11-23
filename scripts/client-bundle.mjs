import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
const INCLUDE = /^[ \t]*\/\* @include (client-i18n\/[\w./-]+\.js) \*\/[ \t]*$/gm

/** Браузер может загрузить только один скрипт: директива `@include` в src/client.js разворачивается в соответствующий фрагмент. */
export function buildClientSource() {
  return readFileSync(join(srcDir, 'client.js'), 'utf8').replace(INCLUDE, (_whole, file) => readFileSync(join(srcDir, file), 'utf8'))
}
