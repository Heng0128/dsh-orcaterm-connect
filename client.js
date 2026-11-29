/**
 * OrcaTerm Connect 设置面板（浏览器侧）。
 *
 * 通过 /api/orcaterm-connect/* 与 Host 通信，提供：
 *   - 凭证：自动探测结果、手动粘贴 __Secure-ot_session、控制台 uin+skey
 *   - 模型：默认模型、备用模型、逐模型启用/停用、连通性测试
 *   - 行为：推理强度、思考显示、工具、图片、重试、超时、裁剪
 *   - 用量：本地调用统计
 */
window.__ModuleLoader__.load({
  id: 'dsh-orcaterm-connect',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;

    const API = 'api/orcaterm-connect';
    /** 与 service.js 的 PROXY_DEAD_TTL_MS（5 分钟）保持一致，只用于文案。 */
    const PROXY_DEAD_MIN = 5;
    /** 默认值同 service.js 的 defaultRuntime()，避免首屏渲染与归一化后的远端值跳变。 */
    const CONFIG_DRAFT_DEFAULTS = {
      cdpPort: '9223',
      orcatermExe: '',
      proxy: 'auto',
      maxRetries: '2',
      connectTimeoutMs: '60000',
      streamTotalTimeoutMs: '240000',
      streamHardTimeoutMs: '1800000',
      streamIdleTimeoutMs: '120000',
      titleTimeoutMs: '15000',
      contextTrimChars: '0',
      contextWindow: '262144',
    };

    /**
     * 配置字段的可访问名称：与 Row 可见 label 一致。
     * 输入框统一用 aria-label 关联（各视图可能同时挂载，避免全局 id 冲突），
     * 屏幕阅读器读到的名字与肉眼看到的行标签逐字相同。
     */
    const CONFIG_FIELD_LABELS = {
      cdpPort: 'CDP 端口',
      orcatermExe: 'OrcaTerm 路径',
      proxy: '出站代理',
      maxRetries: '失败重试次数',
      connectTimeoutMs: '响应头超时（毫秒）',
      streamTotalTimeoutMs: '流总超时（毫秒）',
      streamHardTimeoutMs: '流硬顶（毫秒）',
      streamIdleTimeoutMs: '流空闲超时（毫秒）',
      titleTimeoutMs: '标题超时（毫秒）',
      contextTrimChars: '历史裁剪阈值（字符）',
      contextWindow: '上下文窗口（token）',
    };

    /**
     * 数字配置字段的合法范围，必须与 service.js 的 normalizeInteger 约束一致：
     * maxRetries / contextTrimChars 下界 0；流超时三项（streamTotalTimeoutMs / streamHardTimeoutMs /
     * streamIdleTimeoutMs）下界 0 且 0 = 不限制；connectTimeoutMs / titleTimeoutMs / contextWindow 下界 1；
     * connectTimeoutMs / 流超时三项 / titleTimeoutMs 上界取 service.js 的 MAX_TIMER_MS（2_147_483_647），
     * 其余到安全整数上限。
     */
    const NUMERIC_CONFIG_LIMITS = {
      maxRetries: { min: 0, max: Number.MAX_SAFE_INTEGER },
      connectTimeoutMs: { min: 1, max: 2_147_483_647 },
      streamTotalTimeoutMs: { min: 0, max: 2_147_483_647 },
      streamHardTimeoutMs: { min: 0, max: 2_147_483_647 },
      streamIdleTimeoutMs: { min: 0, max: 2_147_483_647 },
      titleTimeoutMs: { min: 1, max: 2_147_483_647 },
      contextTrimChars: { min: 0, max: Number.MAX_SAFE_INTEGER },
      contextWindow: { min: 1, max: Number.MAX_SAFE_INTEGER },
    };

    /** cdpPort 不在 NUMERIC_CONFIG_LIMITS，但同为整数语义，草稿校验时并入。 */
    function numericConfigLimits(field) {
      if (field === 'cdpPort') return { min: 1, max: 65535 };
      return NUMERIC_CONFIG_LIMITS[field] ?? null;
    }

    /** 整数文本预检：只接受十进制整数写法，拒绝 1e3 / 0x10 / 1.0 / Infinity 等被 Number 静默改写的输入。 */
    const INTEGER_TEXT = /^[+-]?\d+$/;

    /**
     * proxy 本地预检，规则对齐 service.js normalizeProxy（约 159-172 行）：
     * auto / none / direct，或补全 http:// 后能解析出 hostname 的 HTTP(S) URL。
     * 非法地址在本地就判为「配置未保存」，避免打到服务端才返回 400。
     */
    function normalizeProxyDraft(raw) {
      const proxy = String(raw ?? '').trim();
      if (!proxy) return { ok: false, value: '' };
      if (proxy === 'auto' || proxy === 'none' || proxy === 'direct') return { ok: true, value: proxy };
      try {
        const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(proxy) ? proxy : `http://${proxy}`);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) {
          return { ok: true, value: proxy };
        }
      } catch {
        // 解析失败：落到 invalid 分支给出提示。
      }
      return { ok: false, value: proxy };
    }

    /**
     * 草稿字段归一化，规则与 service.js 的提交校验保持一致：
     * 数字字段要求非空白且在 min..max 内的安全整数；字符串字段 trim 后非空（orcatermExe 允许清空）。
     * 返回 { patch, invalid, reason }：非法输入不静默丢弃，由调用方 toast 提示并回落到旧值。
     */
    function normalizeConfigDraft(field, raw) {
      const text = String(raw ?? '');
      const limits = numericConfigLimits(field);
      if (limits) {
        const trimmed = text.trim();
        // 先做十进制整数语法预检，再交给 Number：避免科学计数法 / 十六进制 / 小数被静默改写。
        if (trimmed !== '' && INTEGER_TEXT.test(trimmed)) {
          const value = Number(trimmed);
          if (Number.isSafeInteger(value) && value >= limits.min && value <= limits.max) {
            return { patch: { [field]: value }, invalid: false };
          }
        }
        return {
          patch: null,
          invalid: true,
          reason: `${field} 需要 ${limits.min}..${limits.max} 范围内的整数，已恢复原值`,
        };
      }
      if (field === 'proxy') {
        const proxy = normalizeProxyDraft(raw);
        if (proxy.ok) return { patch: { proxy: proxy.value }, invalid: false };
        return {
          patch: null,
          invalid: true,
          reason: 'proxy 必须是 auto、none、direct 或有效的 HTTP(S) 代理地址，已恢复原值',
        };
      }
      const value = text.trim();
      if (!value && field !== 'orcatermExe') {
        return { patch: null, invalid: true, reason: `${field} 不能为空，已恢复原值` };
      }
      return { patch: { [field]: value }, invalid: false };
    }

    /**
     * 按 key 串行执行任务：同键后到者排队（不丢弃、不并行），前序失败不阻断后续。
     * 配置保存与配置提交都按字段入队，替代原先共享运行键导致的静默去重。
     */
    function enqueueSerial(queueMap, key, task) {
      const prev = queueMap.current.get(key) ?? Promise.resolve();
      const next = prev.catch(() => {}).then(task);
      queueMap.current.set(key, next);
      const cleanup = () => {
        if (queueMap.current.get(key) === next) queueMap.current.delete(key);
      };
      next.then(cleanup, cleanup);
      // 事件回调通常不 await 返回值，这里显式挂一个空拒绝处理，
      // 避免队列任务将来新增抛错逻辑时产生 unhandled rejection（调用方仍收到原 promise）。
      next.catch(() => {});
      return next;
    }

    function apiUrl(path) {
      const base = new URL(API + '/', document.baseURI);
      return new URL(path, base).toString();
    }

    async function api(path, options = {}) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeout ?? 60000);
      try {
        const res = await fetch(apiUrl(path), {
          credentials: 'same-origin',
          ...options,
          signal: controller.signal,
          headers: {
            ...(options.body ? { 'content-type': 'application/json' } : {}),
            ...(options.headers ?? {}),
          },
        });
        const text = await res.text();
        let payload;
        try {
          payload = text ? JSON.parse(text) : undefined;
        } catch {
          throw new Error(`响应不是合法 JSON（HTTP ${res.status}）`);
        }
        if (!res.ok) throw new Error(payload?.error ?? `HTTP ${res.status}`);
        return payload;
      } finally {
        clearTimeout(timer);
      }
    }

    /**
     * 主题：跟随宿主（DSH 黑底白字）。
     * 全部走宿主 `--dsw-alias-*` 主题 token（与 Theme.listTokens 一致）；
     * 兜底色取暗色友好值——宿主没定义 token 时也不会出现「白底白字」。
     */
    const CSS = `
/* ══ 设计令牌层 ══════════════════════════════════════════════════════════════
   颜色：优先宿主 DSH 的 --dsw-alias-* 主题变量，缺失即回落「黑底浅字」。
        铁律不变：文字色与背景色必须成对取自本层，绝不把宿主的浅色表面变量与
        亮色文字变量拼用——那是黑主题下白底白字的成因。
   字号：三级刻度 --oc-fs-lg(14) / --oc-fs-md(12.5) / --oc-fs-sm(11.5)，
        层级只靠这三档拉开，不再出现 11/11.5/12/12.5/13/13.5 混排。
   字重：600 组标题与数字 / 500 行标签与模型名 / 400 说明正文。
   行高：正文统一 1.55。
   ══════════════════════════════════════════════════════════════════════════ */
.oc-wrap {
  /* 让原生控件（select 弹层 / number 微调 / 滚动条）按深色渲染，避免系统级白底 */
  color-scheme: dark;
  display: flex; flex-direction: column; gap: 30px; padding: 6px 2px 36px;
  color: var(--oc-fg);
  --oc-fg: var(--dsw-alias-label-primary, #e6e8ec);
  --oc-fg-dim: var(--dsw-alias-label-secondary, #9aa4b2);
  --oc-fg-faint: var(--dsw-alias-label-tertiary, #8a94a6);
  --oc-surface: rgba(255,255,255,.05);
  --oc-surface-hover: rgba(255,255,255,.075);
  --oc-surface-active: rgba(255,255,255,.13);
  --oc-surface-sunken: rgba(0,0,0,.16);
  --oc-border: var(--dsw-alias-border-l1, rgba(148,163,184,.28));
  --oc-border-strong: var(--dsw-alias-border-l2, rgba(148,163,184,.55));
  /* 可编辑控件的默认描边单独一档：比发丝线重、比 hover 轻，保证输入框边界可辨 */
  --oc-field-border: var(--dsw-alias-border-l1, rgba(148,163,184,.38));
  --oc-hairline: rgba(255,255,255,.07);
  --oc-accent: var(--dsw-alias-brand-primary, #5b96ff);
  /* 主按钮文字专用：深色主题直接用品牌色（4.9:1），浅色主题需压深才够 4.5:1 */
  --oc-accent-ink: var(--oc-accent);
  --oc-ok: var(--dsw-alias-state-success-primary, #3ecf8e);
  --oc-warn: var(--dsw-alias-state-warn-primary, #f0b429);
  /* 危险动作（会结束用户进程 / 断开会话）专用色，仅用于二次确认后的按钮 */
  --oc-danger: var(--dsw-alias-state-error-primary, #ff6b6b);
  --oc-danger-ink: #ffb3ad;
  --oc-knob: var(--dsw-alias-label-primary, #eef2f8);
  /* 条形轨道单独一档：比 --oc-surface 重，保证在深底上能与面板底色拉开 1.5:1 以上 */
  --oc-track: rgba(255,255,255,.18);
  --oc-ring: rgba(91,150,255,.34);
  --oc-layer: var(--dsw-alias-bg-overlay, #171a21);
  --oc-option-bg: #14181f;
  --oc-option-fg: #e6e8ec;
  --oc-fs-lg: 14px; --oc-fs-md: 12.5px; --oc-fs-sm: 11.5px;
  --oc-lh: 1.55;
  --oc-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  scrollbar-width: thin; scrollbar-color: var(--oc-border-strong) transparent;
}
/* 宿主切浅色主题时的兜底：表面改为黑色低透明度叠加，强调色转深，浅底上不出现浅字。
   宿主提供了 --dsw-alias-* 时仍以宿主为准。 */
@media (prefers-color-scheme: light) {
  .oc-wrap {
    /* 浅色宿主下原生控件按浅色渲染，避免 input / select 内部出现深色块 */
    color-scheme: light;
    /* 浅色主题下 dim / faint 必须拉开两档，否则二级说明与三级占位同色，层次会塌 */
    --oc-fg-dim: var(--dsw-alias-label-secondary, #414c5a);
    --oc-fg-faint: var(--dsw-alias-label-tertiary, #5f6a78);
    --oc-surface: rgba(0,0,0,.04);
    --oc-surface-hover: rgba(0,0,0,.07);
    --oc-surface-active: rgba(0,0,0,.1);
    --oc-surface-sunken: rgba(0,0,0,.03);
    /* 浅底上的轨道必须压暗才看得见，浅灰在 #f4f5f7 上等于消失 */
    --oc-track: rgba(0,0,0,.22);
    /* 浅底上必须换成暗色描边，否则沿用深色主题的浅灰边框会彻底看不见 */
    --oc-border: var(--dsw-alias-border-l1, rgba(15,23,42,.24));
    --oc-border-strong: var(--dsw-alias-border-l2, rgba(15,23,42,.42));
    --oc-field-border: var(--dsw-alias-border-l2, rgba(15,23,42,.4));
    --oc-hairline: rgba(0,0,0,.08);
    --oc-accent: var(--dsw-alias-brand-primary, #2563eb);
    --oc-accent-ink: #1a45be;
    --oc-accent-ink: color-mix(in srgb, var(--oc-accent) 74%, #000000);
    --oc-ok: var(--dsw-alias-state-success-primary, #0f8a5f);
    --oc-warn: var(--dsw-alias-state-warn-primary, #a16207);
    --oc-danger: var(--dsw-alias-state-error-primary, #d92d20);
    --oc-danger-ink: var(--dsw-alias-state-error-primary, #a4262c);
    --oc-knob: var(--dsw-alias-label-primary, #f4f7fb);
    --oc-layer: var(--dsw-alias-bg-overlay, #ffffff);
    --oc-option-bg: #ffffff;
    --oc-option-fg: #1b1f27;
  }
}

/* ── 组：标题 + 发丝分隔线 + 留白。区块不再是「圆角卡片 + 阴影」的模板件 ── */
.oc-group { display: flex; flex-direction: column; }
.oc-group-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding-bottom: 10px; border-bottom: 1px solid var(--oc-border); }
.oc-group-heading { min-width: 0; }
.oc-group-title { margin: 0; font-size: var(--oc-fs-lg); font-weight: 600; line-height: 1.35; letter-spacing: -.004em; color: var(--oc-fg); }
/* 组头右侧状态与标题同高：行高对齐 14px*1.35=18.9px，两者顶部对齐后中心线重合（实测 0px） */
.oc-group-head > .oc-state { line-height: calc(var(--oc-fs-lg) * 1.35); }
.oc-group-desc { margin: 6px 0 0; font-size: var(--oc-fs-sm); font-weight: 400; line-height: var(--oc-lh); color: var(--oc-fg-dim); max-width: 78ch; }
.oc-group-body { display: flex; flex-direction: column; }
.oc-group-body > .oc-card,
.oc-group-body > .oc-bars,
.oc-group-body > .oc-actions,
.oc-group-body > .oc-diag,
.oc-group-body > .oc-mono { margin-top: 14px; }

/* ── 行：左标签右控件，行间发丝线；末行不留线，交给下一组的组头线 ──
   用 grid 而非 flex：标签与控件同处第 1 行并按中心线对齐，说明文字独占第 2 行。
   flex + align-items:center 会把控件对齐到「标签+说明」整块的中线，带说明的行控件
   就会比标签低 10px 左右，视觉上控件像悬在标签下方。 */
.oc-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; column-gap: 20px; row-gap: 3px; padding: 11px 0; border-bottom: 1px solid var(--oc-hairline); }
.oc-group-body > .oc-row:last-child { border-bottom: 0; }
/* 主体拆成网格项：display:contents 让 label / hint 直接参与行的网格 */
.oc-row > .oc-row-main { display: contents; }
.oc-row .oc-label { grid-column: 1; grid-row: 1; min-width: 0; }
.oc-row .oc-hint { grid-column: 1; grid-row: 2; margin-top: 0; }
.oc-row .oc-row-ctl { grid-column: 2; grid-row: 1; align-self: center; display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.oc-row-stack { grid-template-columns: minmax(0, 1fr); }
.oc-row-stack .oc-row-ctl { grid-column: 1; grid-row: 3; justify-content: flex-start; }

.oc-label { font-size: var(--oc-fs-md); font-weight: 500; line-height: var(--oc-lh); color: var(--oc-fg); }
.oc-hint { font-size: var(--oc-fs-sm); font-weight: 400; line-height: var(--oc-lh); color: var(--oc-fg-dim); margin-top: 3px; max-width: 74ch; }
.oc-value { font-size: var(--oc-fs-md); line-height: var(--oc-lh); color: var(--oc-fg-dim); font-variant-numeric: tabular-nums; font-feature-settings: 'tnum' 1; }
.oc-mono { font-family: var(--oc-mono); font-size: 11.5px; line-height: var(--oc-lh); color: var(--oc-fg-dim); background: var(--oc-surface-sunken); border: 1px solid var(--oc-hairline); border-radius: 8px; padding: 11px 13px; max-height: 260px; overflow: auto; white-space: pre-wrap; word-break: break-all; }

/* ── 按钮：常态 / 悬停 / 按下 / 聚焦 / 禁用 / 主次 ── */
.oc-btn { border: 1px solid var(--oc-border); background: var(--oc-surface); color: var(--oc-fg); border-radius: 7px; padding: 5px 12px; font-size: 12px; font-weight: 500; font-family: inherit; line-height: 1.5; cursor: pointer; transition: background-color .12s ease, border-color .12s ease, color .12s ease; }
.oc-btn:hover:not(:disabled) { background: var(--oc-surface-hover); border-color: var(--oc-border-strong); }
.oc-btn:active:not(:disabled) { background: var(--oc-surface-active); }
.oc-btn:focus-visible { outline: 2px solid var(--oc-accent); outline-offset: 2px; }
.oc-btn:disabled { opacity: .45; cursor: not-allowed; }
.oc-btn-primary { color: var(--oc-accent-ink); border-color: var(--oc-accent); background: rgba(91,150,255,.16); }
.oc-btn-primary:hover:not(:disabled) { background: rgba(91,150,255,.26); border-color: var(--oc-accent); }
.oc-btn-primary:active:not(:disabled) { background: rgba(91,150,255,.34); }
.oc-btn-primary:disabled { background: rgba(91,150,255,.1); border-color: var(--oc-border); }
/* 危险动作按钮：只在「已确认」这一态出现，用红色描边 + 淡红底把不可撤销性说清楚 */
.oc-btn-danger { color: var(--oc-danger-ink); border-color: var(--oc-danger); background: rgba(255,107,107,.14); }
.oc-btn-danger:hover:not(:disabled) { background: rgba(255,107,107,.22); border-color: var(--oc-danger); }
.oc-btn-danger:active:not(:disabled) { background: rgba(255,107,107,.3); }
.oc-btn-danger:focus-visible { outline: 2px solid var(--oc-danger); outline-offset: 2px; }
/* 次级文字操作：无边框、无底色，只在 hover / focus 时浮出 */
.oc-link { border: 0; background: none; padding: 2px 0; font-family: inherit; font-size: var(--oc-fs-sm); font-weight: 500; line-height: var(--oc-lh); color: var(--oc-fg-dim); cursor: pointer; text-decoration: underline; text-decoration-color: var(--oc-border-strong); text-underline-offset: 3px; transition: color .12s ease, text-decoration-color .12s ease; }
.oc-link:hover:not(:disabled) { color: var(--oc-fg); text-decoration-color: currentColor; }
.oc-link:focus-visible { outline: 2px solid var(--oc-accent); outline-offset: 3px; border-radius: 2px; }
.oc-link:disabled { opacity: .45; cursor: not-allowed; }
.oc-actions { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; padding: 13px 0 0; }

@supports (background: color-mix(in srgb, red 10%, transparent)) {
  .oc-btn-primary { background: color-mix(in srgb, var(--oc-accent) 18%, transparent); }
  .oc-btn-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--oc-accent) 28%, transparent); }
  .oc-btn-primary:active:not(:disabled) { background: color-mix(in srgb, var(--oc-accent) 36%, transparent); }
  .oc-btn-danger { background: color-mix(in srgb, var(--oc-danger) 14%, transparent); }
  .oc-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--oc-danger) 24%, transparent); }
  .oc-btn-danger:active:not(:disabled) { background: color-mix(in srgb, var(--oc-danger) 32%, transparent); }
  .oc-bar-fill { background: color-mix(in srgb, var(--oc-accent) 82%, transparent); }
  .oc-toast-ok .oc-toast-icon { background: color-mix(in srgb, var(--oc-ok) 18%, transparent); border-color: color-mix(in srgb, var(--oc-ok) 60%, transparent); }
  .oc-toast-warn .oc-toast-icon { background: color-mix(in srgb, var(--oc-warn) 18%, transparent); border-color: color-mix(in srgb, var(--oc-warn) 60%, transparent); }
  .oc-input:focus, .oc-select:focus { box-shadow: 0 0 0 2px color-mix(in srgb, var(--oc-accent) 34%, transparent); }
}

/* ── 输入框 / 下拉：底色用与宿主底色天然兼容的半透明白，文字跟随主题前景 ── */
.oc-input { width: 100%; border: 1px solid var(--oc-field-border); background: var(--oc-surface); color: var(--oc-fg); border-radius: 7px; padding: 6px 9px; font-size: 12px; font-family: inherit; line-height: 1.5; transition: background-color .12s ease, border-color .12s ease; }
.oc-input::placeholder { color: var(--oc-fg-faint); opacity: 1; }
.oc-input:hover:not(:disabled) { border-color: var(--oc-border-strong); }
.oc-input:focus-visible { outline: 2px solid var(--oc-accent); outline-offset: 1px; border-color: var(--oc-accent); }
.oc-input:disabled, .oc-select:disabled { opacity: 1; color: var(--oc-fg-faint); background: var(--oc-surface-sunken); cursor: not-allowed; }
.oc-input[type="number"] { font-variant-numeric: tabular-nums; }
.oc-input[type="number"]::-webkit-inner-spin-button, .oc-input[type="number"]::-webkit-outer-spin-button { opacity: .45; }
.oc-input:-webkit-autofill, .oc-input:-webkit-autofill:hover, .oc-input:-webkit-autofill:focus { -webkit-text-fill-color: var(--oc-fg); caret-color: var(--oc-fg); -webkit-box-shadow: 0 0 0 1000px var(--oc-layer) inset; border-color: var(--oc-border-strong); }
.oc-select { border: 1px solid var(--oc-field-border); background-color: var(--oc-surface); color: var(--oc-fg); border-radius: 7px; padding: 4px 24px 4px 8px; font-size: 12px; font-family: inherit; line-height: 1.5; max-width: 220px; cursor: pointer; appearance: none; -webkit-appearance: none; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%239aa4b2' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E"); background-repeat: no-repeat; background-position: right 8px center; transition: background-color .12s ease, border-color .12s ease; }
.oc-select:hover:not(:disabled) { border-color: var(--oc-border-strong); background-color: var(--oc-surface-hover); }
.oc-select:focus-visible { outline: 2px solid var(--oc-accent); outline-offset: 1px; border-color: var(--oc-accent); }
/* 原生下拉弹层单独定色，不依赖系统或宿主的 color-scheme */
.oc-select option, .oc-select optgroup { background-color: var(--oc-option-bg); color: var(--oc-option-fg); }

/* ── 开关：关闭态灰槽 + 次级前景滑块；开启态品牌槽 + 主题前景滑块并加描边 ── */
.oc-toggle { position: relative; width: 34px; height: 19px; border-radius: 999px; border: 1px solid var(--oc-border-strong); background: var(--oc-surface); cursor: pointer; padding: 0; flex: 0 0 auto; transition: background-color .15s ease, border-color .15s ease; }
.oc-toggle::after { content: ''; position: absolute; top: 2px; left: 2px; width: 13px; height: 13px; border-radius: 50%; background: var(--oc-fg-dim); box-shadow: 0 0 0 1px rgba(0,0,0,.3); transition: transform .15s ease, background-color .15s ease; }
.oc-toggle:hover:not(:disabled) { border-color: var(--oc-accent); }
.oc-toggle:focus-visible { outline: 2px solid var(--oc-accent); outline-offset: 2px; }
.oc-toggle:disabled { opacity: .45; cursor: not-allowed; }
.oc-toggle-on { background: var(--oc-accent); border-color: var(--oc-accent); }
.oc-toggle-on::after { transform: translateX(15px); background: var(--oc-knob); box-shadow: 0 0 0 1px rgba(0,0,0,.45); }

/* ── 状态：圆点 + 中性文字，不用大色块标签 ── */
.oc-state { display: inline-flex; align-items: center; gap: 6px; font-size: var(--oc-fs-sm); font-weight: 400; line-height: 1.5; color: var(--oc-fg-dim); white-space: nowrap; font-variant-numeric: tabular-nums; flex: 0 0 auto; }
/* 圆点：加一圈极淡内描边，浅底上也能定住边缘，不至于糊进背景 */
.oc-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--oc-fg-faint); flex: 0 0 auto; box-shadow: inset 0 0 0 1px rgba(0,0,0,.22); }
.oc-dot-ok { background: var(--oc-ok); }
.oc-dot-warn { background: var(--oc-warn); }

/* ── 卡片：只保留给模型列表这类可交互集合，无阴影 ── */
.oc-card { border: 1px solid var(--oc-border); border-radius: 10px; background: var(--oc-surface-sunken); overflow: hidden; }
.oc-card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 11px 14px; border-bottom: 1px solid var(--oc-hairline); }
.oc-card-title { font-size: var(--oc-fs-md); font-weight: 600; line-height: 1.35; color: var(--oc-fg); }
.oc-card-count { font-size: var(--oc-fs-sm); color: var(--oc-fg-dim); font-variant-numeric: tabular-nums; }

/* ── 模型清单：紧凑行式，mono 模型名 + 次级元信息，右侧状态点与开关 ── */
.oc-mlist { display: flex; flex-direction: column; }
/* 同样用 grid：开关与「模型名」这一行对齐，而不是对齐到名字+元信息整块的中线 */
.oc-mrow { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; column-gap: 14px; row-gap: 1px; padding: 8px 14px 8px 12px; border-left: 2px solid transparent; transition: background-color .12s ease, border-color .12s ease; }
.oc-mrow + .oc-mrow { border-top: 1px solid var(--oc-hairline); }
.oc-mrow:hover { background: var(--oc-surface-hover); }
.oc-mrow-on { border-left-color: var(--oc-accent); }
.oc-mrow > .oc-mrow-main { display: contents; }
.oc-mrow .oc-mono-name { grid-column: 1; grid-row: 1; min-width: 0; font-family: var(--oc-mono); font-size: 12px; font-weight: 500; line-height: 1.4; color: var(--oc-fg); letter-spacing: -.01em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oc-mrow:not(.oc-mrow-on) .oc-mono-name { color: var(--oc-fg-dim); }
.oc-mrow .oc-meta { grid-column: 1; grid-row: 2; min-width: 0; font-size: var(--oc-fs-sm); font-weight: 400; line-height: 1.5; color: var(--oc-fg-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oc-mrow .oc-mrow-ctl { grid-column: 2; grid-row: 1; align-self: center; display: flex; align-items: center; gap: 10px; }
.oc-diag { display: flex; gap: 8px; align-items: baseline; font-size: var(--oc-fs-sm); line-height: var(--oc-lh); color: var(--oc-fg-dim); font-variant-numeric: tabular-nums; word-break: break-word; }

/* ── 最近一次调用：徽章行 + 字段表 + 可折叠原始字段 ── */
.oc-tags { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 12px; }
.oc-tag { display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 8px; border: 1px solid var(--oc-hairline); border-radius: 999px; background: var(--oc-surface-sunken); font-size: 11px; line-height: 1; color: var(--oc-fg-dim); }
.oc-tag b { font-weight: 500; color: var(--oc-fg); font-family: var(--oc-mono); font-size: 11px; }
.oc-tag-accent { color: var(--oc-fg); border-color: var(--oc-fg-dim); }
.oc-kv { display: grid; grid-template-columns: 7.5em minmax(0, 1fr); gap: 7px 14px; margin-top: 14px; font-size: var(--oc-fs-sm); line-height: var(--oc-lh); }
.oc-kv-k { color: var(--oc-fg-dim); }
.oc-kv-v { color: var(--oc-fg); word-break: break-word; font-variant-numeric: tabular-nums; }
.oc-kv-v-code { font-family: var(--oc-mono); font-size: 11.5px; word-break: break-all; }
/* 窄面板（设置区常被挤到 ~460px）：键值改为上下两行，长 cid 不挤压可用宽度 */
@media (max-width: 520px) {
  .oc-kv { grid-template-columns: minmax(0, 1fr); gap: 2px; }
  .oc-kv-k { margin-top: 8px; }
  .oc-kv-k:first-child { margin-top: 0; }
}
.oc-details { margin-top: 14px; }
.oc-details > summary { cursor: pointer; font-size: var(--oc-fs-sm); color: var(--oc-fg-dim); list-style: none; }
.oc-details > summary::-webkit-details-marker { display: none; }
.oc-details > summary::before { content: '▸ '; }
.oc-details[open] > summary::before { content: '▾ '; }
.oc-details > summary:hover { color: var(--oc-fg); }

/* ── 用量：极简水平条形 + 右对齐数字 ── */
.oc-stats { display: flex; flex-direction: column; }
.oc-stat { display: flex; align-items: baseline; justify-content: space-between; gap: 18px; padding: 11px 0; border-bottom: 1px solid var(--oc-hairline); }
.oc-stat-label { font-size: var(--oc-fs-md); font-weight: 500; line-height: var(--oc-lh); color: var(--oc-fg); }
.oc-stat-fig { display: flex; align-items: baseline; gap: 6px; font-variant-numeric: tabular-nums; font-feature-settings: 'tnum' 1; }
.oc-num { font-size: var(--oc-fs-md); font-weight: 600; color: var(--oc-fg); }
.oc-unit { font-size: var(--oc-fs-sm); color: var(--oc-fg-dim); }
.oc-sub { font-size: var(--oc-fs-sm); color: var(--oc-fg-dim); margin-left: 4px; }
.oc-bars { display: flex; flex-direction: column; gap: 11px; }
.oc-bar-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 3px 12px; }
.oc-bar-name { font-family: var(--oc-mono); font-size: 11.5px; line-height: 1.5; color: var(--oc-fg-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oc-bar-num { font-size: var(--oc-fs-sm); line-height: 1.5; color: var(--oc-fg-dim); text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.oc-bar { grid-column: 1 / -1; height: 4px; border-radius: 999px; background: var(--oc-track); overflow: hidden; }
.oc-bar-fill { height: 100%; border-radius: 999px; background: var(--oc-accent); }

/* ── 载入态 ── */
.oc-loading { padding: 18px 0; font-size: var(--oc-fs-sm); line-height: var(--oc-lh); color: var(--oc-fg-dim); }

/* ── 手动刷新失败：常驻错误条（toast 6 秒消失后仍可重试/关闭） ── */
.oc-refresh-error { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; margin-bottom: 18px; padding: 9px 12px; border: 1px solid var(--oc-warn); border-radius: 8px; background: rgba(240,180,41,.1); font-size: var(--oc-fs-sm); line-height: var(--oc-lh); color: var(--oc-fg); }
.oc-refresh-error-text { flex: 1 1 auto; min-width: 200px; word-break: break-word; }

/* ── toast（左下浮层）与弹窗骨架 ── */
.oc-toast { position: fixed; right: 22px; bottom: 22px; z-index: 9999; display: flex; gap: 10px; align-items: flex-start; max-width: 380px; padding: 12px 14px; border-radius: 10px; border: 1px solid var(--oc-border-strong); background: var(--oc-layer); color: var(--oc-fg); box-shadow: 0 8px 30px rgba(0,0,0,.4); }
.oc-toast-icon { flex: 0 0 auto; width: 18px; height: 18px; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 700; border: 1px solid var(--oc-border-strong); color: var(--oc-fg); background: var(--oc-surface); }
.oc-toast-ok .oc-toast-icon { color: var(--oc-ok); border-color: var(--oc-ok); background: rgba(62,207,142,.18); }
.oc-toast-warn .oc-toast-icon { color: var(--oc-warn); border-color: var(--oc-warn); background: rgba(240,180,41,.18); }
.oc-toast-title { font-size: var(--oc-fs-md); font-weight: 600; line-height: 1.4; flex: 1 1 auto; color: var(--oc-fg); }
.oc-toast-detail { font-size: var(--oc-fs-sm); line-height: var(--oc-lh); margin-top: 6px; color: var(--oc-fg-dim); word-break: break-word; }
.oc-toast .oc-btn { padding: 1px 7px; font-size: var(--oc-fs-sm); }

.oc-scrim { position: fixed; inset: 0; z-index: 9998; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,.55); }
.oc-dialog { min-width: 320px; max-width: min(680px, 92vw); max-height: 82vh; overflow: auto; padding: 18px 20px; border-radius: 12px; border: 1px solid var(--oc-border-strong); background: var(--oc-layer); color: var(--oc-fg); box-shadow: 0 18px 48px rgba(0,0,0,.55); }
.oc-dialog-title { font-size: var(--oc-fs-lg); font-weight: 600; line-height: 1.35; color: var(--oc-fg); margin-bottom: 10px; }
.oc-dialog .oc-btn { margin-top: 12px; }

/* 滚动条 */
.oc-wrap::-webkit-scrollbar, .oc-wrap *::-webkit-scrollbar { width: 10px; height: 10px; }
.oc-wrap::-webkit-scrollbar-track, .oc-wrap *::-webkit-scrollbar-track { background: transparent; }
.oc-wrap::-webkit-scrollbar-thumb, .oc-wrap *::-webkit-scrollbar-thumb { background: var(--oc-border-strong); border-radius: 999px; border: 2px solid transparent; background-clip: content-box; }
.oc-wrap::-webkit-scrollbar-thumb:hover, .oc-wrap *::-webkit-scrollbar-thumb:hover { background: var(--oc-accent); background-clip: content-box; }

`;

    function Toggle({ checked, onChange, label }) {
      return h('button', {
        type: 'button',
        className: 'oc-toggle' + (checked ? ' oc-toggle-on' : ''),
        role: 'switch',
        'aria-checked': checked,
        'aria-label': label,
        title: label,
        onClick: () => onChange(!checked),
      });
    }

    /** 分组容器：组标题 + 发丝线 + 留白，取代原先「每块都是圆角卡片」。 */
    function Group({ title, desc, meta, children }) {
      return h('section', { className: 'oc-group' },
        h('div', { className: 'oc-group-head' },
          h('div', { className: 'oc-group-heading' },
            h('h3', { className: 'oc-group-title' }, title),
            desc ? h('p', { className: 'oc-group-desc' }, desc) : null,
          ),
          meta ?? null,
        ),
        h('div', { className: 'oc-group-body' }, children),
      );
    }

    /** 状态圆点：颜色只落在 6px 圆点上，文字保持中性色。 */
    function StateDot({ state, text }) {
      return h('span', { className: 'oc-state' },
        h('span', { className: 'oc-dot' + (state ? ' oc-dot-' + state : '') }),
        text ? h('span', null, text) : null,
      );
    }

    function Row({ label, hint, children, meta, stack, htmlFor }) {
      return h('div', { className: 'oc-row' + (stack ? ' oc-row-stack' : '') },
        h('div', { className: 'oc-row-main' },
          // 控件有稳定 id 时用真 label 建立 for/id 关联，否则保持纯文本标题。
          htmlFor
            ? h('label', { className: 'oc-label', htmlFor }, label)
            : h('div', { className: 'oc-label' }, label),
          hint ? h('div', { className: 'oc-hint' }, hint) : null,
        ),
        children ?? meta
          ? h('div', { className: 'oc-row-ctl' }, children ?? meta)
          : null,
      );
    }

    function Toast({ toast, onClose }) {
      if (!toast) return null;
      // role=status 隐含 aria-live=polite：保存/失败反馈能被屏幕阅读器自动播报。
      return h('div', { className: `oc-toast oc-toast-${toast.kind}`, role: 'status', 'aria-live': 'polite' },
        h('div', { className: 'oc-toast-icon' }, toast.kind === 'ok' ? '✓' : '!'),
        h('div', null,
          h('div', { className: 'oc-toast-title' }, toast.title),
          toast.detail ? h('div', { className: 'oc-toast-detail' }, toast.detail) : null,
        ),
        h('button', { type: 'button', className: 'oc-btn', onClick: onClose }, '×'),
      );
    }

    /** ISO 时间 → 本地 `YYYY-MM-DD HH:mm:ss`，避免面板里直出 ISO 串。 */
    function stamp(iso) {
      const d = iso ? new Date(iso) : null;
      if (!d || Number.isNaN(d.getTime())) return String(iso ?? '');
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }

    /**
     * imageSkipped 是 { reason, name? } 数组（index.js noteCall 记录，messages.js collectImageFiles 产出），
     * 直接插值会渲染成 [object Object]。这里按已知原因归组成「标签 数量」，未知原因并入「其他」。
     */
    // 顺序即优先级：单张超限的 publicMessage 会被 messages.js 包成「读取附件失败：单张超过 10MB…」，
    // 因此更具体的「单张过大」必须排在「读取失败」之前，否则会被吞进读取失败。
    const IMAGE_SKIP_CATEGORIES = [
      ['模型不支持', /不支持图片识别/],
      ['格式不支持', /不支持的图片格式|格式不匹配/],
      ['单张过大', /单张超过\s*10\s*MB/],
      ['总量过大', /总量超过\s*50\s*MB/i],
      ['超量', /数量超过\s*10\s*张/],
      ['收集失败', /收集图片失败/],
      ['读取失败', /读取附件失败|没有 attachment/],
    ];

    function summarizeImageSkipped(skipped) {
      const list = Array.isArray(skipped) ? skipped : [];
      if (list.length === 0) return '';
      const counts = new Map();
      for (const item of list) {
        const reason = typeof item?.reason === 'string' ? item.reason : '';
        let label = '未知原因';
        if (reason) {
          label = '其他';
          for (const [name, pattern] of IMAGE_SKIP_CATEGORIES) {
            if (pattern.test(reason)) { label = name; break; }
          }
        }
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
      const parts = [...counts].map(([label, count]) => `${label} ${count}`);
      return `跳过 ${list.length} 张（${parts.join('、')}）`;
    }

    /**
     * 「最近一次调用」：把 diag 的结构化字段直出。
     *
     * 原先整块 JSON.stringify 需要用户自己读字段名，这里拆成徽章 + 字段表，
     * 重点标出 cid 隔离状态（purpose / parentCid），原始字段折叠保留以便排查。
     */
    function LastCall({ call, toolShape }) {
      const purposeText = call.purpose === 'session-title'
        ? '会话标题（辅助请求）'
        : call.purpose || '对话';
      const sourceText = {
        options: 'DSH 显式传入 sessionId',
        session: 'Agent 会话 id',
        fallback: '内容哈希兜底',
      }[call.cidSource] || call.cidSource || '—';
      const contextText = call.contextTrimmed
        ? `已裁剪 · ${call.contextBeforeChars ?? '—'} → ${call.contextAfterChars ?? '—'} 字符 · 丢弃 ${call.contextDropped ?? 0} 条`
        : `未触发 · ${call.contextAfterChars ?? '—'} 字符`;
      const skippedSummary = summarizeImageSkipped(call.imageSkipped);
      const imageCount = call.imageCount ?? 0;
      const imageText = imageCount > 0 || skippedSummary
        ? `${imageCount} 张${skippedSummary ? ` · ${skippedSummary}` : ''}`
        : '无';

      const fields = [
        ['模型', call.model || '—', false],
        ['用途', purposeText, false],
        ['会话 ID', call.cid || '—', true],
        [
          '会话隔离',
          call.cidIsolated ? `已派生辅助 cid · 父会话 ${call.parentCid || '—'}` : '主对话 · 未派生',
          false,
        ],
        ['会话来源', sourceText, false],
        ['请求规模', `${call.promptChars ?? 0} 字符 · ${call.messageCount ?? 0} 条消息 · ${call.toolCount ?? 0} 个工具`, false],
        ['上下文', contextText, false],
        ['图片', imageText, false],
        ['工具续轮', call.isToolFollowUp ? '是' : '否', false],
        ['重试上限', String(call.maxRetries ?? 0), false],
        ['凭证', `${call.credentialSource || '—'}${call.credentialDegraded ? ' · 降级' : ''}`, false],
        ['上游代理', call.upstreamProxy || 'direct', true],
        // 宿主工具数组结构指纹（首轮采样，进程内常驻）：用来确认宿主传的是扁平还是嵌套 function 形态。
        ...(toolShape
          ? [[
            '宿主工具结构',
            `${toolShape.shape || 'unknown'} · 共 ${toolShape.total ?? '—'} 个 · 丢弃 ${toolShape.dropped ?? 0} · 首键 ${(toolShape.firstKeys || []).join(',') || '—'}`,
            true,
          ]]
          : []),
      ];

      return h('div', null,
        h('div', { className: 'oc-tags' },
          h('span', { className: 'oc-tag oc-tag-accent' }, '模型 ', h('b', null, call.model || '—')),
          h('span', { className: 'oc-tag' }, '用途 ', h('b', null, call.purpose || 'chat')),
          call.cidIsolated
            ? h('span', { className: 'oc-tag oc-tag-accent' }, 'cid 已隔离')
            : h('span', { className: 'oc-tag' }, 'cid 主对话'),
          call.isToolFollowUp ? h('span', { className: 'oc-tag' }, '工具续轮') : null,
          call.credentialDegraded ? h('span', { className: 'oc-tag' }, '凭证降级') : null,
        ),
        h('div', { className: 'oc-kv' },
          fields.flatMap(([k, v, code]) => [
            h('div', { key: `k-${k}`, className: 'oc-kv-k' }, k),
            h('div', { key: `v-${k}`, className: 'oc-kv-v' + (code ? ' oc-kv-v-code' : '') }, v),
          ]),
        ),
        h('details', { className: 'oc-details' },
          h('summary', null, '原始字段'),
          h('div', { className: 'oc-mono' }, JSON.stringify(call, null, 2)),
        ),
      );
    }

    function Settings() {
      const [status, setStatus] = useState(null);
      // 首屏 / 手动刷新失败时记录错误，让「正在读取状态…」死路变成可重试的错误态。
      const [statusError, setStatusError] = useState(null);
      const [busyCount, setBusyCount] = useState(0);
      const busy = busyCount > 0;
      const [toast, setToast] = useState(null);
      const [cookieDraft, setCookieDraft] = useState('');
      const [uinDraft, setUinDraft] = useState('');
      const [skeyDraft, setSkeyDraft] = useState('');
      const [configDrafts, setConfigDrafts] = useState({ ...CONFIG_DRAFT_DEFAULTS });
      // 宿主未上报的配置字段：显示默认值时不掩盖「没上报」这个事实，集中提示一次。
      const [missingConfigFields, setMissingConfigFields] = useState([]);
      const [diag, setDiag] = useState(null);
      const [testModel, setTestModel] = useState('');
      // 「关闭并重启」两步确认：armed 时按钮变为确认态，再点一次才真正下发 restart+confirm
      const [restartArmed, setRestartArmed] = useState(false);
      const toastTimer = useRef(null);
      const armTimer = useRef(null);
      const mounted = useRef(true);
      const refreshRequest = useRef(0);
      // 进行中的网络快照：并发 refresh 共享同一 Promise，同一时刻最多一次重量级 snapshot。
      const refreshInFlight = useRef(null);
      const activeRuns = useRef(new Map());
      const editingConfig = useRef(new Set());
      const savingConfig = useRef(new Set());
      // 草稿的权威镜像：异步提交在途时用户继续输入，finally 与排队任务都能读到最新值。
      const configDraftsRef = useRef({ ...CONFIG_DRAFT_DEFAULTS });
      // 字段级串行队列：保存（POST）与提交（校验+保存）各自独立，不同字段互不影响。
      const configSaveTails = useRef(new Map());
      const configCommitTails = useRef(new Map());

      const showToast = useCallback((kind, title, detail) => {
        if (!mounted.current) return;
        clearTimeout(toastTimer.current);
        setToast({ kind, title, detail });
        toastTimer.current = setTimeout(() => setToast(null), 6000);
      }, []);

      /** 草稿写入统一入口：同步更新权威 ref 与渲染 state，避免闭包读到过期草稿。 */
      const applyConfigDrafts = useCallback((updater) => {
        const next = typeof updater === 'function' ? updater(configDraftsRef.current) : updater;
        configDraftsRef.current = next;
        // 卸载后只维护权威 ref，不再触发渲染；队列任务在挂载期间读到的仍是同一份 ref。
        if (mounted.current) setConfigDrafts(next);
      }, []);

      const syncConfigDrafts = useCallback((nextCfg = {}) => {
        const remote = {
          cdpPort: String(nextCfg.cdpPort ?? CONFIG_DRAFT_DEFAULTS.cdpPort),
          orcatermExe: String(nextCfg.orcatermExe ?? CONFIG_DRAFT_DEFAULTS.orcatermExe),
          proxy: String(nextCfg.proxy ?? CONFIG_DRAFT_DEFAULTS.proxy),
          maxRetries: String(nextCfg.maxRetries ?? CONFIG_DRAFT_DEFAULTS.maxRetries),
          connectTimeoutMs: String(nextCfg.connectTimeoutMs ?? CONFIG_DRAFT_DEFAULTS.connectTimeoutMs),
          streamTotalTimeoutMs: String(nextCfg.streamTotalTimeoutMs ?? CONFIG_DRAFT_DEFAULTS.streamTotalTimeoutMs),
          streamHardTimeoutMs: String(nextCfg.streamHardTimeoutMs ?? CONFIG_DRAFT_DEFAULTS.streamHardTimeoutMs),
          streamIdleTimeoutMs: String(nextCfg.streamIdleTimeoutMs ?? CONFIG_DRAFT_DEFAULTS.streamIdleTimeoutMs),
          titleTimeoutMs: String(nextCfg.titleTimeoutMs ?? CONFIG_DRAFT_DEFAULTS.titleTimeoutMs),
          contextTrimChars: String(nextCfg.contextTrimChars ?? CONFIG_DRAFT_DEFAULTS.contextTrimChars),
          contextWindow: String(nextCfg.contextWindow ?? CONFIG_DRAFT_DEFAULTS.contextWindow),
        };
        // 缺省回退到默认值是为了首屏不跳变，但「宿主没上报」要如实暴露，不能静默。
        const missing = Object.keys(remote).filter((field) => nextCfg[field] == null);
        if (mounted.current) {
          setMissingConfigFields((prev) => (
            prev.length === missing.length && prev.every((field, index) => field === missing[index])
              ? prev
              : missing
          ));
        }
        const prev = configDraftsRef.current;
        const next = { ...prev };
        let changed = false;
        for (const field of Object.keys(remote)) {
          if (!editingConfig.current.has(field) && next[field] !== remote[field]) {
            next[field] = remote[field];
            changed = true;
          }
        }
        if (changed) applyConfigDrafts(() => next);
      }, [applyConfigDrafts]);

      const refresh = useCallback(async () => {
        // 已有在途快照时直接复用：N 个字段并发保存只会触发一次 /status。
        if (refreshInFlight.current) return refreshInFlight.current;
        const request = ++refreshRequest.current;
        const run = (async () => {
          try {
            const data = await api('status');
            if (!mounted.current || request !== refreshRequest.current) return null;
            setStatus(data);
            setStatusError(null);
            syncConfigDrafts(data?.config ?? {});
            return data;
          } catch (error) {
            if (mounted.current && request === refreshRequest.current) {
              setStatusError(error?.message ?? String(error));
              showToast('warn', '状态读取失败', error?.message ?? String(error));
            }
            return null;
          }
        })();
        refreshInFlight.current = run;
        try {
          return await run;
        } finally {
          if (refreshInFlight.current === run) refreshInFlight.current = null;
        }
      }, [showToast, syncConfigDrafts]);

      useEffect(() => {
        mounted.current = true;
        refresh();
        return () => {
          mounted.current = false;
          refreshRequest.current += 1;
          // 单飞指针与本次挂载绑定：清空后重挂载必须重新发起 /status，而不是复用已被作废的在途快照。
          // 旧 run 的 finally 用恒等比较（refreshInFlight.current === run），不会误清新挂载的指针。
          refreshInFlight.current = null;
          clearTimeout(toastTimer.current);
          if (armTimer.current) clearTimeout(armTimer.current);
        };
      }, [refresh]);

      const cfg = status?.config ?? {};
      const cfgRef = useRef(cfg);
      cfgRef.current = cfg;
      const models = cfg.models ?? [];
      const cred = status?.credential ?? {};

      /**
       * 档位按「当前模型能力」渲染：efforts 由后端（service.js 单点定义）随模型目录下发。
       * 单档模型（如混元4 仅 high）只显示静态档位，不提供下拉，避免用户选到不支持的值。
       */
      const effortNames = new Map((cfg.options?.reasoningEfforts ?? []).map((item) => [item.id, item.name]));
      const effortLabel = (id) => effortNames.get(id) ?? id;
      const currentModelMeta = models.find((m) => m.id === cfg.model) ?? null;
      const declaredEfforts = Array.isArray(currentModelMeta?.efforts) ? currentModelMeta.efforts : [];
      // 模型未声明档位（老后端/自定义模型）时回落到全局枚举，保持可操作，不假装「单档」。
      const currentEfforts = declaredEfforts.length
        ? declaredEfforts
        : (cfg.options?.reasoningEffort ?? []);
      // 只有「确知仅一档」才渲染静态文本；未知档位不能伪装成固定档而吞掉控件。
      const currentEffortFixed = currentEfforts.length === 1;
      const effortSelectId = 'oc-reasoning-effort';
      // 生效档位优先级：该模型的显式配置 > 模型默认档 > 历史全局档 > 列表首项。
      const configuredEffort = cfg.reasoningEffortByModel?.[cfg.model];
      const currentEffort = (() => {
        if (currentEfforts.includes(configuredEffort)) return configuredEffort;
        if (currentEfforts.includes(currentModelMeta?.defaultEffort)) return currentModelMeta.defaultEffort;
        if (currentEfforts.includes(cfg.reasoningEffort)) return cfg.reasoningEffort;
        return currentEfforts[0] ?? cfg.reasoningEffort ?? '';
      })();
      const saveEffort = (value) => saveConfig({
        reasoningEffortByModel: { ...(cfg.reasoningEffortByModel ?? {}), [cfg.model]: value },
      });

      async function run(key, fn) {
        if (activeRuns.current.has(key)) return null;
        activeRuns.current.set(key, true);
        setBusyCount((count) => count + 1);
        try {
          const result = await fn();
          return mounted.current ? result : null;
        } catch (error) {
          if (mounted.current) showToast('warn', '操作失败', error?.message ?? String(error));
          return null;
        } finally {
          activeRuns.current.delete(key);
          if (mounted.current) setBusyCount((count) => Math.max(0, count - 1));
        }
      }

      /**
       * 配置保存：按 patch 的首个字段串行入队。同字段后到者排队而不是被共享运行键去重，
       * 不同字段并发执行；每批保存完成后同步远端配置并刷新状态。
       */
      async function saveConfig(patch) {
        const field = Object.keys(patch)[0];
        const key = field ? `config:${field}` : 'config';
        return enqueueSerial(configSaveTails, key, async () => {
          setBusyCount((count) => count + 1);
          let result = null;
          try {
            result = await api('config', { method: 'POST', body: JSON.stringify(patch) });
          } catch (error) {
            if (mounted.current) showToast('warn', '操作失败', error?.message ?? String(error));
          } finally {
            if (mounted.current) setBusyCount((count) => Math.max(0, count - 1));
          }
          if (result) {
            showToast('ok', '已保存');
            if (result.config) syncConfigDrafts(result.config);
            await refresh();
          }
          return result;
        });
      }

      function updateConfigDraft(field, value) {
        editingConfig.current.add(field);
        applyConfigDrafts((prev) => ({ ...prev, [field]: value }));
      }

      /**
       * 执行一次字段提交。submittedRaw 是开始提交时的草稿快照：
       * 成功（或本地校验失败）时只有草稿仍等于该快照才回写并清除编辑态；
       * 提交在途期间的新输入会原样保留，等下次 blur/Enter（或排队任务）继续提交；
       * POST 失败时不清空输入、不清除编辑态，用户可直接重试。
       */
      async function performConfigCommit(field) {
        // 排队期间可能已被前一个任务提交并清除编辑态：此时直接结束，避免重复 POST。
        if (!editingConfig.current.has(field)) return null;
        const submittedRaw = configDraftsRef.current[field];
        let result = null;
        let postFailed = false;
        try {
          const normalized = normalizeConfigDraft(field, submittedRaw);
          if (!normalized.patch) {
            if (normalized.invalid) showToast('warn', '配置未保存', normalized.reason);
          } else {
            const limits = numericConfigLimits(field);
            const current = cfgRef.current[field] ?? CONFIG_DRAFT_DEFAULTS[field];
            // cdpPort / 数字字段统一转 Number 再比较，避免字符串型远端值造成同值重复提交。
            const currentValue = limits ? Number(current) : current;
            if (normalized.patch[field] !== currentValue) {
              result = await saveConfig(normalized.patch);
              postFailed = !result;
            }
          }
        } catch (error) {
          postFailed = true;
          if (mounted.current) showToast('warn', '操作失败', error?.message ?? String(error));
        }
        if (postFailed) {
          // 网络/服务端失败：输入与编辑态都保留，输入框维持用户刚填的内容等待重试。
          return result;
        }
        if (configDraftsRef.current[field] === submittedRaw) {
          editingConfig.current.delete(field);
          const value = result?.config?.[field] ?? cfgRef.current[field] ?? CONFIG_DRAFT_DEFAULTS[field];
          applyConfigDrafts((prev) => ({ ...prev, [field]: String(value) }));
        }
        return result;
      }

      /**
       * 字段级提交入口：同一字段的 blur/Enter 串行排队，后到者执行时按最新草稿处理，
       * 既不丢弃也不回滚用户最新输入；不同字段使用独立队列，可并发落盘。
       */
      function commitConfigDraft(field) {
        if (!editingConfig.current.has(field)) return undefined;
        if (savingConfig.current.has(field)) {
          // 在途重复提交给出可见反馈，明确「不丢、稍后按最新输入处理」的语义。
          showToast('warn', '正在保存配置', '新提交已排队，将在当前保存完成后按最新输入处理');
        }
        return enqueueSerial(configCommitTails, field, async () => {
          savingConfig.current.add(field);
          try {
            return await performConfigCommit(field);
          } finally {
            savingConfig.current.delete(field);
          }
        });
      }

      /** 数字字段输入：本地 draft 即时回显，blur / Enter 才走 commitConfigDraft 校验提交。 */
      function numericDraftProps(field, extra = {}) {
        return {
          className: 'oc-input',
          type: 'number',
          'aria-label': CONFIG_FIELD_LABELS[field] ?? field,
          ...extra,
          value: configDrafts[field],
          onChange: (e) => updateConfigDraft(field, e.target.value),
          onBlur: () => commitConfigDraft(field),
          onKeyDown: (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitConfigDraft(field);
              e.currentTarget.blur();
            }
          },
        };
      }

      async function toggleModel(id, enabled) {
        const result = await run('toggle', () => api('models/toggle', { method: 'POST', body: JSON.stringify({ id, enabled }) }));
        if (result) {
          setStatus((prev) => ({ ...prev, config: { ...prev.config, ...result, models: result.models } }));
        }
      }

      async function saveCookie() {
        const cookie = cookieDraft.trim();
        if (!cookie) { showToast('warn', '请先粘贴内容'); return; }
        const result = await run('cookie', () => api('credential/save', { method: 'POST', body: JSON.stringify({ kind: 'session', cookie }) }));
        if (result) {
          showToast('ok', '凭证已保存');
          setCookieDraft('');
          await refresh();
        }
      }

      async function saveConsole() {
        const uin = uinDraft.trim();
        const skey = skeyDraft.trim();
        if (!uin || !skey) { showToast('warn', '请填写 uin 与 skey'); return; }
        const result = await run('console', () => api('credential/save', { method: 'POST', body: JSON.stringify({ kind: 'console', uin, skey }) }));
        if (result) {
          showToast('ok', '控制台凭证已保存');
          setUinDraft('');
          setSkeyDraft('');
          await refresh();
        }
      }

      async function clearCred() {
        const result = await run('clear', () => api('credential/clear', { method: 'POST' }));
        if (result) { showToast('ok', '已清除本地凭证'); await refresh(); }
      }

      /**
       * 启动 / 关闭并重启。
       * 关键：restart 会结束用户正在使用的 OrcaTerm（会话会断），必须先两步确认，
       * 且只有第二次点击才带 confirmRestart=true 下发；确认态 8 秒无操作自动撤销。
       */
      async function launchCdp(restart) {
        if (restart) {
          if (!restartArmed) {
            setRestartArmed(true);
            if (armTimer.current) clearTimeout(armTimer.current);
            armTimer.current = setTimeout(() => setRestartArmed(false), 8000);
            return;
          }
          if (armTimer.current) clearTimeout(armTimer.current);
          setRestartArmed(false);
        }
        const result = await run('launch', () => api('cdp/launch', {
          method: 'POST',
          body: JSON.stringify({ restart, confirmRestart: restart === true }),
          timeout: 90000,
        }));
        if (!result) return;
        if (result.ok) {
          const tried = Array.isArray(result.tried) && result.tried.length > 1
            ? `（依次试了 ${result.tried.length} 个变体）` : '';
          const handed = result.status === 'handedOff'
            ? '（端口由已存在的实例提供：启动前后进程差集里没出现新的 OrcaTerm 进程，未结束任何进程）'
            : '';
          const launchedPids = Array.isArray(result.pids) && result.pids.length > 0
            ? result.pids
            : (Number.isInteger(result.pid) && result.pid > 0 ? [result.pid] : []);
          const pidText = result.status === 'launched' && launchedPids.length > 0
            ? `（本次启动的进程 PID ${launchedPids.join('、')}）`
            : '';
          // 端口开了不等于登录态可用：启动后实测读不到有效活 token 时，如实提示而不是报喜。
          const detail = result.warning
            ? result.warning
            : `端口 ${result.port} 可用${tried}${pidText}${handed}。`;
          showToast(
            result.warning ? 'warn' : 'ok',
            result.status === 'already' ? '调试端口已就绪' : 'OrcaTerm 已启动，调试端口已打开',
            detail,
          );
        } else if (result.status === 'needConfirm') {
          showToast('warn', '需要二次确认', result.detail ?? '「关闭并重启」会断开当前会话，请确认后再执行。');
        } else if (result.status === 'runningWithoutCdp') {
          showToast('warn', 'OrcaTerm 正在运行，但调试端口没开', result.detail ?? '请手动退出 OrcaTerm 后重试，或点「关闭并重启」并确认（会断开会话）。');
        } else if (result.status === 'killFailed') {
          showToast('warn', '无法关闭 OrcaTerm', result.detail ?? '请手动退出后重试。');
        } else {
          showToast('warn', 'CDP 端口没开起来', result.detail ?? result.status);
        }
        await refresh();
      }

      async function runTest() {
        const model = testModel || cfg.model;
        const result = await run('diag', () => api('diag', { method: 'POST', body: JSON.stringify({ model }) }));
        if (result) {
          setDiag(result);
          showToast(result.ok ? 'ok' : 'warn', result.ok ? `连通正常（${result.latencyMs}ms）` : '连通失败', result.error ?? result.answerPreview ?? null);
        }
      }

      if (!status) {
        // 失败不再是死路：保留 toast，同时给出持久错误信息与「重试」（复用 refresh）。
        return h('div', { className: 'oc-wrap' },
          h(Toast, { toast, onClose: () => setToast(null) }),
          statusError
            ? h('div', { className: 'oc-loading' },
                h('div', null, `状态读取失败：${statusError}`),
                h('button', { type: 'button', className: 'oc-btn', onClick: () => refresh() }, '重试'),
              )
            : h('div', { className: 'oc-loading' }, '正在读取状态…'),
        );
      }

      const sources = status.sources ?? {};
      const oauth = sources.oauth ?? null;
      const cdp = sources.cdp ?? {};
      const launch = status.cdpLaunch ?? {};
      const chain = Array.isArray(status.credentialChain) ? status.credentialChain : [];

      const eff = status.proxy?.effective;
      const reach = status.proxy?.reachable;
      const proxyDown = Boolean(eff) && reach?.ok === false;
      const enabledModels = models.filter((m) => !cfg.disabledModels?.includes(m.id));
      const enabledCount = enabledModels.length;
      const usageModels = (status.usage?.models ?? []).slice(0, 5);
    // 调用类型拆分：标题这类旁路请求不计入「对话」，否则今日调用次数会虚高。
    const purposeCount = (name) => (status.usage?.purposes ?? []).find((p) => p.purpose === name)?.n ?? 0;
    const chatCalls = purposeCount('chat');
    const titleCalls = purposeCount('session-title');
    const testCalls = purposeCount('test');
      const usageMax = usageModels.reduce((max, m) => Math.max(max, m.n ?? 0), 0) || 1;

      return h('div', { className: 'oc-wrap' },
        h(Toast, { toast, onClose: () => setToast(null) }),

        // 手动刷新失败（已有状态可显示）时给出常驻错误条：toast 消失后仍可重试或关闭；成功后清除。
        statusError
          ? h('div', { className: 'oc-refresh-error', role: 'alert' },
              h('span', { className: 'oc-refresh-error-text' }, `状态刷新失败：${statusError}`),
              h('button', { type: 'button', className: 'oc-btn', onClick: () => refresh() }, '重试'),
              h('button', { type: 'button', className: 'oc-link', onClick: () => setStatusError(null) }, '关闭'),
            )
          : null,

        missingConfigFields.length > 0
          ? h('div', { className: 'oc-hint' },
              `配置提示：宿主未上报 ${missingConfigFields.map((field) => CONFIG_FIELD_LABELS[field] ?? field).join('、')}，输入框暂显示本地默认值；保存后会按显示值写入。`,
            )
          : null,

        h(Group, {
          title: '凭证',
          desc: '默认自动读取本机 OrcaTerm 桌面端登录态（CDP 活 token 优先，data.bin OAuth 兜底）。活 token 由桌面端自行轮换；data.bin 的加密 refresh token 无法直接续期，失效时需重新读取 CDP 或在 OrcaTerm 里重新登录。',
          meta: h(StateDot, { state: cred.present ? 'ok' : 'warn', text: cred.present ? `已配置 · ${cred.mode}` : '未配置' }),
        },
          h(Row, { label: '获取方式', hint: 'auto 自动探测；desktop 只用桌面端；session 只用网页 Cookie；console 只用 uin+skey' },
            h('select', {
              className: 'oc-select',
              'aria-label': '获取方式',
              value: cfg.authMode ?? 'auto',
              onChange: (e) => saveConfig({ authMode: e.target.value }),
            }, ['auto', 'desktop', 'session', 'console'].map((m) => h('option', { key: m, value: m }, m))),
          ),
          h(Row, { label: '自动读取桌面端登录态', hint: '读取 %APPDATA%/com.orcaterm-desktop*.app/data.bin' },
            h(Toggle, { checked: cfg.desktopAuth !== false, onChange: (v) => saveConfig({ desktopAuth: v }) }),
          ),

          oauth
            ? h(Row, {
                label: '桌面端账号',
                hint: `userId ${oauth.userId || '未知'} · ${oauth.accountType || '未知账号类型'} · 过期时间 ${oauth.exp ? new Date(oauth.exp * 1000).toLocaleString() : '未知'} · ${oauth.hasRefreshToken ? '有 refresh token' : '无 refresh token'}`,
                meta: h(StateDot, { state: 'ok', text: '已探测' }),
              })
            : h(Row, {
                label: '桌面端登录态',
                hint: (sources.bins ?? []).map((b) => b.path).join('；') || '未找到',
                meta: h(StateDot, { state: 'warn', text: '未探测到' }),
              }),

          h(Row, {
            label: 'CDP 活 token',
            hint: cdp.available
              ? `端口 ${cdp.port ?? 9223} · ${cdp.source || '未知来源'}${cdp.exp ? ` · 过期 ${new Date(cdp.exp * 1000).toLocaleString()}` : ''}`
              : `端口 ${cdp.port ?? 9223} 未开。此时会退回 data.bin OAuth；若其加密 refresh token 无法续期，活 token 过期后需重新打开 CDP 或在 OrcaTerm 里重新登录。点下方「启动 OrcaTerm」可一键开端口`,
            meta: h(StateDot, { state: cdp.available ? 'ok' : 'warn', text: cdp.available ? '可用' : '不可用' }),
          }),

          h(Row, {
            label: '启动 OrcaTerm（打开 CDP 调试端口）',
            hint: (launch.launchSupported === false ? '一键启动目前仅支持 Windows（WebView2 桌面端）。' : '点「启动」：自动检测安装位置并带 CDP 端口拉起 OrcaTerm，不用手动配环境变量；当前版本不接受启动参数时会自动换下一个变体试。') +
              (launch.appRunning
                ? ` OrcaTerm 正在运行（${(launch.running ?? []).join('、') || '未知进程'}）${launch.available ? ' · 调试端口已开' : ' · 调试端口未开：调试端口只在启动时生效，需先退出 OrcaTerm 再点「启动」'}` +
                  (launch.available ? '' : '；「关闭并重启」会结束正在运行的 OrcaTerm（当前终端会话会断开），需二次确认。')
                : launch.available ? '' : ' · OrcaTerm 未运行'),
          },
            h('button', { type: 'button', className: 'oc-btn oc-btn-primary', disabled: busy || launch.launchSupported === false, onClick: () => launchCdp(false) }, '启动'),
            h('button', {
              type: 'button',
              className: restartArmed ? 'oc-btn oc-btn-danger' : 'oc-btn',
              disabled: busy || launch.launchSupported === false,
              title: restartArmed ? '再点一次将结束 OrcaTerm 进程，当前会话会断开' : '会结束 OrcaTerm 进程，需二次确认',
              onClick: () => launchCdp(true),
            }, restartArmed ? '确认重启（会断开当前会话）' : '关闭并重启'),
          ),

          h(Row, { label: 'CDP 端口', hint: '环境变量 ORCATERM_CDP_PORT 优先级更高；改端口后重新点「启动」生效' },
            h('input', {
              className: 'oc-input',
              style: { maxWidth: 100 },
              type: 'number',
              min: 1,
              max: 65535,
              'aria-label': CONFIG_FIELD_LABELS.cdpPort,
              value: configDrafts.cdpPort,
              onChange: (e) => updateConfigDraft('cdpPort', e.target.value),
              onBlur: () => commitConfigDraft('cdpPort'),
              onKeyDown: (e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitConfigDraft('cdpPort');
                  e.currentTarget.blur();
                }
              },
            }),
          ),

          h(Row, { label: 'OrcaTerm 路径', hint: (launch.installations && launch.installations.length > 0 ? `自动检测到：${launch.installations.map((i) => i.path).join('；')}` : '留空自动检测（注册表卸载键 + 运行中进程）；便携安装请手动填写 exe 路径') },
            h('input', {
              className: 'oc-input',
              style: { maxWidth: 300 },
              placeholder: '留空自动检测',
              'aria-label': CONFIG_FIELD_LABELS.orcatermExe,
              value: configDrafts.orcatermExe,
              onChange: (e) => updateConfigDraft('orcatermExe', e.target.value),
              onBlur: () => commitConfigDraft('orcatermExe'),
              onKeyDown: (e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitConfigDraft('orcatermExe');
                  e.currentTarget.blur();
                }
              },
            }),
          ),

          chain.length > 0
            ? h(Row, {
                label: '候选链',
                hint: chain.map((c, i) => `${i + 1}. ${c.mode}（${c.source}）${c.cooledDown ? ' · 冷却中' : ''}`).join(' → '),
              })
            : null,

          h(Row, { label: '手动粘贴 __Secure-ot_session', stack: true },
            h('input', {
              className: 'oc-input',
              placeholder: 'orcaterm.ai 站点下的 __Secure-ot_session',
              'aria-label': '手动粘贴 __Secure-ot_session',
              value: cookieDraft,
              onChange: (e) => setCookieDraft(e.target.value),
            }),
            h('button', { type: 'button', className: 'oc-btn', disabled: busy, onClick: saveCookie }, '保存'),
          ),

          h(Row, {
            label: '控制台 Cookie（uin + skey）',
            hint: 'console（uin + skey）是权限较宽的腾讯云控制台会话，只在确有需要时使用；请优先自动读取桌面端 token/session。',
            stack: true,
          },
            h('input', { className: 'oc-input', style: { maxWidth: 130 }, placeholder: 'uin', 'aria-label': '控制台 Cookie（uin + skey）uin', value: uinDraft, onChange: (e) => setUinDraft(e.target.value) }),
            h('input', { className: 'oc-input', style: { maxWidth: 180 }, placeholder: 'skey', 'aria-label': '控制台 Cookie（uin + skey）skey', value: skeyDraft, onChange: (e) => setSkeyDraft(e.target.value) }),
            h('button', { type: 'button', className: 'oc-btn', disabled: busy, onClick: saveConsole }, '保存'),
          ),

          h('div', { className: 'oc-actions' },
            h('button', { type: 'button', className: 'oc-link', disabled: busy, onClick: clearCred }, '清除本地凭证'),
            h('button', { type: 'button', className: 'oc-link', disabled: busy, onClick: () => refresh() }, '刷新状态'),
          ),
        ),

        h(Group, {
          title: '网络',
          desc: '上游请求（对话 / 续期）经哪个代理出站。fake-ip DNS + 系统代理的机器必须走代理；auto 探测到的系统代理传输失败时可自动直连，显式代理默认 fail-closed。',
          meta: h(StateDot, {
            state: proxyDown ? 'warn' : eff ? 'ok' : 'warn',
            text: !eff ? '直连' : proxyDown ? `生效：${eff} · 代理不可达` : `生效：${eff}`,
          }),
        },
          h(Row, {
            label: '出站代理',
            hint: 'auto = 跟随系统代理（环境变量 ORCATERM_PROXY 可覆盖）；none = 直连；也可填 http://127.0.0.1:7897 指定代理。auto 探测到的系统代理传输失败可自动直连；显式 URL（含 auto 下 ORCATERM_PROXY 覆盖）默认 fail-closed，不会静默绕过。',
          },
            h('input', {
              className: 'oc-input',
              style: { maxWidth: 220 },
              placeholder: 'auto / none / http://127.0.0.1:7897',
              'aria-label': CONFIG_FIELD_LABELS.proxy,
              value: configDrafts.proxy,
              onChange: (e) => updateConfigDraft('proxy', e.target.value),
              onBlur: () => commitConfigDraft('proxy'),
              onKeyDown: (e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitConfigDraft('proxy');
                  e.currentTarget.blur();
                }
              },
            }),
          ),
          proxyDown
            ? h('div', { className: 'oc-hint', style: { marginTop: 10 } },
              `代理端口连不上（${reach.error}）。auto 探测到的系统代理传输失败时可自动直连；显式 URL（含 auto 下 ORCATERM_PROXY 覆盖）不会静默绕过。` +
                (status.proxy?.autoDirectUntil ? `当前处于自动直连冷却，${PROXY_DEAD_MIN} 分钟内不再尝试该代理。` : '请检查代理软件与地址。') +
                '若本机走 fake-ip，直连同样会失败——请启动代理软件（Clash/mihomo 等），或在上方把出站代理设为 none（不走 fake-ip 时）。',
            )
            : null,
        ),

        h(Group, { title: '模型', desc: '停用后不会出现在 DSH 的模型选择器里。' },
          h(Row, { label: '默认模型' },
            h('select', {
              className: 'oc-select',
              'aria-label': '默认模型',
              value: cfg.model ?? '',
              onChange: (e) => saveConfig({ model: e.target.value }),
            }, enabledModels.map((m) => h('option', { key: m.id, value: m.id }, `${m.name}（${m.id}）`))),
          ),
          h(Row, { label: '备用模型', hint: '主模型彻底失败时自动切换；留空不降级。' },
            h('select', {
              className: 'oc-select',
              'aria-label': '备用模型',
              value: cfg.fallbackModel ?? '',
              onChange: (e) => saveConfig({ fallbackModel: e.target.value }),
            },
              h('option', { value: '' }, '（不降级）'),
              enabledModels.map((m) => h('option', { key: m.id, value: m.id }, m.name)),
            ),
          ),
          h('div', { className: 'oc-card' },
            h('div', { className: 'oc-card-head' },
              h('div', { className: 'oc-card-title' }, '可用模型'),
              h('span', { className: 'oc-card-count' }, `${enabledCount}/${models.length} 已启用`),
            ),
            h('div', { className: 'oc-mlist' },
              models.map((m) => {
                const on = !cfg.disabledModels?.includes(m.id);
                return h('div', { key: m.id, className: 'oc-mrow' + (on ? ' oc-mrow-on' : '') },
                  h('div', { className: 'oc-mrow-main' },
                    h('div', { className: 'oc-mono-name' }, m.id),
                    h('div', { className: 'oc-meta' },
                      m.name +
                        (m.noVision ? ' · 无视觉能力' : '') +
                        (Array.isArray(m.efforts) && m.efforts.length
                          ? m.efforts.length <= 1
                            ? ` · 固定 ${effortLabel(m.efforts[0])}`
                            : ` · 档位 ${m.efforts.map(effortLabel).join('/')}`
                          : '')),
                  ),
                  h('div', { className: 'oc-mrow-ctl' },
                    h('span', { className: 'oc-dot' + (on ? ' oc-dot-ok' : '') }),
                    h(Toggle, { checked: on, onChange: (v) => toggleModel(m.id, v), label: m.name }),
                  ),
                );
              }),
            ),
          ),
          h(Row, { label: '连通性测试', stack: true },
            h('select', {
              className: 'oc-select',
              'aria-label': '连通性测试',
              value: testModel,
              onChange: (e) => setTestModel(e.target.value),
            },
              h('option', { value: '' }, '选择要测试的模型'),
              enabledModels.map((m) => h('option', { key: m.id, value: m.id }, m.name)),
            ),
            h('button', { type: 'button', className: 'oc-btn oc-btn-primary', disabled: busy, onClick: runTest }, '测试连通'),
          ),
          diag
            ? h('div', { className: 'oc-diag' },
              h(StateDot, { state: diag.ok ? 'ok' : 'warn', text: diag.ok ? '连通正常' : '连通失败' }),
              h('span', null, `${diag.model} · ${diag.latencyMs}ms${diag.firstTokenMs != null ? ` · 首字 ${diag.firstTokenMs}ms` : ''}${diag.error ? ` · ${diag.error}` : ''}${diag.answerPreview ? ` · ${diag.answerPreview}` : ''}`),
            )
            : null,
        ),

        h(Group, { title: '行为', desc: '工具由本机（DSH）执行，不经 OrcaTerm 服务器。' },
          h(Row, {
            label: '推理强度',
            htmlFor: currentEffortFixed ? undefined : effortSelectId,
            hint: currentEffortFixed
              ? `${currentModelMeta?.name ?? cfg.model} 仅支持 ${effortLabel(currentEfforts[0] ?? 'high')} 档，不可调整。`
              : `按模型分别保存；${currentModelMeta?.name ?? cfg.model} 支持 ${currentEfforts.map(effortLabel).join(' / ')}。`,
          },
            currentEffortFixed
              ? h('div', { className: 'oc-effort-fixed' }, effortLabel(currentEfforts[0] ?? 'high'))
              : h('select', {
                id: effortSelectId,
                className: 'oc-select',
                'aria-label': '推理强度',
                value: currentEffort,
                onChange: (e) => saveEffort(e.target.value),
              }, currentEfforts.map((id) => h('option', { key: id, value: id }, effortLabel(id)))),
          ),
          status.effortNotice?.items?.length
            ? h('div', { className: 'oc-hint' },
              '档位已按模型能力自动调整（不会静默改写，仅提示一次）：' +
                status.effortNotice.items
                  .map((item) => `${item.model || '全局'} ${item.from || '(未设置)'} → ${item.to}`)
                  .join('；'))
            : null,
          h(Row, { label: '显示思考过程' },
            h(Toggle, { checked: cfg.showReasoning !== false, onChange: (v) => saveConfig({ showReasoning: v }) }),
          ),
          h(Row, { label: '启用工具调用', hint: '关闭后退化为纯对话模式。' },
            h(Toggle, { checked: cfg.enableTools !== false, onChange: (v) => saveConfig({ enableTools: v }) }),
          ),
          h(Row, { label: '启用图片识别', hint: 'GLM 5.3 / Hunyuan 3 无视觉能力，会自动丢弃图片。' },
            h(Toggle, { checked: cfg.enableImages !== false, onChange: (v) => saveConfig({ enableImages: v }) }),
          ),
          h(Row, { label: '失败重试次数', hint: '仅对网络错误、429、5xx 生效。' },
            h('input', numericDraftProps('maxRetries', { style: { maxWidth: 90 }, min: 0, max: Number.MAX_SAFE_INTEGER })),
          ),
          h(Row, { label: '响应头超时（毫秒）', hint: '仅约束请求响应头阶段；SSE 读取的空闲等待由下方「流空闲超时」单独控制。' },
            h('input', numericDraftProps('connectTimeoutMs', { style: { maxWidth: 120 }, min: 1, max: 2_147_483_647 })),
          ),
          h(Row, { label: '流总超时（毫秒）', hint: '软预算，默认 240000；到点仍在活跃窗口内会自动续期（每次 +50%），持续有数据不再被判超时。0 = 不限制。' },
            h('input', numericDraftProps('streamTotalTimeoutMs', { style: { maxWidth: 120 }, min: 0, max: 2_147_483_647 })),
          ),
          h(Row, { label: '流硬顶（毫秒）', hint: '软预算续期累计的上限，默认 1800000（30 分钟）；到顶即收口。0 = 不限制。' },
            h('input', numericDraftProps('streamHardTimeoutMs', { style: { maxWidth: 120 }, min: 0, max: 2_147_483_647 })),
          ),
          h(Row, { label: '流空闲超时（毫秒）', hint: '多久没有任何字节到达算超时，默认 120000；与上面的软预算解耦。0 = 不限制。' },
            h('input', numericDraftProps('streamIdleTimeoutMs', { style: { maxWidth: 120 }, min: 0, max: 2_147_483_647 })),
          ),
          h(Row, { label: '标题超时（毫秒）', hint: '标题请求专用超时，默认 15000；标题失败不重试，等下条消息再补。' },
            h('input', numericDraftProps('titleTimeoutMs', { style: { maxWidth: 120 }, min: 1, max: 2_147_483_647 })),
          ),
          h(Row, { label: '历史裁剪阈值（字符）', hint: '设为 0 关闭裁剪。' },
            h('input', numericDraftProps('contextTrimChars', { style: { maxWidth: 120 }, min: 0, max: Number.MAX_SAFE_INTEGER })),
          ),
          h(Row, { label: '上下文窗口（token）', hint: '上报给 DSH 压缩系统。默认 262144；调大后压缩阈值随之抬高，可能拖到上游真溢出才压缩。' },
            h('input', numericDraftProps('contextWindow', { style: { maxWidth: 120 }, min: 1, max: Number.MAX_SAFE_INTEGER })),
          ),
        ),

        h(Group, { title: '用量', desc: status.quotaNote?.text ?? '' },
          h('div', { className: 'oc-stats' },
            h('div', { className: 'oc-stat' },
              h('div', { className: 'oc-stat-label' }, '今日调用'),
              h('div', { className: 'oc-stat-fig' },
                h('span', { className: 'oc-num' }, status.usage?.today?.total ?? 0),
                h('span', { className: 'oc-unit' }, '次'),
                h('span', { className: 'oc-sub' }, `成功 ${status.usage?.today?.ok ?? 0}`),
              ),
            ),
            h('div', { className: 'oc-stat' },
              h('div', { className: 'oc-stat-label' }, '其中标题请求'),
              h('div', { className: 'oc-stat-fig' },
                h('span', { className: 'oc-num' }, titleCalls),
                h('span', { className: 'oc-unit' }, '次'),
                h('span', { className: 'oc-sub' }, `对话 ${chatCalls} · 测试 ${testCalls}`),
              ),
            ),
            h('div', { className: 'oc-stat' },
              h('div', { className: 'oc-stat-label' }, '近 30 天'),
              h('div', { className: 'oc-stat-fig' },
                h('span', { className: 'oc-num' }, status.usage?.range?.total ?? 0),
                h('span', { className: 'oc-unit' }, '次'),
                h('span', { className: 'oc-sub' },
                  `成功率 ${status.usage?.successRate == null ? '—' : `${status.usage.successRate}%`}`,
                  ` · 畸形 ${status.usage?.malformedRate == null ? '—' : `${status.usage.malformedRate}%`}`,
                  ` · 截断 ${status.usage?.truncatedRate == null ? '—' : `${status.usage.truncatedRate}%`}`,
                ),
              ),
            ),
          ),
          usageModels.length > 0
            ? h('div', { className: 'oc-bars' },
              usageModels.map((m) => h('div', { key: m.model, className: 'oc-bar-row' },
                h('div', { className: 'oc-bar-name', title: m.model }, m.model),
                h('div', { className: 'oc-bar-num' }, `${m.n ?? 0} 次 · ${m.avgMs ?? '—'}ms`),
                h('div', { className: 'oc-bar' },
                  h('div', { className: 'oc-bar-fill', style: { width: `${Math.max(4, Math.round(((m.n ?? 0) / usageMax) * 100))}%` } }),
                ),
              )),
            )
            : null,
          h('div', { className: 'oc-actions' },
            h('button', {
              type: 'button',
              className: 'oc-link',
              disabled: busy,
              onClick: async () => {
                const result = await run('usage-reset', () => api('usage/reset', { method: 'POST' }));
                if (result) { showToast('ok', '统计已清空'); await refresh(); }
              },
            }, '清空统计'),
          ),
        ),

        status.lastCall
          ? h(Group, { title: '最近一次调用', desc: stamp(status.lastCall.at) },
            h(LastCall, { call: status.lastCall, toolShape: status.toolShape }),
          )
          : null,
      );
    }

    function apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style');
        style.setAttribute('data-plugin', 'dsh-orcaterm-connect');
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => style.remove();
      }, 'orcaterm-connect: styles');

      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'dsh-orcaterm-connect',
            order: 35,
            label: () => 'OrcaTerm',
          },
          Settings,
        ),
      );
    }

    return { inject: ['slots'], apply };
  },
});
