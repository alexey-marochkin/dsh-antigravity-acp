import { describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readCachedCatalog, writeCachedCatalog } from '../src/runtime/catalog-cache.js'

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'agy-catalog-'))
}

const MODELS = [
  { id: 'gemini-3-flash', name: 'Gemini 3 Flash', description: 'fast' },
  { id: 'gemini-3-pro', name: 'Gemini 3 Pro' },
]

describe('catalog cache', () => {
  it('Если каталога кэша ещё нет, родительский каталог создаётся и всё полностью записывается', async () => {
    const root = await tempDir()
    const dir = join(root, 'new', 'catalog')
    try {
      await writeCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0', models: MODELS })
      await expect(readCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0' })).resolves.toEqual(MODELS)
      await expect(readdir(dir)).resolves.toEqual(['catalog.json'])
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('При параллельной записи нескольких worker читатель всегда видит полный снимок, после записи временные файлы не остаются', async () => {
    const dir = await tempDir()
    const snapshots = Array.from({ length: 16 }, (_, index) => [{
      id: `model-${index}`, name: `Model ${index}`, description: `${index}:`.repeat(1000 + index * 1500),
    }])
    try {
      await writeCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0', models: MODELS })
      const valid = new Set([JSON.stringify(MODELS), ...snapshots.map((models) => JSON.stringify(models))])
      await Promise.all([
        ...snapshots.map((models) => writeCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0', models })),
        (async () => {
          for (let index = 0; index < 40; index++) {
            const observed = await readCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0' })
            expect(valid.has(JSON.stringify(observed))).toBe(true)
          }
        })(),
      ])
      // Windows может отклонить замену, пока readFile держит цель открытой. Такие
      // сбои сохраняют прежний валидный кэш; без читателей параллельные писатели
      // всё равно должны дать один полный новый снимок.
      await Promise.all(snapshots.map((models) => writeCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0', models })))
      const final = await readCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0' })
      expect(snapshots.map((models) => JSON.stringify(models))).toContain(JSON.stringify(final))
      await expect(readdir(dir)).resolves.toEqual(['catalog.json'])
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('Сбой rename не влияет на запрос: очищаются только временные файлы, принадлежащие текущей операции', async () => {
    const dir = await tempDir()
    try {
      await mkdir(join(dir, 'catalog.json'))
      const other = '.catalog.json.other-writer.tmp'
      await writeFile(join(dir, other), 'other writer', 'utf8')
      await expect(writeCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0', models: MODELS })).resolves.toBeUndefined()
      expect((await readdir(dir)).sort()).toEqual([other, 'catalog.json'].sort())
      await expect(readFile(join(dir, other), 'utf8')).resolves.toBe('other writer')
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('После записи каталог читается в той же форме', async () => {
    const dir = await tempDir()
    try {
      await writeCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0', models: MODELS })
      await expect(readCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0' })).resolves.toEqual(MODELS)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('Смена версии ACP аннулирует кэш (после смены версии официальной стороны старые уровни не показываются)', async () => {
    const dir = await tempDir()
    try {
      await writeCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0', models: MODELS })
      await expect(readCachedCatalog({ cacheDir: dir, acpVersion: '1.5.0' })).resolves.toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('Пустой каталог не пишется на диск (пустой кэш не должен считаться валидным каталогом)', async () => {
    const dir = await tempDir()
    try {
      await writeCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0', models: [] })
      await expect(readCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0' })).resolves.toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('Отсутствующий, повреждённый или неверный по формату файл молча деградирует до отсутствия кэша', async () => {
    const dir = await tempDir()
    try {
      await expect(readCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0' })).resolves.toBeUndefined()
      await writeFile(join(dir, 'catalog.json'), 'not json at all', 'utf8')
      await expect(readCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0' })).resolves.toBeUndefined()
      await writeFile(join(dir, 'catalog.json'), JSON.stringify({ format: 999, acpVersion: '1.4.0', models: MODELS }), 'utf8')
      await expect(readCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0' })).resolves.toBeUndefined()
      await writeFile(join(dir, 'catalog.json'), JSON.stringify({ format: 1, acpVersion: '1.4.0', models: [{ id: 1 }] }), 'utf8')
      await expect(readCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0' })).resolves.toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('На диск попадают только метаданные моделей, без полей учётных данных', async () => {
    const dir = await tempDir()
    try {
      await writeCachedCatalog({ cacheDir: dir, acpVersion: '1.4.0', models: MODELS })
      const raw = await readFile(join(dir, 'catalog.json'), 'utf8')
      expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['acpVersion', 'format', 'models'])
      expect(raw).not.toMatch(/token|secret|code_challenge|oauth/i)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
