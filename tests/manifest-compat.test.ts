/**
 * Антирегрессионные тесты объявления совместимости с хостом (оригинальные).
 *
 * Контекст: `evaluatePluginCompatibility` из хостового `@deepseek-ai/dsh-app-boot` при установке/включении
 * проверяет manifest — только `peerDependencies` с именем `@deepseek-ai/dsh` или начинающиеся с `@deepseek-ai/dsh-`
 * (при наличии `engines.dsh` решение принимает только он, peer игнорируется); сравнение идёт с
 * собственной версией `dsh-app-boot` по `includePrerelease: true`; при несовпадении установка отклоняется
 * с кодом `incompatible-version`.
 *
 * В 0.1.10 три peer `dsh-*` были перечислены по каждому alpha (до `0.2.1-alpha.3`), и после обновления хоста до
 * `0.2.1-alpha.4` плагин признали несовместимым. Здесь требование «писать широкий диапазон, покрывающий весь alpha-сегмент 0.2.x»
 * закреплено проверкой, чтобы не наступить на те же грабли снова.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  name: string
  version: string
  peerDependencies?: Record<string, string>
  dsh?: { client?: { inject?: string[]; platform?: string } }
}

/** Определение имён peer, используемое хостом. */
function isHostCheckedPeer(name: string): boolean {
  return name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')
}

/** Разбор версии: мажор/минор/патч + строка предрелиза. */
interface ParsedVersion {
  nums: [number, number, number]
  pre: string[]
}

function parseVersion(value: string): ParsedVersion {
  const [corePart = '', prePart = ''] = value.split('-', 2)
  const nums = corePart.split('.').map((part) => Number(part))
  if (nums.length !== 3 || nums.some((n) => Number.isNaN(n))) throw new Error(`Не удалось разобрать версию: ${value}`)
  return { nums: [nums[0]!, nums[1]!, nums[2]!], pre: prePart === '' ? [] : prePart.split('.') }
}

/** Сравнение предрелизов semver: числовые сегменты сравниваются как числа, строковые — лексикографически, числовой сегмент имеет меньший приоритет, чем строковый. */
function comparePre(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1 // релиз > предрелиз
  if (b.length === 0) return -1
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const left = a[i]
    const right = b[i]
    if (left === undefined) return -1
    if (right === undefined) return 1
    const ln = Number(left)
    const rn = Number(right)
    const numeric = !Number.isNaN(ln) && !Number.isNaN(rn)
    if (numeric && ln !== rn) return ln < rn ? -1 : 1
    if (!numeric && left !== right) return left < right ? -1 : 1
  }
  return 0
}

function compareVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  for (let i = 0; i < 3; i += 1) {
    if (left.nums[i] !== right.nums[i]) return left.nums[i]! < right.nums[i]! ? -1 : 1
  }
  return comparePre(left.pre, right.pre)
}

/**
 * Реализуется только синтаксис, объявленный в пакете (`>=a <b`, соединённые `||`); кривой диапазон явно провалится здесь,
 * а не пройдёт молча.
 */
function satisfies(version: string, range: string): boolean {
  const clauses = range.split('||').map((clause) => clause.trim())
  if (clauses.length === 0 || clauses.some((clause) => clause === '')) throw new Error(`Не удалось разобрать диапазон: ${range}`)
  return clauses.some((clause) => {
    const comparators = clause.split(/\s+/).filter(Boolean)
    if (comparators.length === 0) throw new Error(`Не удалось разобрать диапазон: ${range}`)
    return comparators.every((comparator) => {
      const match = /^(>=|<=|>|<)(.+)$/.exec(comparator)
      if (!match) throw new Error(`Неподдерживаемый оператор сравнения диапазона (пакет объявляет только интервалы): ${comparator}`)
      const order = compareVersions(version, match[2]!)
      switch (match[1]) {
        case '>=': return order >= 0
        case '<=': return order <= 0
        case '>': return order > 0
        default: return order < 0
      }
    })
  })
}

describe('Объявление совместимости с хостом', () => {
  const peers = Object.entries(manifest.peerDependencies ?? {}).filter(([name]) => isHostCheckedPeer(name))

  it('Объявлены хотя бы те службы хоста, от которых пакет реально зависит (dsh-llm / dsh-subprocess / dsh-typert-protocol)', () => {
    const names = peers.map(([name]) => name)
    expect(names).toContain('@deepseek-ai/dsh-llm')
    expect(names).toContain('@deepseek-ai/dsh-subprocess')
    expect(names).toContain('@deepseek-ai/dsh-typert-protocol')
  })

  it('Каждый проверяемый peer покрывает весь alpha-сегмент 0.2.x (без перечисления по каждому alpha)', () => {
    for (const [name, range] of peers) {
      for (const version of ['0.2.1-alpha.4', '0.2.1-alpha.9', '0.2.1-alpha.10', '0.2.1', '0.2.2']) {
        expect(satisfies(version, range), `${name} должен удовлетворять ${version}`).toBe(true)
      }
      for (const version of ['0.3.0-0', '0.3.0', '1.0.0']) {
        expect(satisfies(version, range), `${name} не должен удовлетворять ${version}`).toBe(false)
      }
    }
  })

  it('Объявлена интервальная форма, а не перечисление версий', () => {
    for (const [name, range] of peers) {
      expect(range, `${name} не должен перечислять точные версии через ||`).not.toMatch(/\|\|\s*\d/)
      expect(range).toMatch(/>=/)
      expect(range).toMatch(/</)
    }
  })

  it('Проверка различает исторические формы этого пакета (самопроверка: доказывает, что два предыдущих утверждения не тавтологичны)', () => {
    // Фактическое перечисление, использованное в 0.1.10.
    const historical = '0.2.0-rc.2 || 0.2.1-alpha.1 || 0.2.1-alpha.2 || 0.2.1-alpha.3'
    expect(historical).toMatch(/\|\|\s*\d/) // будет поймано проверкой «не перечислять точные версии через ||»
    // Интервальная форма, суженная до линии 0.2.0.
    const narrowed = '>=0.2.0-rc.1 <0.2.1-0'
    expect(satisfies('0.2.1-alpha.4', narrowed)).toBe(false) // будет поймано проверкой «покрывает alpha-сегмент 0.2.x»
  })

  it('Список клиентских внедрений покрывает клиентские пакеты, реально используемые этим пакетом', () => {
    const inject = manifest.dsh?.client?.inject ?? []
    // Объявляются только реально существующие пакеты: `@deepseek-ai/dsh-client-ui-slots` отсутствует в развёртывании
    // dsh 0.2.2-rc.1 (хост молча пропускает имена inject, которых нет в graph), и оставлять его — мёртвое объявление.
    for (const pkg of [
      '@deepseek-ai/dsh-client-ui-settings',
      '@deepseek-ai/dsh-client-ui-model-selection',
      '@deepseek-ai/dsh-api-remotes',
    ]) {
      expect(inject).toContain(pkg)
    }
    expect(inject).not.toContain('@deepseek-ai/dsh-client-ui-slots')
  })
})
