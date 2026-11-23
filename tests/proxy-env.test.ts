import { describe, expect, it } from 'vitest'
import {
  ambientProxyEnv,
  buildProxyEnv,
  normalizeProxyUrl,
  ProxyConfigError,
  resolveProxy,
  resolveHttpsProxy,
  resolveProxyBypass,
} from '../src/runtime/proxy-env.js'

describe('normalizeProxyUrl', () => {
  it('Пустое значение означает отсутствие прокси', () => {
    expect(normalizeProxyUrl(undefined)).toBeUndefined()
    expect(normalizeProxyUrl('')).toBeUndefined()
    expect(normalizeProxyUrl('   ')).toBeUndefined()
  })

  it('Без scheme используется http', () => {
    expect(normalizeProxyUrl('127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(normalizeProxyUrl(' localhost:1080 ')).toBe('http://localhost:1080')
  })

  it('Явная scheme сохраняется и приводится к нижнему регистру, путь/запрос и прочее несущественное отбрасываются (порт по умолчанию сворачивается по правилам URL)', () => {
    expect(normalizeProxyUrl('HTTP://127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(normalizeProxyUrl('socks5://127.0.0.1:7891')).toBe('socks5://127.0.0.1:7891')
    expect(normalizeProxyUrl('https://proxy.internal:443/ignored?x=1')).toBe('https://proxy.internal')
    expect(normalizeProxyUrl('https://proxy.internal:8443/ignored')).toBe('https://proxy.internal:8443')
  })

  it('Имя и пароль из данных аутентификации прокси сохраняются', () => {
    expect(normalizeProxyUrl('http://user:pass@127.0.0.1:7890')).toBe('http://user:pass@127.0.0.1:7890')
    expect(normalizeProxyUrl('http://user@127.0.0.1:7890')).toBe('http://user@127.0.0.1:7890')
  })

  it('Сообщение об ошибке не показывает пароль прокси', () => {
    try {
      normalizeProxyUrl('http://user:secret@')
      expect.unreachable('Должно быть выброшено ProxyConfigError')
    } catch (error) {
      expect(error).toBeInstanceOf(ProxyConfigError)
      expect((error as Error).message).not.toContain('secret')
      expect((error as Error).message).toContain('Не удаётся разобрать адрес прокси')
    }
  })

  it('Некорректный адрес с аутентификацией без scheme тоже не показывает учётные данные', () => {
    for (const raw of ['alice:SECRET_PROXY_PASSWORD@[', 'http://alice:SECRET_PROXY_PASSWORD@[']) {
      try { normalizeProxyUrl(raw); expect.unreachable('expected invalid proxy') } catch (error) {
        expect(String(error)).not.toContain('SECRET_PROXY_PASSWORD')
        expect(String(error)).not.toContain('alice')
      }
    }
    expect(() => normalizeProxyUrl('socks4://localhost:1080')).toThrow(/Неподдерживаемый протокол прокси/)
  })

  it('Неподдерживаемый протокол и плохой адрес выбрасывают ProxyConfigError', () => {
    expect(() => normalizeProxyUrl('ftp://127.0.0.1:21')).toThrow(ProxyConfigError)
    expect(() => normalizeProxyUrl('http://')).toThrow(ProxyConfigError)
    expect(() => normalizeProxyUrl('::::')).toThrow(ProxyConfigError)
  })
})

describe('resolveProxyBypass', () => {
  it('Локальные адреса добавляются всегда, дубликаты убираются с сохранением порядка', () => {
    expect(resolveProxyBypass(undefined)).toBe('localhost,127.0.0.1,::1')
    expect(resolveProxyBypass('')).toBe('localhost,127.0.0.1,::1')
  })

  it('Записи пользователя идут первыми, локальные не дублируются, даже если уже есть', () => {
    expect(resolveProxyBypass('10.0.0.0/8, 127.0.0.1 ,*.internal')).toBe('10.0.0.0/8,127.0.0.1,*.internal,localhost,::1')
  })
})

describe('resolveProxy', () => {
  it('Без url конфигурация не создаётся', () => {
    expect(resolveProxy(undefined)).toBeUndefined()
    expect(resolveProxy({})).toBeUndefined()
    expect(resolveProxy({ bypass: '10.0.0.0/8' })).toBeUndefined()
  })

  it('url нормализуется, bypass объединяется', () => {
    expect(resolveProxy({ url: '127.0.0.1:7890', bypass: '10.0.0.0/8' })).toEqual({
      url: 'http://127.0.0.1:7890',
      bypass: '10.0.0.0/8,localhost,127.0.0.1,::1',
    })
  })
})

describe('resolveHttpsProxy', () => {
  it('Без адреса прокси наследуется HTTPS_PROXY, NO_PROXY и loopback сохраняются', () => {
    expect(resolveHttpsProxy({ url: '' }, { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: '*.internal' })).toEqual({
      url: 'http://127.0.0.1:7890', bypass: '*.internal,localhost,127.0.0.1,::1',
    })
  })
  it('Явный адрес и список исключений приоритетны; очистка адреса возвращает прокси из окружения', () => {
    const env = { HTTPS_PROXY: 'http://ambient:7890', NO_PROXY: '*.internal' }
    expect(resolveHttpsProxy({ url: 'explicit:8080', bypass: '' }, env)).toEqual({ url: 'http://explicit:8080', bypass: 'localhost,127.0.0.1,::1' })
    expect(resolveHttpsProxy({ url: '   ' }, env)?.url).toBe('http://ambient:7890')
  })
  it('Выбор идёт по порядку lowercase HTTPS, uppercase HTTPS, ALL_PROXY, HTTP_PROXY; прямое подключение только если нет ни одного', () => {
    expect(resolveHttpsProxy({}, { https_proxy: 'http://lower:1', HTTPS_PROXY: 'http://upper:2', ALL_PROXY: 'http://all:3' })?.url).toBe('http://lower:1')
    expect(resolveHttpsProxy({}, { ALL_PROXY: 'http://all:3', HTTP_PROXY: 'http://http:4' })?.url).toBe('http://all:3')
    expect(resolveHttpsProxy({}, { HTTP_PROXY: 'http://http:4' })?.url).toBe('http://http:4')
    expect(resolveHttpsProxy({}, {})).toBeUndefined()
    expect(() => resolveHttpsProxy({}, { HTTPS_PROXY: 'ftp://bad:21' })).toThrow(ProxyConfigError)
  })
})

describe('buildProxyEnv', () => {
  it('Без прокси переменные не вставляются', () => {
    expect(buildProxyEnv(undefined)).toBeUndefined()
    expect(buildProxyEnv({ url: '  ' })).toBeUndefined()
  })

  it('Обе регистровые формы *_PROXY пишут один и тот же адрес', () => {
    const env = buildProxyEnv({ url: 'socks5://127.0.0.1:7891' })
    expect(env).toEqual({
      HTTP_PROXY: 'socks5://127.0.0.1:7891',
      HTTPS_PROXY: 'socks5://127.0.0.1:7891',
      ALL_PROXY: 'socks5://127.0.0.1:7891',
      NO_PROXY: 'localhost,127.0.0.1,::1',
      http_proxy: 'socks5://127.0.0.1:7891',
      https_proxy: 'socks5://127.0.0.1:7891',
      all_proxy: 'socks5://127.0.0.1:7891',
      no_proxy: 'localhost,127.0.0.1,::1',
    })
  })
})

describe('ambientProxyEnv', () => {
  it('Без прокси-окружения возвращается undefined (ничего не выдумывается)', () => {
    expect(ambientProxyEnv({})).toBeUndefined()
    expect(ambientProxyEnv({ NO_PROXY: 'example.com' })).toBeUndefined()
  })

  it('Передаются имена, заданные пользователем, с дополнением регистровой формы; loopback всегда входит в список исключений', () => {
    const env = ambientProxyEnv({ HTTPS_PROXY: 'http://127.0.0.1:7890', no_proxy: '10.0.0.0/8' })
    expect(env).toEqual({
      NO_PROXY: '10.0.0.0/8,localhost,127.0.0.1,::1',
      no_proxy: '10.0.0.0/8,localhost,127.0.0.1,::1',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      https_proxy: 'http://127.0.0.1:7890',
    })
  })

  it('ALL_PROXY служит резервом для обеих scheme и при этом передаётся отдельно', () => {
    const env = ambientProxyEnv({ ALL_PROXY: 'socks5://127.0.0.1:7891' })
    expect(env?.HTTPS_PROXY).toBe('socks5://127.0.0.1:7891')
    expect(env?.HTTP_PROXY).toBe('socks5://127.0.0.1:7891')
    expect(env?.ALL_PROXY).toBe('socks5://127.0.0.1:7891')
  })

  it('Имя в нижнем регистре приоритетнее имени в верхнем (как в порядке чтения undici)', () => {
    const env = ambientProxyEnv({ https_proxy: 'http://lower:1', HTTPS_PROXY: 'http://upper:2' })
    expect(env?.HTTPS_PROXY).toBe('http://lower:1')
  })
})
