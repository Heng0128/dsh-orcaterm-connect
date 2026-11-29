# dsh-orcaterm-connect

把 OrcaTerm 内置的 LightAI 助手接入 DeepSeek Harness（DSH），注册为 `orcaterm` LLM provider。插件复用本机 OrcaTerm 登录态，支持 SSE 流式输出、本地工具调用闭环和图片输入。

## 支持矩阵

以下组合已按真实发布包核对：

| DSH 宿主 | dsh-llm | Cordis | Node.js | 说明 |
| --- | --- | --- | --- | --- |
| `@deepseek-ai/dsh@0.2.2-rc.5` | `0.2.2-rc.5` | `4.1.x` | `>=24.9.0` | 当前验证基线 |

`package.json` 将 Node 引擎声明为 `>=24.9.0`，dsh-llm peer 收紧到 `0.2.2-rc.5`，Cordis peer 与该版本 dsh-llm 的实际声明一致，为 `~4.1.0`。其他 DSH / dsh-llm 版本不作兼容承诺。

CDP 活 token 读取与「启动 OrcaTerm」一键启动当前主要支持 Windows WebView2。其他平台可使用手动网页 session 或控制台凭证；桌面 `data.bin` 路径与是否可复用已打开的 CDP 端口取决于本机 OrcaTerm 安装。

## 数据流

1. DSH 消息转换为 OrcaTerm ACP 提示信封，本轮普通图片放入 `input.files`；`offloaded` 图片投影为逐图占位文本，不读取或上传。宿主在 dispatch 前通过 `projectFilesToText` 把 `file` 块投影为含文件名、大小、摘要和只读路径（或不可读提示）的文本；适配器不臆造上游文件上传协议。
2. 工具定义写入 `input.emphasisPrompt`，不依赖上游的 OpenAI 格式工具定义。
3. 消费上游 SSE，将 `content`、`reasoningContent` 和工具事件转换为 DSH chunks。
4. 工具由 DSH 在本机执行；结果通过 `input.type = "review"`、`reviewAction = "reportToolResult"` 回传。
5. 若上游返回成功的 JSON 结果体而不是 SSE，走对应的非流式解析分支。

认证、重试、模型降级、会话映射和面板配置分别集中在 `service.js`、`index.js`、`session-map.js` 与 `panel-api.js`。

## 认证顺序与磁盘边界

`authMode: auto` 实际按以下顺序尝试，单个来源失败后顺延：

1. 显式配置或环境变量中的网页 session；
2. CDP 读取的运行中桌面端活 token；
3. 桌面端 `data.bin` 中的 OAuth access token；
4. 桌面端 WebView2 数据目录中的 session / console Cookie；
5. DSH 数据目录中的磁盘 session。

`authMode: desktop` 只用桌面来源，顺序为 CDP 活 token → `data.bin` OAuth。`data.bin` 的 refresh token 多为桌面端加密保存的密文，插件不能解密，因此不能承诺仅靠它自动跟上两小时轮换；CDP 活 token 才是桌面认证主路径。

桌面凭证探测与读取默认只读。若 OAuth 刷新确实返回轮换后的 refresh token，插件会尝试回写源 `data.bin` 的 token 相关字段并保留其余内容，以避免桌面端继续使用旧刷新凭据。

`console`（uin + skey）是权限较宽的腾讯云控制台会话，只在确有需要时使用，优先选择桌面活 token 或网页 session。代理 `auto` 跟随系统代理；仅自动探测到的系统代理在传输失败时允许降级直连。显式代理 URL（包括 `auto` 下通过 `ORCATERM_PROXY` 指定的地址）默认 fail-closed，`none` / `direct` 也始终直连。

## 配置校验

初始 patch、磁盘配置和面板保存共用 `service.js` 的归一化规则：

- `contextWindow` 为正整数，不把小数向下取整；`maxRetries` 为非负整数。
- `connectTimeoutMs` / `titleTimeoutMs` 为正整数（不超过定时器上限）；`streamTotalTimeoutMs` / `streamHardTimeoutMs` / `streamIdleTimeoutMs` 为非负整数（不超过定时器上限），`0` 表示不限制；`contextTrimChars` 为非负整数，`0` 表示关闭裁剪。
- `cdpPort` 为 `1..65535` 的整数；`reasoningEffort` 为 `low|medium|high`；`authMode` 为 `auto|desktop|session|console`。
- 布尔配置必须使用 JSON 布尔值；模型、代理、可执行文件路径与 Cookie / uin / skey 必须使用字符串，`disabledModels` 必须是非空模型 id 字符串数组。

初始 patch 或磁盘中的非法字段逐项忽略并保留默认值；面板 POST 或 `saveRuntime` 收到非法 patch 时明确拒绝，面板返回 HTTP 400，不会静默写盘。

`connectTimeoutMs` 只约束响应头；SSE 空闲等待由独立的 `streamIdleTimeoutMs`（默认 120000ms，`0` = 不限制）约束，多久没有任何字节到达才判空闲超时。`streamTotalTimeoutMs` 是单条 SSE 流的软预算（默认 240000ms）：到点时若距最后一次活动仍在活跃窗口内（以空闲预算的一半为界），自动续期一次、每次累加软预算的 50%（默认 +120000ms），续期累计上限由 `streamHardTimeoutMs`（默认 1800000ms，`0` = 不限制）约束，只有硬顶耗尽才按总超时收口；三个字段任一为 `0` 时对应维度不设限。首字节前超时或空闲超时且没有任何已产出内容时，按 `TIMEOUT` 回到既有重试链（含备用模型与 `maxRetries`）；若已产出正文或思考内容，则保留已产出内容并以可继续的截断终态收尾，不整轮失败，工具副作用不重放。标题请求额外限制为 `min(streamTotalTimeoutMs, titleTimeoutMs × 4)`。HTTP、JSON 和 SSE 的 429 都会消费合法的正 `Retry-After`；内部重试等待不短于该提示，后续请求在冷却期内提前返回 `RATE_LIMIT` 和剩余毫秒数。零、负数、过期日期、非法值及超过定时器上限的提示按未知处理。

## 输出契约

### 提示词承诺的格式

`tool-prompt.js` 只要求模型输出以下两种信封；它们也是插件期望的稳定契约。

正文：

```json
{"action":"completion","ph_1":"--","taskCompletion":"给用户的回答"}
```

工具调用：

```json
{"action":"review","ph_1":"--","tool":{"name":"<工具名>","args":{...}}}
```

`ph_1` 是上游信封字段，不是回答内容。`tool.name` 是注入提示里列出的工具名（逐字照抄），`tool.args` 是该工具的参数。类型（`ui`）、服务名（`dsh-tools`）与描述由插件回填成宿主要求的完整 `tool` 对象，模型不需要也不应该书写 `type` / `uiServer`。一次回复只声明一个工具；执行结果到达后再继续回答。

工具名不在清单内、缺失或信封结构不合法时，本轮不会执行任何工具，插件改为回灌一份结构化回执：列出本轮全部合法工具名与参数签名，并给出正确的 name + args 信封示例。

参数合法性交给宿主校验：插件不再前置判 Schema，避免与宿主规则漂移；缺必填或类型不符时由宿主返回的执行错误驱动模型自我修正。

### 额外接受的兼容格式

解析器还保留以下降级兼容分支，但它们**不是提示词要求模型主动使用的格式**：

- **正文 + 哨兵围栏**：正文之后可用三反引号加 `review` 语言标识单独标注一次信封。围栏前的自然语言按正文流式直出，围栏体交给既有信封解析，围栏内的 completion 与 review 行为同整段信封完全一致。语言标识不是 `review`、或围栏体首字符不是 `{` 的代码块按普通 Markdown 原样保留；围栏未闭合时不产出工具调用，围栏前正文也不会丢失。

  ````text
  正文先流式发出，随后再声明一次工具调用。

  ```review
  {"action":"review","ph_1":"--","tool":{"name":"read_file","args":{"path":"src/index.js"}}}
  ```
  ````

  围栏闭合后若还有正文，继续按普通文本输出。

- **ask 反问信封**：等待根对象完整后，把问题与编号选项组合成正文。

  ```json
  {"action":"ask","question":"继续吗？","options":["A","B"]}
  ```

  展示为 `继续吗？`，随后空行并输出 `1. A`、`2. B`。无效问题或空问题不产生正文。

- **DSML 工具调用**：部分模型会输出类 XML 调用块。解析器等待 `invoke` 闭合后才读取工具名和 `parameter`；参数值先尝试 JSON 解析，失败则按字符串处理。

  ```text
  <｜｜DSML｜｜ calls>
  <｜｜DSML｜｜ invoke name="read_file">
  <｜｜DSML｜｜ parameter name="path">"src/index.js"</｜｜DSML｜｜ parameter>
  </｜｜DSML｜｜ invoke>
  </｜｜DSML｜｜ calls>
  ```

  完整且通过白名单的调用才会转为 DSH 工具事件。解析失败、未闭合或白名单外的 DSML 块不会作为工具执行，也不会把原始 DSML 标记展示给用户。流式与非流式解析共用同一兼容逻辑。

保留这些分支是为了容纳已观察到的上游降级输出，而不是扩大模型应遵循的输出契约。修改格式前应同时检查 `tool-prompt.js`、`envelope.js` 和两套对应测试。

## 流式呈现边界

- `reasoning: true` 的事件映射为 `reasoning-delta`；是否展示由 `showReasoning` 控制，但隐藏推理仍计为有内容，避免误报空回答。
- 信封外的自然语言先作为旁白保留。开启 `showReasoning` 时，它进入 reasoning 通道；若最终没有其他正文，或旁白超过纯文本阈值，再转为正文，不因隐藏 reasoning 而丢弃信息。
- 旁白随后转为正文时，展示层只剥除已经完全出现过的相同前缀，避免重复展示；不会从 reasoning 通道删除原始旁白。
- 关闭 `showReasoning` 时，已放行的旁白立即进入正文；仍处于守卫期的极短文本由 800ms 静默兜底或关流收尾输出。可能的 `{` / `<` 协议标记尾部会继续保留。
- 纯文本兜底使用 `fallback: true` 标记，表示它已经确定是展示内容，不会再被当作工具信封解析或二次提取。
- 无法识别的 JSON、截断信封和白名单外 review 不再静默丢弃：`flush()` 会剥掉 DSML 与围栏后回退已收到内容；已经流式发出的部分答案不会重复回退。
- 自然语言之后出现的工具样式 JSON 示例按正文保留，不会触发工具执行；回复开头的完整工具信封仍可正常执行。答案闭合后的连续 completion 会继续解析，信封后的自然语言仍按旁白保留。
- 哨兵围栏（三反引号 + `review`）前的正文不受旁白阈值约束：确认围栏后立即按正文直出，不再等待关流或旁白累计。围栏未闭合时同样不产出工具调用。

## 非流式边界

请求即使声明 `stream: true`，上游也可能返回 JSON。插件只把 `{"code":0,"data":{...}}` 形态视为成功结果，并按 completion / review / ask 规则处理。

HTTP 200 不自动代表成功：错误 JSON、HTML 登录页或无法识别的结果不会混入正常正文。空 completion 按 `EMPTY_RESPONSE` 收尾，工具调用按 `tool-calls` 收尾。

## 安全边界

- 工具名必须通过本轮 `allowedTools` 白名单；上游服务端内置工具不会由插件代为执行。
- 工具结果通过原工具对象回传，不执行 DSML 中任意声称的服务或命令；同批重复 `callId` 只发送一次。只有明确的客户端/凭证拒收才允许后续重试；5xx、HTTP 200 空/错误信封、断流或无有效输出均视为不确定交付，不会自动重放非幂等 review。
- 凭证不写入仓库；本地配置文件位于 DSH 用户配置目录。
- 本插件依赖实测兼容的上游协议，不保证第三方模型或 OrcaTerm 服务端变更后格式不变。

## 与 DSH 的兼容性与已知缺口

已接入 `@deepseek-ai/dsh-llm@0.2.2-rc.5` 的以下契约：

- `LlmAdapter` 子类实现 `providerInfo`、`providerRetryPolicy`、`listModels`、`resolveModel`、`stream`；每次 chat 上行请求都通过 `attributionHeaders()` 附带归因头。
- `ctx.llm.registerAdapter(["orcaterm"], adapter)` 注册自有 route，并保持 `llm/models-updated` 通知语义（模型目录写盘后才发）；adapter、provider 目录和模型发现的 disposer 由插件 fiber 持有，单独卸载会完整注销。
- 可配置 provider 目录：`registerConfigurableProviders` 登记 `provider: "orcaterm"`、`settingsNs: "dsh-orcaterm-connect"`、`settingsPath: []`（整个配置段即该 provider profile）、`declared: false`（route 由插件自带并始终注册，不是「仅由配置声明」的网关/自建路由）、`defaultBaseURL: https://lightai.cloud.tencent.com`（chat 端点实际使用的域名）。登记失败只告警，不影响已注册适配器。
- 模型发现：`registerModelDiscovery("dsh-orcaterm-connect", …)`。命中 `provider: "orcaterm"` 或未命名 route 的草稿时直接用 `service.getEnabledModels()` 的自有目录回答，不发网络请求并遵守传入 signal；未知 route 返回空目录（本适配器没有端点列模型协议）。目录只披露内部确实已知的 `id` / `name` / `inputModalities`，不臆造 `contextWindow` / `maxTokens`。
- `prepareCall(provider, model, signal)`：先 `resolveModel` 并捕获 runtime 快照（含代理模式），再返回绑定该代配置的 `stream` 入口；`options.signal` 仍由 `stream` 原样透传。

仍缺或不提供的能力：

- **usage chunk**：上游不返回真实 token 用量，插件按文本量粗估（CJK 1 字 ≈ 1 token，其余非空白 4 字符 ≈ 1 token，空白与图片不计），在终态 `finish` 之前补发一条 `{ type: "usage" }`，供宿主状态栏显示 tok/s、token 总量与上下文占比。估值不可用于计费；缓存读/写字段刻意留空，免得宿主算出并展示一个假的 0%。`session-title` / `compaction` 这类旁路请求不产 usage。本地 `usage.json` 统计只服务插件面板。
- **replayState**：暂不提供，`finish` 不携带 replay envelope。上游没有可重放响应元数据，填充空壳只会误导组装层。
- **purpose 声明**：`LlmRequestPurposeMap` 是生产者包通过 module augmentation 扩展的空接口。本插件只是 `session-title` / `compaction` 的运行时消费者，不拥有这些请求的生产契约，因此不在类型声明中虚构 key；辅助请求仍按运行时字符串 `purpose` 分流。
- **宿主附件图片链路**：未覆写 `imageRequestPricing` / `imageRequestTarget`（沿用基类默认），宿主级 attachment link 解析与视觉 token 定价未接入；当前消费消息内 `image` 块并经本地 attachments 目录读取。`offloaded: true` 图片按 dsh-llm 契约投影为逐图占位文本（名称、attachmentId，以及可用时的只读路径），不读取或上传字节。普通 `file` 块由宿主先投影为文本，上游没有已确认的独立文件上传协议。
- **宿主工具数组结构未在宿主持约中固化**：本仓按扁平 `{ name, parameters }` 读取 `options.tools`。若宿主改传 OpenAI `{ type: "function", function: { name, parameters } }`，`adapter/prompt.js` 的 `t.name` 过滤会把清单整批丢弃；若改传 `{ name, inputSchema }`，清单仍在但签名渲染成空括号 `name()`。两种风险无法从本仓代码推定，只能运行时观测：`tool-shape.js` 在进程内**首次**见到非空 `tools` 时记录一次结构指纹（`shape` / `total` / `firstKeys` / `fnKeys` / 字段存在性 / `badNameCount` / `dropped`，只记键名不记内容），可从 `/status` 的 `toolShape` 字段或面板「最近一次调用 → 宿主工具结构」行读取；`diag.toolDropped` 同时给出被现有过滤静默丢弃的数量。采样为只读，不改变过滤与渲染行为。
- **macOS / Linux CDP**：一键启动与桌面探测仅支持 Windows WebView2（`launch-cdp.js` 对非 `win32` 显式返回 `notWindows`）；其他平台需手动 session / console 凭证或自行开放 CDP 端口。

## 开发与验证

```bash
npm test                 # pretest 先对根目录 28 个 JS 模块与 adapter/ 下 7 个模块执行 node --check，再依次运行 21 个测试文件（dsh-host-smoke 与 panel-api 由 test:host / test:panel 单独运行）
npm run test:panel       # 只运行面板 API 测试
npm run test:all         # 单元测试 + 面板 API 测试
npm run test:host        # 真实 @deepseek-ai/cordis + dsh-llm 宿主装配冒烟
npm pack --dry-run       # 检查发布包是否包含运行依赖与 index.d.ts
```

`test:host` 需要先安装 peer dependencies；它不访问真实 OrcaTerm 网络，会验证 provider 注册、`prepareCall`、宿主 file→text 投影、SSE 输出、真实 `LlmError` 的 `Retry-After` 归一化，以及插件单独卸载/重载后的完整注销。包根导出提供 `index.d.ts`，覆盖 `apply`、`inject` 与完整插件配置。

`npm test` 的测试链为：`test/session-map.test.mjs`、`test/cdp.test.mjs`、`test/credentials-cdp.test.mjs`、`test/credentials.test.mjs`、`test/credentials-refresh.test.mjs`、`test/oauth-token.test.mjs`、`test/credential-chain.test.mjs`、`test/file-lock.test.mjs`、`test/service-config.test.mjs`、`test/proxy-http.test.mjs`、`test/launch.test.mjs`、`test/protocol.test.mjs`、`test/envelope.test.mjs`、`test/read-ledger.test.mjs`、`test/tool-receipt.test.mjs`、`test/tool-shape.test.mjs`、`test/tool-fence.test.mjs`、`test/messages.test.mjs`、`test/usage.test.mjs`、`test/adapter.test.mjs`、`test/client.test.mjs`；`test/panel-api.test.mjs` 由 `npm run test:panel` 单独执行，`test/dsh-host-smoke.test.mjs` 由 `npm run test:host` 单独执行。

`test/client.test.mjs` 覆盖设置面板的状态刷新竞态、配置本地草稿与 blur/Enter 提交、非法数字输入的 toast 提示与旧值回落、纯空格防御、不同字段并发提交各自落盘且互不丢弃、同字段提交在途期间的新输入保留与再次提交。其余文件分别覆盖会话映射、CDP 启动与端口、凭证读取/刷新、OAuth token、凭证链、配置文件锁、配置归一化与 400 边界、代理 HTTP、协议与信封、哨兵围栏的提取与分片无关性、读账本的重复读降维与写入失效、消息收集、用量统计，以及适配器的 chunks、工具闭环与呈现行为。

自动化测试不替代真实 OrcaTerm 网络验证；涉及登录态、会话续传或上游格式变化时，仍需在真实桌面环境中复测。
