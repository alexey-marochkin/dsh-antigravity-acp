/**
 * 真机 adapter 夹具：把**真实的** AntigravityAcpAdapter 接到真实官方 ACP
 * server 进程上（不经过 DSH 宿主、不经过 index.ts 的插件装配）。
 *
 * 用途：复现「ACP 会话复用 / 续轮」这类只可能在真实 agent 上出现的时序问题。
 * 默认 skip：只有 `AGY_REAL_ACP=1` 时用例才创建它，且每次创建都会消耗账号额度。
 *
 * 与生产路径的差异（刻意保持最小）：
 * - 进程经 `node:child_process` 直接 spawn，不走 `ctx.subprocess`
 *   （宿主 subprocess 服务需要 cordis Context 装配，与本次问题无关）；
 * - 工具走 adapter 自带的 loopback MCP 桥（与生产一致），只是由本夹具充当
 *   「DSH 工具执行器」把结果回喂。
 *
 * 与生产**保持一致**的红线：
 * - 启动的是官方 **standalone ACP server**（`agy_acp_server[.exe|.par]`），不是
 *   `agy acp` CLI 包装；argv 只走 `defaultAgentArgs()`，绝不加
 *   `--dangerously-skip-permissions` 或任何放宽权限的开关；
 * - 环境由 `officialAgentEnv` 构造（PATH 只前置二进制目录、可写 TEMP、
 *   `AGY_ACP_FORCE_FILE_STORAGE=1`、转发用户目录与代理环境），不硬编码 PATH；
 * - `initialize` 上报与生产相同的 `AGY_CLIENT_CAPABILITIES`（fs / terminal 全关）；
 * - 登录态由 `ensureAcpCredentials` 准备（与生产同一条只读导入链）；**不自动
 *   登录**：未就绪时直接抛 `AGY_AUTH_REQUIRED`，绝不调用 `authenticate`
 *   （没有交互式浏览器时它会一直挂死）。
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { AgentLink, AGY_CLIENT_INFO, agentStreamFromSubprocess, officialAgentEnv } from '../../src/protocol/agent-link.js'
import type { AgentLink as AgentLinkType } from '../../src/protocol/agent-link.js'
import { AntigravityAcpAdapter } from '../../src/adapter/antigravity-adapter.js'
import type { AntigravityAcpAdapterOptions } from '../../src/adapter/antigravity-adapter.js'
import { AcpLifecycle } from '../../src/runtime/lifecycle.js'
import { createFileSessionMapStore } from '../../src/runtime/session-map.js'
import {
  createRuntimeDirectory,
  defaultAgentArgs,
  ensureAgentBinary,
  releaseRuntimeDirectory,
} from '../../src/runtime/binary.js'
import type { AgentBinaryResolution, RuntimeDirectoryLease } from '../../src/runtime/binary.js'
import { redactSensitiveText } from '../../src/runtime/redact.js'
import { AGY_CLIENT_CAPABILITIES } from '../../src/index.js'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'

/** 把 node 子进程包成 adapter 需要的最小 SubprocessHandle 形状（仅 stdio）。 */
function handleFor(child: ChildProcess): SubprocessHandle {
  return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr } as unknown as SubprocessHandle
}

/** 等待子进程退出：先 SIGTERM，超过 graceMs 未退出则 SIGKILL 兜底。 */
function waitForChildExit(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  child.kill('SIGTERM')
  return new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve() }, graceMs)
    child.once('exit', () => { clearTimeout(timer); resolve() })
  })
}

export interface RealAdapterLogLine { level: 'info' | 'warn'; message: string }

export interface RealAdapterOptions extends Partial<AntigravityAcpAdapterOptions> {
  /** 会话映射缓存目录；缺省在本次临时 workspace 下新建。 */
  cacheDir?: string
  /** 覆盖官方 ACP server 二进制（同 production：binaryPath → AGY_ACP_BIN → 缓存）。 */
  binaryPath?: string
  /** 目标 ACP server 版本（凭据准备与缓存解析用；缺省 1.5.2）。 */
  acpVersion?: string
}

export interface RealAdapter {
  adapter: AntigravityAcpAdapter
  /** adapter 自己打的诊断日志（本轮复现的关键证据）。 */
  logs: RealAdapterLogLine[]
  /** 已建立的链路，便于用例直接观察。 */
  links: AgentLinkType[]
  cacheDir: string
  dispose(): Promise<void>
}

/**
 * 造一个真实的 adapter：每个 worker 一条独立官方 ACP server 进程，会话映射与
 * 运行目录都写在本次独占的临时 workspace 下。
 * @param options - 覆盖项（cwd、parkSettleMs、resumeSessions、binaryPath 等）。
 * @returns adapter 与其日志收集器。
 */
export async function createRealAdapter(
  options: RealAdapterOptions = {},
): Promise<RealAdapter> {
  const { cacheDir: cacheDirOverride, binaryPath, acpVersion, cwd, ...adapterOverrides } = options
  const logs: RealAdapterLogLine[] = []
  const links: AgentLinkType[] = []
  // 单次适配器独占的临时 workspace：会话映射 + 官方进程运行目录都放这里。
  // dispose 只删除这一个我们自建的目录，绝不触碰用户 profile 或系统目录。
  const workspaceRoot = await fs.mkdtemp(join(tmpdir(), 'agy-real-'))
  const cacheDir = cacheDirOverride ?? join(workspaceRoot, 'sessions')
  const store = createFileSessionMapStore(cacheDir, () => undefined)
  const spawned: Array<{ link: AgentLinkType; child: ChildProcess; directory: RuntimeDirectoryLease }> = []
  const lifecycle = new AcpLifecycle()
  let teardown: (() => Promise<void>) | undefined

  // 二进制 + 凭据只在首次 getLink 时准备一次（single-flight），供后续复用。
  let startup: Promise<AgentBinaryResolution> | undefined

  const getLink = async (
    handlers: Parameters<AntigravityAcpAdapterOptions['getLink']>[0],
    signal?: AbortSignal,
  ): Promise<AgentLinkType> => {
    signal?.throwIfAborted()
    lifecycle.starting()
    // Сервер сам использует готовую авторизацию; тест не читает и не импортирует токены.
    const resolution = await (startup ??= ensureAgentBinary({ binaryPath, autoDownload: false, version: acpVersion }))
    signal?.throwIfAborted()
    lifecycle.startupPhase('spawn')
    const binaryDir = dirname(resolution.executablePath)
    // 运行目录：临时 workspace 下的一次启动独占目录，与 production 同一所有权清理机制。
    const directory = await createRuntimeDirectory({ root: join(workspaceRoot, 'runtime') })
    let stderrTail = ''
    // cwd 必须是二进制目录（Windows 需要同目录的 localharness_external.exe）。
    const child = spawn(resolution.executablePath, [...defaultAgentArgs()], {
      cwd: binaryDir,
      env: officialAgentEnv({ binaryDir, tmpDir: directory.path }),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    // 持续消费 stderr 并只保留尾部：既避免管道背压挂死，也不造成无界内存。
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-64 * 1024)
    })
    lifecycle.spawned()
    const link = new AgentLink({
      stream: agentStreamFromSubprocess(handleFor(child)),
      clientInfo: AGY_CLIENT_INFO,
      requestTimeoutMs: 120_000,
      handshakeTimeoutMs: 120_000,
      handlers,
      diagnostics: () => redactSensitiveText(stderrTail).slice(-1500) || undefined,
    })
    links.push(link)
    spawned.push({ link, child, directory })
    link.start()
    lifecycle.startupPhase('initialize')
    await link.initialize({ clientCapabilities: AGY_CLIENT_CAPABILITIES })
    // 登录态已就绪时官方 server 启动即自行认证，这里绝不调用 authenticate。
    lifecycle.ready()
    return link
  }

  const adapter = new AntigravityAcpAdapter({
    lifecycle,
    getLink,
    recycleLink: async (link) => {
      const index = spawned.findIndex((entry) => entry.link === link)
      if (index >= 0) {
        const entry = spawned[index]!
        spawned.splice(index, 1)
        await entry.link.close().catch(() => undefined)
        await waitForChildExit(entry.child, 5_000)
        await releaseRuntimeDirectory(entry.directory).catch(() => undefined)
      } else {
        await link.close().catch(() => undefined)
      }
      lifecycle.recycling()
      lifecycle.stopped()
    },
    registerBridgeTeardown: (fn) => { teardown = fn },
    sessionStore: store,
    resumeSessions: true,
    cancelGraceMs: 5_000,
    idleRecycleMs: 0,
    cwd: cwd ?? workspaceRoot,
    log: {
      info: (message) => logs.push({ level: 'info', message }),
      warn: (message, error) => logs.push({
        level: 'warn',
        message: `${message}${error ? `: ${error instanceof Error ? error.message : String(error)}` : ''}`,
      }),
    },
    ...adapterOverrides,
  } as AntigravityAcpAdapterOptions)

  return {
    adapter,
    logs,
    links,
    cacheDir,
    async dispose() {
      // 1. adapter 桥清理：停止回合、关闭 loopback MCP 桥、flush 会话映射。
      await teardown?.().catch(() => undefined)
      // 2. 关闭链路流（在途请求按 AgentLink 超时拒绝）。
      await Promise.allSettled(spawned.map((entry) => entry.link.close()))
      // 3. 终止官方进程并等退出，再释放运行目录（先退进程后删目录）。
      await Promise.allSettled(spawned.map((entry) => waitForChildExit(entry.child, 5_000)))
      for (const entry of spawned) await releaseRuntimeDirectory(entry.directory).catch(() => undefined)
      spawned.length = 0
      // 4. 关闭会话映射存储（释放自建的锁文件）。
      await store.close().catch(() => undefined)
      // 5. 删除我们自建的临时 workspace（仅自己的目录）。
      await fs.rm(workspaceRoot, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}
