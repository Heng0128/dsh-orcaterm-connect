---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 8708daab06cbcc5566b729789e600000_a3a69905e9e611f1afe3525400ffa3eb
    ReservedCode1: FriXY9Dd9eyQo6IqwIBX5FUFj7GSaJeGQC4zfCBc2uteOBD9gvcx4NKapjWEd8awqHcDHaI82QINnJ+oU1q4kNikddrePvKFPryRgYwbAKK9YtQQ4idzgZ8MLHIglxKLrL871P9jOt0V7O6QyTfvNzCDZydqBe3E9TByw+CUqECDI6ort3EBKsIQtYo=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 8708daab06cbcc5566b729789e600000_a3a69905e9e611f1afe3525400ffa3eb
    ReservedCode2: FriXY9Dd9eyQo6IqwIBX5FUFj7GSaJeGQC4zfCBc2uteOBD9gvcx4NKapjWEd8awqHcDHaI82QINnJ+oU1q4kNikddrePvKFPryRgYwbAKK9YtQQ4idzgZ8MLHIglxKLrL871P9jOt0V7O6QyTfvNzCDZydqBe3E9TByw+CUqECDI6ort3EBKsIQtYo=
---

# streamChunks 收敛与拆分计划

> 状态：第 0–4 步均已完成（2026-11-29 复核）；本文件保留为拆分过程的边界与验收记录，
> 当下进度见文末「七、进展复核」。
> 对象：`index.js` 内 `class OrcaTermAdapter` → `async *streamChunks`（346–1755，约 1410 行）。

## 一、已确认的结构事实

- 4 个生成器**定义在 `try` 块内部（缩进 6）**：`emitNonStreamOutcome`(892)、`routeEnvelopeOut`(1129)、`handleFrames`(1174)、`pumpStream`(1278)；`try` 范围 661–1734，`catch` 1720，`finally` 1734。
- 4 缩进层的内部函数：`throwIfAborted`(351)、`trimCurrentHistory`(394)、`commitToolResults`(574)、`markToolResultsUncertain`(590)、`settleToolResults`(600)、`resetPumpState`(610)、`emitTitleText`(629)、`emitToolCall`(641)。
- 状态两类，均被上述闭包同时捕获：
  - 对象型：`st`(609)、`diag`(530)。
  - 标量 `let`：`usedModel`(660)、`lastError`、`nonStreamConsumed`(1523) 等，跨 candidate 复用。
- `yield` 形态：`{}` 字面量 12 处，`yield*` 委托 15 处（emitToolCall 4、emitNonStreamOutcome 3、emitTitleText 3、routeEnvelopeOut 2、handleFrames 2、pumpStream 1）。
- `this` 在 `streamChunks` 内引用 0 次，状态全在闭包中，因此可对象化。

## 二、收敛边界（按信息隐藏切层，不按行数切）

| 层 | 归属 | 输入 | 输出 | 现状行 |
|---|---|---|---|---|
| L0 准备 | `buildRun()` | options / runtime / service | `run` 对象 | 346–660 |
| L1 请求 | `run.attempt` 字段 | `run` | requestBody / usedModel / 重试计数 | 557–660、698–710 |
| L2 流泵 | `pumpStream(run, res, envelope)` | `run` + response | yield 事件 | 1278–1718 |
| L3 帧处理 | `handleFrames(run, parts, envelope, res)` | 帧数组 | yield 事件 | 1174–1278 |
| L4 出口路由 | `routeEnvelopeOut(run, out)` | 单个 out | yield 事件 | 1129–1174 |
| L5 落盘/收尾 | `settleFinish(run)` + `finishTimeout` | `run` | 终态 `st.finish` | 1523、1697–1734 |
| L6 工具租约 | `commitToolResults` / `markToolResultsUncertain` / `settleToolResults` | `run.tools` | 副作用 | 574–609 |

每层对外只暴露一个入口；状态单向流入，不允许下层反写上层字段（唯一例外：`run.st.finish`）。

## 三、四步推进

| 步 | 动作 | 规模 | 验收 |
|---|---|---|---|
| 1 | 纯装箱：`st`、`diag` 挂到 `run`；标量收进 `run.attempt`；局部变量不重命名，函数顶部保留 `const { st, diag } = run;` 别名，原赋值语句零改动 | ~40 行 | `node --check` + `node test/adapter.test.mjs` 745 项全绿，行为字节级不变 |
| 2 | 生成器出 try：4 个生成器提到方法体 4 缩进（`try` 之前），首参加 `run`；`commitToolResults` / `emitToolCall` / `emitTitleText` / `throwIfAborted` 挂到 `run.api` | ~60 行 | 同上 + 补 1 条超时用例，确认抛出的 `LlmError` 仍被 1720 catch 接住 |
| 3 | 收尾段独立：`st.empty` 判定与 1697–1734 终态映射抽成 `settleFinish(run)` | ~30 行 | 同上 + P0 的 `stage:"envelope"` 断言仍然通过 |
| 4 | 拆文件：`adapter/{prompt,emit,tools,stream,nonstream,finish}.js`，index.js 只留 class 与约 120 行薄壳 `streamChunks` | 搬运为主 | 同上 + 测试沙箱的 `*.js` 复制 glob 自动覆盖新文件 |

每步单独提交点，前一步测试全绿才做下一步；任一步失败整段回退到该步备份。

## 四、必须守住的四条红线

1. `self.reportedToolCalls` / `self.uncertainToolResults` / `pendingToolCalls` 属**实例状态**，装箱只能持引用，不能复制成 run 内副本，否则跨流工具去重失效。
2. `st` 字段写入顺序即事件顺序（`firstTokenAt` / `textIndex` / `nextIndex`），装箱不得调整任何赋值先后。
3. `pumpStream` 内跨 candidate 的 `continue` 依赖 `run.attempt.lastError` 与重试计数，第 2 步必须与之一并迁移。
4. 拆分期间不解析 `finish_reason`、不开 P1 有界重试、不动 `envelope.js:957-974` 根闭合校验、不改 `tail.fallback===true` 展示语义。

## 五、既有改动基线（第 0 步）

- `index.js` 1431–1443：畸形信封（`tail.incomplete === true`）载荷写入 `diag.malformed = { stage:"envelope", bytes, head }`，经 `service.noteCall(diag)` 上报。
- `index.js` 1448：文本分支条件加 `&& !malformedEnvelope`，协议原文不再产出 `text-delta`。
- `index.js` 1483：终态 failure 增加 `stage: "envelope"`，`code` 仍为 `MALFORMED_RESPONSE`。
- 测试：`test/adapter.test.mjs` 新增 AT、AU 两用例，覆盖缺闭合与散文+尾部畸形，锁定「无原文泄漏 / fetch 仅 1 次 / stage 正确」。

## 六、已知未覆盖项

- `finish_reason` 全文件未解析，无法区分截断与畸形，留待 P2 观测阶段。
- 畸形率无统计基线。
- `npm test` 曾有 4 个与本链路无关的环境性失败：`file-lock`（本机临时目录 IO 慢触发 30s 超时）、`launch`（junction 创建 `EPERM`）、`messages` / `usage`（默认 `%TEMP%` 权限）。2026-11-29 复核已消除，本机直接 `npm test` 全绿。

## 七、进展复核（2026-11-29）

- 第 1–4 步均已落地：`index.js` 只剩注册入口、适配器 class 与薄壳委托（约 326 行），主流程拆到 `adapter/{prompt,emit,tools,stream,nonstream,finish}.js`；`streamChunksCore` 仍保留「装箱（第 1 步）」注释，`adapter/stream.js` 末尾提供 `createStreamLayer` 分层入口。
- 第 45 行验收口径里的「745 项」是当阶段基数；当前 `test/adapter.test.mjs` 实际为 788 项，`npm test` 全绿。
- `finish_reason` 仍未解析、畸形率仍无统计基线，这两项继续挂着。

*（内容由AI生成，仅供参考）*
