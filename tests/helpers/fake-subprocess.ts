/**
 * Тестовый фальшивый ctx.subprocess (оригинальный, не продуктовый код).
 *
 * Реальные процессы не запускаются, child_process не затрагивается: каждый `spawn` создаёт внутрипроцессный двунаправленный
 * **байтовый** канал и по форме `SubprocessHandle` из dsh-subprocess предоставляет
 * stdin/stdout, чтобы `ndJsonStream` (NDJSON over stdio) в производственном коде работал как обычно.
 * Сторона agent получает `Stream` сообщений того же канала и его можно сразу передать FakeAcpAgent.
 */
import { PassThrough, Readable, Writable } from 'node:stream'
import { ndJsonStream } from '@agentclientprotocol/sdk'
import type { Stream } from '@agentclientprotocol/sdk'
import type { SubprocessHandle, SubprocessOutcome, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

export interface FakeAgentProcess {
  /** handle, передаваемый тестируемому коду (возвращаемое значение launchAcpAgent). */
  readonly handle: SubprocessHandle
  /** Двунаправленный поток сообщений стороны agent; передав его FakeAcpAgent, можно играть официальный ACP server. */
  readonly stream: Stream
  /** Был ли процесс завершён через terminate() или имитирован сбой. */
  terminated(): boolean
  /** Имитирует самостоятельный выход дочернего процесса (без terminate() тестируемого кода). */
  crash(): void
  /**
   * Добавляет текст в stderr, имитируя диагностику официального процесса.
   * В режиме collect производственный код читает `handle.collected.stderr.readFrom(0)`; без этой
   * возможности логика обезличивания во всех случаях читала бы пустую строку, то есть покрытие было бы нулевым.
   */
  writeStderr(text: string): void
}

export interface FakeSubprocessHarness {
  /** Рантайм, внедряемый в ctx.subprocess. */
  readonly runtime: SubprocessRuntime
  /** Фальшивые процессы в порядке spawn. */
  readonly spawns: FakeAgentProcess[]
}

/**
 * Создаёт фальшивый рантайм subprocess.
 * @param onSpawn синхронный обратный вызов после каждого spawn: к нему привязывается фальшивый agent этого процесса.
 */
export function createFakeSubprocessRuntime(onSpawn?: (process: FakeAgentProcess) => void): FakeSubprocessHarness {
  const spawns: FakeAgentProcess[] = []
  const runtime = {
    spawn: () => {
      const process = createFakeAgentProcess()
      spawns.push(process)
      onSpawn?.(process)
      return process.handle
    },
  } as unknown as SubprocessRuntime
  return { runtime, spawns }
}

function createFakeAgentProcess(): FakeAgentProcess {
  // Два противоположно направленных байтовых канала: байты, записанные client, идут в agent через toAgent,
  // а байты, записанные agent, идут в client через fromAgent.
  const toAgent = new PassThrough()
  const fromAgent = new PassThrough()
  // Буфер stderr режима collect: форма совпадает с SubprocessOutputRead из dsh-subprocess
  // ({ text, nextOffset, lossy, spillPath? }), чтобы будущее чтение этих полей не давало ложный успех.
  let stderrBuffer = ''
  const collected = {
    stderr: {
      readFrom: (offset: number) => ({
        text: stderrBuffer.slice(offset),
        nextOffset: stderrBuffer.length,
        lossy: false,
      }),
    },
  }
  let terminated = false
  let resolveExit: ((outcome: SubprocessOutcome) => void) | undefined
  const done = new Promise<SubprocessOutcome>((resolve) => {
    resolveExit = resolve
  })
  const handle = {
    stdin: toAgent,
    stdout: fromAgent,
    stderr: undefined,
    control: undefined,
    collected,
    done,
    terminate: () => {
      if (terminated) return
      terminated = true
      // Канал закрывается через EOF (end, а не destroy): это эквивалентно закрытию stdio после выхода дочернего процесса
      // и не заставляет адаптер web stream выбрасывать необработанное premature-close.
      if (!toAgent.writableEnded && !toAgent.destroyed) toAgent.end()
      if (!fromAgent.writableEnded && !fromAgent.destroyed) fromAgent.end()
      resolveExit?.({ exitCode: 0, signal: null })
    },
    waitForExit: async () => true,
  } as unknown as SubprocessHandle
  // Сторона agent: байты, идущие обратно client, идут через fromAgent, а прочитанные от client — из toAgent.
  const stream = ndJsonStream(
    Writable.toWeb(fromAgent) as WritableStream<Uint8Array>,
    Readable.toWeb(toAgent) as ReadableStream<Uint8Array>,
  )
  const crash = () => {
    handle.terminate()
  }
  const writeStderr = (text: string) => {
    stderrBuffer += text
  }
  return { handle, stream, terminated: () => terminated, crash, writeStderr }
}
