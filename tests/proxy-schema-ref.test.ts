/**
 * Развёртывание локальных `$ref` в schema инструментов режима прокси.
 *
 * Параметры инструментов DSH несут локальные ссылки внутри одной schema (JSON Pointer или
 * имена `$defs`). Вышестоящая сторона (Antigravity / Code Assist) ссылки не принимает, а передача узла
 * как есть приводит к полной потере структуры параметров; в прямой реализации magpie для той же проблемы сделано развёртывание
 * (их issue #4561). Здесь закрепляются границы развёртывания, откатов и циклических ссылок.
 */
import { describe, expect, it } from 'vitest'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { buildProxyFunctionDeclarations } from '../src/proxy/replay.js'

function declarations(parameters: unknown): Record<string, unknown> {
  const tools = [{ name: 'demo', description: 'demo', parameters }] as unknown as ToolSchema[]
  const [declaration] = buildProxyFunctionDeclarations(tools)
  return declaration!.parameters as Record<string, unknown>
}

function propertiesOf(parameters: Record<string, unknown>): Record<string, Record<string, unknown>> {
  return parameters.properties as Record<string, Record<string, unknown>>
}

describe('Локальный $ref в schema инструментов режима прокси', () => {
  it('Ссылка JSON Pointer разворачивается в реальную структуру, а не в пустой объект', () => {
    const parameters = declarations({
      type: 'object',
      properties: {
        target: { $ref: '#/properties/targetShape' },
        targetShape: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    })
    const target = propertiesOf(parameters).target!
    expect(target.type).toBe('object')
    expect(Object.keys(propertiesOf(target))).toEqual(['path'])
    expect(target.required).toEqual(['path'])
  })

  it('Ссылка по имени из $defs тоже разворачивается', () => {
    const parameters = declarations({
      type: 'object',
      $defs: { Point: { type: 'object', properties: { x: { type: 'number' } } } },
      properties: { origin: { $ref: '#/$defs/Point' } },
    })
    expect(Object.keys(propertiesOf(propertiesOf(parameters).origin!))).toEqual(['x'])
  })

  it('description ссылающегося узла перекрывает описание целевого', () => {
    const parameters = declarations({
      type: 'object',
      properties: {
        a: { $ref: '#/properties/b', description: 'Описание вызывающей стороны' },
        b: { type: 'string', description: 'Описание в определении' },
      },
    })
    expect(propertiesOf(parameters).a!.description).toBe('Описание вызывающей стороны')
  })

  it('Циклическая ссылка не разворачивается бесконечно (при неясной форме — string)', () => {
    const parameters = declarations({
      type: 'object',
      properties: { node: { $ref: '#/properties/node' } },
    })
    expect(propertiesOf(parameters).node!.type).toBe('string')
  })

  it('Неразрешимая ссылка не даёт ошибку и деградирует до string', () => {
    const parameters = declarations({
      type: 'object',
      properties: { missing: { $ref: '#/properties/nope' } },
    })
    expect(propertiesOf(parameters).missing).toMatchObject({ type: 'string' })
  })

  it('Цепочка псевдонимов $ref разворачивается до реальной структуры', () => {
    const parameters = declarations({
      type: 'object',
      $defs: { A: { $ref: '#/$defs/B' }, B: { type: 'object', properties: { path: { type: 'string' } } } },
      properties: { target: { $ref: '#/$defs/A' } },
    })
    expect(Object.keys(propertiesOf(propertiesOf(parameters).target!))).toEqual(['path'])
  })

  it('Соседние ключи $ref (nullable) не теряются', () => {
    const parameters = declarations({
      type: 'object',
      $defs: { P: { type: 'object', properties: { x: { type: 'number' } } } },
      properties: { point: { $ref: '#/$defs/P', nullable: true } },
    })
    expect(propertiesOf(parameters).point).toMatchObject({ type: 'object', nullable: true })
  })

  it('Пустой enum не попадает в отправляемую schema', () => {
    const parameters = declarations({ type: 'string', enum: [] })
    expect(parameters.enum).toBeUndefined()
    expect(parameters.type).toBe('string')
  })
})

describe('Узел объекта с соседним union', () => {
  it('Поля основной Schema приоритетны, а поля, определённые только в ветвях, дополняются', () => {
    const schema = declarations({
      type: 'object', properties: { count: { type: 'integer' }, forbidden: false },
      oneOf: [{ properties: { count: { type: 'string' }, forbidden: { type: 'string' }, label: { type: 'string' } } }],
    })
    expect(propertiesOf(schema)).toEqual({ count: { type: 'integer' }, label: { type: 'string' } })
  })

  it('object и properties сохраняются, а oneOf, выражающий лишь взаимоисключение полей, отбрасывается', () => {
    // Форма воспроизведения issue #4046 в magpie: обе ветви oneOf содержат только required/not.
    const parameters = declarations({
      type: 'object',
      properties: { pattern: { type: 'string' }, cursor: { type: 'string' } },
      oneOf: [
        { required: ['pattern'], not: { required: ['cursor'] } },
        { required: ['cursor'], not: { required: ['pattern'] } },
      ],
    })
    expect(parameters.type).toBe('object')
    expect(Object.keys(propertiesOf(parameters))).toEqual(['pattern', 'cursor'])
    expect(parameters.anyOf).toBeUndefined()
  })

  it('Объединение чистых типов по форме откатывается к string (anyOf вышестоящей стороне не отправляется)', () => {
    const parameters = declarations({ anyOf: [{ type: 'string' }, { type: 'number' }] })
    expect(parameters.anyOf).toBeUndefined()
    // Корень параметров инструмента по эталонной реализации всегда object (isRoot → object).
    expect(parameters.type).toBe('object')
  })
})

describe('Определение типа узла (приоритет items / properties)', () => {
  it('Массив без типа, но с items — это array, а не string, выведенная из enum', () => {
    const parameters = declarations({
      type: 'object',
      properties: {
        display: { description: 'columns', items: { type: 'string' }, enum: ['name', 'size', 'date'] },
        filter: { description: 'a filter', properties: { q: { type: 'string' } }, const: 'x' },
        plain: { enum: ['a', 'b'] },
      },
    })
    const props = propertiesOf(parameters)
    expect(props.display!.type).toBe('array')
    expect(props.display!.items).toMatchObject({ type: 'string' })
    expect(props.filter!.type).toBe('object')
    expect(props.plain!.type).toBe('string')
  })

  it('Явный type тоже уступает items / properties', () => {
    const parameters = declarations({
      type: 'object',
      properties: {
        listed: { type: ['string', 'array', 'null'], items: { type: 'string' } },
        word: { type: 'string', minItems: 1, properties: { q: { type: 'string' } }, required: ['q'] },
      },
    })
    const props = propertiesOf(parameters)
    expect(props.listed!.type).toBe('array')
    expect(props.word!.type).toBe('object')
    expect(props.word!.properties).toMatchObject({ q: { type: 'string' } })
  })

  it('Тип элемента пустого массива дополняется до string, description не теряется', () => {
    const parameters = declarations({
      type: 'object',
      properties: { batch: { type: 'array' }, items: { type: 'array', description: 'topics' } },
    })
    const props = propertiesOf(parameters)
    expect(props.batch!.items).toMatchObject({ type: 'string' })
    expect(props.items!.items).toMatchObject({ type: 'string' })
    expect(props.items!.description).toBe('topics')
  })

  it('Пустая строка и одни пробелы не считаются допустимыми значениями enum, число 0 сохраняется', () => {
    const blank = declarations({ type: 'string', enum: ['', ' '] })
    expect(blank.enum).toBeUndefined()
    const mixed = declarations({ type: 'string', enum: ['ok', '', ' '] })
    expect(mixed.enum).toEqual(['ok'])
    const numeric = declarations({ enum: ['a', 0, 1] })
    expect(numeric.enum).toBeUndefined()
    expect(numeric.description).toContain('Allowed values')
  })
})

describe('Свёртка union (семантика foldUnion)', () => {
  it('Ветвь null даёт nullable; required только поля, общие для всех ветвей; поля ветвей входят в объект', () => {
    const parameters = declarations({
      type: 'object',
      properties: { a: { type: 'integer' } },
      anyOf: [{ required: ['a'] }, { type: 'null' }],
    })
    expect(parameters.type).toBe('object')
    expect(parameters.nullable).toBe(true)
    expect(parameters.required).toEqual(['a'])
  })

  it('Поля, объявленные в ветвях, входят в объект (форму определяет первая объявившая их ветвь)', () => {
    const parameters = declarations({
      type: 'object',
      properties: { keep: { type: 'string' } },
      oneOf: [{ properties: { x: { type: 'string' } } }, { properties: { y: { type: 'number' } } }],
    })
    const props = propertiesOf(parameters)
    expect(Object.keys(props).sort()).toEqual(['keep', 'x', 'y'])
    expect(parameters.anyOf).toBeUndefined()
    expect(parameters.oneOf).toBeUndefined()
  })

  it('При явном скалярном type и union с аннотациями type сохраняется, пустая ветвь object не создаётся', () => {
    const parameters = declarations({ type: 'string', description: 'd', anyOf: [{ format: 'date' }, { format: 'uuid' }] })
    expect(parameters.type).toBe('string')
    expect(parameters.anyOf).toBeUndefined()
  })
})

describe('Булева schema', () => {
  it('Свойство false удаляется, items: true выводится по форме', () => {
    const parameters = declarations({
      type: 'object',
      properties: { gone: false, kept: { type: 'string' } },
      required: ['gone', 'kept'],
    })
    const props = propertiesOf(parameters)
    expect(Object.keys(props)).toEqual(['kept'])
    expect(parameters.required).toEqual(['kept'])
  })

  it('items: false всё равно заменяется допустимым items', () => {
    const parameters = declarations({ type: 'array', items: false })
    expect(parameters.type).toBe('array')
    expect(parameters.items).toMatchObject({ type: 'string' })
  })
})
