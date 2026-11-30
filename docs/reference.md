# 使用与技术参考

[返回主页](../README.md) · [配置](configuration.md) · [更新记录](changelog.md) · [开发与验证](development.md)

本文对应 `dsh-bundle-antigravity-host` **0.1.56**。需要 DSH Core `0.2.2-rc.5` 起的 `0.2.2` 发布线。

## 安装与更新

### npm 包

```console
# 公共 CLI 的 Web profile 示例
dsh plugin --profile web add dsh-bundle-antigravity-host

# 需要固定版本时
dsh plugin --profile web add dsh-bundle-antigravity-host@0.1.56
```

更新时通过目标插件管理器选择本包的目标版本，或使用目标 CLI 支持的单包更新方式；先核对该入口的 `plugin --help`。不要用不限定包名的批量更新命令替代一次单插件更新。

### 本地产物

在源码仓库完成构建并打包后，也可安装本地 tarball：

```console
dsh plugin --profile web add ./dsh-bundle-antigravity-host-0.1.56.tgz
```

文件名以实际打包结果为准；构建与打包步骤见[开发说明](development.md#构建与本地打包)。本仓库现有发布工作流发布到 npm，**不生成 GitHub Release tarball**，因此没有可用的 `releases/latest/download/...` 安装入口。

### Desktop 与启用

- `web` 只是文档示例，不代表实际安装目标。
- **DSH NEXT Desktop 使用随包 DSH Desktop CLI 管理其已初始化的 `desktop` Profile**；独立 npm 公共 CLI 不能代替它。按目标版本要求完全退出 Desktop，执行单包操作，再重开。应用内插件管理页也是可选入口。
- 安装与启用分开。按部署方式重载或重启，让 Host 和 Client 一起生效；仅刷新网页不保证后台已更新。
- 不在受管 Profile 中裸跑 npm / pnpm，不手工编辑其 manifest、锁文件或 bundle 清单。
- 安装后核对包版本、bundle 启用、provider 注册和设置页，再测试连接、生成与工具调用；目录存在或 CLI 返回成功不足以证明运行生效。

官方参考：[插件发布与安装](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/publish#install-into-a-profile)、[Desktop CLI 与安装所有权](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md)。公开主线文档不是每个旧版安装入口的兼容证明。

## 第一次连接

打开 **设置 → Antigravity ACP**。需要代理时先填写并保存，再连接。

### AI Studio、Vertex AI 与 Colab

- **AI Studio**：用量面板显示此 Host 交给 HTTP 客户端的生成尝试、上游报告的输入 token 和最近限流。窗口为最近一分钟和太平洋时间当天，Host 重启后清空；项目级速率限制见 [AI Studio](https://aistudio.google.com/rate-limit)。
- **Vertex AI**：在运行 DSH 的主机准备 [ADC](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/start/gcp-auth)（凭据文件或 gcloud CLI 均可），在设置中启用 Vertex AI。项目、区域留空可继承[宿主环境变量](configuration.md#配置清单)。保存后点「拉取模型」，从 [Google Model Garden 的发布商目录](https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/rest/v1beta1/publishers.models/list)读取 Gemini 聊天模型，检查新增条目后再次保存。目录读取需要项目允许 ADC 使用 Vertex AI API（含 `serviceusage.services.use`）；拉取不运行推理。实际生成可用性随项目与[区域](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/learn/locations)而变化，也可以直接手填模型 ID。「拉取模型」的候选按所选位置裁剪：`global` 提供全部，`us` / `eu` 提供 Flash 线加 Gemini 4，单个区域只提供 2.5 线。生成返回 403 时按上游原话区分——`Access requires an eligible paid billing account` 表示该模型要求合格的付费账单账号，`aiplatform.endpoints.predict` 权限不足则提示授予 `roles/aiplatform.user`。当前走标准 Vertex AI 端点，不支持 Express key。
- **Colab**：用同包的 [`antigravity-colab` 工具组件](colab.md)查询 Compute Units 或经审批执行 Python / Notebook。在 DSH 插件页单独启停，默认关闭，不需要切换或启用任何 Antigravity 模式。

### Antigravity 的连接操作

| 操作 | 做什么 | 不做什么 |
|---|---|---|
| 立即预热 | 准备已有登录态，启动官方进程并完成 ACP 握手，保留连接 | 不创建会话、不发送 prompt、无登录态时不主动弹浏览器 |
| 连接 / 登录 ACP | 必要时进行官方授权，建立关闭全部工具的发现会话，读取模型目录并保留连接 | 不发送聊天 prompt，不抢占当前聊天或工具回合 |
| 刷新模型目录 | 优先查询官方 CLI；没有 CLI 时使用已有 ACP 登录态进行有界目录发现 | 不暗中触发交互登录，不自动替换当前会话的已选模型 |

连接支持取消。启动时自动预热默认开启（可在设置中关闭）；预热只准备连接，不预先运行一次模型生成。设置页区分连接已预热、目录 / 账户已验证与进程已停止，不能用上一次成功状态代表当前仍存活。

生命周期面板每两秒读取内存状态，页面隐藏时暂停，离开后停止轮询；详细启动、凭据准备、握手、建会话、选模型、首块、首个工具及续轮耗时，以及活动、排队、保留工具回合和并发容量，折叠在「连接诊断」中。额度与 Credits 主要在对话输入框旁的药丸中查看；设置页「额度」页另提供手动拉取入口，与药丸共用同一个读取器，打开页面不会自动查询。

手动预热 / 目录刷新可从一次暂时回收故障中恢复，但持续无法确认进程退出时仍会失败，不复用未确认退出的连接。会话配置缺少模型选择器时保留已知目录，不把一次不完整响应当成模型已下架。

## 模型目录与请求项

四条设置页模型列表都将启用项放在前面。「旧版」表示默认隐藏的历史聊天型号，仍可手动启用；有独立即将下线日期的 Antigravity 型号显示「即将下线」。AI Studio 与 Vertex AI 默认只开启 Gemini 4 文本对话模型，ACP 与代理里 Claude 等非 Gemini 模型仍沿用原有默认规则。专用的图像生成、语音、视频、音乐和向量嵌入模型不会出现在聊天选择器。

模型目录来自会话 `configOptions`、`config_option_update` 与官方 CLI 的只读 `agy models`。`initialize` 本身不是无需登录即可获取完整模型目录的接口。没有缓存时目录可以为空，应先显式连接或刷新。

- 观测目录写入 `$DSH_HOME/cache/antigravity-acp/catalog.json`，只含模型信息，不含凭据；CLI 目录使用同目录的 `cli-models.json`。版本不符或损坏的缓存不作为有效目录。
- 设置页的模型列表支持搜索和启停筛选，可设置默认思考档位，并按需展开显示名与官方模型 ID 映射。停用不删除目录条目；映射或默认档位变化会使已有 ACP 会话受控重建，避免继续沿用旧官方路由。映射目标由官方 agent 判定是否接受，未登记 ID 不会被静默改写。
- 映射优先于家族 + 档位路由；没有映射时才按「显式选择 → 该模型默认档位 → 官方默认档位」决定最终模型。默认档位未被官方声明时退回官方默认，不指向不存在的选项。
- 旧 `server-default` 路由仍兼容：默认沿用上游模型，配置了映射时才写入映射目标；不再新增占位选择项。
- 官方将思考档位编码进 ID 时，选择器折叠为模型家族；DSH 思考强度低 / 中 / 高路由至 `-low` / `-medium` / `-high`。缺档取最近档位，未指定通常使用 `medium`；显式钉住档位 ID 时尊重该 ID。官方公告即将下线的家族（见 `src/adapter/model-retirement.ts`）在未显式配置时默认不列入选择器，下线日之前设置页保留条目与「即将下线」徽章，手动启用后恢复显示；下线日已过的家族移出设置页模型列表，其 `modelOverrides` 残留键随保存移除。目录里没有任何档位变体的家族 id **不声明**思考强度菜单（省略 `reasoning` 字段）：宿主把 `efforts: []` 判为非法元数据（`INVALID_MODEL_REASONING`）并使该模型不可用，空数组不等于「没有档位」。
- 插件设置页里的思考档位跟随 DSH 语言。当前 DSH 原生会话模型菜单直接显示目录中的档位字符串，ACP 与代理提供英文标签 `Low / Medium / High`；语言切换不改变档位 ID 或路由。
- `antigravity-orchestrator` 是唯一由插件合成的条目：只有配置的 planner 与 executor 都已在当前目录可见时追加，代理侧与 ACP 侧同名。它不是观测到的上游模型；依赖缺失时不出现，直接请求它会得到可读错误（代理侧 `INVALID_MODEL`，ACP 侧 `AGY_INVALID_MODEL`）。官方 `gemini-pro-orchestrator-*` 条目保持原样，仍由官方 agent 自己编排。
- 上下文容量不填猜测值：实测（官方 `usage_update.size`）优先并缓存；未实测的已知家族用有来源的审计参考值（auth-core 原生快照 + 登记的上游实测记录，见 `src/adapter/model-capacity.ts`），设置页标注「审计参考，实测后更新」。宿主压缩引擎对无容量路由在模型切换 / 溢出恢复时直接报错，审计回退让首次观测前也能量化上下文；未知家族仍省略容量。
- 模型、容量与图片能力在 worker 间同步；不因增加 worker 就虚构新模型权益。

| 请求项 | 行为 |
|---|---|
| `reasoningEffort` | 官方档位路由键，不是采样参数 |
| `maxTokens` | 忽略；宿主标题等内建流程也会携带此项，输出限制由官方 agent 决定 |
| `temperature` / `stop` | 记录警告并忽略；值不生效，不冒充采样控制已满足 |

## 并发与工具续轮

默认最多 2 个按需启动的 worker，可配置 1–4；每个 worker 独立拥有官方进程、连接、MCP 桥和 prompt 状态。等待队列最多 64 项，默认 120 秒超时；排队可取消，主对话优先于排队中的 `session-title`。已经运行的请求不会仅因优先级被抢占。

同一会话、同一用途的重叠请求串行；保留的工具回合仍归原 worker。同会话同步压缩可回到该 worker 并受控重建，不等待自己的工具结果。原工具结果拥有优先回填路径，不会仅因无关队列已满而被拒绝。`session-title` 与 `compaction` 这类**一次性请求**的调用方不会回喂工具结果：这类回合收到工具调用时立即以错误结算该次调用（不 park），避免 worker 一直处于 busy、既不空闲回收也不释放池位。

工具链路：

1. 插件通过宿主 `ctx.subprocess` 以 stdio 启动官方 ACP server。
2. 会话使用厂商扩展 `_meta.antigravity.enabledTools: []` 关闭内置工具，使用 `eagerMcpServers: ["dsh"]` 提供当前 DSH 工具 schema。这些扩展的实测适配基准是官方 server 1.4.0，默认下载版本为 1.5.2。
3. 私有 MCP 桥仅绑定 `127.0.0.1`，新建或重建带工具的 ACP 会话时轮换 token 与授权代次；同一会话复用时保留授权，目录/归属变化则重建。
4. ACP 权限提示只对已识别私有桥请求选择 `allow_once`。Antigravity CLI 1.5.15+ 格式要求 `Run <name>` 与当前工具目录中的 `mcp_dsh_<tool>` 或 `mcp_dsh_<8 位小写十六进制>_<tool>` 精确且无歧义地匹配；其中的工具摘要不参与参数预检。经鉴权的 `tools/call` 到桥后才挂起，并以 `tool-call` 交给 DSH。
5. DSH 负责校验、审批、执行；工具结果按调用 ID 匹配，携带 `isError` 回填同一 ACP prompt。支持乱序结果与后续批次。

短桥名为上游的 64 字符限制留出空间：无后缀的 `mcp_dsh_` 占 8 字符，带八位后缀时前缀占 17 字符。插件不改写超过剩余预算的 DSH 工具名。

桥可按 schema 修正常见、无歧义的参数别名，如 `path` / `AbsolutePath` → `file_path`、`CommandLine` → `command`。不覆盖已有字段，不猜多目标映射，不换算超时单位，不编造缺失说明。缺必填键时返回 `AGY_BRIDGE_INVALID_ARGUMENTS` 与正确签名，不进入 DSH；字段类型与取值仍由 DSH 校验。

续轮会校验模型、思考强度、system、工具 schema、历史前缀与上轮实际输出。变更后取消旧 prompt，按新历史重建。`finish(tool-calls)` 只封住当前 DSH 输出，不代表官方 prompt 已结束；封口后到达的内容留给续轮。

普通用户回合默认复用 ACP session，校验输入前缀和上一步实际输出，只发增量；编辑回答、外部 provider 的额外输出或路由变化会触发全量重建。选模（`session/set_config_option`）只在**本会话自己**声明过 model 选择器、且当前值已经是目标值时短路：新会话省略 `configOptions` 时不会拿别的会话的 `currentValue` 短路，否则新会话会静默跑在 agent 默认模型上。`resumeSessions` 默认开启跨进程恢复（优先 `session/resume`，旧服务用 `session/load`），恢复后校正模型；临时错误不触发全量重放；可显式设为 `false` 关闭。文本历史信封不等同于模型 API 的原生角色消息。上游 `end_turn` 没有可见文本或工具调用时返回 `AGY_EMPTY_RESPONSE`，仅思考或进度通知不算成功。

ACP fs / terminal 与未知原生权限请求始终拒绝并记录，但不因拒绝次数终止整个对话，模型仍可改用 DSH 工具。已识别私有桥调用的 `kind` 仅用于展示；权限提示参数只供诊断，不因缺失或包装差异阻断，真正执行仍取自后续 `tools/call`。协议能力与权限拒绝**不是操作系统沙箱**，不证明官方二进制只能执行被协议观察到的操作。

## 图片输入

需要宿主附件服务与上游 `promptCapabilities.image` 同时可用。插件在调用准备阶段发现能力，避免提前按 text-only 投影丢掉图片。

- 当前 / 历史消息与工具返回图片均通过附件引用读取，校验附件 ID、媒体类型、字节数及非空内容，再转换为 ACP / MCP 图片内容。
- 支持 PNG、JPEG、WebP、GIF；不自行下载远程图片 URL，不任意读取用户文件来替代附件服务。
- 附件服务不存在时保留文本能力，不声明图片输入；意外收到不能处理的图片返回 `AGY_IMAGE_UNAVAILABLE`，引用与数据不一致返回 `AGY_INVALID_IMAGE`。
- 已被宿主 offload 的图片会明确说明本次未发送像素；不保证可以重建已卸载内容。
- 不支持的文件引用应先由 DSH 投影为可读文本；不声称支持音频、视频或图片生成。

协议依据：[ACP v1 初始化与能力协商](https://agentclientprotocol.com/protocol/v1/initialization)、[会话建立](https://agentclientprotocol.com/protocol/v1/session-setup)。SDK 版本 1.4.0 与 wire protocol v1 分开看待；v2 / RFD 草案不作为当前实现契约。

## 登录态与额度来源

### ACP 认证

插件在 ACP 模式使用本机官方 ACP 的当前登录态；设置页没有保存多个 Google 账号或按会话选账号的入口。

优先复用本机已有 ACP 凭据。需要导入时，按顺序只读官方 CLI 登录态：`~/.gemini/antigravity-cli/antigravity-oauth-token` → macOS 钥匙串（agy 1.5.17 起在 macOS 的落点，`service=gemini, account=antigravity`，值带 `go-keyring-base64:` 前缀，经 `security find-generic-password` 只读取出）→ 旧版 Gemini CLI 的 `~/.gemini/oauth_creds.json` 平铺形态。换发后写入官方 ACP 使用的 `~/.gemini/antigravity-acp/acp_token.json`，并在 `settings.json` 缺少认证方式时合并 `auth.type = oauth-personal`。既有 refresh_token 换发失败（如被吊销）时依次改用上述候选重试。保留既有设置与用户指定的其它认证方式，不覆盖无法解析的设置文件。

官方 ACP server（1.5.2）在 macOS 上探测到钥匙串可用时会把钥匙串当 primary 凭据后端、忽略 `acp_token.json`；插件启动它时注入 `AGY_ACP_FORCE_FILE_STORAGE=1` 强制文件后端，凭据始终经 `acp_token.json` 生效，钥匙串条目不被读取或改写。首个 `session/new` 使用 `handshakeTimeoutMs` 档（官方冷启动收尾实测可达约 36 秒，超过普通请求默认 30 秒），建过会话后回到 `requestTimeoutMs` 档。

这意味着插件**可能读写本机认证材料**，不是“完全不碰凭据”。CLI 源文件与钥匙串条目只读；有可用登录态时跳过浏览器授权。没有可用登录态且本次允许交互时才退回官方 OAuth。预热与非交互目录刷新不会暗中弹登录页。CLI 登录不会由 ACP 登录反向补齐。

凭据文件使用临时文件与重命名写入，POSIX 请求 `0600`；Windows 依赖目录 ACL，不宣称文件加密或仅靠 mode 就完成隔离。OAuth client 元数据来自显式环境变量或本机官方分发物，这是兼容性取数路径，不保证官方内部格式永远稳定。

### 代理模式认证（默认关闭）

在设置页「运行模式」勾选并保存 `proxyMode`，启用插件页第二组件 `antigravity-proxy-router`，连接代理账户，随后在会话模型选择器中选择 `antigravity-proxy` 的模型。保存代理模式即撤下 ACP 并停用其连接、预热、目录发现与二进制预读；组件缺席、卸载或注册失败也不会回退 ACP，设置页会说明代理不可用原因。未保存的草稿不改变当前运行模式。

- 登录态副本：缓存目录 `proxy-account.json`（原子写、尽力 `0600`）只保存一份代理账户的 access / refresh / 过期 / 项目 / 邮箱 / 来源。完成新的 OAuth 登录会替换副本；官方 CLI 登录态文件保持只读，换发结果只写副本。
- 导入优先：连接代理账户时先只读导入 `~/.gemini/antigravity-cli/antigravity-oauth-token`；无可用登录态才启动 PKCE + loopback（`localhost:51121/oauth-callback`，只绑 127.0.0.1，5 分钟 TTL，state 不匹配不消耗在途 flow）。
- 无需安装 agy CLI：没有登录文件时直接点击「连接代理账户 → 打开 Google 授权页」，在运行 DSH 的同一台电脑上授权。插件自行处理回调、换码、已有项目检测和保存；账户需已有 Antigravity 使用权限。额度查询默认也不调用 agy。只有设置页打开「用 agy CLI 查询额度」后才会 spawn `agy`；缺少 CLI 不影响代理登录、目录、套餐额度与聊天。
- 成功条件：过期 access 先刷新，被拒绝的登录态允许重新授权。连接还会通过 `loadCodeAssist` 只读检测已有项目；缺失时提供可读错误，检测完成后才显示已连接。请点击返回的 Google 授权链接完成登录；失败或过期后可以重连，轮询状态不回传授权链接。
- 取消登录也覆盖回调后的 token 交换；退出时使旧刷新失效并清除副本，本次插件生命周期内保持退出，用户显式连接后才恢复自动取凭据。
- 页面区分检查登录态、等待浏览器、完成登录；取消也覆盖授权前的凭据换发与项目请求。失败显示授权、项目或保存的具体原因。授权链接过期或遗失时取消后重连；端口占用时先结束占用端口的旧授权流程。
- 线身份：User-Agent 为 `antigravity/cli/<version> (aidev_client; os_type=…; arch=…; cl=…; auth_method=consumer)`（取自 `@cortexkit/antigravity-auth-core` 3.0.14 的审计实现），头顺序 Host → User-Agent → (Transfer-Encoding|Content-Length) → Authorization → Content-Type → Accept-Encoding；`:streamGenerateContent` 固定 chunked。端点白名单仅 Cloud Code Assist 的 `streamGenerateContent` / `generateContent` / `fetchAvailableModels` / `loadCodeAssist` / `retrieveUserQuotaSummary` 与 `oauth2.googleapis.com/token`。
- 与参考实现（dsh-tool-antigravity）的差异：不携带 DSH 归属第二头（归属 User-Agent 与 agy 伪装互斥，代理模式是用户显式开启的功能）；SOCKS 代理在代理模式明确报错而非静默直连；单账户，429 不轮转、不自动重试。429 错误（HTTP 与流内事件）附带上游原话（脱敏、最多 300 字符），配额耗尽时的重置时间等诊断信息随错误可见；ACP 登录与代理账户是不同额度池，一侧有额度不代表另一侧可用。
- 图片输入：宿主附件服务在场时经 `readImageRequest` 有界投影（单图 4MP / 1MB）转 `inlineData`；整请求 12MB 内联预算，超预算报 `IMAGE_OFFLOAD_REQUIRED` 并按最旧优先协商 offload；已 offload 的图片投影为占位文本。附件服务缺席时报 `UNSUPPORTED_MODALITY`。输出含图片的型号（图像生成类）不在代理路由内；上游对文本模型返回媒体输出按协议漂移拒绝。图像生成走附属功能工具路径：开启 `image-gen` 后注册 `agy_image_generate` 工具，模型调用即直连 `generateContent` 生成图片（不经过核心 SSE 解析，不改变文本模型的路由与过滤）。
- 工具调用：同一响应中的多个完整 `functionCall` 分别交给 DSH，即使上游省略调用 ID 也保持独立；同一 ID 的字符串参数分片继续组装为一条调用。工具响应即使附带 `STOP` 也进入工具续轮。文本与思考块的后到签名随历史回放保留，模型映射或档位改变后不误用旧签名；未收到完成标记就断开会报告传输错误。上游 finishReason `MALFORMED_FUNCTION_CALL`（模型侧工具参数校验失败、流无合法 functionCall）在**未出块**时自动重试一次，仍失败才报错误；已出块不重试以避免重复文本。
- Claude 续聊会保留中断前已经取得的工具结果。历史批次缺失的结果会标记为「未取得结果，工具可能已执行」，插件不会重跑该工具。当前批次若仍缺结果，先提示检查该批次的执行状态。
- 响应预算：模型目录和生成流分别计数。读取模型目录时发生超限，缩短聊天输出不会改变目录大小；「响应帧超出上限」指单个 SSE 帧过大。具体限制见[代理模式配置](configuration.md#代理模式默认关闭)。
- 目录刷新：设置页按实际生效模式和代理账户代际读取目录，登录完成和退出自动刷新；退出或换账户后不会复用前一账户目录。手动刷新重取上游目录；失败仅保留同账户已观测目录。上游标记停用的模型与档位会被排除，只有家族 ID 时不推断档位。已有代理账户刷新失败不会静默切换到 CLI 的另一账户；用户手动隐藏的条目仍可重新启用。
- Gemini 4 Hydrogen 与 Gemini 4 Neon 使用目录中实际出现的档位 ID，并用 `includeThoughts` 请求思考摘要，不覆盖档位的思考预算。只有上游返回摘要文本时，会话才显示思考块；签名单独保留用于续轮。Host 有附件服务时，只要家族中有档位支持图片，就保留附件到派发阶段，再按实际档位校验；不支持时明确报错。代理用量保留 Google 的 `totalTokenCount`，并将目录报告的上下文窗口交给 Core；设置页的输出上限是只读目录信息。
- 服务挂载：额度、代理账户和 AI Studio 共用一次 Host Typert 注册和一次客户端 `$mount`。
- 连接卡在准备授权或目录刷新时，检查「高级设置 → 出网代理」。0.1.33 起，留空会继承 Host 的 HTTPS / ALL / HTTP 代理环境，OAuth 和原生 TLS 请求使用相同解析规则；仅有其它插件配置的全局 fetch 代理时，可在此显式填写 HTTP(S) 代理地址。连接失败不退回直连，排除列表只在命中目标时绕过代理。

### AI Studio 独立 provider（默认关闭）

在设置页「AI Studio」Tab（位于「模型」与「额度」之间）勾选并保存 `aistudioEnabled`，启用插件页第三组件 `antigravity-aistudio-router`，配置 API key 凭据引用（或经 Tab 内手动 key 输入直接写入宿主 credentials），随后在会话模型选择器中选择 `aistudio` 的模型（目录键带 `aistudio-` 前缀）。Tab 内含专属模型目录表（实时发现 + 隐藏 / 显示名设置，首期无思考档列；启用项置顶，默认仅 Gemini 4 系开启、其余默认关可显式启用；音乐 / TTS / 图像 / 视频等非聊天模态不进表）。AI Studio 与 ACP / 代理两条互斥链路**并存**：它服务用户自备 Gemini API key 可达的模型，不参与模式仲裁，开启或关闭都不影响 ACP / 代理的当前状态。

- 凭据：设置只存引用名 `aistudioCredentialRef`（默认 `AISTUDIO_API_KEY`），真实值经宿主 `credentials` 接缝按操作解析，不进设置明文 / 日志 / 客户端响应。需宿主装载凭据 provider（如 `dsh-credentials-local`）并把 key 存为该引用名对应的凭据；credentials 服务缺席或 key 未配置时，即使开关打开也不注册可用模型，adapter 报 AUTH 可读态。鉴权用 `x-goog-api-key` 请求头，key 不进 URL。Tab 内手动 key 输入经 `agyAistudio.setKey` 写入宿主 credentials（trim 后写入、只写不回显），`keyStatus` 只显示掩码预览。
- 端点与发现：直连 `generativelanguage.googleapis.com/v1beta`，生成走 `POST /models/{model}:streamGenerateContent?alt=sse`，目录走 `GET /v1beta/models` 实时发现（过滤支持 `generateContent` 的文本模型、排除图像模型，容量取 `inputTokenLimit` / `outputTokenLimit`，不做 curated allowlist）。标准 Google REST，不需要 agy 线身份伪装或固定头序；出网用普通代理感知 fetch，与官方进程同一套 `proxyUrl` / `proxyBypass` 设置。
- 能力范围（首期）：文本流式生成、工具调用回填、多轮 history、思考块渲染、模型目录隐藏 / 显示名设置（专属 AI Studio Tab 模型表，复用 `modelOverrides`，键带 `aistudio-` 前缀，不泄漏进 ACP / 代理二元模型编辑器）。默认启用口径「只开 4」（仅 Gemini 4 系默认进选择器，其余默认关可显式启用），模型表启用置顶；音乐 / TTS / 图像 / 视频等非聊天模态在发现层过滤，其单独调用接口另立任务。图片输入 / 图像生成 / 视频延后；图片块请求报 `UNSUPPORTED_MODALITY`。
- 协议：AI Studio 与 Vertex AI 共用标准 Gemini 请求构造，和代理模式共用流式组装。多轮续聊经 `aistudio` 的 replay 信封按块对齐回填签名。
- 参数与兼容性：两路的模型行均可展开「参数」，查看实际映射型号的能力并保存逐模型默认值。Neon / Hydrogen 默认 `high`，AI Studio Gemini API 另有 `xhigh`；Vertex REST v1 使用 `low / medium / high`。Argon 使用 `low / medium / high`，默认 `medium`。Gemini 4 不发送自定义温度，两路当前均接收文本输入。
- 用量与计费：AI Studio key 使用所属项目的计费设置，与 agy 订阅额度分开。面板记录此 Host 发出的生成尝试、收到的输入 token 与最近一次 HTTP / SSE `429`；项目速率限制和总用量从官方页面读取。`429` 不自动重试。
- 上游契约（真实 key 探针核实）：`x-goog-api-key` 头鉴权生效（发现与生成均 200，key 不进 URL）；`GET /v1beta/models` 返回 `name`/`displayName`/`inputTokenLimit`/`outputTokenLimit`/`supportedGenerationMethods`；生成 SSE 为裸 `{candidates,usageMetadata,modelVersion,responseId}`、CRLF（`\r\n\r\n`）分隔，思考与工具部分携带 `thoughtSignature`，共享解析层原生处理。
- 模型可用性随 key 而异：目录会列出对当前 key 不可生成的模型（如 `gemini-2.5-flash` 对新用户停用，生成返回 404 并推荐 `gemini-3.8-flash`）。选择这类模型时 adapter 报可读的 404 上游原话；插件不做逐模型探测过滤，改选目录中可用的模型即可。
- 待验收：宿主 GUI 中选择 AI Studio 模型聊天与工具回填的真实账号实机验收。

### 额度药丸与 AI Credits

选中 `antigravity-acp` 或 `antigravity-proxy` 时显示；药丸保留原尺寸，只显示一个额度入口，不再并排显示 ACP 预热按钮，预热集中在 ACP 设置页。展开详情按模型组分隔，各时间窗口在可用宽度内并排显示百分比、细进度条与重置时间，Credits 和底部刷新采用紧凑布局。代理模式标题带「代理」标记。药丸位于模型选择器左侧，按已保存的官方映射匹配 Gemini、Claude/GPT、Gemini 4 Argon 额度组；未知型号与旧 `server-default` 不借用其它模型数字（显示名不影响分组）。

展开显示额度、重置时间、当前模型和缓存状态。未开启 CLI 积分查询时隐藏 AI Credits；开启后的查询失败会显示错误。弹层打开时接收键盘焦点，按 Escape 关闭并返回药丸；点击外部或将焦点移到外部也会关闭。弹层默认与药丸右缘对齐，左对齐空间更足时翻转；两种对齐都超出视口时相对药丸横移。上下方向按可用空间展开，内容过长可滚动。

药丸外观交互参考 [dsh-subusage](https://github.com/KouzakiUmi/dsh-subusage) 0.23.0（MIT）：正常只显示当前模型窗口的迷你条，额度偏少、用尽、缓存或失败时增加简短状态，详情有关闭按钮。本插件独立取数，不依赖 subusage 服务，也不读取其它订阅。

设置页新增「套餐额度 → 拉取额度」，只在点击时读取，与药丸共享刷新结果。账户或实际模式变化时清除旧显示，迟到结果不覆盖新账户；设置页关闭时代理药丸也轮询脱敏账户状态以失效旧数据。顶部保存栏随滚动可见，外观与其它面板一致，修改网络设置后先保存再连接。

ACP / 代理模式切换时，药丸清空旧模式的额度并立即重新读取；若当前会话仍保留另一模式的旧模型，读取会明确报模式不匹配，不会把新账户额度误标给旧模型。退出、重新连接同模式账户，或翻转「用 agy CLI 查询额度」，也会失效旧快照，在途旧结果不覆盖新状态。代理模型 ID 的 `antigravity-` 前缀不影响 Gemini、Claude/GPT 与 Argon 额度组匹配。AI Credits 默认不查询；打开开关后才来自官方 CLI 登录账户，可能与代理账户不同。

| 数据 | 优先来源 | 回退 / 限制 |
|---|---|---|
| 套餐额度（默认） | ACP 模式走 Cloud Code Assist HTTP；代理模式走代理账户 | 不 spawn `agy`。HTTP 产品授权不匹配可能返回 403 |
| 套餐额度（打开 CLI 取数） | `agy -p /usage --output-format json` 的 `command.data.groups[].buckets[]` | 两种模式都走 CLI；未找到 agy 时 ACP 回落 HTTP |
| 套餐额度（代理模式，默认） | 当前账户的 `retrieveUserQuotaSummary`；`loadCodeAssist` 提供项目及订阅档位信息 | 项目探测失败时可使用该账户已保存的项目，401/403 仍换发一次；未登录时报 `token-missing` |
| AI Credits | 仅当 `cliQuotaEnabled` 为真时：`agy -p /credits --output-format json` 的 `command.data.remaining_credits`，可选 `plan_name` | 默认不查询（`cli-disabled`，界面隐藏区块）；开关开启但 CLI 缺失等故障以 `cli-unavailable` 等错误码显示，不从套餐额度推算 |
| 模型目录 | 会话观测与 `agy models` | 手动强制刷新无 CLI 时尝试非交互 ACP 发现；代理模式为审计快照 ∩ `fetchAvailableModels` |

ACP 目录发现沿用排队、握手与会话请求各阶段的超时，不再额外套用普通请求或客户端 60 秒总期限。预热、目录发现和能力准备优先复用已有空闲 worker，不因聊天粘性额外扩容。

`agyQuota.read` 只读快照，不等待在途刷新；`agyQuota.refresh` 与宿主定时拉取合并同一账户的在途操作。每种模式最多保存一份快照，只有身份匹配才恢复磁盘数据。CLI 额度 / 余额命令各有 45 秒超时，HTTP 回退的换发与 Cloud Code Assist 请求各有 20 秒超时。套餐额度与 Credits 分别保留有效值、更新时间与错误；查询失败保留同账户的旧值，上游明确无余额信息时撤下旧余额。Credits 校验成功状态、命令与非负安全整数金额；真实零显示 0，缺字段显示未知。不请求购买、不自动开启 `useG1Credits`。

HTTP 额度回退按「CLI 登录文件 → `acp_token.json` → macOS 钥匙串」只读登录材料（钥匙串仅 darwin 且文件来源全部缺席时尝试），换发 access token 仅留内存，不写回 CLI 文件或钥匙串。快照身份（`cliQuotaIdentity`）与取数用同一条来源链。所有 CLI 进程（含 `security` 钥匙串读取）经宿主受管通道启动。日志与错误对 OAuth URL、Bearer、代理密码和结构化 token 脱敏，不回显正文或工具参数值。

**历史实测，不是 0.1.24 GUI 验收：** 2026-10-16 本机 CLI `/usage` 返回三个组的 weekly / 5h 窗口；同账户 HTTP 回退曾返回产品授权 403。2026-10-22 既有 CLI `/credits` 记录为成功、零模型回合 / 零用量。当前任务未重跑这些在线调用；不能保证所有旧 CLI 支持相同 JSON 形态。

官方参考：[安装与认证](https://antigravity.google/docs/cli/install.md)、[无头模式](https://antigravity.google/docs/cli/headless.md)、[AI Credits](https://antigravity.google/docs/cli/commands/credits.md)。本地 JSON 契约与官方 TUI 说明的覆盖范围不同。

## 运行目录与下载安全

默认官方 server **1.5.2**，不随 registry 自动升级。自动下载限定 HTTPS / `dl.google.com`，拒绝任何重定向，按流写入临时文件；解压检查绝对路径、`..`、盘符、反斜杠与逃逸路径，并在写盘前按压缩炸弹守卫校验：条目数上限 2000、单条目 1.5 GiB、解压总量 2 GiB（阈值按 2026-11-22 全平台官方包实测体积校准，Linux 主程序 .par 解压后约 681–890 MiB）。成功后提交缓存，失败清理本次暂存。官方未提供校验和，不能据此宣称签名 / 校验和验证通过。

二进制默认**不放在 DSH home**：

- Windows：`%LOCALAPPDATA%\dsh-antigravity-host\<版本>\`；缺少该变量时按用户目录回退。
- macOS / Linux：`$XDG_CACHE_HOME/dsh-antigravity-host/<版本>/`，其次 `~/.cache/dsh-antigravity-host/<版本>/`。

Windows 的 Low 完整性目录可能导致官方进程不能保存用户级凭据，也可能降低运行代码目录的信任级别。插件启动前只读探测二进制与运行目录，识别到 Low 标签返回 `AGY_BINARY_LOW_INTEGRITY`；探测失败本身不等于安全校验成功，也不会自动修 ACL。

onefile 临时展开使用用户级根目录内独立的 `runtime/instance-*`，不使用 DSH Low 临时目录。每个目录带插件所有权记录；只清理自身拥有且可确认进程退出的运行目录，不按 mtime 删除活跃 DLL。历史 `_MEI*` 与未知所有权目录保留，由用户停止相关进程后人工检查。宿主被强杀或崩溃、未留下明确子进程退出记录的 `active` 目录也不会自动清理；这可能持续占用磁盘，当前不提供崩溃残留的自动回收保证。

自动平台映射参考[官方 registry](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json)：Windows `.exe`、POSIX `.par`、macOS 目录 `macos`、ARM64 发布后缀 `arm64`、Linux 默认参数 `--uid=`。这些是发行布局与测试契约，不代表所有平台实机验证；手动本地二进制覆盖先于自动平台映射。

## 出网代理

`proxyUrl` 支持 `http` / `https` / `socks5` / `socks5h`，缺 scheme 按 HTTP，不支持 SOCKS4。留空继承宿主代理，宿主未配置才直连；清空此项不等于强制关闭宿主代理。

- 显式代理先验证，再进行下载、OAuth 或启动；非法地址不回显输入材料。**保存的地址非法不会让插件装载失败**：装载期只记一条告警并继续加载，设置卡片因此仍可打开、修正并保存，不必去手改宿主配置文件。真正用到代理的操作各自失败——启动 ACP 报 `AGY_INVALID_PROXY`，下载 / 换发 / 额度取数按各自的可读错误折叠。修正保存后下一次操作即读取新值；已有 ACP 进程保留原启动环境。
- 官方进程通过环境注入大小写两套代理键，因为宿主受管子进程会清理父环境。
- `proxyBypass` 与 `localhost` / `127.0.0.1` / `::1` 合并，loopback 始终排除，保证 MCP 桥和 OAuth 回调不绕出本机。
- 插件自身下载、OAuth 与 HTTP 额度请求使用直接依赖 `undici`；显式代理不可用就报错，不静默退回直连。SOCKS5 域名经代理解析。
- 改动后按部署方式重载 Host / 重启 Desktop，确保新进程读到配置；不把页面刷新当作代理已更新。
- 卸载关闭本插件持有的连接池，不影响其它插件的网络资源。

## 设置页实现边界

设置读取 / 修改使用宿主 `remote.settings.describe()` / `mutate()`，provider 状态使用 `remote.llm.listProviders()`。模型、账户连接与额度通过本包贡献的 `remote.agyQuota` 提供；不调用不存在的 `remote.llm.listModels`。

客户端先挂载贡献型 remote。`remote.settings` / `remote.llm` 是宿主已有服务，必须声明依赖；本包的 `remote.agyQuota` 需等挂载后出现，不能预先作为硬依赖阻止自身挂载。

设置草稿与远端快照分离，只提交已修改字段，支持清空。模型列表整份 `modelOverrides` 作为一个字段参与脏值与冲突判断，规范化后比较，避免键序或写回默认值被误判为未保存修改。外部更新产生冲突时提示并可恢复远端值；保存失败保留草稿。加载、只读与保存期间禁用相应编辑，不提供账户切换、目录条目删除或付费开关。官方下线日已过的家族是例外：其 `modelOverrides` 键在载入时移出草稿并显示为未保存项，保存后删除。已配置但不在当前目录的 ID 只补当前链路的键（代理带 `antigravity-` 前缀、ACP 裸 ID，合成条目 `antigravity-orchestrator` 两边同名），另一链路的键留在配置里。

## 已知限制与绕过

下面这些来自 ACP 官方 agent 或协议层，插件不能完全消除；写在这里避免被误当成故障。

| 限制 | 现状 | 绕过 / 处理 |
|---|---|---|
| 没有 token 用量 | 协议把 `PromptResponse.usage` 标为“本轮用量”（UNSTABLE），但官方 1.4.0 实测不返回，宿主拿不到计费 token；只有 `usage_update.used/size` 反映上下文占用。 | 不估算、不伪造计费数字，也不对累计值做差；额度以官方客户端/额度药丸为准。 |
| 工具参数非流式 | ACP 桥在工具被调用后才拿到完整参数，界面里工具调用一次性出现。 | 协议没有增量参数通道，暂无。 |
| 标题 / 压缩走当前 provider | DSH 用当前模型生成标题、做压缩，各自新建一次 ACP 会话（约 3–20 秒、消耗额度）。 | 标题超时已收紧到 90 秒、压缩 10 分钟；可在 DSH 侧关闭自动标题或改用更便宜的 provider。 |
| 单次 prompt 字节上限 | agy 对单次 `session/prompt` 有 192001 字节硬上限；全量重放超预算（默认 176000，`promptByteBudget` 可配）时从最旧历史整条裁剪。裁剪写进 prompt 内提示块、宿主日志，并在额度药丸显示警示与详情（最近 10 分钟）；DSH 上下文条不反映被裁部分。压缩请求同受此限，被裁掉的历史无法靠压缩找回。 | 大目录引用首轮即超限时，精简引用范围或拆分任务；按字节计量，中文内容占用更多预算。 |
| 工具目录超约 60KB 被官方丢工具 | 实测（官方 1.5.2，`scripts/probe-tool-budget.mjs`）：目录 JSON 60KB 时 24 个工具全可见，100KB 时丢 4 个 12KB 描述的工具；丢弃发生在官方 agent / 上游侧，插件桥全量交付。插件默认按 `toolCatalogByteBudget`（55000）把描述总量裁进预算，保全部工具可见；名称与参数不变，被裁描述带 `…[description truncated]` 标记并写宿主日志。 | 工具描述被裁后模型可按需试探；需要完整描述时调高预算（上限 60000）或减少同时启用的工具；设 0 禁用裁剪（恢复官方丢弃行为）。 |
| `temperature` / `stop` 不生效 | ACP v1 没有对应会话通道；插件记录警告并忽略，不再整单失败。 | 需要采样控制时使用官方 agent 自身的会话配置。 |
| 上下文去重 | 相同 producer 的未变化快照/目录/指令与已见召回材料不重复发送；新内容、变化和状态回滚仍发送。 | 不再整类跳过注入；未知来源保守发送。需要每轮全量重放可关闭 `reuseSessions`。 |
| 取消后默认保留进程 | `session/cancel` 只是通知；默认开启 `keepProcessAfterCancel`，用 `cancelGraceMs` 等确认、`idleRecycleMs` 限制空闲保留（默认 0 不设上限）。 | 显式关闭 `keepProcessAfterCancel` 恢复「取消即回收」（下一轮冷启动，热启动约 10 秒、冷启动可达 50 秒）。 |
| `session/load` 会回放历史 | 官方通过 `session/update` 重放历史（含 `user_message_chunk`）；插件在加载期间全部丢弃，避免混入本轮输出。 | 无需操作。 |
| 恢复缓存由其他 Host 占用 / 崩溃残留锁 | 排他租约不可取得时，仅禁用本实例的磁盘恢复，不影响普通聊天；不自动抢锁。 | 使用独立缓存目录，或确认相关 Host 全部退出后清理残留 `sessions.lock`。 |
| 旧版本 load 回放异常 | 社区报告 agy_acp_server 1.2.1 上 `session/load` 可能回放零历史。本插件默认 1.5.2；恢复失败会自动重建。 | 遇到异常先升级 ACP server 版本。 |
| 对端发来畸形 JSON-RPC 帧 | 既没有 `method`、也不是合法响应形状的帧此前会让整条链路判死（在途请求全部报 `AGY_LINK_CLOSED`）。现在只丢弃该帧并写一条告警。 | 看到「已丢弃无法路由的 JSON-RPC 帧」时核对官方 server 版本；单帧丢弃不影响本轮结果。 |

## 排障

| 现象 / 错误码 | 可能原因 | 检查与处理 |
|---|---|---|
| `AGY_BINARY_LOW_INTEGRITY` | 二进制或运行目录带 Windows Low 标签 | 将 `binaryPath` / `AGY_ACP_HOME` 指向合适的用户级目录；不要自动改 ACL 或删除旧缓存。先停止相关进程，再人工检查遗留目录。 |
| `AGY_BINARY_MISSING` | 无本地覆盖 / 有效缓存且关闭自动下载 | 开启 `autoDownload` 或指定可用 `binaryPath`。 |
| 已有解压目录却缺少有效可执行文件，下载后仍重命名失败 | 同版本缓存损坏，当前不会自动删除并覆盖该目录 | 先确认相关进程已停止，再人工核对该版本缓存；也可使用明确指定的有效 `binaryPath`。不要在官方进程活跃时清理它。 |
| `AGY_AUTH_TIMEOUT` | 需要浏览器授权但未在期限内完成，或上游认证失败 | 检查官方登录状态、浏览器和代理；日志不要附完整 OAuth URL。 |
| `ACP 请求被拒绝 (session/new): Internal error` | 官方进程创建会话时失败；错误末尾「诊断：」附有脱敏的官方 stderr 尾部 | 按诊断内容处理。出现 `PermissionError` 且指向 `localharness_external` 时，确认使用的是插件管理的缓存（插件会补执行位）；若经 `binaryPath` / `AGY_ACP_BIN` 手动指定，需自行对同目录的 `localharness_external` 执行 `chmod 755`。 |
| 连接已预热但目录为空 | 握手不等于已建会话 | 点击「连接 / 登录 ACP」或使用已登录 CLI 拉取目录；检查具体错误而不是反复发送聊天。 |
| `AGY_INVALID_PROXY` / 代理相关失败（连接 Google 失败、换发或额度取数超时） | 代理格式、出口或宿主环境继承问题 | 非法地址不再阻断插件装载：直接在本插件设置卡片修正 `proxyUrl` 后重载 Host 即可。核对目标 Host 实际继承的环境；保存后已有 ACP 进程仍保留原启动环境。 |
| `AGY_QUEUE_TIMEOUT` / `AGY_QUEUE_FULL` | worker 忙或保留工具回合，队列超时 / 已满 | 完成或取消旧工具审批；查看排队状态，按资源与账户限制调整并发。 |
| `AGY_INCOMPATIBLE_PROTOCOL` / `AGY_UNSUPPORTED_CAPABILITY` | 协议版本或 MCP 等能力不满足 | 使用兼容 ACP v1 的官方 server；不只修改版本号就假定厂商扩展兼容。 |
| `AGY_IMAGE_UNAVAILABLE` / `AGY_INVALID_IMAGE` | 附件服务 / image capability 不在场，或附件引用不一致 | 重新连接检查能力与附件；不要将文字描述误当已发送图片像素。 |
| `AGY_BRIDGE_INVALID_ARGUMENTS` | 参数别名修正后仍缺必填键 | 按错误中签名补齐；模糊别名不由桥猜测。 |
| `MALFORMED_FUNCTION_CALL`（代理模式） | 上游模型侧工具参数校验失败（参数 JSON 截断/非法；开放 map / 无 properties 的 object 参数易诱发） | 未出块时已自动重试一次；仍失败可重发，或简化该工具的开放 object 参数 schema。 |
| `AGY_EMPTY_RESPONSE` | 上游结束时没有可见文本或工具调用 | 查看结束原因与连接诊断；不把仅思考、进度或空白当成功。 |
| `AGY_ARCHIVE_TOO_LARGE` | 下载的 zip 条目数或解压后大小超过上限 | 官方包远低于上限；出现此码说明下载源异常，先核对 `AGY_ACP_URL` 未被改指他处，再重新下载，不要放宽上限。 |
| 额度 / Credits 不完整 | CLI 未登录、旧版本缺字段、HTTP 产品授权不足或网络失败 | 分别查看额度与 Credits 状态，检查 `agyCliPath`；ACP 登录不等于 CLI 登录。 |
| 药丸完全消失 | 未选择本 provider，或 Client / remote 未装载 | 先确认选中 `antigravity-acp`、Host 与 Client 同版本；开发时核对 `$mount` 与依赖，避免让贡献型 remote 等待自身。 |
| 运行目录积累 | 被强杀后残留或所有权 / 退出状态未知 | 未知目录不会按时间自动删除；停止相关进程后人工核对，不在进程仍活跃时批量清理。 |

异常失败会撤销桥授权并回收受管进程；正常应答的 refusal / 空回复可保留自洽连接。取消默认回收；开启保留后必须等 agent 的正常停止应答，超时或通信错误仍回收，期间新轮不能绕过排空屏障。无法确认回收完成时拒绝使用旧连接。provider 不声明可安全重试错误码，避免宿主整步重放导致重复认证、生成或工具调用。定位后由用户决定是否重试，不将错误掩盖为成功。
