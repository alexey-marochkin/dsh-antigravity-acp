# 更新记录

[返回主页](../README.md) · [使用参考](reference.md) · [配置](configuration.md) · [开发与验证](development.md)

记录源码与发布内容，不将本地构建、npm 发布和本机升级混为同一状态。日期采用 Asia/Hong_Kong。更早历史见 [Git 提交记录](https://github.com/KouzakiUmi/dsh-antigravity-acp/commits/main/)。

## 0.1.58-ru.6 — продолжение активного ACP-чата

- Адаптер сохраняет сессию после подтверждённой отмены, при смене модели или усилия и при обновлении зарегистрированных инструментов. Системные инструкции обновляются без пересылки прежнего диалога. Если свой процесс занят другим чатом, запрос ждёт в отменяемой очереди (до `queueTimeoutMs`), а не переносится с потерей контекста.
- По умолчанию процесс не завершается из-за простоя (`idleRecycleMs: 0`). `resumeSessions` и `keepProcessAfterCancel` включены; явные настройки сохранены. Это не продлевает срок хранения контекста на стороне Google.
- После перезапуска при наличии проверенного курсора используется `session/resume`, у старых серверов — `session/load`. Таймаут не означает, что сессия удалена. При настоящем изменении истории чат перестраивается; если полный запрос не помещается в 176 000 байт, адаптер не отправляет обрезанную историю обычного чата. В этом случае сожмите историю в DSH и повторите запрос.
- Источник выборочного переноса: [AlaIchhe/dsh-antigravity-acp 1.2.3](https://github.com/AlaIchhe/dsh-antigravity-acp/tree/6e45c52153dab89efda442fb1fe8c3ca4ccf0e62). AI Studio, Vertex AI, Colab, proxy и orchestrator остались в составе форка.

## 0.1.58 · 2026-11-29

- **运行模式**：新增 `acpEnabled`（默认关闭）。ACP 与代理都关闭时不注册 ACP 与代理路由，只保留 AI Studio / Vertex AI 两条 API 路由；设置页常驻说明与首次开启确认同时提示 Google 现行政策对消费级账号的限制。ACP 与代理模式计划在后续版本移除。
- **Vertex AI**：模型目录按所选位置裁剪——`global` 提供全部、`us` / `eu` 提供 Flash 线加 Gemini 4、单个区域只提供 2.5 线，避免选中该区域不提供的型号；403 区分「需要合格付费账单账号」与 `aiplatform.endpoints.predict` 权限不足，分别给出对应处理；ADC 新增凭据文件直读（`authorized_user` 与 `service_account` 密钥），gcloud CLI 仍作为回退。

## 0.1.57 · 2026-11-28

- **代理模式**：开关前显示 Google 服务条款和账号暂停或终止风险，并提供官方条款链接。
- **AI Studio / Vertex AI**：模型行新增「参数」与兼容性信息，可保存上下文预算、默认输出上限、停止序列，以及型号支持的思考深度或温度；会话显式选择优先。
- **代理 / ACP 编排**：修复规划超时降级、工具续轮签名、重复输入与失败预算、映射容量一致性，以及 ACP 换连接后的计划和预算。关闭编排后，已选中的旧会话直接走执行器。
- **ACP 私有 MCP 桥**：注册名由 `dsh-tools` 缩为 `dsh`，[#26](https://github.com/KouzakiUmi/dsh-antigravity-acp/issues/26) 报告中的拼接工具名由 65 字符降为 59；原工具名与 schema 不变。升级后旧的带工具会话按 DSH 历史重建，不继续载入按旧桥名缓存的 schema。
- **界面语言**：插件设置和额度药丸跟随 DSH 的语言设置，切换语言时保留未保存的模型设置；支持简体中文，其他语言显示英文。原生模型选择器的 ACP 思考档位与代理模式统一为 `Low / Medium / High`，档位 ID 不变。见 [PR #27](https://github.com/KouzakiUmi/dsh-antigravity-acp/pull/27)。
- **ACP 工具调用**：识别 Antigravity CLI 1.5.15+ 的 MCP 权限提示格式，兼容服务器名带 8 位小写十六进制后缀的写法。权限提示中的工具摘要不参与参数预检或执行；实际参数仍由私有 MCP 桥转交 DSH。见 [PR #28](https://github.com/KouzakiUmi/dsh-antigravity-acp/pull/28)。

## 0.1.56 · 2026-11-28

- **模型列表**：四条路由统一整理显示名、启用项置顶，并将 Gemini 1–3.x 等旧版默认关闭。AI Studio 和 Vertex AI 默认只开 Gemini 4；ACP / 代理保留 Claude 等非 Gemini 模型的原有默认规则。已有显式开关和自定义显示名继续生效。图片生成、语音、音乐、视频、向量嵌入等专用模型不进入聊天列表。
- **设置页**：拉开标题、说明、型号和技术 ID 的字号与对比度，精简说明文字；切换模型开关后保留键盘焦点。
- **界面细节**：页签支持方向键，窄屏会换行；批量操作写明是否只作用于筛选结果，模型离开列表时焦点移到下一项。读取设置超时后可重试并保留草稿。额度弹层支持 Escape 关闭并将焦点返回药丸，窄屏对齐时保留全文和滚动。
- **额度排版**：对话额度弹层、设置页套餐额度和 AI Studio 限流共用宿主字体，说明、状态和按钮使用同一正文字号，百分比和余额保留统一的强调字号。

## 0.1.55 · 2026-11-28

- **核心依赖**：附件与凭据模块改由宿主提供，不再随插件强制安装 `0.2.2-rc.3`。开发依赖和锁文件统一到 DSH Core `0.2.2-rc.5`；当前源码支持从 `rc.5` 开始的 `0.2.2` 发布线。
- **ACP / 代理**：切换模式取消未开始的 ACP 请求、待启动连接和预读；代理注册失败后重新打开能恢复。代理生成重试和编排绑定原账户，未标识会话不共用计划。明确停用的流式响应不触发凭据换发。
- **设置与额度**：慢速 Provider 查询不再阻塞设置；切换后丢弃旧模型目录，额度刷新也不会采用切换前的结果。
- **AI Studio / Vertex AI**：更换凭据或项目配置时丢弃迟到的结果；AI Studio 模型目录随映射更新，工具回填保留上游调用 ID。
- **Vertex AI 模型目录**：设置页可从 Google Model Garden 拉取 Gemini 模型并合并到草稿。项目与生成位置可留空，回退到 DSH Host 的 `GOOGLE_CLOUD_*` 或 `VERTEXAI_*` 环境变量。
- **Colab**：Notebook 缺少或产物无效时正确报告，卸载会取消在途附件写入；修复 Python 内核变量和截断输出的边界。
- **发布校验**：上传前检查版本标签、包导出和 Colab 语言资源。

## 0.1.54 · 2026-11-28

- **AI Studio 用量**：按当前 API key 展示这个 Host 的生成尝试、上游已报告输入 token 和最近一次限流，链接项目速率限制和用量看板。Host 重启后清空。
- **Vertex AI**：新增默认关闭的独立 provider，填入项目、区域和 Gemini 发布商模型 ID，通过 Google ADC 进行文本流式生成和工具回填。
- **Colab**：同一个安装包新增 [Colab 工具组件](colab.md) `antigravity-colab`，默认关闭，可在 DSH 插件页单独启停。通过 Google 官方 CLI 查询 Compute Units，并在一次性 DSH 审批后使用已配置的现有运行时执行 Python 或 Notebook。
- **架构：新增可插拔附属功能模块注册表（`src/features/`）**：把 Google One / Google AI Pro 订阅的附属能力（如图像生成）从核心 ACP / 代理两条生成链路里解耦出来，做成独立的、由设置页逐项手动开关的功能模块。契约三层分离：`types.ts` 定义 `FeatureSpec` / `FeatureMount` / `FeatureContext`，模块只经注入的宿主能力面通信；`registry.ts` 维护规格表 `FEATURE_SPECS` 与实现表 `FEATURE_MOUNTS`，**加载期双向校验**——有规格无实现、有实现无规格、重复 id 都在宿主行装载时直接抛错阻断，不静默失效；`createFeatureRegistry` 按开关集合与当前生成模式差量 mount/unmount，纯逻辑可独立单测（13 项覆盖：双向校验、端点安全域、幂等同步、模式不兼容跳过、未知 id 忽略、mount 抛错不阻断、dispose 全卸载）。`feature-runtime.ts` 把注册表装配进宿主生命周期：订阅模式总线 `modeBus` 与 `loader/volatile-update` 的 `features` 字段即时同步，开关或模式变化即时挂载 / 卸载、不重载宿主（与 `proxyMode` 同一套动态切换机制），宿主 dispose 时卸载全部。`features` 是 volatile 即时字段（进 `LIVE_SETTING_KEYS` 与 `liveHostConfig` getter），整份字典参与草稿脏值与冲突判断，与 `modelOverrides` / `orchestrator` 同模式：默认全关，只保留显式开启的键，规范后比较避免键序误判。
- **设置页：高级页新增「附属功能」区**：按 `src/features/specs.ts` 渲染逐项开关；当前生成模式不在某功能的兼容模式内时即使打开开关也不挂载。client 内置 `FEATURES` 显示元数据，其 id / defaultEnabled 与 host 规格表由 `tests/client-loader.test.ts` 锁定一致。
- **安全：功能端点声明仅放行 https + 已知 Google 域**：`FeatureContext.declareEndpoints`（`validateFeatureEndpoints` 纯校验）只允许 origin 协议为 https 且 host 属于 `*.googleapis.com` / `*.google.com`，pathname 必须以 `/` 开头；越界声明在加载期与挂载期都被拒绝。端点白名单扩展接入 `src/proxy/wire-identity.ts` 的入口已在 `declareEndpoints` 预留，本轮骨架不消费声明。
- **附属功能：`image-gen` 接入真实图像生成工具（`agy_image_generate`）**：功能挂载时注册一个 DSH 工具，文本模型在对话中调用它即生成图片。工具自己用代理账户凭据直连 Cloud Code Assist 的 `generateContent`（非流式），声明 `generationConfig.responseModalities: ['TEXT','IMAGE']`，递归解析响应里的 `inlineData` 取 base64 图片数据——**不经过核心 SSE 解析链路**，因此不需要改代理适配器里那 5 处 image 输出过滤，也不把图像模型（`antigravity-gemini-3.1-flash-image`）塞进 DSH 模型选择器（text-only 路由会拒绝它）。协议口径照搬同 auth-core 3.0.14 版本的参考实现 `dsh-tool-antigravity` 0.5.2（端点、模型经 `resolveModelWithTier` 校验 `isImageModel`、请求体形态）。工具结果经 `output.render` 返回 image 块——这是宿主已上线验证的渲染路径（助手原生输出 image 块是 forward compatibility、有不渲染风险，故不走）。规避 PNG→JPG 压缩坑（宿主 `saveImage` 会规范化图片）：`saveImage` 落会话预览图（宿主规范化后的真值，用于对话渲染）+ `saveFile` 落原始字节逐字节保真（供取原图），双保存。运行时能力门控：工具服务 / 附件服务 / 代理传输 / 代理凭据缺一不可，缺席时不静默注册必然失败的工具，而是记日志说明原因；tools / attachments 服务后到时触发强制重挂补注册（`FeatureRegistry.sync` 新增 `force` 选项，`mountFeatureRuntime` 暴露 `resync(force)`）。仅代理模式（`compatibleModes: ['proxy']`），需要登录代理账户。
- **附属功能契约扩展：`FeatureContext` 注入工具注册、附件写入、代理线传输**：在原有 `declareEndpoints` / `catalogChanged` / `proxyCredential` / `readImage` 基础上，新增 `registerTool`（宿主 tools 服务在场时注册 DSH 工具，返回 dispose）、`attachments`（惰性 getter，暴露 `saveImage` / `saveFile` 写入面）、`proxyTransport`（复用宿主行已创建的 agy 线传输实例，固定头序，通用 fetch 会重排头不能替代）。宿主行 `index.ts` 通过 `ctx.inject(['tools'])` 软注入 tools 服务（核心 ACP 路径不依赖它，故不进硬 `inject`，缺席时功能降级不阻断装载），后到时调用 `featureRuntime.resync(true)` 补挂。
- **架构：新增 AI Studio 独立 provider（第三组件行 `antigravity-aistudio-router`，provider id `aistudio`）**：用户自备 Gemini API key 直连 `generativelanguage.googleapis.com/v1beta`，与 ACP / 代理两条互斥链路**并存**（服务不同的 Gemini 模型，不参与模式仲裁）。独立开关 `aistudioEnabled`（volatile，默认关）保存即注册 / 注销路由；模型目录实时发现（`GET /v1beta/models`，过滤 `supportedGenerationMethods` 含 `generateContent`、排除图像模型，容量取 `inputTokenLimit` / `outputTokenLimit`，不做 curated allowlist），目录键带 `aistudio-` 前缀。首期能力：文本流式生成、工具调用回填、多轮 history、思考块渲染、模型目录隐藏 / 显示名设置（复用 `modelOverrides`）；图片输入 / 图像生成 / 视频延后。key 未配置时即使开关打开也不注册可用模型，adapter 报 AUTH 可读态。
- **解析层重构：抽取端点无关的 Gemini 流解析（`src/proxy/gemini-stream.ts`）**：把代理适配器 `streamResponse` 里与端点 origin / 鉴权无关的纯解析——SSE 迭代、`parseProxyProviderEvent`、块组装（text / reasoning / tool-call）、usage / finish 映射、错误码映射——抽成共享生成器 `assembleGeminiStream` 与块组装器工厂 `createGeminiBlockAssembler`，代理与 AI Studio 同消费，行为不变（既有测试全绿）。`parseProxyProviderEvent` 参数化错误标签（默认「代理模式」，AI Studio 传「AI Studio」）。**与设计稿的偏差**：未抽取 `gemini-payload.ts`——代理 `mapMessage` 与 agy 线身份深度交织（replay 家族判定、Claude 特例、签名哨兵、图片 offload），AI Studio 改写自己的标准 Gemini REST payload 构造器（`src/aistudio/payload.ts`，保留真实 `thoughtSignature`、无 agy 哨兵 / Claude / offload），只复用纯函数 `buildProxyFunctionDeclarations`（工具 schema 净化）与 `reportsContextWindowExceeded`。
- **凭据：AI Studio key 经宿主 `credentials` 接缝（方案 A，引用名不存明文）**：设置只存凭据引用名 `aistudioCredentialRef`（volatile，默认 `AISTUDIO_API_KEY`），真实值经 `ctx.credentials.resolve(credentialRef(name))` 按操作解析，不进设置文档 / 日志 / 客户端响应。credentials 服务缺席或 key 未配置时解析返回 undefined，adapter 报 AUTH。鉴权用 `x-goog-api-key` 请求头（**而非设计稿的 `?key=` 查询参数**），key 绝不进 URL / 日志，满足脱敏要求。出网用普通代理感知 fetch（`createLiveProxiedFetch`，无端点白名单），标准 Google REST 不需要 agy 线身份伪装或固定头序。
- **设置页：新增专属 AI Studio Tab（独立开关 + 手动 API key 输入 + 专属模型表）**：设置页第五个分页「AI Studio」（位于「模型」与「额度」之间），集中独立开关 `aistudioEnabled`、凭据引用名 `aistudioCredentialRef`（不存值）、手动 key 输入与专属模型目录表，附计费事实陈述（key 走用户自己的 GCP 计费，与 agy 订阅额度无关）。手动 key 经密码框 + 「保存 key」按钮走新增 `agyAistudio.setKey` remote 写入宿主 credentials（`credentials.set(credentialRef(ref), value)`，trim 后写入），结果只回 `{status}` 不回显值；`keyStatus` 只返回 `describe` 掩码预览（`已配置（AIza…xxxx）`），key 全程不进设置明文 / 日志 / 客户端响应。专属模型表 `aistudioModelRows` 从实时目录（`agyAistudio.models`，force 透传 `adapter.discoverModels`）+ `aistudio-` 覆盖键建行，复用 `ModelOverrideList` 但隐藏思考档列（首期不映射 effort），与 ACP / 代理共用 `editOverride` / 草稿保存路径，`aistudio-` 键随整份 `modelOverrides` 保存。`belongsToMode` 排除 `aistudio-` 键使其不泄漏进 ACP / 代理二元编辑器。`agyAistudio` 三方法（models / setKey / keyStatus，[`src/aistudio/remote.ts`](../src/aistudio/remote.ts)）描述符合并进同一个 Host Typert contribution（[`quota-remote.ts`](../src/quota/quota-remote.ts) invocations 数组）与客户端单次 `$mount`，不新增 package-face。`aistudioEnabled` / `aistudioCredentialRef` 进 `LIVE_SETTING_KEYS` 与 `liveHostConfig` getter，client 即时输入框与 host 字段一致性由既有锁定测试覆盖。[`tests/aistudio-remote.test.ts`](../tests/aistudio-remote.test.ts) 8 项（目录投影 / force 透传 / 失败脱敏 / setKey 只写不回显 / 写入失败脱敏 / 凭据缺席与无效引用名与空值可读 error / keyStatus 掩码 / 描述符对齐）+ [`tests/client-interaction.test.ts`](../tests/client-interaction.test.ts) AI Studio Tab 用例（独立模型表无思考档、显示名覆盖、手动 key 经 setKey 写入）；[`scripts/preview-kit.mjs`](../scripts/preview-kit.mjs) 索引随新增 hook 重算并新增 AI Studio 预览页。
- **代理模式：MALFORMED_FUNCTION_CALL 未出块时有界重试一次**：上游 Gemini / Cloud Code Assist 在模型侧工具参数校验失败（参数 JSON 截断/非法、流里组装不出合法 `functionCall`）时返回 finishReason `MALFORMED_FUNCTION_CALL`，此前本包把它当硬错误终止回合。现 [`adapter.ts`](../src/proxy/adapter.ts) 在**未出块**（`hasEmitted=false`）且未取消时抛内部 `malformed-function-call` 传输错误交外层重试一次（1s backoff，镜像 gemini-cli 的内部重试），重试仍失败才按 `MALFORMED_FUNCTION_CALL` 错误收尾；**已出块不重试**（避免重复文本）。新增 3 项单测（重试成功 / 重试耗尽 / 已出块不重试）。诱因多为开放 map / 无 properties 的 object 工具参数（上游模型缺陷，见 python-genai #3230）；本包 schema 净化已丢弃 `maxItems`，缓解其中部分变体。
- **AI Studio 模型目录：过滤非聊天模态 + 默认仅 4 系开启 + 启用置顶**：发现层在 `generateContent` 之外再按线模型名排除音乐 / TTS / 图像 / 视频 / 嵌入 / 实时音频等非聊天家族（`NON_CHAT_MODEL`），避免它们漏进文本选择器；这些模态的单独调用接口（图像 / TTS / 音乐 / 视频工具）另立任务。默认启用口径按用户指定「只开 4」：仅 Gemini 4 系默认进选择器，其余代际 / 非 Gemini 默认关闭（目录保留、可显式启用），host [`endpoints.ts`](../src/aistudio/endpoints.ts) `aistudioDefaultEnabled` 与 client 内置同口径函数由 [`tests/client-loader.test.ts`](../tests/client-loader.test.ts) 逐 ID 锁定；`normalizeModelSettings` / `modelSettingFor` / `modelVisible` 新增可选默认启用谓词（ACP / 代理不传时行为不变），仅改显示名不会误启用默认关闭模型。AI Studio 模型表启用项置顶（稳定排序，镜像 Unified 插件）。新增 / 更新单测：发现层非聊天过滤、代际默认谓词、adapter 默认关 / 显式启用 / 仅改名不启用、client 默认关 + 置顶 + 非 4 系显式启用落盘、host/client 口径一致性。
- **架构骨架（`image-gen` 之外）保持空壳**：视频等尚未在 features 规格表登记，不给出未验证的能力入口（AI Studio 是独立组件行，不在 features 工具框架内）。真实账号与 GUI 验收状态：图像生成工具未用真实代理账户端到端跑通；AI Studio provider 已用真实 Gemini key 探针核实上游契约——`x-goog-api-key` 头鉴权（发现/生成均 200）、`/v1beta/models` 发现字段、CRLF（`\r\n\r\n`）SSE 帧形态均通过（详见 [aistudio-provider-design.md §11](aistudio-provider-design.md)），单元层面 AI Studio 56 项单测（发现 / payload / adapter / 设置总线 / 设置控制 remote，含真实 CRLF 帧形态、多块 replay 对齐与经真实宿主 `BlockAssembler` 的全链路锁定）；工具往返 + 多轮 replay 经真实 adapter 集成核实（`get_weather` 触发→`functionResponse` 回填→续答两轮通过；回填 `functionCall` 须带 `thoughtSignature`，上游强制，缺失报 400）；宿主 `BlockAssembler` 正常路径保留空 text 块、块与 replay 同步裁剪，全链路签名对齐已核实。真实发现 `gemini-2.5-flash` 对新用户停用、`gemini-3.8-flash` 可用（目录含对当前 key 不可生成的模型，adapter 报可读 404）。宿主 GUI 聊天/工具回填仍待实机验收。

## 0.1.53 · 2026-11-26

- **设置页：已过官方下线日的模型家族移出列表并清理其配置**：退役表（`src/adapter/model-retirement.ts`）里官方下线日已过的家族（当前为 GPT-OSS 120B，2026-11-18）不再出现在设置页模型列表，目录观测行、退役表补行与 `modelOverrides` 里的残留键一律跳过。残留的配置键在打开设置页时移入草稿并显示为未保存项，模型页注明是哪个家族、保存后移除其设置；点「保存」才真正删除，「撤销」可放弃，只读设置下不产生这类待保存项。判定按退役表的官方下线日与本地日历日（下线日当天结束），与徽章共用同一个函数：Gemini 4 Argon 与 Gemini 3.8 Flash 将在 2026-11-30 之后进入同一处理。保存只删除已退役家族的键：其余键里只有用户改过且仍有净改动的键以草稿为准，未触及的键（含另一链路、仅默认值的记录与外部新增的键）逐字保留服务端最新值；「撤销」放弃清理后，同命名空间的刷新不会把它重新排入。显式清空某个模型的全部字段等于删除该键，这一删除意图保留到服务端该键实际消失为止（中途被外部改成仅默认值也不放弃），远端键删除后意图即完成，之后外部重建同名键不受影响。下线日之前的家族保持 0.1.51 的行为（保留条目、「即将下线」徽章、默认关闭、可显式启用），目录观测、家族折叠与路由不变。
- **设置页：不在当前目录的已知模型显示内置名称**：已保存但当前目录没有的模型 ID 原先直接显示裸 ID。现在按家族归一（去 `antigravity-` 前缀与档位后缀）查内置名：退役表家族名、编排预设的 planner / executor 家族名（Neon / Argon / Opus 5.5 / Hydrogen / Sonnet 5.5），以及插件合成条目 `antigravity-orchestrator`（`Orchestrator（插件编排）`，与 host 常量一致，由测试锁定）；其余 ID 显示原始 ID。目录条目始终沿用目录自带的名字。
- **设置页：已配置的模型 ID 按当前链路过滤**：`modelOverrides` 由 ACP 与代理两条链路共用，键的写法不同——代理目录键一律带 `antigravity-` 前缀（auth-core 定义与 live Gemini 家族），ACP 目录键是裸 ID。原先「已配置但不在当前目录的 ID」不分链路一律补行，从代理切回 ACP 后，`antigravity-*` 这些代理链路的键会混进 ACP 的列表，与裸 ID 的同一家族并列成两条。现在带前缀的键只在代理模式补行，裸 ID 只在 ACP 模式补行；插件合成条目 `antigravity-orchestrator` 两条链路同名，两边都保留。被过滤的键留在配置里，切回所属链路时照常出现，保存其它改动时随整份 `modelOverrides` 原样提交。

## 0.1.52 · 2026-11-26

- **修复额度药丸弹窗锚定（0.1.51 回归）**：0.1.51 把展开弹窗改为 `fixed` ＋ 视口坐标钳位，但宿主 GUI 内存在 transform 祖先时 `fixed` 的包含块不是视口，且视口钳位会把弹窗推离药丸、伸进右侧对话区被面板边缘裁剪，实际表现为弹窗必然被遮挡。改回 `position:absolute` 锚在药丸自身（`position:relative` 容器）：默认右缘对齐向左展开，仅当右对齐越过视口左缘且左对齐溢出更小时翻转 `left:0`；上下方向仍按可用空间选边并限制 `maxHeight`。`data-dsh-go-island` 面板形态的 `position:static` 覆盖不受影响。真实 React 渲染测试（注入按钮几何）锁定 absolute 锚定、翻转与上下选边三类行为。
- **修复 #23：macOS 上 agy ≥1.5.17 登录态迁入钥匙串后 ACP 卡「等待登录」**（致谢 issue 报告者）：三处修复。① 凭据导入链扩展为「CLI 登录文件 → macOS 钥匙串（`security find-generic-password -s gemini -a antigravity -w`，解 `go-keyring-base64:` 前缀）→ 旧版 `~/.gemini/oauth_creds.json` 平铺形态」，全部只读、惰性读取（既有凭据可用时不碰任何 CLI 来源），钥匙串仅 darwin 且经宿主受管子进程读取（[`cli-login.ts`](../src/runtime/cli-login.ts)）；换发失败时依次改用各候选重试，额度取数与快照身份（`cliQuotaIdentity`）同链兜底。② 官方 server 启动环境注入 `AGY_ACP_FORCE_FILE_STORAGE=1`：官方 1.5.2 在 macOS 探测到钥匙串可用就把它当 primary backend 而无视插件写好的 `acp_token.json`，强制文件后端与插件凭据准备机制自洽，不碰钥匙串、无 ACL 弹窗。③ 首个 `session/new` 改用 `handshakeTimeoutMs` 档（默认 120 秒）：issue 实测官方 1.5.2 冷启动到 `session/new` 返回约 36 秒，超过普通请求默认 30 秒；建过会话后回到普通档，调用方显式 `timeoutMs` 始终优先。`acpVersion` 默认仍为 1.5.2（issue 评论证实升级 server 不解决卡死）。钥匙串路径经注入依赖的单元测试覆盖，macOS 实机未验证。
- **修复 #17：上下文容量未观测导致宿主压缩引擎报错**：宿主 `dsh-compaction-basic` 对没有 context 容量的路由在模型切换 / 溢出恢复路径直接抛错，而 ACP 容量只来自 `usage_update.size` 实测，首次观测前（或官方进程不报告 size 时）所有模型都无容量。新增 [`model-capacity.ts`](../src/adapter/model-capacity.ts) 审计参考回退：auth-core 原生模型快照覆盖的家族取其 maxTokens；快照未覆盖的 Neon / Hydrogen 用登记的上游实测记录（2026-11-19 真实账户目录八档均 maxTokens=1048576）。实测值永远优先，审计值不落盘、不参与目录观测，未知家族仍省略容量。`resolveModel`、`listModels` 与编排合成容量同口径；目录行新增 `contextWindowSource`（observed / audited），设置页据此显示「上游容量」或「审计参考，实测后更新」。跨家族映射家族的实测容量描述的是映射目标，不落盘到该家族的档位缓存行；重启后该家族路由按映射目标的审计值取容量。
- **修复 #18：工具目录超约 60KB 被官方 agent 丢弃**：真实探针（官方 1.5.2 + 本机登录态，`scripts/probe-tool-budget.mjs`）确认目录 JSON 60KB 时 24 个合成工具全可见、100KB 时丢 4 个 12KB 描述的工具，丢弃发生在官方 agent / 上游侧（插件桥全量交付、无分页）。新增 `src/adapter/tool-catalog.ts` 预算收敛：目录 JSON 超 `toolCatalogByteBudget`（普通配置，0–60000，默认 55000，0 禁用）时从最长描述迭代裁剪至落入预算，名称与参数 schema 不变，被裁描述带 `…[description truncated]` 标记；裁剪写宿主日志。三处工具发布点（新会话、恢复会话、续轮）同口径。
- **修复 #14：代理模式 429 诊断增强**：配额耗尽分支此前丢弃上游原话，用户只看到泛化的「稍后重试」。现在 HTTP 429 两个分支（配额耗尽 / 普通限流）与流内限流事件都附带上游原话（优先 Google 错误 JSON 的 `error.message`，脱敏、最多 300 字符），配额重置时间等关键诊断随错误可见；耗尽识别补充 `reached your current quota` 形态。文档注明 ACP 登录与代理账户是不同额度池、429 不自动重试。
- **修复 #16：prompt 字节预算裁剪可观测、预算可配置**：全量重放超出单次 prompt 字节预算时，裁剪事实除宿主日志外新增内存事件日志（有界 20 条，不落盘），经额度 `read` 结果附带给浏览器端；额度药丸在最近 10 分钟内出现裁剪时显示黄色警示点与标题提示，展开详情列出近期裁剪记录（最多 5 条）的时间、省略条数与字节量，并说明 DSH 上下文条不反映被裁部分。新增普通配置 `promptByteBudget`（16000–191000，默认 176000），经设置快照传入 prompt 组装与断言；设置卡片指引块列出该字段。文档注明按 UTF-8 字节计量（中文占用更多预算）与压缩请求同受此限。

## 0.1.51 · 2026-11-26

- **官方下线模型默认隐藏**：按官方 Antigravity 模型菜单与文档的退役标注，新增集中退役表（`src/adapter/model-retirement.ts`），Gemini 4 Argon 与 Gemini 3.8 Flash（2026-11-30 下线，建议改用 Gemini 4 Hydrogen）、GPT-OSS 120B（2026-11-18 下线）在用户未显式配置时默认不进入模型选择器，ACP 与代理两条链路同口径。目录观测、家族折叠与路由仍保留，设置页模型列表保留这些条目并按日期显示「即将下线 / 已下线」徽章与迁移建议，打开开关即可重新启用；用户的显式启用配置优先于默认关闭，补行 ID 严格按当前链路（ACP 裸家族 ID / 代理带前缀 ID）生成并按家族去重。原先对 GPT-OSS 120B 的硬排除改为同一套默认关闭机制。
- **适配额度池合并**：上游套餐额度已合并为 Gemini 与 Claude/GPT 两个分组，药丸与额度详情按上游返回动态渲染，移除预建的独立 Argon 空组；旧结构若仍返回独立 Argon 组，并入 Gemini 组展示，不重复计数。
- **修复额度药丸**：迷你余量条按短周期在上排序（5 小时 → 每周），与官方窗口顺序一致；展开弹窗改为 `useLayoutEffect` 在绘制前完成 fixed 定位，贴左边缘时不再先以绝对定位冲出视口被挡住一半。
- **编排设置标注**：planner 下拉的 Gemini 4 Argon 选项旁注明 11-30 下线。

## 0.1.50 · 2026-11-25

- **新增编排模式（`antigravity-orchestrator`）**：planner → executor 两段式生成，两条链路行为一致。**组合可配置**：planner 三选一（Gemini 4 Neon / Gemini 4 Argon / Claude Opus 5.5，默认 Opus 5.5），executor 两选一（Gemini 4 Hydrogen / Claude Sonnet 5.5，默认 Hydrogen，对齐官方 Antigravity 编排设置）；两个角色各带思考档位（默认 medium），可选档位按目标模型收敛。planner 产出一份带步骤、每步验证方式与交回条件的计划，executor 只执行不重规划，命中交回条件后下一轮重新规划。代理链路是两次独立上游请求（planner 不写会话续轮状态，档位编码在 wire 模型后缀里）；ACP 链路在不挂 MCP 桥的独立 planner 会话里运行官方 `mode=plan`，再回 chat 会话切模型执行，切角色时显式带档位以免继承上一角色。计划默认只注入上下文，`showPlan` 打开时以文本块显示；每回合最多 `maxPlansPerTurn` 次规划，planner 失败或超时降级为单模型执行。该条目只有在 planner 与配置的 executor 都已在当前目录可见时才出现。设置页新增「编排」分组（planner / executor 两个模型下拉、两个档位、规划预算、计划显示）。
- **文档**：新增 [`orchestrator-design.md`](orchestrator-design.md)（实现规格、实测记录与已决策取舍）。
- **修复（#15，致谢 [@Walker-HK](https://github.com/Walker-HK)）**：
  - ACP 登录态下额度恒为「读不到 CLI 登录态」：CLI 凭据缺失时回退只读 `acp_token.json`，识别 google-auth 序列化形态的 `token` 字段，并优先用凭据自带的 OAuth client 元数据换发（401/403 重试同路径）。
  - 上下文占用虚高、可能提前触发压缩：按 `usage_update.used`（ACP 定义的当前上下文占用）把回合内多步累加的 prompt 计数按比例校正，缓存命中比例不变；缩放后省略不再精确的 `totalTokens`，输出与推理 token 原样保留。
  - ACP 选择器列出当前登录方式不提供的型号：ACP 目录已知时只列认证方式实际提供的家族（CLI 清单仍参与档位表），官方以 `not available for the current authentication method` 拒绝时补充可操作说明，错误码与 JSON-RPC 细节不变。
- **设置卡片与额度药丸视觉重构**：状态色改为语义色（`#22c55e` / `#eab308` / `#ef4444`），状态点缩小去掉外发光；设置卡片改为分页结构（连接 / 模型 / 额度 / 高级），加入行内开关（`agy-switch`）、折叠组（`agy-fold`）与模型列表容器（`agy-list`），标题、字号与间距整体收紧。主题色经 `--agy-*` 变量下发，亮暗取值跟随宿主主题属性；OS 为暗色但显式选择亮色时不再误用暗色警告色。
- **普通配置改为折叠说明**：并发、二进制与超时字段不再渲染成设置控件，改为折叠面板列出字段名，并说明这些字段由宿主的普通配置编辑器维护、卡片内写入会被拒绝。
- **修复**：滚动时保存栏恢复不透明底色，下层内容不再从 padding 条与半透明面板下透出；模型行点击名称可重新切换启用状态（命中区不再只有 36×20 的开关本身）；禁用开关不再叠加两层透明度而近乎不可见；离线预览夹具注入同一份客户端样式，预览中的列表、开关与折叠块不再退化。

## 0.1.48 · 2026-11-22

- **修复 macOS / Linux 辅助程序缺执行位导致会话创建失败**（#3）：解压不还原 zip 中的 Unix 权限位，此前只给主程序 `agy_acp_server.par` 补 `0755`，同目录的 `localharness_external` 落盘为 `0644`；官方进程在 `session/new` 时拉起它，以 `PermissionError: [Errno 13]` 失败，DSH 只看到 `Internal error`。现在 posix 下同时为存在的普通文件 `localharness_external` 补执行位；缓存命中路径同样执行，旧版本遗留的缓存在下次启动时自动修复，无需重新下载。`binaryPath` / `AGY_ACP_BIN` 指定的文件不改权限。
- **`session/new` 失败附带诊断**（#3）：会话创建被拒、超时或链路断开时（即链路层已归类的 `AGY_*` 错误；写出管道时的原生错误原样抛出），错误消息附加脱敏后的官方进程 stderr 尾部（与启动失败同一脱敏路径，最多 1500 字符），错误码与 JSON-RPC 细节不变；调用方主动取消时不附加。

## 0.1.47 · 2026-11-22

- **修复 Linux 平台 ACP 连接被解压守卫拦截**（#13）：官方 Linux 分发包的 `agy_acp_server.par` 解压后实测为 681–890 MiB，1.4.x 两个条目合计最高约 1.06 GiB；旧守卫按 Windows/macOS 包校准为单条目 512 MiB、总量 1 GiB，导致 Linux 全版本（含当时默认的 1.4.0）在写盘前即报 `AGY_ARCHIVE_TOO_LARGE`（「zip 条目声明大小超过上限 536870912 字节」），ACP 连接失败。守卫调整为单条目 1.5 GiB、总量 2 GiB，条目数上限 2000 不变；阈值附 2026-11-22 全平台实测体积注释，并新增常量下限回归测试。这是平台校准缺口而非 agy 更新回归：macOS / Windows 包始终低于旧阈值，升级任何 `acpVersion` 都无法绕过旧守卫。
- **默认 ACP server 升级到 1.5.2**：dl.google.com 现存最新版本（1.5.3 及以上全线 404）。全平台 zip 的 HTTP 可达性、条目命名与入口布局经离线核对与 1.4.x 一致；1.5.2 的协议行为与厂商 `_meta.antigravity` 扩展尚未实机验收，扩展实测基准仍为 1.4.0，需要时可经 `acpVersion` 回退。
- **文档**：配置参考、使用参考、开发文档与 README 的默认版本、下载安全阈值与验证边界同步更新。

## 0.1.46 · 2026-11-20

- **客户端 i18n**：设置卡片、额度药丸与 Host 回传的固定状态文本支持简体中文 / English。语言取自 `navigator.language`（缺失时看 `<html lang>`），非中文环境显示英文，判定不到时保持中文；字典缺项回落中文，Host 动态拼接的文本原样显示。字典与内核拆在 `src/client-i18n/`，构建时内联为单个 `dist/client.js`。宿主配置编辑器中的字段说明（`Config` schema）仍是中文。
- **移除 `cloakSensitiveWords`**：该开关与「上游指纹只读诊断」原为 Claude Code / Codex 场景设计，本插件只服务 DSH，已整体删除（`prompt-guard`、设置项、设置页开关与 429 文案里的指纹提示）。已保存的 `cloakSensitiveWords` 配置会被忽略。429 文案只区分「额度或容量耗尽」与普通限流。
- **补齐 Host 状态文本英文字典**：AI Credits 查询失败（CLI 未提供此账户信息、CLI 不支持无头查询）与「暂无套餐额度快照」三条固定文本补入英文字典，英文环境不再回落中文。
- **修复恢复路径绕过会话表容量上限**：跨进程恢复会话与新建会话共用同一 64 项 LRU 淘汰，长进程里恢复路径不再让会话表无界增长。新增会话表容量淘汰与 429 限流文案（配额耗尽 / 普通限流 / 上游原话脱敏）回归测试。
- **文档**：README 数据可信度改为事实陈述（额度与余额是上游快照数据，不是计费数据）；开发文档的客户端构建说明更正为 i18n 内联输出。

## 0.1.45 · 2026-11-20

- **修复 ACP 长回合续轮被打断与 192KB prompt 截断**（#6，by @ScottLi023）：`ContinuationState` 放行回合内被动上下文注入（如 `time-context`），避免丢弃当前会话；为单次 ACP `session/prompt` 增加 `176,000` UTF-8 字节预算与头尾请求锚点，超限时优先裁剪最旧历史，单条/固定块超限显式报错 `AGY_PROMPT_TOO_LARGE`。
- **修正 ACP 额度 OAuth client 选择与 Code Assist 线身份**（#7，by @AlaIchhe）：`parseOAuthClientFromBinary` 优先选用分发物中同时出现的已审计 Antigravity client；`postCodeAssist` 补齐 `buildAntigravityHarnessBootstrapHeaders()` 线头，解决换发 401 与 `loadCodeAssist` 缺 `cloudaicompanionProject`。
- **放行未声明 `mcpCapabilities` 的官方 `agy acp`**（#8，by @AlaIchhe）：`newSession` 仅在服务端明确声明 `http: false` / `sse: false` 时拒绝，不再把未声明等同于不支持。
- **识别 `xhigh` 档位但不暴露**（#11，by @AlaIchhe）：`tierForModelId` / `stripTierLabel` 识别 `-xhigh` 并折叠进所属家族，同时保持 `AGY_REASONING_EFFORTS` 为 `low` / `medium` / `high`，避免被拆成独立家族或触发宿主校验失败。

## 0.1.44 · 2026-11-20

- 修复 Claude 代理模式续聊时，历史并行工具批次缺少结果引起的 HTTP 400。保留已有结果，对缺失项标出执行状态未知；当前批次未收齐时就地提示。意外 HTTP 响应的提示包含状态码。

## 0.1.43 · 2026-11-19

- 代理模式为 Gemini 4 Hydrogen / Neon 请求上游思考摘要，保留所选线模型的档位和默认预算。
- 额度由宿主独立刷新并保存本地快照；设置页和对话药丸打开时只读快照，手动「拉取额度」单独请求上游。
- 代理模式按账户目录读取图片能力；混合档位的家族保留图片到派发阶段，再由实际档位校验。Gemini 4 Hydrogen 和 Gemini 4 Neon 复用宿主附件服务。
- 代理模式保留 Google 报告的完整 token 用量，并将目录容量交给 DSH。模型详情只读显示已知的上下文窗口和输出上限；ACP 容量仍从 `usage_update.size` 获取。

## 0.1.42 · 2026-11-19

- 代理模式接入 Gemini 4 Hydrogen 和 Gemini 4 Neon；只列出当前账户目录中未停用的型号与档位，按观测到的 ID 派发。新增两组模型先提供文本输入。

## 0.1.41 · 2026-11-19

- 代理模型目录移除单独的 256 KiB 限制，沿用既有的普通响应预算，仍最多解析 512 个条目。目录超限时明确标明读取目录失败。

## 0.1.40 · 2026-11-19

- 代理生成流的总响应预算从 8 MiB 提高到 64 MiB，原始响应和解压后数据分别计数。单帧上限仍为 2 MiB；目录、额度等接口及非成功响应仍走原有预算。超限错误显示实际触发的上限。

## 0.1.39 · 2026-11-19

- 保留 `LlmError.fromFailure` 适配，同时回退到旧宿主的构造函数，避免没有工厂方法时用 `TypeError` 覆盖原始错误。错误码、HTTP 状态、重试时间和错误原因仍沿原路径上报。
- 新增桌面兼容性检查，使用 DSH NEXT 2.0.23-next 分发包内 Core 0.2.2-rc.3 的真实组件验证路由互斥、Typert 注册与清理，不加载桌面 Profile。
- **代理模型与档位**：不再展示上游标记停用的条目或从家族名推断所有档位；使用账户目录确认的档位。失效的默认档位回退到已观测项，显式选择不可用档位时在发送前报错；手动 `target` 仍优先。
- **代理 Schema 和额度**：联合分支只补充主定义中没有的字段；项目探测临时不可用时，使用当前账户已保存的项目读取额度汇总，认证失败仍换发一次。

### DSH Core 0.2.2 适配

- **peer 范围补 `0.2.2` prerelease 界标**：三个 `dsh-*` peer 改为 `>=0.2.0-rc.1 <0.2.1-0 || >=0.2.1-0 <0.3.0-0 || >=0.2.2-0 <0.3.0-0`。修正 0.1.38 里「既有范围本已覆盖 `0.2.2-rc.1`」的错误判断：semver 的 `-0` 界标只放行同一版本组的 prerelease，不外推到更高 patch，实测旧范围拒绝 `0.2.2-rc.1` / `0.2.2-rc.3`（宿主已装 0.2.2-rc.3 时 `npm install` 直接 ERESOLVE）；整体放宽为 `>=0.2.0-0 <0.3.0-0` 同样拒绝 `0.2.2-rc.3`，必须单列 `>=0.2.2-0` 段。该范围只约束 npm 安装准入，DSH loader 装载另有宿主条件。
- **开发契约基准对齐 rc.3**：`dsh-llm` / `dsh-attachment` / `dsh-subprocess` / `dsh-typert-protocol` 开发依赖升到 `0.2.2-rc.3`，与实机分发包（app.asar）内嵌版本一致；`dsh-brand` 随 `dsh-attachment` 的 peer 需求一并显式列为开发依赖。Cordis 保持 `4.1.0`。
- **自定义错误码改走 `LlmError.fromFailure`**：rc.3 起 `LlmError` constructor 只接受 `BuiltinLlmFailureCode`（50 个内置码 + `HTTP_${number}`），`AGY_*`、`PROTOCOL_DRIFT`、`CANCELLED` 等 100 处自定义码调用改经新增的 [`src/runtime/llm-error.ts`](../src/runtime/llm-error.ts) `llmError()` 薄封装转发到 `fromFailure`——这是官方为「凭外部码重新抛出」预留的通道，运行时码字符串全部保持不变，用户与日志的排查口径不受影响。内置码（`TRANSPORT`、`AUTH`、`NO_ADAPTER`、`RATE_LIMIT`、`IMAGE_OFFLOAD_REQUIRED` 等）仍走 constructor。读取侧已有 `error.failure.status` 用法不受影响，`.code` / `.message` 由 `HarnessError` / `Error` 基类继续提供。
- **验证**：`npm run typecheck`、`npm test`（47 个文件 / 843 项，并发全量下 2 项 CLI 相关测试偶发 5s 超时、单独重跑通过）、`npm run build`、`npm run check` 通过；模拟宿主已装 `dsh-llm@0.2.2-rc.3` 后 `npm install` 本包打包产物不再 ERESOLVE。未安装到运行中的 Desktop，未做真实账户与 GUI 验收。

- **转发型请求的 `purpose` 放宽**：`dsh-llm` 0.2.2 起 `GenerateOptions.purpose` 由生产者包声明合并（`LlmRequestPurposeMap`）给出；本包不扩展该 map，默认泛型下 `purpose` 退化为 `never`——测试代码无法构造带用途的请求，而生产代码里的用途比较（回合归属、超时、会话亲和、请求重建）在类型层静默失效、失去保护。新增 [`src/adapter/request-options.ts`](../src/adapter/request-options.ts)，把入站请求、回合归属判定与准备结果的 `purpose` 统一放宽为 `string`；这是 `dsh-llm` 类型注释明确允许的转发型适配器口径，运行时行为不变。

## 0.1.38 · 2026-11-12

- **无档位模型不再产出非法元数据**：目录里没有思考强度变体的家族 id 之前返回 `reasoning: { efforts: [] }`，宿主把空数组判为 `INVALID_MODEL_REASONING` 并让该模型完全不可用；现在改为省略 `reasoning`（不支持档位就是不声明菜单）。
- **切回 ACP 一定恢复路由**：模式总线的「上次模式」改为按当前配置初始化。此前「加载时已是代理模式、且代理行缺席」时，第一次关闭 `proxyMode` 会被判成没有变化而吞掉广播，ACP 路由永久停在注销状态。
- **设置卡片只编辑即时字段**：宿主只把 volatile 字段投影进设置文档，也会拒绝 `mutate` 非 volatile 路径；卡片原先把并发、二进制与各段超时渲染成输入框，结果是「显示的不是真值、一改就整批保存失败」。这些普通配置现在只在卡片里列出字段名，并指引到普通配置编辑器（保存后由宿主重载生效）。
- **会话选模短路按会话判定**：`session/set_config_option` 的短路不再用连接级选择器的 `currentValue`（它可能来自别的会话或上一次 `session/new`），新会话省略 `configOptions` 时不会再静默跑在 agent 默认模型上。
- **一次性请求不再占死 worker**：标题生成与压缩这类请求的调用方不会回喂工具结果；这类回合收到工具调用时立即以错误结算（而不是 park 等待一次永远不来的回喂），避免 worker 永久 busy、池位不释放。
- **账户串行与失败语义**：并发取凭据时共享换发不再绑定先到者的 `AbortSignal`（一个请求被取消不再把其他等待者判成未登录）；换发失败会在状态里留下可读原因，不再出现「界面已登录、请求说未登录」而没有任何解释。
- **工具结果不再被改写**：历史里出现没有匹配调用的工具结果时明确报错（`INVALID_ARGS`），不再把它当普通用户文本发给上游。
- **错误原因与日志**：上游错误事件（429 / SAFETY / 上下文超限）不再被半截工具调用参数的 `PROTOCOL_DRIFT` 顶掉；代理模式构包失败的异常分类不再一律报成图片准入问题；代理行日志回调补上脱敏。
- **资源回收与缓存自愈**：prompt 构造阶段失败时当场关闭刚建立的 ACP 会话并归还磁盘 claim；同版本二进制缓存损坏时可自愈（清掉损坏目录后重试一次）；流式下载中断上报真实原因（不再用 `arrayBuffer()` 二次失败掩盖）；凭据原子写的临时名改用 UUID + `'wx'`。
- **ACP 单帧上限**：stdout 的行缓冲此前没有上限，对端吐出一条永不换行的超长行（畸形输出或二进制垃圾）会让内存一路增长；现在按 **64 MiB** 判定协议违规并关闭链路（口径对齐社区 magpie / agy bridge 实现），失败原因保留 `AGY_PROTOCOL_VIOLATION` 而不是笼统的「链接关闭」。
- **工具 schema 的两处上游拒绝形态**：① DSH 的工具参数会带同一 schema 内部的本地引用，原实现把 `$ref` 当未知键丢掉，参数结构退化成空对象；现在按 JSON Pointer（`#/properties/…`）、`$defs` / `definitions` 名字展开，引用节点的 `description` 覆盖被引用节点，解析不到时退化为无字段 object，循环引用由深度上限截断。② 对象节点带**兄弟 union**（`{type:object, properties:{…}, oneOf:[{required:[…]}]}`，只表达字段互斥）时，原实现按类型联合会折叠掉整个对象、丢掉 `properties`，上游随即要求 `input_schema.type: object` 而 400；现在保留对象结构并丢弃该 union。两处口径都来自 magpie 直连实现对同一形态的处理（其 issue #4046/#4561）。
- **上游指纹诊断（只读）**：magpie 生态的实测结论是 Antigravity 会把「请求文本里出现已知客户端指纹」（`x-anthropic-billing-header` 计费行、Claude Code / Agent SDK 身份句、`system-directive`、`RFC 2119` 等）的请求统一伪装成 `429 Resource has been exhausted`，换账号与等额度都无效；而 magpie 本体对 Code Assist 反而**保留**计费行（去掉它是为了别的厂商的前缀缓存命中率），两派做法互斥。本包不选边：代理模式只扫描本轮 system 并在命中时记一条诊断（仅规则 id 与次数），**不改写**任何请求内容；命中指纹时若上游回 429，错误文案会直接说明「可能是被拒绝的提示词指纹而不是额度耗尽」（magpie 对同一现象的态度也是如实告知，而不是让用户追着额度跑）。
- **身份指纹打散（可选，默认关闭）**：新增即时开关 `cloakSensitiveWords`。照 magpie 的实测口径（其 `googleTurnsAway` 词表与 `antigravityCloak` 算法，输出逐字符对齐）：命中区间内的 ASCII 词段在首两个字符后各插一个零宽空格，只作用于 system 指令、不改用户消息，去掉零宽即还原原文。属于绕过上游识别，默认关闭。
- **账号被停用不再当作「未授权」**：403 且上游写明 `violation of Terms of Service` / `disabled in this account` 时不再换发登录态重试，直接报 `AGY_ACCOUNT_SUSPENDED` 并说明需要申诉。
- **三路静态审查后的修复**：① 指纹打散改用只降 ASCII 的小写（`toLowerCase` 对 `İ` 这类字符会变长，用降级串的下标切原串会错位，最坏情况是「日志说已打散、文本原样上行」）；② 打散与诊断覆盖整条 system 指令（`options.system` 与 `role: system/developer` 的消息——Codex 的身份句正是以后者进来的），且诊断读的是实际发出的文本、不再与打散状态自相矛盾；③ 429 只有在读到的上游原话确实是 `Resource has been exhausted` 时才做指纹归因，其余如实报限流并带上脱敏后的上游原话；④ 账号停用识别覆盖流内 error 事件与刷新后的第二次 403（payload 保留有界的上游 message）；⑤ 同版本二进制缓存自愈只在 `EEXIST`/`ENOTEMPTY` 时清目录重试，其余错误带原因抛出；⑥ 代理账户副本的原子写与凭据/缓存/会话映射统一用 UUID 临时名，共享换发的 `finally` 先挂 `catch`（不留无 handler 的 rejection），设置卡片的代理专属开关在 ACP 模式隐藏。
- **DSH 兼容性核对**：对本机实机 **dsh 0.2.2-rc.1 / cordis 4.1.0** 逐个核对运行时导出——`LlmAdapter` 方法集、`registerAdapter().replace([])`、`LlmError`、品牌类型构造函数、`settings.describe/mutate`（含非 volatile 拒绝文案）、`attachments` 服务名与 `readImage` / `requestImageDimensions`、Typert 远程注册形状、客户端 `__ModuleLoader__.load` / `$mount` / `settings.section` 槽位——全部存在且签名一致；`cordis` peer 由 `~4.0.4 || 4.0.5-alpha.x` 放宽为 `>=4.0.4 <5` 以覆盖实机的 4.1.0，并删掉客户端 `inject` 里实机不存在的 `@deepseek-ai/dsh-client-ui-slots`。README 兼容性矩阵新增「实机运行时核对」一行。
- **验证**：类型检查、47 个文件 / 843 项测试、构建通过。未在运行中的 Desktop 上实机验收，也未用真实 Google 账户复检。

## 0.1.37 · 2026-11-04

- **AI Credits 未开启时整块隐藏**：药丸展开详情与设置页额度面板中，「用 agy CLI 查询额度」未开启（新错误码 `cli-disabled`）时不再渲染 AI Credits 区块，也不显示占位说明文字；开关已开但 CLI 缺失、CLI 不支持或上游无数据仍显示错误信息，便于排查。删除代理模式详情与设置页共用区块底部「套餐额度属于代理账户……」的整段说明。
- **保存栏样式与面板统一**：设置页 sticky 保存操作不再以整块 `--dsh-surface` 底色呈现，改为与其它面板一致的圆角细边框浅底面板，sticky 层仅保留遮滚动内容的表面底色。
- **验证**：类型检查、44 个文件 / 804+ 项测试、构建与离线预览截图生成通过；README 与参考文档版本行同步 0.1.37。保存栏视觉经脏状态离线渲染核验结构，未在运行中的 Desktop 上实机验收。

## 0.1.36 · 2026-11-04

- **额度查询默认不再调用 agy**：新增即时开关 `cliQuotaEnabled`（默认关闭）。关闭时 ACP 套餐额度走内置 Cloud Code Assist 直连、代理模式走代理账户，两种模式都不 spawn `agy`，AI Credits 不查询。打开并保存后，ACP 模式才运行 `agy -p /usage` 与 `agy -p /credits`；代理模式套餐额度仍用代理账户，只有 AI Credits 调用 `agy -p /credits`。开关翻转后旧额度快照立即失效。
- **设置页精简重排**：分为「连接 / 模型 / 额度 / 高级」，默认只显示当前模式所需的账户与连接操作；删除重复标题，无修改时不显示保存横幅，编辑后仅出现细常驻操作行。模型改为紧凑列表，支持搜索、启停筛选与筛选结果批量启用 / 隐藏；完整 ID、输入能力、显示名和官方映射在单条详情中编辑。高级设置按网络、启动、连接池、超时、会话进程独立展开；所有非活动页仍保留挂载与草稿。
- **模型与账户隔离修复**：ACP 复用会话会识别官方映射 / 默认档位变化并重建；代理目录按账户代际清空，失效后直接重登发布新代际；已有代理账户刷新失败不再静默导入 CLI 的另一账户。
- **额度归因修复**：请求携带期望模式和公开模型，模式不一致时明确拒绝，跨家族映射按实际官方模型选择额度组，迟到模型响应不覆盖新型号。
- **验证**：类型检查、44 个文件 / 804 项测试、构建与离线预览生成通过。未在运行中的 Desktop 上实机验收，也未用真实 Google 账户验证额度来源。

## 0.1.35 · 2026-11-03

本节与下方 0.1.32–0.1.34 三节的源码改动合并为一次 npm 发布：npm 上从 0.1.31 直接到 0.1.35，0.1.32 / 0.1.33 / 0.1.34 不作为独立版本存在。三节保留为源码演进记录。

- **代理模式彻底停用 ACP**：保存 `proxyMode` 即注销 ACP，不再等待代理路由就绪，也不在代理组件缺席、卸载或注册失败时回退。Host 控制层拒绝 ACP 登录与预热，设置页隐藏 ACP 专属控制项；关闭自动预热时也不再预读官方二进制。
- **完整设置与详情布局**：设置页补齐 ACP 二进制、自动下载、版本、额外参数、并发、排队和各类超时控制，额外参数按行编辑；移除代理排除列表控制项。对话药丸保留原尺寸并只显示额度入口，移除并排预热按钮与 ACP 状态轮询；展开详情按组分隔、额度窗口并排，使用细进度条与紧凑 Credits / 刷新区域。
- **验证**：类型检查、44 个文件 / 792 项测试、构建与离线预览生成通过；未安装到运行中的 Desktop，未重新验收真实账户与 GUI。

## 0.1.34 · 2026-11-03

- **无 CLI 的 OAuth 闭环**：CLI 登录文件不存在时直接返回 Google 授权入口。使用实际 OAuth 状态机、真实本地 HTTP 回调、模拟 Google 换码和项目响应，验证 PKCE、真实临时存储、模型目录及服务重建。代理登录、目录、套餐额度与聊天不要求安装 agy CLI；AI Credits 仍来自可选 CLI 账户。
- **登录与取消修复**：显示检查登录态、等待浏览器和完成登录阶段；后台取凭据不覆盖在途授权。取消覆盖授权前换发/项目检测和回调后换码/提交，监听关闭不阻塞重试；拒绝、缺码、过期、端口占用、项目和保存失败分别反馈原因。
- **常驻保存栏**：保存、未保存计数、撤销、刷新、冲突与结果集中到顶部，滚动时保持可见。网络草稿需先保存再连接，取消和退出仍可用；窄屏标题可换行，提示文字适配深浅主题。
- **设置页拉取额度**：新增「套餐额度 → 拉取额度」，打开页面不自动查询。与药丸共享读取器，按实际模式和账户隔离结果，旧请求不广播到新账户；代理药丸在设置页关闭时也跟随账户变化。
- **紧凑药丸**：外观交互参考 dsh-subusage 0.23.0（MIT），取数由本插件负责。正常显示迷你余量条，异常增加简短状态，详情增加关闭按钮；修复共享广播导致刷新按钮持续忙碌。
- **验证**：类型检查、44 个文件 / 793 项测试、构建及 36 组离线 Chrome 布局检查通过。真实 Google 授权、上游生成与安装后 Desktop GUI 尚未验收。

## 0.1.33 · 2026-11-02

- **修复代理模式漏走环境代理**：原生 TLS 之前只读取插件 `proxyUrl`，留空就直连，未继承宿主代理环境。现在 OAuth、项目检测、模型目录、额度与生成统一使用 HTTPS 出网解析：显式配置优先，留空继承 HTTPS / ALL / HTTP 代理；小写变量优先。ACP 既有出网接线保持原状。
- **排除列表生效**：原生 TLS 现在检查 `proxyBypass` / `NO_PROXY`，仅命中目标时绕过出网代理。代理配置或连接失败继续报错。
- **验证**：类型检查、43 个文件 / 772 项测试、构建通过；新增环境代理优先级、OAuth 接线、真实本地 CONNECT 首包及排除列表覆盖。本机无凭据对比：直连约 3.5 秒超时，经本地代理约 170 毫秒收到上游预期的 401；该探针不验证账户授权或模型生成。

## 0.1.32 · 2026-11-02

新增**代理模式**（默认关闭）：bundle 增加第二组件 `antigravity-proxy-router`，开启 `proxyMode` 后模型生成不再经过官方 ACP 进程，而是由插件自持登录态、以 agy CLI 线身份直连 Cloud Code Assist；官方 ACP 路由同时注销，两种模式互斥。

- **模式开关**：`proxyMode`（volatile，默认 `false`）位于设置卡片「运行模式」。保存后仅在代理行取得路由时撤下 ACP；组件缺席、卸载或注册失败时保留 ACP，并解释原因。目录、额度与运行状态统一按实际模式取数，未保存的草稿不冒充已生效模式；代理模式隐藏 ACP 连接与进程操作。
- **OAuth**：代理账户独立于 ACP 登录。连接时先只读导入官方 CLI 登录态（`~/.gemini/antigravity-cli/antigravity-oauth-token`，官方文件保持只读）；无可用登录态时启动 PKCE + loopback 回调（`localhost:51121/oauth-callback`，只绑 127.0.0.1，5 分钟 TTL，state 不匹配不消耗在途 flow）。副本落盘 `proxy-account.json`（原子写、尽力 0600），access 过期用 refresh 换发后只写副本。设置页新增「代理账户」面板（连接 / 取消 / 退出、一次性授权 URL）。
- **线伪装**：复用 `@cortexkit/antigravity-auth-core@3.0.14`（与 dsh-tool-antigravity 0.5.2 同版本）的 agy 头序列、chunked 分帧、OAuth 常量、Gemini/Claude 请求变换与模型注册表；本包新增有界 HTTP/1.1 传输（字面请求字节、chunked/gzip 解码、头/体/帧上限、HTTP CONNECT 代理）。端点白名单仅 Cloud Code Assist 五方法与 Google token 端点；SOCKS 代理在代理模式明确报错。与参考实现的差异：不携带 DSH 归属第二头、单账户不轮转 429。
- **额度监控复用**：额度药丸在代理模式改走代理账户的 `loadCodeAssist` + `retrieveUserQuotaSummary`（同一 agy 线传输，401/403 按 `failure.status` 换发一次重试）；AI Credits 仍走官方 CLI 只读命令。模式切换失效旧模式额度缓存。药丸在代理模式显示「代理」标记并隐藏 ACP 预热按钮。
- **模型目录**：代理路由目录 = core 审计快照 ∩ `fetchAvailableModels` 实况（30s TTL）；刷新失败仅复用同账户已观测目录，无记录则报告错误。模型隐藏、显示名、默认思考档位与映射实际生效，准备与派发使用同一份设置快照。
- **图片输入**：代理模式接受图片（宿主附件服务在场时）：`readImageRequest` 有界投影（单图 4MP / 1MB）转 `inlineData`，整请求 12MB 内联预算，超预算按最旧优先报 `IMAGE_OFFLOAD_REQUIRED` 协商 offload；已 offload 的图片投影为占位文本。附件服务缺席时报 `UNSUPPORTED_MODALITY`，文本能力不受影响。输出含图片的型号（图像生成类）仍不在代理路由内。
- **边界**：代理模式不 spawn 官方进程、无 ACP 会话复用概念；`autoWarmup` 在代理模式下不预热 ACP；429 不做多账户轮转。
- **工具与历史回放修正**：无 ID 的并行工具调用分开组装，避免两份 JSON 参数被拼接后整轮失败；文本与思考块在后续分片收到的签名进入 replay 元数据。
- **设置页目录修正**：代理模式的模型读取与手动刷新走代理行的目录服务，强制刷新绕过目录缓存；切换来源时清空旧目录，迟到结果按当前模式重读。目录服务随代理行依赖卸载清理。
- **HTTPS 代理修正**：先与 HTTPS 代理完成 TLS 握手，再发送 CONNECT；省略代理端口时使用 443。HTTP 代理继续使用原有 CONNECT 流程。
- **登录取消与退出修正**：OAuth 回调后仍可取消 token 交换；退出使在途刷新失效，保存与清除按顺序完成，旧请求不能恢复登录。退出后本次插件生命周期内暂停自动导入，显式连接可重新登录。
- **额度切换修正**：模式切换时清除宿主旧额度与药丸旧快照，立即重取；在途旧请求按当前模式补读。代理模型的 `antigravity-` 前缀正常匹配额度组。
- **修复代理账户服务不可用**：Host 将额度与账户描述符合并为一次 Typert contribution，Client 合并为一次 `$mount`。当前桌面分发包的注册器拒绝同包重复身份；此前第二次注册或挂载会失败。
- **连接闭环修复**：导入后验证/刷新凭据，并沿用参考插件的只读 Cloud Code Assist 项目检测；未返回项目时明确报错，失效登录态允许重新 OAuth。登录完成与退出自动更新模型，状态轮询反映授权失败或过期，授权链接只从显式登录返回。
- **取消与账户隔离修复**：取消/退出抢占在途登录；存储加载单飞并隔离迟到结果，已开始保存的取消提交不残留。删除失败不再报告成功。目录和套餐额度绑定账户代际，同模式重新登录不会展示前账户数据。
- **生成与传输修复**：兼容 Google SSE 错误字段，401/403 首块前换发一次，工具调用配合 `STOP` 正确进入续轮；保留长思考签名与 developer 指令。未完成就断开的响应报错，HTTP chunk 增量解码并校验截断；图片能力与实际附件服务、发送尺寸一致。
- **验证边界**：本地类型检查、**43 个文件 / 766 项隔离测试**与构建通过。覆盖代理账户、设置交互、模型路由、工具续轮、图片、HTTP/SSE、跨账户缓存与模式回退；另使用当前桌面分发包的真实 Core 0.2.1-rc.5 / Cordis 4.0.5 / Typert 依赖验证构建产物加载、单次贡献注册、代理路由及卸载清理。真实 Google 授权、上游生成与 Desktop GUI 未重新验收。

## 0.1.31 · 2026-10-30

一轮可靠性加固，均为既有行为的缺陷修正，不改变对外配置字段与协议契约。

- **额度取数不再可能永久卡住**：HTTP 回退的换发与 Cloud Code Assist 请求此前没有超时。并发刷新会合并到同一个在途 promise 上，一次挂起的请求就让额度药丸永远停在「读取中」，手动刷新也救不回来。现在各有 20 秒上限，超时折叠成可读的失败快照并释放在途状态。
- **401/403 重试改按状态码判断**：此前靠匹配错误文案里的 `HTTP 401` 字符串，文案一改就静默丢掉「换发后再试一次」。`QuotaError` 现在携带 `status`，判断只看状态码；非 401/403 的失败不再触发无谓换发。
- **非法代理不再让插件装载失败**：此前 apply 一开始就同步解析 `proxyUrl`，保存了非法地址后重启宿主，插件加载即失败——而修正它的设置卡片正是本插件贡献的，用户只能手改配置文件。现在装载期只告警并继续加载，真正用到代理时各自失败（启动 ACP 报 `AGY_INVALID_PROXY`）。
- **运行期代理地址变坏按 Promise 拒绝**：插件自身的 `fetch` 与 CLI 取数入口此前会在同步阶段抛错，调用方的 `.catch()` 收不到。现按各自契约返回 rejected promise，由既有的「折叠成可读错误」路径处理。
- **恢复会话失败时归还磁盘 claim**：认领会话映射后若启动失败，所有权会残留到卸载。新增 `SessionMapStore.unclaim`，恢复与建轮两条失败路径都归还，别的 worker 可立即接管仍有效的条目。
- **单条畸形 JSON-RPC 帧不再判死整条链路**：无法路由的消息此前抛 `PROTOCOL_VIOLATION`，被消息泵当成流读取失败，链路关闭、对外报 `LINK_CLOSED`，所有在途请求一起失败。现在只丢弃该帧并留痕，链路与在途请求不受影响。带 id 却缺 `result`/`error` 的畸形响应单独处理：命中在途请求时立即按 `AGY_PROTOCOL_VIOLATION` 拒绝它，而不是丢弃后让那个请求白等到超时。
- **中止错误码统一**：连接池的 `AGY_TURN_ABORTED` 改为与适配器、协议层一致的 `AGY_ABORTED`。两者同属 `AGY_` 前缀，原本就不会命中宿主的重试词表，此处只消除排障时的语义分叉。
- **zip 解压加压缩炸弹上限**：条目数、单条目与解压总量三道守卫，并在写盘前判定。中央目录谎报解压大小的包由 yauzl 的大小校验拦下（构造用例已覆盖）；另按实际流出字节数加了兜底，用于该校验被关闭或换实现时的纵深防御。官方包远低于上限。
- **细节修正**：OAuth client 元数据多份并存时按出现顺序配对（此前固定取第一个 secret，可能与所选 client id 不配套），同一 secret 重复出现时也不会配错；MCP 桥 Bearer 头改常数时间比较；`parseTokenState` 去掉重复查询；额度超时文案在不足 1 秒时报毫秒，不再显示「超过 0 秒」。
- **验证边界**：本地类型检查、38 个文件 / 658 项隔离测试与构建通过。真实 Desktop GUI、官方账号与非 Windows 实机未重新验收；未用真实官方 zip 或真实对端造过异常输入，畸形帧与解压上限均由构造用例覆盖。

## 0.1.30 · 2026-10-27

- **移除「默认模型」**：设置页不再维护一个「新对话优先使用」的模型 ID。DSH 自带模型选择器负责选模，插件侧再存一份只会与它冲突；`preferredModel` 字段及旧 `server-default` 映射一并删除。
- **模型列表设置**：设置页按模型逐项设置——是否出现在 DSH 模型选择器、默认思考档位（低 / 中 / 高 / 跟随官方）、显示名覆盖、映射到官方模型 ID。改动合并成一份 `modelOverrides` 保存，清空的项自动移除，不留空壳配置。
- **生效路径**：停用只影响选择器，不删除目录条目；映射目标原样写入 ACP 会话，优先于家族 + 档位路由；默认档位在未选择思考强度时生效，官方未声明该档位时退回官方默认。保存后立即通知宿主刷新目录。
- **验证边界**：本地类型检查、38 个文件 / 639 项隔离测试与构建通过；覆盖逐模型设置的草稿合并、只提交改动项、目录变化与只读状态，以及映射与档位路由。真实 Desktop GUI 与官方账号未重新验收。

## 0.1.29 · 2026-10-26

- **恢复设置编辑与保存**：将设置卡片的 10 个字段声明为宿主可编辑的即时配置，修复默认模型、代理、会话开关和计时字段被统一禁用的问题；配置文档缺失时显示原因和恢复提示，而非静默禁用。
- **配置实际生效**：默认模型更新通知宿主选择器；CLI 路径及插件请求代理随下一次操作读取，会话偏好在下一轮聊天、预热或目录发现时捕获，不替换正在输出或等待工具的回合配置。旧代理连接保留到卸载时统一清理，避免打断在途响应。
- **生效边界**：自动预热开关在下次启用插件时生效；已有 ACP 进程保留原启动环境，切换其代理仍需重新加载插件。普通启动与并发配置继续遵循宿主重载流程。
- **验证边界**：本地类型检查、37 个文件 / 625 项隔离测试与构建通过；覆盖真实 React renderer 的控件编辑、保存回读、只读和配置恢复，以及即时引用、偏好更新与代理生命周期。真实 Desktop GUI、官方账号及非 Windows 实机未重新验收；npm 发布不代表本机安装已更新。

## 0.1.28 · 2026-10-25

- **功能可靠性**：手动预热 / 目录刷新可从一次暂时回收故障中恢复，持续失败仍拒绝复用旧进程；后续会话省略模型配置时保留已知目录，worker 间模型名称、输入模态与实测上下文元数据一致，默认思考档位不指向不存在的选项。
- **额度读取**：校验 `/usage` 成功信封；统一双路缓存时间戳并修正强制刷新与部分刷新交错时的合并，避免多余 CLI 查询。客户端刷新失败保留成功快照并标缓存，Argon 无独立额度组时回落到 Gemini 共享组。
- **设置页体验**：连接、默认模型、常用偏好分区，高级选项与连接诊断按需展开；移除重复的额度 / Credits 模块及其设置页后台读取，保留药丸详情与全部配置能力、草稿冲突保护。
- **验证边界**：本地类型检查、36 个文件 / 617 项隔离测试与构建通过；源码构建不代表已发布或本机安装已更新，真实 Desktop GUI 与官方账号仍需单独验收。

## 0.1.27 · 2026-10-23

- **恢复模型选择**：`session/set_config_option` 成功后不再要求服务端回显 ID 与请求逐字一致；允许模型 ID 归一化，响应缺少模型配置时保留已知目录。RPC 本身失败仍正常报错。
- **模型拉取可用性**：手动拉取优先于后台目录通知，立即显示进度并保留失败原因；ACP 发现沿用排队、握手与会话请求各阶段超时，不再被客户端 60 秒或普通请求预算提前截断。
- **避免无谓冷启动**：预热、目录发现与能力准备复用已有空闲 worker；聊天会话粘性不再导致这些操作额外扩容。
- **权限提示与执行分离**：已识别私有桥请求不因展示分类、提示参数缺失或包装差异被额外拒绝；实际调用仍通过 MCP 桥交给 DSH 校验、审批和执行。原生能力请求仍逐次拒绝并记录，但不因累计次数终止整轮对话。
- **余额解析**：保留成功状态、命令和有效金额校验，移除无关的 `num_turns=0` 要求。
- **验证边界**：本地类型检查、36 个文件 / 603 项隔离测试与构建通过；发布不代表本机已升级，真实官方服务与 Desktop GUI 仍需单独验收。

## 0.1.26 · 2026-10-23

- **消息一致性**：同一 DSH 对话可增量复用 ACP 会话；在交付 `finish` 前提交输入与输出指纹，调用方立即结束读取也不会重发旧问题。编辑回答、外部模型输出或历史/路由变化时完整重建；去重后没有可发送增量也回退完整重建，不发空 prompt。
- **上下文去重**：仅省略已见且未变化的上下文，不再按 form 整类丢弃；新规则、变化快照、目录更新与状态回滚继续发送。
- **取消排空**：可选保留进程，但必须先取得正常停止应答；新轮不能撤销宽限。本地超时/运输错误仍回收。`cancelGraceMs=0` 的语义调整为不等待、立即回收，而非保留未确认连接。
- **统一空闲回收**：聊天、预热和目录发现均纳入计时；活动请求、工具 park 与取消排空不算空闲。一次性标题/压缩/发现会话结束后关闭；内存复用记录最多 64 条。
- **恢复映射 v2**：共享存储管理 worker 所有权与串行写入，只落盘 ID、计数和指纹；旧格式安全失效。正常空闲回收保留有效映射，恢复后校正并核对模型；选模响应不完整时安全失败但保留上一份有效目录。load 拒绝、超时或取消先清理旧连接，避免迟到回放混入新轮。
- **跨 Host 隔离**：恢复缓存使用排他租约，占用时仅降级磁盘恢复，不影响聊天。崩溃残留锁不自动抢占，确认相关 Host 退出后再处理。
- **设置与文档**：设置卡增加复用、恢复、取消保留与两个计时字段；数值校验和只提交修改项的行为一致。修正采样参数、token 轮换及缓存 TTL 的旧描述；5 分钟是插件资源策略，不是上游 TTL 保证。
- **验证边界**：补齐 finish 即 return、输出改写/外部模型、上下文变化、取消/空闲竞态、恢复失败/工具桥/选模、文件格式与共享所有权回归；本地 `npm run check` 通过（36 个文件 / 591 项）。发布不代表本机升级，真实上游与 Desktop GUI 仍需单独验收。

## 0.1.25 · 2026-10-22

- **修复登录 / 预热超时**：新增 `handshakeTimeoutMs`（默认 120 秒），取代写死的 15 秒握手上限。官方进程需解包 218MB 单文件并导入 Python 依赖，冷启动约 52 秒、热启动约 10 秒。
- **默认预热**：`autoWarmup` 默认改为 `true`，插件启用即后台启动并保留官方进程；关闭时改为预读官方 exe 以缓解冷启动。
- **启动进度提示**：连接中状态行显示阶段、已用时间，以及冷启动可能约需 1 分钟的提示。

## 0.1.24 · 2026-10-22

### 日常使用

- **有界并发池**：默认最多 2 个按需启动的独立 worker，可设 1–4；同会话工具结果回原 worker。等待队列最多 64 项，默认 120 秒，支持取消；主对话优先于排队中的后台标题。
- **先登录再取模型**：「连接 / 登录 ACP」建立不发送 prompt 的发现会话，验证连接并读取目录。无 CLI 时也可从已有 ACP 登录态刷新；目录、上下文容量与图片能力跨 worker 同步。
- **原生图片输入**：通过宿主附件服务发送当前 / 历史消息与工具结果中的图片，协商上游能力，校验引用、媒体类型与字节数。支持 PNG、JPEG、WebP、GIF；已卸载图片明确说明没有像素。
- **可观测连接**：区分预热、登录、建会话、生成、等待工具与停止；设置页显示队列与分阶段耗时，药丸可直接预热。
- **更可靠的设置草稿**：远端更新保留 dirty 字段，仅提交修改项，显示冲突，遵守只读状态并防重复保存。

### 工具与可靠性

- 续轮检查模型、思考强度、system、工具 schema、完整历史与上轮输出；不兼容时取消旧 prompt 并按新历史重建。
- MCP 参数按 schema 修正常见无歧义别名；缺必填字段返回 `AGY_BRIDGE_INVALID_ARGUMENTS` 与签名，不进入 DSH。类型与取值仍由 DSH 最终校验。
- stdin 写入与响应等待共享 deadline / abort；阻塞写入、缺管道、构造失败与握手失败进入统一回收路径。
- 验证 ACP v1 版本与所需 MCP / image 能力；未声明能力不当作支持。
- 取消与失败撤销桥授权；通过宿主受管进程终止并等待退出，不能确认退出时不允许新进程覆盖跟踪状态。

### 运行与网络加固

- 下载流写临时文件，限制来源与重定向，校验 ZIP 路径与布局；保留手动二进制优先级。
- 补齐 macOS / ARM64 / POSIX `.par` 与 Linux 参数的官方发行布局映射；默认 server 仍为 **1.4.0**，不自动追最新。
- onefile 运行代码迁至用户级独立 `runtime/instance-*`，记录所有权，只清理确认已退出的本插件目录；未知历史目录不按 mtime 删除。
- 直接声明 `undici` 依赖，统一下载、OAuth 与 HTTP 额度代理；显式代理失败不静默直连，关闭插件持有的连接池。
- 补齐结构化 token、无 scheme 代理材料和错误日志的脱敏；CLI 路径支持显式配置、PATH 与重新探测。

### 文档

- 主页采用快速开始、功能亮点、能力边界与验证矩阵分层，详细契约移至 `docs/`。
- 补齐完整配置、环境变量、安装 / 更新区别、登录材料读写范围、排障与维护发布流程。
- 明确 npm 发布不代表本机安装；不提供不存在的 GitHub Release 下载入口，不把示意或隔离测试当成真实 GUI 证据。

### 验证与剩余限制

本次本地 `npm run check` 通过：**33 个测试文件、515 项测试、TypeScript 类型检查与构建**。覆盖假 ACP / MCP、真实 React 18 renderer 交互、池与续轮、图片映射、阻塞写入、安全回收和本地 SOCKS 代理测试。React renderer 不是浏览器像素验收；假上游不证明真实 Google 服务兼容。

已知维护缺口（记录 0.1.25 当时的状态）：非法代理在插件装载期抛 `ProxyConfigError`，需要通过宿主通用配置面修复——**该条已在 0.1.31 解除**，现在装载期只告警；宿主崩溃、没有明确子进程退出记录的运行目录不会自动回收；已有解压目录损坏且缺少有效可执行文件时不保证自动自愈。其余限制见[排障](reference.md#排障)。

尚未完成 **0.1.24 安装后的 Desktop GUI、真实上游生成、真实图片识别、非 Windows 实机验证**。未在本次执行真实登录 / 额度 / Credits 调用，未将历史记录升级为当前版验收。生产依赖漏洞审计不由上述检查覆盖。

普通新用户回合仍创建 ACP session 并重放完整历史；不提供跨进程会话恢复，不承诺 API 式角色层级、采样控制或延迟。`maxTokens` 仍忽略，`temperature` / `stop` 仍拒绝。ACP 原生工具保护仍是协议与生命周期约束，**不是 OS 沙箱**。

### 升级注意

- 更新后按部署方式重载 Host 与 Client；Desktop 按目标版本要求退出 / 重开。只刷新页面不足以升级后台。
- 默认双 worker 比单进程可能占用更多内存；资源受限时设置 `maxConcurrentSessions: 1`。池容量不提升上游账号额度。
- 无目录时先连接 / 登录，不再依赖“首次对话登录”占位项；旧 `server-default` 路由保留兼容。
- CLI 额度与 ACP 连接认证分别检查；ACP 登录不替 CLI 登录。已有缓存不代表上游持续可用。
- 不为迁移批量删除旧 `_MEI*` 或修改 ACL；先确认所属进程已停，再人工处理未知历史目录。

## 0.1.23 · 2026-10-22

- 版本由 [`1d81265`](https://github.com/KouzakiUmi/dsh-antigravity-acp/commit/1d81265) 发布准备提交确定。
- 前置 [`d4c6e91`](https://github.com/KouzakiUmi/dsh-antigravity-acp/commit/d4c6e91) 补充 npm provenance 所需仓库声明，前置 [`8b81df5`](https://github.com/KouzakiUmi/dsh-antigravity-acp/commit/8b81df5) 修复跨平台发布 CI。
- 保留既有 GitHub Actions 手动发布到 npm 的流程；后续功能加固归入 0.1.24，不追溯写入旧 npm 版本。
