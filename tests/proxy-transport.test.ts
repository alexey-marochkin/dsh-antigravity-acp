import { createServer } from 'node:net'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { Duplex } from 'node:stream'
import * as tls from 'node:tls'
import { gzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { createProxyTransport, iterateProxySse, PROXY_RESPONSE_BYTES, PROXY_STREAM_RESPONSE_BYTES, readProxyText } from '../src/proxy/transport.js'
import { resolveHttpsProxy } from '../src/runtime/proxy-env.js'

vi.mock('node:tls', async original => {
  const actual = await original<typeof import('node:tls')>()
  return { ...actual, connect: vi.fn(actual.connect) }
})

const url = 'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse'

/** Локальный TLS-узел в памяти; без сертификатов, учётных данных и удалённого ввода-вывода. */
function syntheticPeer(onRequest: (socket: Duplex) => void): Duplex {
  const socket = new Duplex({
    read() {},
    write(_chunk, _encoding, done) { done(); queueMicrotask(() => onRequest(socket)) },
  })
  vi.mocked(tls.connect).mockImplementationOnce(() => {
    queueMicrotask(() => socket.emit('secureConnect'))
    return socket as tls.TLSSocket
  })
  return socket
}

async function sseData(response: Response, maxFrameBytes?: number): Promise<string[]> {
  const data: string[] = []
  for await (const event of iterateProxySse(response, { idleTimeoutMs: 1000, maxFrameBytes })) data.push(event.data)
  return data
}

describe('Подключение HTTP и HTTPS через прокси в режиме прокси', () => {
  it('При пустом адресе плагина нативный TLS-запрос реально отправляет CONNECT прокси из окружения', async () => {
    const controller = new AbortController()
    let packet = ''
    const server = createServer(socket => {
      socket.on('error', () => {})
      socket.once('data', bytes => { packet = bytes.toString('ascii'); controller.abort(); socket.destroy() })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const port = (server.address() as AddressInfo).port
      const transport = createProxyTransport({ resolveProxy: () => resolveHttpsProxy({ url: '' }, { HTTPS_PROXY: `http://127.0.0.1:${port}` }) })
      await expect(transport.request({ url, body: '{}', signal: controller.signal })).rejects.toMatchObject({ code: 'cancelled' })
      expect(packet).toMatch(/^CONNECT daily-cloudcode-pa\.googleapis\.com:443 HTTP\/1\.1/)
      expect(packet).not.toContain('Authorization')
    } finally {
      controller.abort()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
  it('При попадании цели в список исключений внешний прокси не используется', async () => {
    syntheticPeer(peer => { peer.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}')); peer.push(null) })
    const response = await createProxyTransport({ resolveProxy: () => ({ url: 'http://unreachable.invalid:7890', bypass: '*.googleapis.com' }) }).request({ url, body: '{}' })
    expect(await readProxyText(response)).toBe('{}')
  })
  it.each(['http', 'https'])('Прокси %s сначала использует соответствующий протокол рукопожатия', async protocol => {
    const controller = new AbortController()
    let firstPacket = Buffer.alloc(0)
    const server = createServer(socket => {
      socket.on('error', () => {})
      socket.once('data', bytes => {
        firstPacket = bytes
        controller.abort()
        socket.destroy()
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const port = (server.address() as AddressInfo).port
      const transport = createProxyTransport({ resolveProxy: () => ({ url: `${protocol}://127.0.0.1:${port}`, bypass: '' }) })
      await expect(transport.request({
        url: 'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
        accessToken: 'synthetic', body: '{}', signal: controller.signal,
      })).rejects.toMatchObject({ code: 'cancelled' })
      if (protocol === 'https') {
        expect(firstPacket[0]).toBe(0x16) // TLS ClientHello
        expect(firstPacket[1]).toBe(0x03)
      } else expect(firstPacket.toString('ascii')).toMatch(/^CONNECT daily-cloudcode-pa\.googleapis\.com:443 HTTP\/1\.1/)
    } finally {
      controller.abort()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})

describe('Полный HTTP-ответ режима прокси', () => {
  it('Обычный EOF до заголовков ответа сразу даёт offline, без ожидания тайм-аута заголовков', async () => {
    syntheticPeer(socket => socket.push(null))
    await expect(createProxyTransport({ responseHeaderTimeoutMs: 1000 }).request({ url, accessToken: 'synthetic', body: '{}' })).rejects.toMatchObject({ code: 'offline', accepted: true })
  })

  it('chunked + gzip поддерживают разборку, расширения и корректный trailer', async () => {
    const encoded = gzipSync(Buffer.from('data: {"text":"привет"}\n\ndata: [DONE]\n\n'))
    const body = Buffer.concat([Buffer.from(`${encoded.length.toString(16)};synthetic=yes\r\n`), encoded, Buffer.from('\r\n0\r\nX-Synthetic: ok\r\n\r\n')])
    const socket = syntheticPeer(peer => {
      peer.push(Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Encoding: gzip\r\n\r\n'))
      for (let index = 0; index < body.length; index += 3) peer.push(body.subarray(index, index + 3))
    })
    const response = await createProxyTransport().request({ url, accessToken: 'synthetic', body: '{}' })
    expect(await sseData(response)).toEqual(['{"text":"привет"}', '[DONE]'])
    expect(socket.destroyed).toBe(true)
  })

  it('Незавершённый большой HTTP chunk тоже постепенно выдаёт SSE', async () => {
    const socket = syntheticPeer(peer => {
      peer.push(Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n100000\r\ndata: {"text":"early"}\n\n'))
    })
    const response = await createProxyTransport().request({ url, body: '{}' })
    const events = iterateProxySse(response, { idleTimeoutMs: 100 })
    expect(await events.next()).toMatchObject({ value: { data: '{"text":"early"}' }, done: false })
    await events.return(undefined)
    expect(socket.destroyed).toBe(true)
  })

  it('Слишком большой и незавершённый HTTP chunk ограничен бюджетом байтов ответа', async () => {
    syntheticPeer(peer => {
      peer.push(Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\na00000\r\n'))
      peer.push(Buffer.alloc(9 * 1024 * 1024))
    })
    const response = await createProxyTransport().request({ url: url.replace('streamGenerateContent?alt=sse', 'fetchAvailableModels'), body: '{}' })
    await expect(iterateProxySse(response, { idleTimeoutMs: 1000 }).next()).rejects.toMatchObject({ code: 'response-too-large', message: expect.stringContaining('8 MiB') })
  })

  it('Многокадровый поток успешной генерации может превышать прежние 8 MiB и корректно завершаться', async () => {
    const frame = Buffer.from(`data: ${JSON.stringify({ text: 'x'.repeat(128 * 1024) })}\n\n`)
    const count = Math.floor(PROXY_RESPONSE_BYTES / frame.length) + 2
    const end = Buffer.from('data: [DONE]\n\n')
    syntheticPeer(peer => {
      peer.push(Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${frame.length * count + end.length}\r\n\r\n`))
      for (let i = 0; i < count; i++) peer.push(frame)
      peer.push(end)
      peer.push(null)
    })
    const response = await createProxyTransport().request({ url, body: '{}' })
    let frames = 0
    let endSeen = false
    for await (const event of iterateProxySse(response, { idleTimeoutMs: 1000 })) {
      if (event.data === '[DONE]') endSeen = true
      else frames++
    }
    expect(frames).toBe(count)
    expect(endSeen).toBe(true)
  })

  it('Ответ генерации по-прежнему ограничен 64 MiB после распаковки', async () => {
    const frame = Buffer.from(`data: ${'x'.repeat(256 * 1024)}\n\n`)
    const allowed = Math.floor(PROXY_STREAM_RESPONSE_BYTES / frame.length)
    let sent = 0
    const response = new Response(new ReadableStream({ pull(controller) {
      if (sent < allowed + 1) { sent++; controller.enqueue(frame) }
      else controller.close()
    } }))
    const consume = async () => { for await (const event of iterateProxySse(response)) expect(event.data.length).toBe(256 * 1024) }
    await expect(consume()).rejects.toMatchObject({ code: 'response-too-large', message: expect.stringContaining('64 MiB') })
  })

  it('Неуспешный ответ генерации по-прежнему ограничен 8 MiB на транспортном уровне', async () => {
    syntheticPeer(peer => {
      peer.push(Buffer.from('HTTP/1.1 503 Unavailable\r\nContent-Encoding: gzip\r\n\r\n'))
      peer.push(Buffer.alloc(PROXY_RESPONSE_BYTES + 1))
    })
    const response = await createProxyTransport().request({ url, body: '{}' })
    await expect(readProxyText(response)).rejects.toMatchObject({ code: 'response-too-large', message: expect.stringContaining('8 MiB') })
  })

  it('Обрезка Content-Length и обрезка chunked обе дают offline', async () => {
    for (const raw of [
      'HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\nshort',
      'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n8\r\nshort',
    ]) {
      syntheticPeer(peer => { peer.push(Buffer.from(raw)); peer.push(null) })
      const response = await createProxyTransport().request({ url, body: '{}' })
      await expect(readProxyText(response, { idleTimeoutMs: 1000 })).rejects.toMatchObject({ code: 'offline' })
    }
  })

  it('Отмена тела ответа сразу закрывает нижележащее соединение', async () => {
    const controller = new AbortController()
    const socket = syntheticPeer(peer => peer.push(Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n')))
    const response = await createProxyTransport().request({ url, body: '{}', signal: controller.signal })
    const reading = readProxyText(response, { signal: controller.signal, idleTimeoutMs: 1000 })
    controller.abort()
    await expect(reading).rejects.toMatchObject({ code: 'cancelled' })
    expect(socket.destroyed).toBe(true)
  })

  it('SSE принимает CR-переводы и фрагментированный UTF-8; сверхдлинный кадр без перевода строки тоже своевременно даёт сбой', async () => {
    const data = new TextEncoder().encode('data: привет\r\rdata: [DONE]\r\r')
    const response = new Response(new ReadableStream({ start(controller) {
      for (let index = 0; index < data.length; index++) controller.enqueue(data.subarray(index, index + 1))
      controller.close()
    } }))
    expect(await sseData(response)).toEqual(['привет', '[DONE]'])
    await expect(sseData(new Response('data: ' + 'x'.repeat(100)), 16)).rejects.toMatchObject({ code: 'frame-too-large' })
  })
})
