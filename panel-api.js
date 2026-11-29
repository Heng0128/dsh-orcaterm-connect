/**
 * 设置面板的 HTTP 数据桥：/api/orcaterm-connect/* 全部路由委派给 service。
 * 保留原有鉴权与端点划分；配置/请求体边界错误统一返回 HTTP 400。
 */
import { isRuntimeConfigError, normalizeRuntimePatch, OPTIONS } from "./service.js";

const PANEL_CONFIG_KEYS = [
  "model",
  "reasoningEffort",
  "reasoningEffortByModel",
  "showReasoning",
  "enableTools",
  "enableImages",
  "maxRetries",
  "fallbackModel",
  "connectTimeoutMs",
  "streamTotalTimeoutMs",
  "streamHardTimeoutMs",
  "streamIdleTimeoutMs",
  "titleTimeoutMs",
  "contextTrimChars",
  "authMode",
  "proxy",
  "contextWindow",
  "desktopAuth",
  "cdpPort",
  "orcatermExe",
];

class RequestBodyError extends Error {
  constructor(message) {
    super(message);
    this.name = "RequestBodyError";
    this.code = "INVALID_REQUEST_BODY";
  }
}

const INTERNAL_ERROR_MESSAGE = "内部服务器错误";

/** 仅放行明确的请求/配置错误；未知系统或文件错误不得暴露原始消息与路径。 */
function publicErrorMessage(error) {
  if (isRuntimeConfigError(error) || error instanceof RequestBodyError) return error.message;
  return INTERNAL_ERROR_MESSAGE;
}

/**
 * 档位解析是面板的附加信息：老版本或替身 service 可能没有这些方法。
 * 仅在方法缺失时降级为 null；方法存在时抛出的真实异常照常上抛，避免掩盖缺陷。
 */
function optionalServiceCall(service, method, ...args) {
  const fn = service?.[method];
  return typeof fn === "function" ? fn.apply(service, args) : null;
}

/** 读请求体 JSON，带大小上限。 */
async function readJsonBody(request, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new RequestBodyError("请求体过大");
    chunks.push(chunk);
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new RequestBodyError("请求体不是有效 JSON");
  }
}

/**
 * 生成 webServer.register 需要的 handler。
 * @param {{ service: object, requestRejection: (request: object) => number | undefined }} deps
 */
export function createPanelHandler({ service, requestRejection }) {
  return async function panelHandler(request, response) {
    const rejection = requestRejection(request);
    if (rejection) {
      response.writeHead(rejection);
      response.end(rejection === 401 ? "unauthorized" : "forbidden");
      return;
    }

    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const send = (status, payload) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(payload));
    };
    const path = url.pathname;

    try {
      if (path.endsWith("/cdp/status")) {
        send(200, { ok: true, ...(await service.cdpStatus()) });
        return;
      }

      if (path.endsWith("/status")) {
        send(200, { ok: true, ...(await service.snapshot()) });
        return;
      }

      if (path.endsWith("/models")) {
        const all = service.getModels();
        send(200, {
          ok: true,
          models: all.map((m) => ({ ...m, enabled: !service.isDisabled(m.id) })),
          options: { reasoningEffort: [...OPTIONS.reasoningEffort], reasoningEfforts: OPTIONS.reasoningEfforts.map((e) => ({ ...e })) },
          effort: optionalServiceCall(service, "resolveEffort"),
          disabledModels: service.getRuntime().disabledModels,
          enabledCount: service.getEnabledModels().length,
        });
        return;
      }

      if (path.endsWith("/models/toggle") && request.method === "POST") {
        const body = await readJsonBody(request);
        const id = typeof body?.id === "string" ? body.id : "";
        if (!id.trim()) { send(400, { ok: false, error: "缺少模型 id" }); return; }
        if (body?.enabled !== undefined && typeof body.enabled !== "boolean") {
          throw new RequestBodyError("enabled 必须是布尔值");
        }
        const result = await service.setModelEnabled(id, body?.enabled !== false);
        const all = service.getModels();
        send(200, {
          ok: true,
          models: all.map((m) => ({ ...m, enabled: !service.isDisabled(m.id) })),
          ...result,
          enabledCount: service.getEnabledModels().length,
        });
        return;
      }

      if (path.endsWith("/config") && request.method === "POST") {
        const body = await readJsonBody(request);
        // 与 service 共用同一套规则；先完成整个 patch 的校验，再做探测/缓存失效等副作用。
        const patch = normalizeRuntimePatch(body, { strict: true, allowedKeys: PANEL_CONFIG_KEYS });
        await service.saveRuntime(patch);
        if (patch.cdpPort !== undefined || patch.orcatermExe !== undefined) {
          service.bumpCdpCache?.();
        }
        send(200, {
          ok: true,
          config: service.getPublicRuntime(),
          effort: optionalServiceCall(service, "resolveEffort"),
          effortNotice: optionalServiceCall(service, "getEffortNotice"),
        });
        return;
      }

      if (path.endsWith("/credential/save") && request.method === "POST") {
        const body = await readJsonBody(request);
        if (body?.kind !== "session" && body?.kind !== "console") {
          throw new RequestBodyError("凭证类型必须是 session 或 console");
        }
        if (body.kind === "session" && typeof body.cookie !== "string") {
          throw new RequestBodyError("cookie 必须是字符串");
        }
        if (body.kind === "console" && (typeof body.uin !== "string" || typeof body.skey !== "string")) {
          throw new RequestBodyError("uin 和 skey 必须是字符串");
        }
        await service.saveCredential({
          kind: body.kind,
          cookie: body?.cookie,
          uin: body?.uin,
          skey: body?.skey,
        });
        send(200, { ok: true });
        return;
      }

      if (path.endsWith("/credential/clear") && request.method === "POST") {
        send(200, await service.clearCredential());
        return;
      }

      if (path.endsWith("/cdp/launch") && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await service.launchCdp({
          restart: body?.restart === true,
          confirmRestart: body?.confirmRestart === true,
        });
        send(200, { ok: result.ok === true, ...result });
        return;
      }

      if (path.endsWith("/sources")) {
        const d = await service.detectDesktop();
        send(200, {
          ok: true,
          enabled: d.enabled,
          bins: d.paths.bins.map((p) => ({ path: p, found: Boolean(d.oauth && d.oauth.source === p) })),
          cookieFiles: d.paths.cookies.map((p) => ({ path: p, found: Boolean(d.cookies && d.cookies.path === p) })),
          desktopCookieNames: d.cookies?.names || [],
          oauth: d.oauth
            ? { userId: d.oauth.userId, accountType: d.oauth.accountType, exp: d.oauth.exp, hasRefresh: Boolean(d.oauth.refreshToken) }
            : null,
        });
        return;
      }

      if (path.endsWith("/quota")) {
        try {
          send(200, { ok: true, quota: await service.fetchQuota() });
        } catch (error) {
          send(200, { ok: false, error: publicErrorMessage(error) });
        }
        return;
      }

      if (path.endsWith("/profile")) {
        try {
          send(200, { ok: true, profile: await service.fetchProfile() });
        } catch (error) {
          send(200, { ok: false, error: publicErrorMessage(error) });
        }
        return;
      }

      if (path.endsWith("/diag") && request.method === "POST") {
        const body = await readJsonBody(request);
        if (body?.model !== undefined && typeof body.model !== "string") {
          throw new RequestBodyError("model 必须是字符串");
        }
        const result = await service.testModel(body?.model);
        send(200, result);
        return;
      }

      if (path.endsWith("/usage/reset") && request.method === "POST") {
        await service.usage.reset();
        send(200, { ok: true });
        return;
      }

      send(404, { ok: false, error: "not found" });
    } catch (error) {
      const badRequest = isRuntimeConfigError(error) || error instanceof RequestBodyError;
      send(badRequest ? 400 : 500, { ok: false, error: publicErrorMessage(error) });
    }
  };
}
