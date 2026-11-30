/**
 * 插件配置接口与 schemastery Schema。
 * schema 写法对准已安装 @deepseek-ai/schemastery 3.18.x 的实际导出。
 */
import Schema from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import {
  GEMINI_REASONING_EFFORTS, MAX_MODEL_CONTEXT_WINDOW, MAX_MODEL_OUTPUT_TOKENS,
  MAX_MODEL_STOP_LENGTH, MAX_MODEL_STOP_SEQUENCES, MAX_MODEL_TEMPERATURE,
} from './adapter/model-settings.js'
import type { GeminiReasoningEffort } from './adapter/model-settings.js'
import { DEFAULT_ACP_SERVER_VERSION } from './runtime/binary.js'

/** 单个模型目录条目上的用户设置；键是 DSH 模型选择器里的模型 ID。 */
export interface ModelOverride {
  /** 是否出现在 DSH 模型选择器；省略等同启用。停用不删除目录条目，仍可被会话请求。 */
  enabled?: boolean
  /** 该模型的默认思考档位；未在 DSH 思考强度菜单选择时使用，省略按官方默认（medium）。 */
  effort?: 'low' | 'medium' | 'high'
  /** 显示名覆盖；省略用官方目录名称。 */
  name?: string
  /** 映射到官方模型 ID，原样写入 ACP 会话，优先于家族 + 档位路由。 */
  target?: string
  /** 用户覆盖的上下文窗口（token）。 */
  contextWindow?: number
  /** 默认最大输出 token 数。 */
  maxTokens?: number
  temperature?: number
  stop?: string[]
  /** 图片输入能力配置；实际输入仍取决于路由的附件处理能力。 */
  supportsImage?: boolean
  /** 标准 Gemini 请求的默认思考档位，与路由的 effort 独立。 */
  reasoningEffort?: GeminiReasoningEffort
}

export interface AntigravityHostConfig {
  /** Maximum independent ACP workers, started on demand. */
  maxConcurrentSessions?: number
  /** Maximum wait for an available worker. */
  queueTimeoutMs?: number
  /** Explicit official CLI path, re-detected for manual reads. */
  agyCliPath?: string
  /** 插件启用时提前启动 ACP 连接并保留给聊天使用；不发送模型消息。 */
  autoWarmup?: boolean
  /** 官方 agy-acp-server 可执行文件路径；优先级高于 AGY_ACP_BIN 与自动下载。 */
  binaryPath?: string
  /** 未找到本地二进制时是否自动从 dl.google.com 下载（默认 true）。 */
  autoDownload?: boolean
  /** 传给 ACP server 的额外命令行参数。 */
  extraArgs?: string[]
  /** 自动下载的目标版本（默认 1.5.2）。 */
  acpVersion?: string
  /** 单个 ACP 请求默认超时（毫秒）。 */
  requestTimeoutMs?: number
  /** initialize 握手等待上限（毫秒）；官方进程冷启动可达 1 分钟。 */
  handshakeTimeoutMs?: number
  /**
   * authenticate（oauth-personal，需人工在浏览器完成授权）的等待上限（毫秒）。
   * 独立于 requestTimeoutMs，默认 5 分钟。
   */
  authTimeoutMs?: number
  /** 单轮 session/prompt 的等待上限（毫秒）；ACP 回合可能很长，默认 30 分钟。 */
  promptTimeoutMs?: number
  /**
   * 单次 ACP prompt 的 UTF-8 字节预算（默认 176,000）。上游硬上限 192,001 字节，
   * 普通聊天不发送残缺历史；中文等多字节字符按实际字节计。
   */
  promptByteBudget?: number
  /**
   * MCP 工具目录 JSON 字节预算（默认 55,000）。官方 agent 对超约 60KB 的目录
   * 会丢弃工具；超预算时从最长描述裁剪以保全部工具可见。0 禁用裁剪。
   */
  toolCatalogByteBudget?: number
  /** 并发 MCP tools/call 的聚合窗口（毫秒），决定同一轮携带多少 tool-call block。 */
  bridgeParkSettleMs?: number
  /**
   * 按模型 ID 的目录与生成设置，只作用于已登记的模型。
   */
  modelOverrides?: Record<string, ModelOverride>
  /**
   * 官方进程出网代理（如 http://127.0.0.1:7890）。留空继承宿主代理，宿主未配置才直连；
   * 填入后同时注入大小写两套 *_PROXY 与 NO_PROXY。
   */
  proxyUrl?: string
  /**
   * 代理排除列表（逗号分隔）。localhost/127.0.0.1/::1 始终自动排除，
   * 因为私有 MCP 桥与 OAuth 回调都在 loopback 上。
   */
  proxyBypass?: string
  /**
   * 复用同一个 ACP 会话：同一 DSH 对话的后续回合只发送新增消息，不再每轮
   * `session/new` 并重放全部历史。历史被压缩/回退或编辑时
   * 仍会受控重建。关闭后回到「每轮新会话 + 全量重放」的旧行为。
   */
  reuseSessions?: boolean
  /**
   * 跨进程恢复 ACP 会话：插件/宿主重启后，若上次留下会话映射，尝试用
   * `session/resume` 或 `session/load` 恢复该对话。临时故障保留游标；
   * 历史已改写则不能直接续接。
   */
  resumeSessions?: boolean
  /**
   * 用户取消（停止按钮）后是否保留官方进程：默认开启，显式关闭则立即回收。
   * 开启后先等 `cancelGraceMs` 让 agent 确认停止；确认后保留可复用会话和进程。
   */
  keepProcessAfterCancel?: boolean
  /** 取消后的确认宽限（毫秒）；0 表示不等待、立即回收。 */
  cancelGraceMs?: number
  /** 保留进程的最长空闲时间（毫秒），超时回收；0 表示不设上限。 */
  idleRecycleMs?: number
  /**
   * 代理模式开关（默认关闭）：开启后本 bundle 的第二行组件
   * `antigravity-proxy-router` 接管模型生成——直接持有 OAuth 凭据、
   * 以 agy CLI 线身份直连 Cloud Code Assist，不再经过官方 ACP 进程；
   * 同时宿主行注销 `antigravity-acp` 路由，两种模式互斥。
   * 关闭（默认）时一切行为与现在相同：生成走官方 ACP。
   */
  proxyMode?: boolean
  /**
   * 是否允许官方 ACP 生成链路（默认关闭）。
   *
   * 与 `proxyMode` 共同决定注册哪条生成路由：代理模式优先；两者都关闭时
   * ACP 与代理都不注册，插件只保留 AI Studio / Vertex AI 两条 API 路由。
   */
  acpEnabled?: boolean
  /**
   * 是否允许额度取数调用本机官方 agy CLI（默认关闭）。
   * 关闭时任何模式都不 spawn agy：代理模式套餐额度用代理账户，ACP 模式走
   * Cloud Code Assist HTTP，AI Credits 不查询。
   * 开启后 ACP 模式才运行 `agy -p /usage` 与 `agy -p /credits`；代理模式
   * 套餐额度仍用代理账户，只有 AI Credits 调用 `agy -p /credits`。
   */
  cliQuotaEnabled?: boolean
  /** 编排模式（antigravity-orchestrator）配置。 */
  orchestrator?: OrchestratorConfig
  /**
   * 附属功能模块的逐项开关（默认全关）。键是功能 id（见 src/features/specs.ts），
   * 值为是否启用。开启后由宿主行的功能注册表动态挂载，无需重载宿主；当前生成模式
   * 不在该功能 compatibleModes 内时即使开关打开也不挂载。
   */
  features?: Record<string, boolean>
  /**
   * AI Studio 独立 provider 开关（默认关闭）：开启后本 bundle 的第三行组件
   * `antigravity-aistudio-router` 注册 `aistudio` 路由，用 Gemini API key 直连
   * generativelanguage.googleapis.com。与 ACP / 代理两条互斥链路并存（服务不同
   * 的 Gemini 模型），不参与模式仲裁；key 未配置时即使开关打开也不注册路由。
   */
  aistudioEnabled?: boolean
  /**
   * AI Studio API key 的凭据引用名（POSIX 环境变量名，默认 AISTUDIO_API_KEY）。
   * 设置只存引用名，真实值经宿主 credentials 接缝按操作解析，不进设置明文/日志。
   */
  aistudioCredentialRef?: string
  vertexEnabled?: boolean
  vertexProject?: string
  vertexLocation?: string
  vertexModels?: string[]
}

/** 编排模式（planner → executor）的用户配置。 */
export interface OrchestratorConfig {
  enabled?: boolean
  plannerModel?: 'gemini-4-neon' | 'gemini-4-argon' | 'claude-opus-5-5'
  plannerEffort?: 'low' | 'medium' | 'high'
  executorModel?: 'gemini-4-hydrogen' | 'claude-sonnet-5-5'
  executorEffort?: 'low' | 'medium' | 'high'
  maxPlansPerTurn?: number
  plannerTimeoutMs?: number
  showPlan?: boolean
}

// Only fields owned by the custom settings card are live. Ordinary launch/pool
// configuration remains ordinary, so editing it still follows the host lifecycle.
export const LIVE_SETTING_KEYS = ['autoWarmup', 'reuseSessions', 'modelOverrides', 'proxyUrl', 'proxyBypass', 'agyCliPath', 'resumeSessions', 'keepProcessAfterCancel', 'cancelGraceMs', 'idleRecycleMs', 'proxyMode', 'acpEnabled', 'cliQuotaEnabled', 'orchestrator', 'features', 'aistudioEnabled', 'aistudioCredentialRef', 'vertexEnabled', 'vertexProject', 'vertexLocation', 'vertexModels'] as const
export type LiveSettingKey = typeof LIVE_SETTING_KEYS[number]
export type AntigravityPluginConfig = Omit<AntigravityHostConfig, LiveSettingKey> & {
  [K in LiveSettingKey]?: AntigravityHostConfig[K] | Volatile<AntigravityHostConfig[K]>
}

function readSetting<T>(value: T | Volatile<T | undefined> | undefined): T | undefined {
  // Config snapshots are read-only at runtime. Call sites only read or capture the value.
  return typeof value === 'object' && value !== null && 'get' in value ? (value as Volatile<T | undefined>).get() as T | undefined : value as T | undefined
}

/** Keep references live; callers may spread this view to capture one operation. */
export function liveHostConfig(config: AntigravityPluginConfig): AntigravityHostConfig {
  return {
    ...config,
    get autoWarmup() { return readSetting(config.autoWarmup) },
    get reuseSessions() { return readSetting(config.reuseSessions) },
    get modelOverrides() { return readSetting(config.modelOverrides) },
    get proxyUrl() { return readSetting(config.proxyUrl) },
    get proxyBypass() { return readSetting(config.proxyBypass) },
    get agyCliPath() { return readSetting(config.agyCliPath) },
    get resumeSessions() { return readSetting(config.resumeSessions) },
    get keepProcessAfterCancel() { return readSetting(config.keepProcessAfterCancel) },
    get cancelGraceMs() { return readSetting(config.cancelGraceMs) },
    get idleRecycleMs() { return readSetting(config.idleRecycleMs) },
    get proxyMode() { return readSetting(config.proxyMode) },
    get acpEnabled() { return readSetting(config.acpEnabled) },
    get cliQuotaEnabled() { return readSetting(config.cliQuotaEnabled) },
    get orchestrator() { return readSetting(config.orchestrator) },
    get features() { return readSetting(config.features) },
    get aistudioEnabled() { return readSetting(config.aistudioEnabled) },
    get aistudioCredentialRef() { return readSetting(config.aistudioCredentialRef) },
    get vertexEnabled() { return readSetting(config.vertexEnabled) },
    get vertexProject() { return readSetting(config.vertexProject) },
    get vertexLocation() { return readSetting(config.vertexLocation) },
    get vertexModels() { return readSetting(config.vertexModels) },
  }
}

/** 官方思考档位；与 runtime/agy-cli.ts 的 AGY_REASONING_EFFORTS 一致。 */
export const MODEL_EFFORTS = ['low', 'medium', 'high'] as const

/**
 * modelOverrides 的 schema。
 *
 * TS2742 规避：`Schema.dict` 的推断类型引用 schemastery 依赖的 cosmokit
 * `Dict`；npm ci 在版本分叉时会把 cosmokit 嵌套进
 * `@deepseek-ai/schemastery/node_modules`，导出类型无法命名该路径（本机
 * 扁平提升才看不出来）。末尾的显式标注把 Config 的类型收敛到本包
 * `ModelOverride`，只经过可移植路径。
 */
const ModelOverrideSchema = Schema.object({
  enabled: Schema.boolean().description('是否出现在 DSH 模型选择器；未设置时使用对应路由的目录默认值'),
  effort: Schema.union(MODEL_EFFORTS).description('默认思考档位：low / medium / high'),
  name: Schema.string().description('显示名覆盖'),
  target: Schema.string().description('映射到的官方模型 ID，优先于家族 + 档位路由'),
  contextWindow: Schema.natural().min(2).max(MAX_MODEL_CONTEXT_WINDOW).description('上下文窗口覆盖值（token）'),
  maxTokens: Schema.natural().min(1).max(MAX_MODEL_OUTPUT_TOKENS).description('默认最大输出 token 数'),
  temperature: Schema.transform(Schema.number().min(0).max(MAX_MODEL_TEMPERATURE), value => {
    // Schemastery 的 min/max 不会拒绝 NaN；本字段也可由调用方用 JS 对象提供。
    if (Number.isNaN(value)) throw new TypeError('temperature 必须是有限数值')
    return value
  }, true).description('默认温度（0–2）'),
  // 外层 union 保持缺省；Schema.array 本身会为缺失的字段填入空数组。
  stop: Schema.union([Schema.array(Schema.string().max(MAX_MODEL_STOP_LENGTH).pattern(/\S/u).required()).max(MAX_MODEL_STOP_SEQUENCES)])
    .description('默认停止序列（最多 5 条，每条包含非空白字符）'),
  supportsImage: Schema.boolean().description('图片输入能力配置；实际输入取决于路由的附件处理能力'),
  reasoningEffort: Schema.union(GEMINI_REASONING_EFFORTS).description('标准 Gemini 请求的默认思考档位'),
})

const ORCHESTRATOR_PLANNER_MODELS = ['gemini-4-neon', 'gemini-4-argon', 'claude-opus-5-5'] as const
const ORCHESTRATOR_EXECUTOR_MODELS = ['gemini-4-hydrogen', 'claude-sonnet-5-5'] as const

const OrchestratorSchema = Schema.object({
  enabled: Schema.boolean().default(true).description('启用编排模式（planner → executor）'),
  plannerModel: Schema.union(ORCHESTRATOR_PLANNER_MODELS).default('claude-opus-5-5').description('规划阶段模型：gemini-4-neon / gemini-4-argon / claude-opus-5-5'),
  plannerEffort: Schema.union(MODEL_EFFORTS).default('medium').description('规划阶段思考档位：low / medium / high'),
  executorModel: Schema.union(ORCHESTRATOR_EXECUTOR_MODELS).default('gemini-4-hydrogen').description('执行阶段模型：gemini-4-hydrogen / claude-sonnet-5-5'),
  executorEffort: Schema.union(MODEL_EFFORTS).default('medium').description('执行阶段思考档位：low / medium / high'),
  maxPlansPerTurn: Schema.natural().min(1).max(4).default(2).description('单回合最多规划次数（1–4）'),
  plannerTimeoutMs: Schema.natural().min(5000).max(300_000).description('单次规划请求超时（毫秒，5000–300000；省略时 ACP 120000、代理 20000）'),
  showPlan: Schema.boolean().default(false).description('在对话中显示计划文本块'),
})

export const Config = Schema.object({
  maxConcurrentSessions: Schema.natural().min(1).max(4).default(2).description('最大并发 ACP 连接数（1–4），按需启动；不同对话互不占用工具审批回合'),
  queueTimeoutMs: Schema.natural().min(1000).default(120000).description('等待空闲 ACP 连接的最长时间（毫秒），排队期间可取消'),
  agyCliPath: Schema.string().volatile().description('官方 agy CLI 路径；留空依次查 AGY_CLI_BIN、PATH 和默认安装目录'),
  autoWarmup: Schema.boolean().default(true).volatile().description('插件启用时预热并保留 ACP 连接，减少首次聊天启动等待；复用本机登录态，不发送模型消息'),
  binaryPath: Schema.string().description('官方 agy-acp-server 可执行文件路径；留空则按 AGY_ACP_BIN → 缓存 → 自动下载解析'),
  autoDownload: Schema.boolean().default(true).description('未找到本地二进制时自动从 dl.google.com 下载（仅 https + 官方域名 + 拒绝重定向）'),
  extraArgs: Schema.array(Schema.string()).default([]).description('传给 ACP server 的额外命令行参数'),
  acpVersion: Schema.string().default(DEFAULT_ACP_SERVER_VERSION).description('自动下载的 ACP server 版本'),
  requestTimeoutMs: Schema.natural().default(30_000).description('单个 ACP 请求默认超时（毫秒）'),
  handshakeTimeoutMs: Schema.natural().min(1000).default(120_000).description('initialize 握手等待上限（毫秒）；官方进程冷启动（解压、杀软扫描）可能超过 1 分钟'),
  authTimeoutMs: Schema.natural().default(300_000).description('authenticate（需人工在浏览器完成 OAuth 授权）的等待上限（毫秒）'),
  promptTimeoutMs: Schema.natural().default(1_800_000).description('单轮 session/prompt 的等待上限（毫秒）'),
  promptByteBudget: Schema.natural().min(16_000).max(191_000).default(176_000).description('单次 ACP prompt 的 UTF-8 字节预算（16000–191000）；普通聊天冷启动超限时需先在 DSH 中压缩历史。上游硬上限 192001 字节，中文等多字节字符按实际字节计'),
  toolCatalogByteBudget: Schema.natural().max(60_000).default(55_000).description('MCP 工具目录 JSON 字节预算（0–60000，默认 55000）；官方 agent 对超约 60KB 的目录会丢弃工具，超预算时从最长描述裁剪以保全部工具可见，名称与参数不变。0 禁用裁剪'),
  bridgeParkSettleMs: Schema.natural().default(50).description('并发 MCP tools/call 的聚合窗口（毫秒）'),
  modelOverrides: Schema.dict(ModelOverrideSchema).default({}).volatile().description('按模型 ID 的目录与生成设置，只作用于已登记的模型') as Schema<
    Record<string, ModelOverride>,
    Record<string, ModelOverride>,
    'volatile-defined'
  >,
  proxyUrl: Schema.string().volatile().description('官方进程出网代理，如 http://127.0.0.1:7890（缺 scheme 按 http 处理）。留空继承宿主代理，宿主也未配置时才直连'),
  proxyBypass: Schema.string().volatile().description('代理排除列表，逗号分隔，如 example.internal,*.internal；不支持 CIDR。localhost/127.0.0.1/::1 始终自动排除'),
  reuseSessions: Schema.boolean().default(true).volatile().description('复用同一个 ACP 会话，后续回合只发送新增消息；历史被压缩、编辑或回退时重建，选模与工具目录可在原会话更新。关闭则每轮新会话并重放全部历史'),
  resumeSessions: Schema.boolean().default(true).volatile().description('重启后优先 session/resume，旧服务使用 session/load；临时故障保留游标待重试'),
  keepProcessAfterCancel: Schema.boolean().default(true).volatile().description('用户取消后保留官方进程：宽限内确认 agent 已停止就保留可复用会话，下一轮不必冷启动；默认开启，显式 false 关闭'),
  cancelGraceMs: Schema.natural().max(60_000).default(30_000).volatile().description('取消后等待 agent 确认停止的上限（毫秒）；0 表示不等待、立即回收'),
  idleRecycleMs: Schema.natural().max(3_600_000).default(0).volatile().description('保留进程的最长空闲时间（毫秒），超时回收；0 表示不设上限（默认）。显式正数仍按该空闲时长回收'),
  proxyMode: Schema.boolean().default(false).volatile().description('代理模式（默认关闭）：开启后模型生成改由本 bundle 的代理路由直连上游（自有 OAuth 登录态 + agy 线身份），并停用官方 ACP 路由；关闭恢复 ACP 模式'),
  acpEnabled: Schema.boolean().default(false).volatile().description('官方 ACP 生成链路（默认关闭）：开启且代理模式关闭时注册官方 ACP 路由；两者都关闭时不注册 ACP 与代理路由，只保留 AI Studio / Vertex AI'),
  cliQuotaEnabled: Schema.boolean().default(false).volatile().description('允许额度取数调用本机 agy CLI（默认关闭）。关闭时不启动 agy，套餐额度走内置直连，AI Credits 不查询。开启后 ACP 模式运行 agy -p /usage 与 agy -p /credits；代理模式套餐额度仍用代理账户，仅 AI Credits 调用 agy -p /credits'),
  orchestrator: OrchestratorSchema.default({}).volatile().description('编排模式（antigravity-orchestrator）配置：planner/executor 模型与档位、规划预算、超时与展示开关') as Schema<
    OrchestratorConfig,
    OrchestratorConfig,
    'volatile-defined'
  >,
  features: Schema.dict(Schema.boolean()).default({}).volatile().description('附属功能模块的逐项开关（默认全关）：开启后动态挂载对应功能，无需重载宿主；键是功能 id，见设置页列表') as Schema<
    Record<string, boolean>,
    Record<string, boolean>,
    'volatile-defined'
  >,
  aistudioEnabled: Schema.boolean().default(false).volatile().description('AI Studio 独立 provider（默认关闭）：开启后用 Gemini API key 直连 generativelanguage.googleapis.com，注册 aistudio 路由；与 ACP / 代理模式并存，key 未配置时不注册'),
  aistudioCredentialRef: Schema.string().default('AISTUDIO_API_KEY').volatile().description('AI Studio API key 的凭据引用名（环境变量名，默认 AISTUDIO_API_KEY）；真实值经宿主凭据接缝解析，设置只存引用名'),
  vertexEnabled: Schema.boolean().default(false).volatile().description('启用标准 Vertex AI 独立模型路由；使用 Google 应用默认凭据'),
  vertexProject: Schema.string().default('').volatile().description('Google Cloud 项目 ID 或编号，留空读取宿主环境变量'),
  vertexLocation: Schema.string().default('').volatile().description('模型区域，留空读取宿主环境变量，未配置时使用 global'),
  vertexModels: Schema.array(Schema.string()).default([]).volatile().description('Vertex AI 模型选择器中的 Gemini 发布商模型 ID，可从设置页拉取或手动添加'),
})
