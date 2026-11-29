import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { collectImageFiles, findTrailingToolResults, LIMITS, NO_VISION_MODELS, toAcpEnvelope } from "../messages.js";

let checks = 0;
function ok(condition, label) {
  checks += 1;
  assert.ok(condition, label);
}
function eq(actual, expected, label) {
  checks += 1;
  assert.deepEqual(actual, expected, label);
}

const root = await mkdtemp(join(tmpdir(), "dsh-orcaterm-images-"));
const attachmentsDir = join(root, "attachments");
const outsideDir = join(root, "outside");
await mkdir(attachmentsDir, { recursive: true });
await mkdir(outsideDir, { recursive: true });

function imageMessage(attachmentId, mediaType = "image/png", name = "image.png") {
  return [{
    role: "user",
    content: [{ type: "image", attachment: { attachmentId, mediaType, name } }],
  }];
}

function envelopeOf(messages, system, options) {
  return JSON.parse(toAcpEnvelope(messages, system, options));
}

try {
  const objectDir = join(attachmentsDir, "v1", "objects", "ab");
  await mkdir(objectDir, { recursive: true });
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const validBytes = Buffer.concat([pngMagic, Buffer.from("valid-png")]);
  await writeFile(join(objectDir, "abcd1234"), validBytes);
  const outsideFile = join(outsideDir, "outside.png");
  await writeFile(outsideFile, "outside-secret");

  const valid = await collectImageFiles(imageMessage("sha256:abcd1234"), { attachmentsDir, model: "vision" });
  eq(valid.files.length, 1, "目录内合法附件应继续上传");
  eq(valid.files[0].mimeType, "image/png", "MIME 应保持");
  eq(valid.files[0].bytes, validBytes.toString("base64"), "应读取附件目录中的真实内容");
  eq(valid.skipped, [], "合法附件不应进入 skipped");

  await writeFile(join(attachmentsDir, "offloaded"), validBytes);
  const offloadedBlock = {
    type: "image",
    offloaded: true,
    attachment: { attachmentId: "sha256:offloaded", mediaType: "image/png", name: "offloaded.png" },
  };
  const ordinaryFalseBlock = {
    ...offloadedBlock,
    offloaded: false,
    attachment: { attachmentId: "sha256:abcd1234", mediaType: "image/png", name: "ordinary-false.png" },
  };
  const ordinaryDefaultBlock = imageMessage("sha256:abcd1234")[0].content[0];
  ordinaryDefaultBlock.attachment.name = "ordinary-default.png";

  // 跟踪真实 open 调用，确认 offloaded 图片不是仅被跳过上传、却仍被读取。
  const originalOpenForOffload = fs.open;
  const offloadOpenedPaths = [];
  fs.open = async (...args) => {
    offloadOpenedPaths.push(resolve(String(args[0])));
    return originalOpenForOffload(...args);
  };
  syncBuiltinESMExports();
  let offloadedOnly;
  let offloadedOnlyOpenedPaths;
  let mixedImages;
  try {
    offloadedOnly = await collectImageFiles([{ role: "user", content: [offloadedBlock] }], { attachmentsDir, model: "vision" });
    offloadedOnlyOpenedPaths = [...offloadOpenedPaths];
    mixedImages = await collectImageFiles([{ role: "user", content: [offloadedBlock, ordinaryFalseBlock, ordinaryDefaultBlock] }], {
      attachmentsDir,
      model: "vision",
    });
  } finally {
    fs.open = originalOpenForOffload;
    syncBuiltinESMExports();
  }

  eq(offloadedOnly.files, [], "offloaded 图片不得上传");
  eq(offloadedOnly.skipped.length, 1, "offloaded 图片应进入 skipped");
  const offloadReason = offloadedOnly.skipped[0]?.reason ?? "";
  ok(/offloaded/i.test(offloadReason) && /占位文本/.test(offloadReason), "offloaded 原因应说明按占位文本处理");
  ok(!offloadReason.includes(root) && !offloadReason.includes(attachmentsDir), "offloaded 原因不得泄露附件路径");
  eq(offloadedOnlyOpenedPaths, [], "offloaded 图片不得触发任何附件 open/read");
  eq(
    mixedImages.files.map((file) => file.name),
    ["ordinary-false.png", "ordinary-default.png"],
    "混合消息中的 offloaded:false 与缺省图片仍应上传",
  );
  eq(
    mixedImages.files.map((file) => file.bytes),
    [validBytes.toString("base64"), validBytes.toString("base64")],
    "混合消息中的普通图片应读取真实内容",
  );
  eq(mixedImages.skipped.length, 1, "混合消息只应跳过 offloaded 图片");
  eq(mixedImages.skipped[0].name, "offloaded.png", "offloaded 跳过项应保留附件名");
  ok(!offloadOpenedPaths.includes(resolve(join(attachmentsDir, "offloaded"))), "混合消息中的 offloaded 附件不得触发 open/read");

  const offloadedEnvelopeMessages = [{
    role: "user",
    content: [{ type: "text", text: "请分析这张 offloaded 图片" }, offloadedBlock],
  }];
  const firstOffloadedBlock = {
    type: "image",
    offloaded: true,
    attachment: {
      attachmentId: "sha256:11111111111111111111111111111111",
      mediaType: "image/png",
      name: "first-offloaded.png",
    },
  };
  const secondOffloadedBlock = {
    type: "image",
    offloaded: true,
    attachment: {
      attachmentId: "sha256:22222222222222222222222222222222",
      mediaType: "image/webp",
      name: "second-offloaded.webp",
    },
  };
  const interleavedMessages = [{
    role: "user",
    content: [
      { type: "text", text: "前文" },
      firstOffloadedBlock,
      { type: "text", text: "中间文本" },
      secondOffloadedBlock,
      { type: "text", text: "后文" },
      ordinaryFalseBlock,
    ],
  }];
  const originalInterleavedMessages = structuredClone(interleavedMessages);

  // ACP 投影只生成占位文本；任何 fs.open/read 都意味着错误地接触了图片字节。
  const originalOpenForEnvelope = fs.open;
  const originalReadForEnvelope = fs.read;
  const envelopeIo = [];
  fs.open = async (...args) => {
    envelopeIo.push(["open", resolve(String(args[0]))]);
    return originalOpenForEnvelope(...args);
  };
  fs.read = (...args) => {
    envelopeIo.push(["read", args[0]]);
    return originalReadForEnvelope(...args);
  };
  syncBuiltinESMExports();

  const resolverRefs = [];
  let omittedEnvelope;
  let accessEnvelope;
  let resolverErrorEnvelope;
  let resolverError;
  let mixedEnvelope;
  try {
    omittedEnvelope = envelopeOf(offloadedEnvelopeMessages);
    accessEnvelope = envelopeOf(offloadedEnvelopeMessages, undefined, {
      imageAccessResolver(ref) {
        resolverRefs.push(ref);
        return { readonlyPath: "C:/read-only/offloaded.png" };
      },
    });
    try {
      resolverErrorEnvelope = envelopeOf(offloadedEnvelopeMessages, undefined, {
        imageAccessResolver() {
          throw new Error("access resolver failed");
        },
      });
    } catch (error) {
      resolverError = error;
    }
    mixedEnvelope = envelopeOf(interleavedMessages);
  } finally {
    fs.open = originalOpenForEnvelope;
    fs.read = originalReadForEnvelope;
    syncBuiltinESMExports();
  }

  eq(envelopeIo, [], "offloaded ACP 占位投影不得触发任何 fs.open/read");
  const omittedPrompt = omittedEnvelope.prompt[0]?.text ?? "";
  ok(omittedPrompt.includes("offloaded.png"), "ACP prompt 应包含 offloaded 图片名");
  ok(omittedPrompt.includes("sha256:offloaded"), "ACP prompt 应包含完整 attachmentId");
  ok(/omitted to fit request image limits/i.test(omittedPrompt), "ACP prompt 应说明图片因请求限制被 omitted");
  ok(/No local normalized image path is available/i.test(omittedPrompt), "无 resolver 时应说明无本地路径");
  ok(/attach it again/i.test(omittedPrompt), "无 resolver 时应提示需要时重新附加图片");
  eq(omittedEnvelope.prompt.map((part) => part.type), ["text"], "ACP prompt 应只包含文本占位");
  eq(omittedEnvelope.input, undefined, "offloaded 图片不得生成 input.files");

  eq(resolverRefs.map((ref) => ref.attachmentId), ["sha256:offloaded"], "resolver 应收到完整 offloaded 引用");
  const accessPrompt = accessEnvelope.prompt[0]?.text ?? "";
  ok(accessPrompt.includes("C:/read-only/offloaded.png"), "ACP prompt 应包含 resolver 提供的只读路径");
  ok(/read-only/i.test(accessPrompt), "ACP prompt 应说明归一化副本为 read-only");
  ok(/Copy to a writable path/i.test(accessPrompt), "ACP prompt 应提示编辑前复制到可写路径");
  eq(accessEnvelope.input, undefined, "提供只读路径时也不得生成 input.files 或上传图片");

  eq(resolverError, undefined, "resolver 抛错不得破坏 ACP 请求");
  const resolverErrorPrompt = resolverErrorEnvelope.prompt[0]?.text ?? "";
  eq(resolverErrorPrompt, omittedPrompt, "resolver 抛错时应退化为确定性无路径占位");
  ok(/No local normalized image path is available/i.test(resolverErrorPrompt), "resolver 抛错后仍应说明本地不可用");
  ok(/attach it again/i.test(resolverErrorPrompt), "resolver 抛错后仍应提示重新附加");

  const mixedPrompt = mixedEnvelope.prompt[0]?.text ?? "";
  let previousIndex = -1;
  for (const token of [
    firstOffloadedBlock.attachment.attachmentId,
    "中间文本",
    secondOffloadedBlock.attachment.attachmentId,
    "后文",
  ]) {
    const index = mixedPrompt.indexOf(token);
    ok(index > previousIndex, `offloaded 占位与文本顺序应稳定：${token}`);
    previousIndex = index;
  }
  eq([...mixedPrompt.matchAll(/omitted to fit request image limits/gi)].length, 2, "交错消息中的每个 offloaded occurrence 都应保留");
  ok(!mixedPrompt.includes("ordinary-false.png"), "offloaded:false 普通图片不得被投影为 offloaded 占位");
  ok(!mixedPrompt.includes("sha256:abcd1234"), "普通 image 块不得被 textOf 当作占位文本");
  eq(interleavedMessages, originalInterleavedMessages, "offloaded 投影不得修改原始消息");

  const formats = [
    ["jpeg", "image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ["gif", "image/gif", Buffer.from("GIF89a")],
    ["webp", "image/webp", Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x04, 0, 0, 0]), Buffer.from("WEBP")])],
  ];
  for (const [id, mediaType, bytes] of formats) {
    await writeFile(join(attachmentsDir, id), bytes);
    const result = await collectImageFiles(imageMessage(`sha256:${id}`, mediaType), { attachmentsDir, model: "vision" });
    eq(result.files.length, 1, `${mediaType} magic bytes 应通过基础校验`);
  }

  await writeFile(join(attachmentsDir, "mismatch"), pngMagic);
  const mismatch = await collectImageFiles(imageMessage("sha256:mismatch", "image/jpeg"), { attachmentsDir, model: "vision" });
  eq(mismatch.files, [], "声明 JPEG 但内容为 PNG 时必须拒绝");
  ok(/内容与声明格式不匹配/.test(mismatch.skipped[0]?.reason), "magic bytes 不匹配应进入 skipped");

  await mkdir(join(attachmentsDir, "directory"));
  const directory = await collectImageFiles(imageMessage("sha256:directory"), { attachmentsDir, model: "vision" });
  eq(directory.files, [], "目录不能被当作图片读取");
  ok(/读取附件失败/.test(directory.skipped[0]?.reason), "目录应进入 skipped");
  ok(!directory.skipped[0].reason.includes(attachmentsDir), "目录错误不得泄露附件绝对路径");

  const missing = await collectImageFiles(imageMessage("sha256:missing-file"), { attachmentsDir, model: "vision" });
  ok(!missing.skipped[0].reason.includes(root) && !missing.skipped[0].reason.includes(attachmentsDir), "不存在文件错误不得泄露绝对路径");

  const escapes = [
    "sha256:../outside.png",
    "sha256:..\\outside.png",
    "sha256:sub/../../outside.png",
    `sha256:${outsideFile}`,
    outsideFile,
  ];
  for (const id of escapes) {
    const result = await collectImageFiles(imageMessage(id), { attachmentsDir, model: "vision" });
    eq(result.files, [], `越界路径不得上传：${id}`);
    eq(result.skipped.length, 1, `越界路径应沿用 skipped 机制：${id}`);
    ok(/读取附件失败/.test(result.skipped[0].reason), `越界路径应给出读取失败原因：${id}`);
  }

  let symlinkReady = true;
  try {
    await symlink(outsideDir, join(attachmentsDir, "escape"), process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(error?.code)) throw error;
    symlinkReady = false;
  }
  if (symlinkReady) {
    const result = await collectImageFiles(imageMessage("sha256:escape/outside.png"), { attachmentsDir, model: "vision" });
    eq(result.files, [], "符号链接/目录联接逃逸不得上传");
    eq(result.skipped.length, 1, "符号链接逃逸应沿用 skipped 机制");
    ok(/读取附件失败/.test(result.skipped[0].reason), "符号链接逃逸应给出读取失败原因");
  } else {
    console.log("[messages.test] 跳过符号链接用例：当前 Windows 环境不允许创建联接");
  }

  const unsupported = await collectImageFiles(imageMessage("sha256:abcd1234", "image/svg+xml"), { attachmentsDir, model: "vision" });
  eq(unsupported.files, [], "不支持的 MIME 仍应被拒绝");
  ok(/不支持的图片格式/.test(unsupported.skipped[0]?.reason), "不支持的 MIME 应进入 skipped");

  const noVision = await collectImageFiles(imageMessage("sha256:abcd1234"), {
    attachmentsDir,
    model: [...NO_VISION_MODELS][0],
  });
  eq(noVision.files, [], "无视觉能力模型仍应丢图");
  ok(/不支持图片识别/.test(noVision.skipped[0]?.reason), "无视觉能力模型应进入 skipped");

  await writeFile(join(attachmentsDir, "large"), Buffer.alloc(LIMITS.singleBytes + 1));
  const large = await collectImageFiles(imageMessage("sha256:large"), { attachmentsDir, model: "vision" });
  eq(large.files, [], "单张大小限制必须保持");
  ok(/单张超过 10MB/.test(large.skipped[0]?.reason), "超限图片应进入 skipped");

  const manyMessage = [{ role: "user", content: [] }];
  for (let i = 0; i <= LIMITS.count; i += 1) {
    const id = `many-${i}`;
    // 第 11 张故意不存在：若实现先读后查数量，会错误地报“读取失败”而不是数量超限。
    if (i < LIMITS.count) await writeFile(join(attachmentsDir, id), Buffer.concat([pngMagic, Buffer.from(`png-${i}`)]));
    manyMessage[0].content.push({
      type: "image",
      attachment: { attachmentId: `sha256:${id}`, mediaType: "image/png", name: `${id}.png` },
    });
  }
  const many = await collectImageFiles(manyMessage, { attachmentsDir, model: "vision" });
  eq(many.files.length, LIMITS.count, "图片数量限制必须保持为 10 张");
  eq(many.skipped.length, 1, "第 11 张图片应进入 skipped");
  ok(/图片数量超过 10 张/.test(many.skipped[0].reason), "数量超限原因应保持");

  const badManyMessage = [{ role: "user", content: [] }];
  const badIds = [];
  for (let i = 0; i < LIMITS.count; i += 1) {
    const id = `bad-many-${i}`;
    await writeFile(join(attachmentsDir, id), Buffer.from(`not-an-image-${i}`));
    badIds.push(id);
    badManyMessage[0].content.push({
      type: "image",
      attachment: { attachmentId: `sha256:${id}`, mediaType: "image/png", name: `${id}.png` },
    });
  }
  const afterLimitId = "after-bad-many";
  await writeFile(join(attachmentsDir, afterLimitId), validBytes);
  badManyMessage[0].content.push({
    type: "image",
    attachment: { attachmentId: `sha256:${afterLimitId}`, mediaType: "image/png", name: `${afterLimitId}.png` },
  });

  // 跟踪真实 open 调用，确认超限候选不是仅被跳过上传、却仍被读取。
  const originalOpen = fs.open;
  const openedPaths = [];
  fs.open = async (...args) => {
    openedPaths.push(resolve(String(args[0])));
    return originalOpen(...args);
  };
  syncBuiltinESMExports();
  let badMany;
  try {
    badMany = await collectImageFiles(badManyMessage, { attachmentsDir, model: "vision" });
  } finally {
    fs.open = originalOpen;
    syncBuiltinESMExports();
  }

  eq(badMany.files, [], "坏图消耗读取预算后，后续合法图片不得绕过数量限制");
  eq(badMany.skipped.length, LIMITS.count + 1, "10 个坏图与 1 个数量超限候选均应进入 skipped");
  eq(
    badMany.skipped.slice(0, LIMITS.count).map((item) => item.reason),
    Array(LIMITS.count).fill("图片内容与声明格式不匹配"),
    "前 10 个坏图应保持原有 skipped 原因",
  );
  eq(badMany.skipped[LIMITS.count].name, `${afterLimitId}.png`, "数量超限项应保留附件名");
  ok(/图片数量超过 10 张/.test(badMany.skipped[LIMITS.count].reason), "坏图后的数量超限原因应正确");
  const openedBadPaths = openedPaths.filter((path) => badIds.some((id) => path === resolve(join(attachmentsDir, id))));
  eq(openedBadPaths.length, LIMITS.count, "最多只能尝试打开 10 个合格候选");
  ok(!openedPaths.includes(resolve(join(attachmentsDir, afterLimitId))), "数量超限候选不得再触发 open/read");
} finally {
  // Windows 上目录联接（junction）会让递归 rmdir 报 EPERM/ENOTEMPTY：先解链再删根目录。
  // 清理失败只记录不判死——残留目录位于系统临时目录，不影响被测行为。
  await fs.unlink(join(attachmentsDir, "escape")).catch(() => {});
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch((error) => {
    console.warn(`[messages.test] 临时目录清理失败（忽略）：${error.code ?? error.message}`);
  });
}

// ---- 尾部工具结果识别：宿主注入的运行上下文快照排在工具结果之后时仍要找到 ----
{
  const toolA = { role: "tool", toolCallId: "a", content: "结果 A" };
  const toolB = { role: "tool", toolCallId: "b", content: "结果 B", isError: true };
  eq(findTrailingToolResults([]).length, 0, "空历史: 无尾部工具结果");

  const plain = [{ role: "user", content: "提问" }, toolA, toolB];
  eq(findTrailingToolResults(plain).map((m) => m.toolCallId), ["a", "b"], "普通形态: 按原顺序返回尾部工具结果");

  // dsh-time-context 等在 pre-step 追加快照，role 是 user 但 source.kind 不是 user。
  const injected = [
    { role: "user", content: "提问" },
    toolA,
    { role: "user", source: { kind: "time-context", form: "snapshot", sections: [] }, content: [{ type: "text", text: "<system-reminder>…</system-reminder>" }] },
  ];
  eq(findTrailingToolResults(injected).map((m) => m.toolCallId), ["a"], "注入快照: 跳过宿主上下文继续向前找到工具结果");

  // 真正的用户发言必须中断扫描，否则会把上一轮的旧结果当成新结果重发。
  const userAfter = [toolA, { role: "user", content: "继续" }];
  eq(findTrailingToolResults(userAfter).length, 0, "用户追问: 尾部不是工具结果时不得回灌");

  // assistant 消息同样必须中断。
  const assistantAfter = [toolA, { role: "assistant", content: "我来处理" }];
  eq(findTrailingToolResults(assistantAfter).length, 0, "助手消息: 不得跨过它回灌旧结果");

  // 多个注入快照堆叠也应能穿透。
  const multi = [
    { role: "user", content: "提问" },
    toolA,
    { role: "user", source: { kind: "time-context" }, content: "t1" },
    { role: "user", source: { kind: "runtime-context" }, content: "t2" },
  ];
  eq(findTrailingToolResults(multi).map((m) => m.toolCallId), ["a"], "多层注入: 连续跳过多个上下文快照");
}

// ---- P5：offloaded 图片投影必须键稳定，且不同输入不得串味 ----
{
  const block = {
    type: "image",
    offloaded: true,
    attachment: {
      attachmentId: "sha256:33333333333333333333333333333333",
      mediaType: "image/png",
      name: "cache-check.png",
    },
  };
  const msgs = [{ role: "user", content: [{ type: "text", text: "看这张图" }, block] }];
  const promptOf = (messages, options) => envelopeOf(messages, undefined, options).prompt[0]?.text ?? "";

  // 1) 同一图片重复投影必须逐字一致：上游前缀缓存依赖这一点。
  const plainFirst = promptOf(msgs);
  const plainSecond = promptOf(msgs);
  eq(plainSecond, plainFirst, "同一 offloaded 图片两次投影必须逐字一致");

  // 2) 带只读路径时同样稳定，且与无路径版本必须不同（缓存键含路径）。
  const withPath = () => ({ imageAccessResolver: () => ({ readonlyPath: "C:/read-only/cache-check.png" }) });
  const pathFirst = promptOf(msgs, withPath());
  const pathSecond = promptOf(msgs, withPath());
  eq(pathSecond, pathFirst, "带只读路径的投影两次必须逐字一致");
  ok(pathFirst !== plainFirst, "有无只读路径必须产出不同投影，不得串用缓存");
  ok(pathFirst.includes("C:/read-only/cache-check.png"), "带路径投影必须包含该路径");

  // 3) 只读路径变化必须换文本，不能复用旧缓存。
  const otherPath = promptOf(msgs, { imageAccessResolver: () => ({ readonlyPath: "C:/read-only/other.png" }) });
  ok(otherPath !== pathFirst, "只读路径变化后不得复用旧投影");
  ok(otherPath.includes("C:/read-only/other.png"), "新路径必须出现在投影里");
  ok(otherPath.includes("cache-check.png"), "路径变化后投影仍须保留原始图片文件名");
  ok(otherPath.includes("sha256:33333333333333333333333333333333"), "路径变化后投影仍须保留完整 attachmentId");

  // 4) 不同附件必须产出不同投影。
  const otherBlock = {
    type: "image",
    offloaded: true,
    attachment: {
      attachmentId: "sha256:44444444444444444444444444444444",
      mediaType: "image/png",
      name: "another.png",
    },
  };
  const otherMsgs = [{ role: "user", content: [{ type: "text", text: "看这张图" }, otherBlock] }];
  ok(promptOf(otherMsgs) !== plainFirst, "不同附件必须产出不同投影");

  // 5) 缓存不得污染原消息：投影后原对象保持引用等价。
  const snapshot = structuredClone(msgs);
  promptOf(msgs);
  eq(msgs, snapshot, "图片投影缓存不得修改原始消息");

  // 6) 同 attachmentId 但 name 不同必须产出不同投影：缓存键覆盖 name 维度。
  const sameIdBlock = {
    type: "image",
    offloaded: true,
    attachment: {
      attachmentId: "sha256:33333333333333333333333333333333",
      mediaType: "image/png",
      name: "renamed.png",
    },
  };
  const sameIdMsgs = [{ role: "user", content: [{ type: "text", text: "看这张图" }, sameIdBlock] }];
  ok(promptOf(sameIdMsgs) !== plainFirst,
    "同 attachmentId 不同 name 必须产出不同投影——缓存键已覆盖 name 维度");
  ok(promptOf(sameIdMsgs).includes("renamed.png"),
    "name 变化后投影结果应包含新文件名");
  ok(plainFirst.includes("cache-check.png"),
    "原始投影结果应保留原始文件名，不得被同名 ID 的其他 name 污染");
}

// ---- P5 前缀稳定性守卫：历史只增不改，新内容一律追加在尾部 ----
//
// 前缀缓存只在「本轮 prompt 的前缀与上轮逐字相同」时有收益。当前实现恰好满足：
// 系统指令固定在最前、历史按原序拼接、新消息追加在末尾。这层性质没有类型保证，
// 一旦有人把时间戳挪到头部或把 emphasisPrompt 插到消息之间，缓存会静默失效且不报错。
{
  const txt = (text) => [{ type: "text", text }];
  const system = "你是运维助手。";
  const base = [
    { role: "user", content: txt("读一下 a.js") },
    { role: "assistant", content: txt("好的") },
    { role: "tool", content: txt("const a = 1;") },
  ];

  // 1) 幂等：同样的输入必须产出逐字相同的信封，否则缓存键每轮都变。
  eq(toAcpEnvelope(base, system), toAcpEnvelope(base, system),
    "prefix guard: 相同输入必须产出逐字相同的信封");

  // 2) 追加消息只改尾部：公共前缀必须覆盖全部历史。
  //    信封尾部是固定结构收尾 `"}]}`（4 字符），追加内容会把它们挤到分叉点之后。
  const grown = [...base,
    { role: "assistant", content: txt("已读取") },
    { role: "user", content: txt("继续优化") },
  ];
  const shorter = toAcpEnvelope(base, system);
  const longer = toAcpEnvelope(grown, system);
  let common = 0;
  while (common < shorter.length && common < longer.length && shorter[common] === longer[common]) common += 1;
  const structuralTail = 4;
  ok(common >= shorter.length - structuralTail,
    `prefix guard: 追加消息时公共前缀必须覆盖历史（实际 ${common}/${shorter.length}）`);
  ok(longer.slice(common).includes("继续优化"),
    "prefix guard: 分叉点必须落在本轮新增消息处");

  // 3) 系统指令固定在前缀头部：换掉它必须让前缀从头不同，而不是插在历史之后。
  const otherSystem = toAcpEnvelope(base, "你是另一名助手。");
  let sysDiff = 0;
  while (sysDiff < shorter.length && sysDiff < otherSystem.length
    && shorter[sysDiff] === otherSystem[sysDiff]) sysDiff += 1;
  const firstHistory = shorter.indexOf("用户：读一下");
  ok(firstHistory > 0 && sysDiff > 0 && sysDiff < firstHistory,
    `prefix guard: 系统指令必须位于前缀头部（分叉点 ${sysDiff} 应早于首条历史 ${firstHistory}）`);
}

console.log(`[messages.test] 全部通过（${checks} 项）`);
