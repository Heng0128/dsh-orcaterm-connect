import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function jsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload),
  };
}

class FakeApi {
  calls = [];

  fetch = (url, options = {}) => {
    const pending = deferred();
    this.calls.push({
      path: new URL(url).pathname,
      method: options.method ?? 'GET',
      body: options.body ? JSON.parse(options.body) : undefined,
      settled: false,
      ...pending,
    });
    return pending.promise;
  };

  latest(method, path) {
    const call = [...this.calls].reverse().find((item) => item.method === method && item.path.endsWith(path));
    assert.ok(call, `missing ${method} ${path}`);
    return call;
  }

  resolve(call, payload) {
    assert.equal(call.settled, false, 'request already settled');
    call.settled = true;
    call.resolve(jsonResponse(payload));
  }

  reject(call, error) {
    assert.equal(call.settled, false, 'request already settled');
    call.settled = true;
    call.reject(error);
  }
}

function sameDeps(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((value, index) => Object.is(value, right[index]));
}

/** 只实现 Settings 用到的 hooks；保留跨渲染 state/ref 与 effect 清理语义。 */
function createHookHost(Component) {
  const hooks = [];
  let component = Component;
  let cursor = 0;
  let tree = null;
  let dirty = false;
  let scheduled = false;
  let pendingEffects = [];

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (dirty) render();
    });
  }

  function render() {
    cursor = 0;
    pendingEffects = [];
    tree = component();
    for (const { slot, effect } of pendingEffects) {
      slot.cleanup?.();
      slot.cleanup = effect();
    }
    dirty = false;
    return tree;
  }

  const react = {
    // 最小 createElement：产出 walk/nodeText 可遍历的普通对象树。
    createElement(type, props, ...children) {
      return { type, props: { ...(props ?? {}), children } };
    },
    useState(initial) {
      const index = cursor++;
      if (!hooks[index]) {
        hooks[index] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial };
      }
      const slot = hooks[index];
      return [slot.value, (update) => {
        const next = typeof update === 'function' ? update(slot.value) : update;
        if (!Object.is(next, slot.value)) {
          slot.value = next;
          dirty = true;
          schedule();
        }
      }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!hooks[index]) hooks[index] = { kind: 'ref', current: initial };
      return hooks[index];
    },
    useCallback(fn, deps) {
      const index = cursor++;
      if (!hooks[index] || !sameDeps(hooks[index].deps, deps)) {
        hooks[index] = { kind: 'callback', value: fn, deps };
      }
      return hooks[index].value;
    },
    useEffect(effect, deps) {
      const index = cursor++;
      if (!hooks[index] || !sameDeps(hooks[index].deps, deps)) {
        const slot = hooks[index] ?? { kind: 'effect', cleanup: null };
        hooks[index] = slot;
        slot.deps = deps;
        slot.effect = effect;
        pendingEffects.push({ slot, effect });
      }
    },
  };

  return {
    react,
    render,
    get tree() { return tree; },
    setComponent(next) { component = next; },
    async flush() {
      // 让 fetch/文本解析/后续 refresh 的 Promise 链全部排空，再刷新一次视图。
      await new Promise(setImmediate);
      if (dirty) render();
      await new Promise(setImmediate);
      if (dirty) render();
    },
    unmount() {
      for (const slot of hooks) {
        if (slot.kind === 'effect') slot.cleanup?.();
      }
      dirty = false;
    },
    /**
     * React StrictMode 式重挂载：state/ref 全部保留（同一 hook 实例），
     * 依次执行 cleanup 后原样重跑每个 effect，用于验证卸载时清理的 ref 不会污染下一次挂载。
     */
    remount() {
      for (const slot of hooks) {
        if (slot.kind !== 'effect' || typeof slot.effect !== 'function') continue;
        slot.cleanup?.();
        slot.cleanup = slot.effect();
      }
      dirty = false;
    },
  };
}

function loadSettings(react, fetchImpl) {
  let definition;
  let Settings;
  let timerId = 0;
  const timers = new Map();
  const context = {
    window: { __ModuleLoader__: { load(value) { definition = value; } } },
    document: { baseURI: 'https://host.test/settings/' },
    URL,
    AbortController,
    fetch: fetchImpl,
    setTimeout(fn) { const id = ++timerId; timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
    console,
  };
  vm.runInNewContext(clientSource, context, { filename: 'client.js' });
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react');
    return react;
  });
  plugin.apply({
    effect() {},
    slots: {
      inject(_name, register) { register(); },
      register(_slot, component) { Settings = component; },
    },
  });
  assert.equal(typeof Settings, 'function');
  return Settings;
}

function createHarness(api = new FakeApi()) {
  // Settings 的 hooks/effects 都注册在创建时传入的 react 实例上，因此加载与渲染必须共用同一个 host。
  const host = createHookHost(null);
  const Settings = loadSettings(host.react, api.fetch);
  host.setComponent(Settings);
  return { api, host };
}

function walk(node, visit) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (!node || typeof node !== 'object') return;
  visit(node);
  walk(node.props?.children, visit);
}

function findAll(tree, predicate) {
  const found = [];
  walk(tree, (node) => { if (predicate(node)) found.push(node); });
  return found;
}

function nodeText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  return nodeText(node.props?.children);
}

function findRow(tree, label) {
  const row = findAll(tree, (node) => node.props?.label === label)[0];
  assert.ok(row, `missing row: ${label}`);
  return row;
}

function findButton(tree, label) {
  const button = findAll(tree, (node) => node.type === 'button' && nodeText(node) === label)[0];
  assert.ok(button, `missing button: ${label}`);
  return button;
}

function findInput(tree, predicate) {
  const input = findAll(tree, (node) => node.type === 'input' && predicate(node.props))[0];
  assert.ok(input, 'missing input');
  return input;
}

function portInput(tree) {
  return findInput(tree, (props) => props.type === 'number' && props.min === 1 && props.max === 65535);
}

function exeInput(tree) {
  return findInput(tree, (props) => props.placeholder === '留空自动检测');
}

function proxyInput(tree) {
  return findInput(tree, (props) => typeof props.placeholder === 'string' && props.placeholder.startsWith('auto / none'));
}

function optionValues(select) {
  return findAll(select, (node) => node.type === 'option').map((node) => node.props.value);
}

function rowNumberInput(tree, label) {
  return findInput(findRow(tree, label), (props) => props.type === 'number');
}

/** harness 不执行嵌套函数组件，这里手动调用 LastCall 拿到它的元素子树再取文本。 */
function lastCallText(tree) {
  const node = findAll(tree, (item) => typeof item.type === 'function' && item.type.name === 'LastCall')[0];
  assert.ok(node, 'missing LastCall');
  return nodeText(node.type(node.props));
}

function toastOf(tree) {
  return findAll(tree, (node) => node.type?.name === 'Toast')[0]?.props.toast ?? null;
}

function makeStatus(configPatch = {}, extra = {}) {
  return {
    ok: true,
    config: {
      cdpPort: 9223,
      orcatermExe: '',
      proxy: 'auto',
      authMode: 'auto',
      desktopAuth: true,
      model: 'm1',
      fallbackModel: '',
      models: [
        { id: 'm1', name: 'Model One', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
        { id: 'm2', name: 'Model Two', efforts: ['low', 'high'], defaultEffort: 'high' },
      ],
      disabledModels: ['m2'],
      reasoningEffort: 'high',
      // 与后端 /status 同形：档位枚举单点来自 service.js，模型各自声明可选档位。
      reasoningEffortByModel: { m1: 'high' },
      options: {
        reasoningEffort: ['low', 'high', 'max'],
        reasoningEfforts: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
          { id: 'max', name: 'Max' },
        ],
      },
      maxRetries: 2,
      connectTimeoutMs: 60000,
      streamTotalTimeoutMs: 240000,
      streamHardTimeoutMs: 1800000,
      streamIdleTimeoutMs: 120000,
      titleTimeoutMs: 15000,
      contextTrimChars: 0,
      contextWindow: 131072,
      ...configPatch,
    },
    credential: { present: false },
    sources: {
      oauth: { userId: 'u1', accountType: 'pro', exp: null, hasRefreshToken: true },
      cdp: { port: 9223, available: false },
    },
    proxy: { effective: '', reachable: null },
    cdpLaunch: { launchSupported: true },
    usage: {},
    ...extra,
  };
}

async function mount(harness, status = makeStatus()) {
  harness.host.render();
  harness.api.resolve(harness.api.latest('GET', '/status'), status);
  await harness.host.flush();
}

async function completeConfigSave(harness, call, patch) {
  const status = makeStatus(patch);
  harness.api.resolve(call, { ok: true, config: status.config });
  await harness.host.flush();
  const refreshCall = [...harness.api.calls].reverse().find((item) => item.method === 'GET' && item.path.endsWith('/status') && !item.settled);
  assert.ok(refreshCall, 'missing refresh after config save');
  harness.api.resolve(refreshCall, status);
  await harness.host.flush();
}

test('refresh 并发调用共享同一快照，失败可见且成功恢复', async () => {
  const { api, host } = createHarness();
  await mount(harnessFor(api, host));

  function refresh() { findButton(host.tree, '刷新状态').props.onClick(); }

  // 首屏请求已结束后连续点击：在途请求必须被复用，不得叠加重量级 snapshot。
  refresh();
  refresh();
  const statusCalls = api.calls.filter((call) => call.path.endsWith('/status'));
  assert.equal(statusCalls.length, 2, '并发的 refresh 应共享同一请求');
  assert.equal(statusCalls.filter((call) => !call.settled).length, 1);
  api.resolve(statusCalls.at(-1), makeStatus({ cdpPort: 9333 }));
  await host.flush();
  assert.equal(portInput(host.tree).props.value, '9333');

  // 失败反馈可见，且不会回退已经落地的最新值。
  refresh();
  const failedCall = [...api.calls].reverse().find((call) => call.method === 'GET' && call.path.endsWith('/status') && !call.settled);
  api.reject(failedCall, new Error('current status failure'));
  await host.flush();
  assert.equal(portInput(host.tree).props.value, '9333', '失败后不得回退旧值');
  assert.equal(toastOf(host.tree).title, '状态读取失败');
  assert.equal(toastOf(host.tree).detail, 'current status failure');

  // 再次成功读取后错误态清除、值继续按最新响应更新。
  refresh();
  api.resolve(api.latest('GET', '/status'), makeStatus({ cdpPort: 9444 }));
  await host.flush();
  assert.equal(portInput(host.tree).props.value, '9444');
  assert.doesNotMatch(nodeText(host.tree), /状态读取失败：/);
  host.unmount();
});

// mount 的参数保持为普通对象，避免测试辅助函数反向依赖 harness 创建细节。
function harnessFor(api, host) { return { api, host }; }

test('在途 /status 期间卸载并重挂载：新挂载必须重新发起请求并获得状态', async () => {
  const { api, host } = createHarness();
  host.render();
  assert.match(nodeText(host.tree), /正在读取状态…/);
  const staleCall = api.latest('GET', '/status');

  // StrictMode 式重挂载：同一 hook 实例上 cleanup 后立即重跑 effect，旧快照仍在途。
  host.unmount();
  host.remount();

  const statusCalls = api.calls.filter((call) => call.method === 'GET' && call.path.endsWith('/status'));
  assert.equal(statusCalls.length, 2, '重挂载不得复用卸载前的在途单飞，必须重新发起 /status');
  const freshCall = statusCalls.at(-1);

  api.resolve(freshCall, makeStatus({ cdpPort: 9555 }));
  await host.flush();
  assert.equal(portInput(host.tree).props.value, '9555', '重挂载后应渲染出新状态');

  // 旧请求醒来后因 request 身份过期被静默丢弃：不回退旧值、不产生错误提示。
  api.resolve(staleCall, makeStatus({ cdpPort: 1111 }));
  await host.flush();
  assert.equal(portInput(host.tree).props.value, '9555', '过期响应必须被丢弃');
  assert.equal(toastOf(host.tree), null, '过期响应不得触发失败提示');
});

/**
 * 包装 useState 的 setter：卸载标记后置位后，任何 setState 调用都会被计数，
 * 用来证明在途队列任务不会触发已卸载组件的渲染。需在首次 render 前调用。
 */
function instrumentStateUpdates(harness) {
  const original = harness.host.react.useState;
  const state = { unmounted: false, afterUnmount: 0 };
  harness.host.react.useState = (initial) => {
    const [value, setValue] = original(initial);
    return [value, (update) => {
      if (state.unmounted) state.afterUnmount += 1;
      return setValue(update);
    }];
  };
  return state;
}

test('配置输入使用本地 draft，blur/Enter 提交 trim 与规范化值', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });

  portInput(host.tree).props.onChange({ target: { value: '65535' } });
  exeInput(host.tree).props.onChange({ target: { value: '  C:\\OrcaTerm.exe  ' } });
  proxyInput(host.tree).props.onChange({ target: { value: '  http://127.0.0.1:7897  ' } });
  await host.flush();
  assert.equal(api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/config')).length, 0);

  findButton(host.tree, '刷新状态').props.onClick();
  api.resolve(api.calls.at(-1), makeStatus({ cdpPort: 9000, orcatermExe: 'remote.exe', proxy: 'none' }));
  await host.flush();
  assert.equal(portInput(host.tree).props.value, '65535');
  assert.equal(exeInput(host.tree).props.value, '  C:\\OrcaTerm.exe  ');
  assert.equal(proxyInput(host.tree).props.value, '  http://127.0.0.1:7897  ');

  const portCommit = portInput(host.tree).props.onBlur();
  await host.flush();
  const portCall = api.latest('POST', '/config');
  assert.deepEqual(portCall.body, { cdpPort: 65535 });
  await completeConfigSave({ api, host }, portCall, { cdpPort: 65535 });
  await portCommit;
  assert.equal(portInput(host.tree).props.value, '65535');

  const exe = exeInput(host.tree);
  let blurCount = 0;
  exe.props.onKeyDown({
    key: 'Enter',
    preventDefault() {},
    currentTarget: { blur() { blurCount += 1; exe.props.onBlur(); } },
  });
  await host.flush();
  const exeCall = api.latest('POST', '/config');
  assert.deepEqual(exeCall.body, { orcatermExe: 'C:\\OrcaTerm.exe' });
  await completeConfigSave({ api, host }, exeCall, { cdpPort: 65535, orcatermExe: 'C:/Normalized/OrcaTerm.exe' });
  await host.flush();
  assert.equal(blurCount, 1);
  assert.equal(api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/config')).length, 2);
  assert.equal(exeInput(host.tree).props.value, 'C:/Normalized/OrcaTerm.exe');

  const proxyCommit = proxyInput(host.tree).props.onBlur();
  await host.flush();
  const proxyCall = api.latest('POST', '/config');
  assert.deepEqual(proxyCall.body, { proxy: 'http://127.0.0.1:7897' });
  await completeConfigSave({ api, host }, proxyCall, { cdpPort: 65535, orcatermExe: 'C:/Normalized/OrcaTerm.exe', proxy: 'http://127.0.0.1:7897' });
  await proxyCommit;

  exeInput(host.tree).props.onChange({ target: { value: '' } });
  await host.flush();
  assert.equal(exeInput(host.tree).props.value, '');
  const clearExeCommit = exeInput(host.tree).props.onBlur();
  await host.flush();
  const clearExeCall = api.latest('POST', '/config');
  assert.deepEqual(clearExeCall.body, { orcatermExe: '' });
  await completeConfigSave({ api, host }, clearExeCall, { cdpPort: 65535, orcatermExe: '', proxy: 'http://127.0.0.1:7897' });
  await clearExeCommit;
  assert.equal(exeInput(host.tree).props.value, '');

  const configCount = api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/config')).length;
  // 空串、越界、小数、纯空格都不得落盘，并给出可见的「配置未保存」提示后回落。
  for (const invalid of ['', '0', '65536', '1.5', '   ']) {
    portInput(host.tree).props.onChange({ target: { value: invalid } });
    await host.flush();
    await portInput(host.tree).props.onBlur();
    await host.flush();
    assert.equal(portInput(host.tree).props.value, '65535');
    const toast = toastOf(host.tree);
    assert.equal(toast?.title, '配置未保存', `cdpPort=${JSON.stringify(invalid)} 应提示未保存`);
    assert.match(toast.detail, /cdpPort/);
  }
  proxyInput(host.tree).props.onChange({ target: { value: '   ' } });
  await host.flush();
  await proxyInput(host.tree).props.onBlur();
  await host.flush();
  assert.equal(proxyInput(host.tree).props.value, 'http://127.0.0.1:7897');
  assert.equal(toastOf(host.tree)?.title, '配置未保存');
  assert.match(toastOf(host.tree).detail, /proxy/);
  assert.equal(api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/config')).length, configCount);
  host.unmount();
});

test('并发操作保持 busy，相同操作去重且异常 toast 保留', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });
  const cookieInput = findInput(host.tree, (props) => props.placeholder === 'orcaterm.ai 站点下的 __Secure-ot_session');
  cookieInput.props.onChange({ target: { value: 'cookie=abc' } });
  await host.flush();
  const saveCookie = findButton(findRow(host.tree, '手动粘贴 __Secure-ot_session'), '保存');
  const clearCred = findButton(host.tree, '清除本地凭证');
  saveCookie.props.onClick();
  saveCookie.props.onClick();
  clearCred.props.onClick();
  await host.flush();
  const saveCalls = api.calls.filter((call) => call.path.endsWith('/credential/save'));
  const clearCalls = api.calls.filter((call) => call.path.endsWith('/credential/clear'));
  assert.equal(saveCalls.length, 1);
  assert.equal(clearCalls.length, 1);
  assert.equal(findButton(host.tree, '清除本地凭证').props.disabled, true);

  api.resolve(saveCalls[0], { ok: true });
  await host.flush();
  assert.equal(findButton(host.tree, '清除本地凭证').props.disabled, true, '仍有 clear 操作时不能提前解锁');
  const firstRefresh = [...api.calls].reverse().find((call) => call.path.endsWith('/status') && !call.settled);
  api.resolve(firstRefresh, makeStatus());
  await host.flush();
  assert.equal(findButton(host.tree, '清除本地凭证').props.disabled, true);

  api.resolve(clearCalls[0], { ok: true, cleared: true });
  await host.flush();
  assert.equal(findButton(host.tree, '清除本地凭证').props.disabled, false);
  const secondRefresh = [...api.calls].reverse().find((call) => call.path.endsWith('/status') && !call.settled);
  api.resolve(secondRefresh, makeStatus());
  await host.flush();

  cookieInput.props.onChange({ target: { value: 'cookie=retry' } });
  await host.flush();
  findButton(findRow(host.tree, '手动粘贴 __Secure-ot_session'), '保存').props.onClick();
  await host.flush();
  api.reject(api.latest('POST', '/credential/save'), new Error('save exploded'));
  await host.flush();
  assert.equal(toastOf(host.tree).title, '操作失败');
  assert.equal(toastOf(host.tree).detail, 'save exploded');
  assert.equal(findButton(host.tree, '清除本地凭证').props.disabled, false);
  host.unmount();
});

test('默认、备用和测试选项仅含启用模型，并显示 hasRefreshToken', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });
  const modelSelects = findAll(host.tree, (node) => {
    if (node.type !== 'select') return false;
    const values = optionValues(node);
    return values.includes('m1') || values.includes('m2');
  });
  assert.equal(modelSelects.length, 3);
  for (const select of modelSelects) {
    assert.ok(optionValues(select).includes('m1'));
    assert.ok(!optionValues(select).includes('m2'));
  }
  assert.match(nodeText(host.tree), /m2/, '模型管理列表仍应显示停用模型');
  const oauthHint = findRow(host.tree, '桌面端账号').props.hint;
  assert.match(oauthHint, /有 refresh token/);
  host.unmount();
});

test('最近一次调用的 imageSkipped 汇总数量与原因，不再直出 [object Object]', async () => {
  const { api, host } = createHarness();
  const lastCall = (patch) => ({
    at: '2026-11-25T10:00:00.000Z',
    model: 'm1',
    purpose: 'chat',
    cid: 'cid-1',
    cidSource: 'session',
    promptChars: 10,
    messageCount: 2,
    toolCount: 0,
    ...patch,
  });
  await mount({ api, host }, makeStatus({}, {
    lastCall: lastCall({
      imageCount: 2,
      imageSkipped: [
        { reason: '总量超过 50MB', name: 'big.png' },
        { reason: '不支持的图片格式 application/pdf', name: 'doc.pdf' },
      ],
    }),
  }));

  const text = lastCallText(host.tree);
  assert.match(text, /2 张 · 跳过 2 张（总量过大 1、格式不支持 1）/);
  assert.doesNotMatch(text, /\[object Object\]/);

  // 全部被跳过时也要如实显示「0 张」并给出原因归类。
  findButton(host.tree, '刷新状态').props.onClick();
  api.resolve(api.latest('GET', '/status'), makeStatus({}, {
    lastCall: lastCall({ imageCount: 0, imageSkipped: [{ reason: '没有 attachment' }] }),
  }));
  await host.flush();
  assert.match(lastCallText(host.tree), /0 张 · 跳过 1 张（读取失败 1）/);

  // 空数组 / 缺省：不出现「跳过」。
  for (const imageSkipped of [[], undefined]) {
    findButton(host.tree, '刷新状态').props.onClick();
    api.resolve(api.latest('GET', '/status'), makeStatus({}, {
      lastCall: lastCall({ imageCount: 3, imageSkipped }),
    }));
    await host.flush();
    assert.doesNotMatch(lastCallText(host.tree), /跳过/, `imageSkipped=${String(imageSkipped)} 不应显示跳过`);
    assert.match(lastCallText(host.tree), /3 张/);
  }
  host.unmount();
});

test('数字配置字段走本地 draft：清空不提交，blur/Enter 按合法值提交', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });
  const postCount = () => api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/config')).length;
  assert.equal(rowNumberInput(host.tree, '流总超时（毫秒）').props.value, '240000', '流总超时首屏应显示默认值');

  // 清空只改本地草稿；blur 校验失败不落盘，给出提示并把输入框恢复成当前值。
  rowNumberInput(host.tree, '失败重试次数').props.onChange({ target: { value: '' } });
  await host.flush();
  assert.equal(rowNumberInput(host.tree, '失败重试次数').props.value, '');
  assert.equal(postCount(), 0, '输入中途不得保存');
  await rowNumberInput(host.tree, '失败重试次数').props.onBlur();
  await host.flush();
  assert.equal(postCount(), 0, '清空后 blur 不得写盘');
  assert.equal(rowNumberInput(host.tree, '失败重试次数').props.value, '2');
  assert.equal(toastOf(host.tree)?.title, '配置未保存');

  // 合法整数：blur 才提交，body 是数字而不是字符串。
  rowNumberInput(host.tree, '失败重试次数').props.onChange({ target: { value: '4' } });
  await host.flush();
  assert.equal(postCount(), 0);
  const retriesCommit = rowNumberInput(host.tree, '失败重试次数').props.onBlur();
  await host.flush();
  const retriesCall = api.latest('POST', '/config');
  assert.deepEqual(retriesCall.body, { maxRetries: 4 });
  await completeConfigSave({ api, host }, retriesCall, { maxRetries: 4 });
  await retriesCommit;
  assert.equal(rowNumberInput(host.tree, '失败重试次数').props.value, '4');

  // 越界 / 小数 / 纯空格 / 非整数：一律不落盘、提示并回落到当前值（范围同 service.js normalizeInteger）。
  const rejected = [
    ['失败重试次数', '-1', '4'],
    ['失败重试次数', '   ', '4'],
    ['响应头超时（毫秒）', '0', '60000'],
    ['响应头超时（毫秒）', '   ', '60000'],
    ['响应头超时（毫秒）', '2147483648', '60000'],
    ['流总超时（毫秒）', '-1', '240000'],
    ['流总超时（毫秒）', '   ', '240000'],
    ['流总超时（毫秒）', '2147483648', '240000'],
    ['流总超时（毫秒）', '1.5', '240000'],
    ['历史裁剪阈值（字符）', '-5', '0'],
    ['历史裁剪阈值（字符）', '1.5', '0'],
    ['上下文窗口（token）', '0', '131072'],
  ];
  for (const [label, bad, expected] of rejected) {
    rowNumberInput(host.tree, label).props.onChange({ target: { value: bad } });
    await host.flush();
    await rowNumberInput(host.tree, label).props.onBlur();
    await host.flush();
    assert.equal(rowNumberInput(host.tree, label).props.value, expected, `${label}=${bad} 应被拒绝并回落`);
    assert.equal(toastOf(host.tree)?.title, '配置未保存', `${label}=${bad} 应提示未保存`);
  }
  assert.equal(postCount(), 1, '非法输入不得产生任何保存');

  // 其余字段的合法提交（历史裁剪阈值默认已为 0，这里验证非零值可正常落盘）。
  rowNumberInput(host.tree, '响应头超时（毫秒）').props.onChange({ target: { value: '30000' } });
  await host.flush();
  const timeoutCommit = rowNumberInput(host.tree, '响应头超时（毫秒）').props.onBlur();
  await host.flush();
  assert.deepEqual(api.latest('POST', '/config').body, { connectTimeoutMs: 30000 });
  await completeConfigSave({ api, host }, api.latest('POST', '/config'), { maxRetries: 4, connectTimeoutMs: 30000 });
  await timeoutCommit;

  rowNumberInput(host.tree, '历史裁剪阈值（字符）').props.onChange({ target: { value: '120000' } });
  await host.flush();
  const trimCommit = rowNumberInput(host.tree, '历史裁剪阈值（字符）').props.onBlur();
  await host.flush();
  assert.deepEqual(api.latest('POST', '/config').body, { contextTrimChars: 120000 });
  await completeConfigSave({ api, host }, api.latest('POST', '/config'), { maxRetries: 4, connectTimeoutMs: 30000, contextTrimChars: 120000 });
  await trimCommit;
  assert.equal(rowNumberInput(host.tree, '历史裁剪阈值（字符）').props.value, '120000');

  // Enter 等同 blur：提交合法值并触发 blur。
  let blurCount = 0;
  rowNumberInput(host.tree, '上下文窗口（token）').props.onChange({ target: { value: '262144' } });
  await host.flush();
  rowNumberInput(host.tree, '上下文窗口（token）').props.onKeyDown({
    key: 'Enter',
    preventDefault() {},
    currentTarget: { blur() { blurCount += 1; rowNumberInput(host.tree, '上下文窗口（token）').props.onBlur(); } },
  });
  await host.flush();
  assert.equal(blurCount, 1);
  assert.deepEqual(api.latest('POST', '/config').body, { contextWindow: 262144 });
  await completeConfigSave({ api, host }, api.latest('POST', '/config'), { maxRetries: 4, connectTimeoutMs: 30000, contextTrimChars: 120000, contextWindow: 262144 });
  assert.equal(rowNumberInput(host.tree, '上下文窗口（token）').props.value, '262144');

  // 标题超时：沿用同一草稿模式，blur 按 1..MAX_TIMER_MS 校验后提交。
  for (const [bad, expected] of [['0', '15000'], ['2147483648', '15000'], ['-1', '15000'], ['1.5', '15000'], ['   ', '15000']]) {
    rowNumberInput(host.tree, '标题超时（毫秒）').props.onChange({ target: { value: bad } });
    await host.flush();
    await rowNumberInput(host.tree, '标题超时（毫秒）').props.onBlur();
    await host.flush();
    assert.equal(rowNumberInput(host.tree, '标题超时（毫秒）').props.value, expected, `标题超时=${bad} 应被拒绝并回落`);
    assert.equal(toastOf(host.tree)?.title, '配置未保存', `标题超时=${bad} 应提示未保存`);
  }
  assert.equal(postCount(), 4, '非法标题超时不得落盘');

  rowNumberInput(host.tree, '标题超时（毫秒）').props.onChange({ target: { value: '20000' } });
  await host.flush();
  const titleCommit = rowNumberInput(host.tree, '标题超时（毫秒）').props.onBlur();
  await host.flush();
  assert.deepEqual(api.latest('POST', '/config').body, { titleTimeoutMs: 20000 });
  await completeConfigSave({ api, host }, api.latest('POST', '/config'), { maxRetries: 4, connectTimeoutMs: 30000, contextTrimChars: 0, contextWindow: 262144, titleTimeoutMs: 20000 });
  await titleCommit;
  assert.equal(rowNumberInput(host.tree, '标题超时（毫秒）').props.value, '20000');

  rowNumberInput(host.tree, '流总超时（毫秒）').props.onChange({ target: { value: '360000' } });
  await host.flush();
  const streamCommit = rowNumberInput(host.tree, '流总超时（毫秒）').props.onBlur();
  await host.flush();
  assert.deepEqual(api.latest('POST', '/config').body, { streamTotalTimeoutMs: 360000 });
  await completeConfigSave({ api, host }, api.latest('POST', '/config'), {
    maxRetries: 4,
    connectTimeoutMs: 30000,
    streamTotalTimeoutMs: 360000,
    contextTrimChars: 0,
    contextWindow: 262144,
    titleTimeoutMs: 20000,
  });
  await streamCommit;
  assert.equal(rowNumberInput(host.tree, '流总超时（毫秒）').props.value, '360000');

  // 原生 min/max 必须与 NUMERIC_CONFIG_LIMITS（即 service.js normalizeInteger）一致。
  const nativeRanges = [
    ['失败重试次数', 0, Number.MAX_SAFE_INTEGER],
    ['响应头超时（毫秒）', 1, 2_147_483_647],
    ['流总超时（毫秒）', 0, 2_147_483_647],
    ['流硬顶（毫秒）', 0, 2_147_483_647],
    ['流空闲超时（毫秒）', 0, 2_147_483_647],
    ['标题超时（毫秒）', 1, 2_147_483_647],
    ['历史裁剪阈值（字符）', 0, Number.MAX_SAFE_INTEGER],
    ['上下文窗口（token）', 1, Number.MAX_SAFE_INTEGER],
  ];
  for (const [label, min, max] of nativeRanges) {
    const input = rowNumberInput(host.tree, label);
    assert.equal(input.props.min, min, `${label} 原生 min 应与校验范围一致`);
    assert.equal(input.props.max, max, `${label} 原生 max 应与校验范围一致`);
  }

  assert.equal(postCount(), 6);
  host.unmount();
});

test('流超时三键：0 表示不限制，能提交且不被回落为默认值', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });

  // 三行都在面板上，并显示宿主上报的默认值。
  assert.equal(rowNumberInput(host.tree, '流总超时（毫秒）').props.value, '240000');
  assert.equal(rowNumberInput(host.tree, '流硬顶（毫秒）').props.value, '1800000');
  assert.equal(rowNumberInput(host.tree, '流空闲超时（毫秒）').props.value, '120000');

  // 0 是合法值：blur 提交数字 0，保存回包后仍显示 0（旧实现会回落成 240000）。
  const cases = [
    ['流总超时（毫秒）', 'streamTotalTimeoutMs'],
    ['流硬顶（毫秒）', 'streamHardTimeoutMs'],
    ['流空闲超时（毫秒）', 'streamIdleTimeoutMs'],
  ];
  for (const [label, field] of cases) {
    rowNumberInput(host.tree, label).props.onChange({ target: { value: '0' } });
    await host.flush();
    const commit = rowNumberInput(host.tree, label).props.onBlur();
    await host.flush();
    assert.deepEqual(api.latest('POST', '/config').body, { [field]: 0 }, `${label}=0 应表示不限制并提交 0`);
    await completeConfigSave({ api, host }, api.latest('POST', '/config'), { [field]: 0 });
    await commit;
    assert.equal(rowNumberInput(host.tree, label).props.value, '0', `${label}=0 保存后不得回落为默认值`);
  }
  host.unmount();
});

test('cdpPort 同值重复 blur 不重复提交（current 统一按数字语义比较）', async () => {
  const { api, host } = createHarness();
  const postCount = () => api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/config')).length;

  // 字符串型端口（远端历史负载 / CONFIG_DRAFT_DEFAULTS）：同值不得因类型不同被判为变化。
  await mount({ api, host }, makeStatus({ cdpPort: '9223' }));
  portInput(host.tree).props.onChange({ target: { value: '9223' } });
  await host.flush();
  portInput(host.tree).props.onBlur();
  await host.flush();
  portInput(host.tree).props.onBlur();
  await host.flush();
  assert.equal(postCount(), 0, '字符串型远端下同值重复 blur 不应产生 POST');

  // 数值型远端同理；只有真实变化才提交一次。
  findButton(host.tree, '刷新状态').props.onClick();
  api.resolve(api.latest('GET', '/status'), makeStatus({ cdpPort: 9223 }));
  await host.flush();
  portInput(host.tree).props.onChange({ target: { value: '9223' } });
  await host.flush();
  portInput(host.tree).props.onBlur();
  await host.flush();
  assert.equal(postCount(), 0, '数值型远端下同值重复 blur 不应产生 POST');

  portInput(host.tree).props.onChange({ target: { value: '65535' } });
  await host.flush();
  const commit = portInput(host.tree).props.onBlur();
  await host.flush();
  assert.equal(postCount(), 1, '真实变化应提交一次');
  await completeConfigSave({ api, host }, api.latest('POST', '/config'), { cdpPort: 65535 });
  await commit;
  assert.equal(portInput(host.tree).props.value, '65535');
  host.unmount();
});

test('首屏状态读取失败给出错误信息与重试入口，成功后清除', async () => {
  const { api, host } = createHarness();
  host.render();
  assert.match(nodeText(host.tree), /正在读取状态…/);

  api.reject(api.latest('GET', '/status'), new Error('status boom'));
  await host.flush();
  assert.equal(toastOf(host.tree)?.title, '状态读取失败');
  assert.match(nodeText(host.tree), /状态读取失败：status boom/);
  assert.ok(findButton(host.tree, '重试'), '失败态应有重试按钮');

  findButton(host.tree, '重试').props.onClick();
  const retryCall = api.latest('GET', '/status');
  api.resolve(retryCall, makeStatus());
  await host.flush();
  assert.ok(portInput(host.tree), '重试成功后应渲染完整面板');
  assert.equal(findAll(host.tree, (node) => node.type === 'button' && nodeText(node) === '重试').length, 0);
  host.unmount();
});

test('不同字段近乎同时提交：两个 POST 都发生且各自值正确回显', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });

  portInput(host.tree).props.onChange({ target: { value: '7000' } });
  rowNumberInput(host.tree, '标题超时（毫秒）').props.onChange({ target: { value: '20000' } });
  await host.flush();

  // 共享运行键下后一个提交会被静默去重；字段级队列必须让两者都落盘。
  const portCommit = portInput(host.tree).props.onBlur();
  const titleCommit = rowNumberInput(host.tree, '标题超时（毫秒）').props.onBlur();
  await host.flush();

  const posts = api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/config'));
  assert.equal(posts.length, 2, '不同字段的并发提交不得被去重丢弃');
  const portCall = posts.find((call) => call.body?.cdpPort === 7000);
  const titleCall = posts.find((call) => call.body?.titleTimeoutMs === 20000);
  assert.ok(portCall && titleCall, '两个 POST 应分别携带各自字段的值');

  const status = makeStatus({ cdpPort: 7000, titleTimeoutMs: 20000 });
  api.resolve(portCall, { ok: true, config: status.config });
  await host.flush();
  const firstRefresh = [...api.calls].reverse().find((call) => call.method === 'GET' && call.path.endsWith('/status') && !call.settled);
  assert.ok(firstRefresh, '保存后应刷新状态');
  api.resolve(firstRefresh, status);
  await host.flush();

  api.resolve(titleCall, { ok: true, config: status.config });
  await host.flush();
  const secondRefresh = [...api.calls].reverse().find((call) => call.method === 'GET' && call.path.endsWith('/status') && !call.settled);
  assert.ok(secondRefresh, '第二次保存后应再次刷新状态');
  api.resolve(secondRefresh, status);
  await host.flush();

  await Promise.all([portCommit, titleCommit]);
  assert.equal(portInput(host.tree).props.value, '7000');
  assert.equal(rowNumberInput(host.tree, '标题超时（毫秒）').props.value, '20000');
  host.unmount();
});

test('同字段提交在途再次编辑：保留最新输入，完成后可再次提交', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });

  portInput(host.tree).props.onChange({ target: { value: '7000' } });
  await host.flush();
  const firstCommit = portInput(host.tree).props.onBlur();
  await host.flush();
  const firstCall = api.latest('POST', '/config');
  assert.deepEqual(firstCall.body, { cdpPort: 7000 });

  // 第一个 POST 未返回时把同一字段改掉：finally 不得用旧结果回滚新输入。
  portInput(host.tree).props.onChange({ target: { value: '7001' } });
  await host.flush();
  assert.equal(portInput(host.tree).props.value, '7001');

  api.resolve(firstCall, { ok: true, config: makeStatus({ cdpPort: 7000 }).config });
  await host.flush();
  const refreshCall = [...api.calls].reverse().find((call) => call.method === 'GET' && call.path.endsWith('/status') && !call.settled);
  assert.ok(refreshCall, '保存后应刷新状态');
  api.resolve(refreshCall, makeStatus({ cdpPort: 7000 }));
  await host.flush();
  await firstCommit;
  assert.equal(portInput(host.tree).props.value, '7001', '提交在途期间的新输入必须保留');

  // 编辑态未被清除：下一次 blur 按最新输入继续提交，不被吞掉。
  const secondCommit = portInput(host.tree).props.onBlur();
  await host.flush();
  const secondCall = api.latest('POST', '/config');
  assert.deepEqual(secondCall.body, { cdpPort: 7001 });
  await completeConfigSave({ api, host }, secondCall, { cdpPort: 7001 });
  await secondCommit;
  assert.equal(portInput(host.tree).props.value, '7001');
  host.unmount();
});

test('同字段在途重复提交：给出排队反馈且不补发多余 POST', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });
  const postCount = () => api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/config')).length;

  portInput(host.tree).props.onChange({ target: { value: '7000' } });
  await host.flush();
  const firstCommit = portInput(host.tree).props.onBlur();
  await host.flush();
  const firstCall = api.latest('POST', '/config');
  assert.deepEqual(firstCall.body, { cdpPort: 7000 });

  const duplicateCommit = portInput(host.tree).props.onBlur();
  await host.flush();
  assert.equal(toastOf(host.tree)?.title, '正在保存配置', '在途重复提交应有可见反馈');
  assert.equal(postCount(), 1, '在途重复提交不得立即发出第二个 POST');

  await completeConfigSave({ api, host }, firstCall, { cdpPort: 7000 });
  await Promise.all([firstCommit, duplicateCommit]);
  assert.equal(postCount(), 1, '草稿未变化时排队任务不得补发 POST');
  assert.equal(portInput(host.tree).props.value, '7000');
  host.unmount();
});

test('多字段并发保存共享一次 refresh 快照且各自回显', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });
  const statusCount = () => api.calls.filter((call) => call.path.endsWith('/status')).length;

  portInput(host.tree).props.onChange({ target: { value: '7000' } });
  rowNumberInput(host.tree, '标题超时（毫秒）').props.onChange({ target: { value: '20000' } });
  await host.flush();
  const portCommit = portInput(host.tree).props.onBlur();
  const titleCommit = rowNumberInput(host.tree, '标题超时（毫秒）').props.onBlur();
  await host.flush();
  const posts = api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/config'));
  assert.equal(posts.length, 2, '两个字段都应落盘');

  // 两个 POST 几乎同时返回：saveConfig 各自调用 refresh，但只能有一次网络快照。
  const config = makeStatus({ cdpPort: 7000, titleTimeoutMs: 20000 }).config;
  api.resolve(posts[0], { ok: true, config });
  api.resolve(posts[1], { ok: true, config });
  await host.flush();
  assert.equal(statusCount(), 2, '并发保存应共享同一次 /status');
  const shared = [...api.calls].reverse().find((call) => call.method === 'GET' && call.path.endsWith('/status') && !call.settled);
  assert.ok(shared, '保存完成后应有刷新快照');
  api.resolve(shared, makeStatus({ cdpPort: 7000, titleTimeoutMs: 20000 }));
  await host.flush();
  await Promise.all([portCommit, titleCommit]);

  assert.equal(portInput(host.tree).props.value, '7000');
  assert.equal(rowNumberInput(host.tree, '标题超时（毫秒）').props.value, '20000');
  host.unmount();
});

test('POST 失败保留用户输入并可再次 blur 重试成功', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });

  portInput(host.tree).props.onChange({ target: { value: '7000' } });
  await host.flush();
  const firstCommit = portInput(host.tree).props.onBlur();
  await host.flush();
  const firstCall = api.latest('POST', '/config');
  assert.deepEqual(firstCall.body, { cdpPort: 7000 });

  api.reject(firstCall, new Error('save exploded'));
  await host.flush();
  assert.equal(portInput(host.tree).props.value, '7000', '失败后必须保留用户输入');
  assert.equal(toastOf(host.tree).title, '操作失败');
  assert.equal(toastOf(host.tree).detail, 'save exploded');

  // 编辑态未清：再次 blur 按原输入重试并成功回显。
  const retryCommit = portInput(host.tree).props.onBlur();
  await host.flush();
  const retryCall = api.latest('POST', '/config');
  assert.deepEqual(retryCall.body, { cdpPort: 7000 }, '重试应发出第二个 POST');
  await completeConfigSave({ api, host }, retryCall, { cdpPort: 7000 });
  await retryCommit;
  assert.equal(portInput(host.tree).props.value, '7000');
  host.unmount();
});

test('卸载后在途队列与刷新任务不再触发 setState', async () => {
  const { api, host } = createHarness();
  const tracker = instrumentStateUpdates({ api, host });
  await mount({ api, host });

  portInput(host.tree).props.onChange({ target: { value: '7000' } });
  await host.flush();
  const commit = portInput(host.tree).props.onBlur();
  await host.flush();
  const postCall = api.latest('POST', '/config');
  assert.deepEqual(postCall.body, { cdpPort: 7000 });

  tracker.unmounted = true;
  host.unmount();

  // 卸载后队列任务仍会跑完 POST → syncConfigDrafts → refresh，但不得再 setState。
  api.resolve(postCall, { ok: true, config: makeStatus({ cdpPort: 7000 }).config });
  await host.flush();
  const refreshCall = [...api.calls].reverse().find((call) => call.method === 'GET' && call.path.endsWith('/status') && !call.settled);
  assert.ok(refreshCall, '卸载后仍执行了在途保存的刷新任务');
  api.resolve(refreshCall, makeStatus({ cdpPort: 7000 }));
  await host.flush();
  await commit;

  assert.equal(tracker.afterUnmount, 0, '卸载后不得再调用 setState');
});

test('数字输入先做十进制整数预检，拒绝非常规写法', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });
  const label = '失败重试次数';
  const input = () => rowNumberInput(host.tree, label);

  for (const bad of ['1e3', '0x10', '1.0', 'Infinity', 'NaN', '1_000']) {
    input().props.onChange({ target: { value: bad } });
    await host.flush();
    await input().props.onBlur();
    await host.flush();
    assert.equal(input().props.value, '2', `${bad} 不得被 Number 静默改写`);
    assert.equal(toastOf(host.tree)?.title, '配置未保存', `${bad} 应提示未保存`);
  }
  assert.equal(api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/config')).length, 0, '非法写法不得产生任何 POST');

  // 正则允许的十进制写法仍按 Number 归一：+5 -> 5、0012 -> 12。
  for (const [raw, normalized] of [['+5', '5'], ['0012', '12']]) {
    input().props.onChange({ target: { value: raw } });
    await host.flush();
    const commit = input().props.onBlur();
    await host.flush();
    assert.deepEqual(api.latest('POST', '/config').body, { maxRetries: Number(normalized) });
    await completeConfigSave({ api, host }, api.latest('POST', '/config'), { maxRetries: Number(normalized) });
    await commit;
    assert.equal(input().props.value, normalized);
  }
  host.unmount();
});

test('proxy 本地预检：非法地址不发 POST，合法地址照常保存', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });
  const proxy = () => proxyInput(host.tree);
  const postCount = () => api.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/config')).length;

  for (const bad of ['http://', '://missing-scheme', 'ftp://127.0.0.1:7897', 'not a proxy address', 'http://exa mple.com']) {
    proxy().props.onChange({ target: { value: bad } });
    await host.flush();
    await proxy().props.onBlur();
    await host.flush();
    assert.equal(proxy().props.value, 'auto', `${bad} 应回落到旧值`);
    assert.equal(toastOf(host.tree)?.title, '配置未保存', `${bad} 应提示未保存`);
    assert.match(toastOf(host.tree).detail, /proxy/);
  }
  assert.equal(postCount(), 0, '非法代理地址不得产生任何 POST');

  for (const good of ['127.0.0.1:7897', 'http://127.0.0.1:7897', 'https://proxy.example.com:8080', 'direct', 'none']) {
    proxy().props.onChange({ target: { value: good } });
    await host.flush();
    const commit = proxy().props.onBlur();
    await host.flush();
    assert.deepEqual(api.latest('POST', '/config').body, { proxy: good });
    await completeConfigSave({ api, host }, api.latest('POST', '/config'), { proxy: good });
    await commit;
    assert.equal(proxy().props.value, good);
  }
  host.unmount();
});

test('认证、代理与流总超时提示文案清晰且存在', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });

  assert.match(
    findRow(host.tree, '控制台 Cookie（uin + skey）').props.hint,
    /权限较宽的腾讯云控制台会话，只在确有需要时使用；请优先自动读取桌面端 token\/session/,
  );
  assert.match(
    findRow(host.tree, '出站代理').props.hint,
    /auto 探测到的系统代理传输失败可自动直连；显式 URL（含 auto 下 ORCATERM_PROXY 覆盖）默认 fail-closed，不会静默绕过/,
  );
  assert.match(
    findRow(host.tree, '流总超时（毫秒）').props.hint,
    /软预算，默认 240000；到点仍在活跃窗口内会自动续期（每次 \+50%），持续有数据不再被判超时。0 = 不限制。/,
  );
  assert.match(
    findRow(host.tree, '流硬顶（毫秒）').props.hint,
    /软预算续期累计的上限，默认 1800000（30 分钟）；到顶即收口。0 = 不限制。/,
  );
  assert.match(
    findRow(host.tree, '流空闲超时（毫秒）').props.hint,
    /多久没有任何字节到达算超时，默认 120000；与上面的软预算解耦。0 = 不限制。/,
  );
  // 响应头超时不再兼任 SSE 空闲等待，必须在文案里明确指向流空闲超时。
  assert.match(
    findRow(host.tree, '响应头超时（毫秒）').props.hint,
    /仅约束请求响应头阶段；SSE 读取的空闲等待由下方「流空闲超时」单独控制。/,
  );
  host.unmount();
});

test('所有带标签的输入/下拉/Toggle 都有与行标签一致的可访问名称', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });

  // 面板共有 14 个 input + 5 个 select；每一个都必须带非空 aria-label。
  const controls = findAll(host.tree, (node) => node.type === 'input' || node.type === 'select');
  assert.equal(controls.length, 19, `控件数量变化需同步检查：${controls.length}`);
  for (const control of controls) {
    assert.equal(typeof control.props['aria-label'], 'string', `${control.type} 缺少 aria-label`);
    assert.ok(control.props['aria-label'].trim().length > 0, `${control.type} 的 aria-label 为空`);
  }

  // 逐字段核对 aria-label 与可见 label 逐字一致，避免「加了但名字不对」。
  const expectedInputs = [
    [portInput(host.tree), 'CDP 端口'],
    [exeInput(host.tree), 'OrcaTerm 路径'],
    [proxyInput(host.tree), '出站代理'],
    [rowNumberInput(host.tree, '失败重试次数'), '失败重试次数'],
    [rowNumberInput(host.tree, '响应头超时（毫秒）'), '响应头超时（毫秒）'],
    [rowNumberInput(host.tree, '流总超时（毫秒）'), '流总超时（毫秒）'],
    [rowNumberInput(host.tree, '流硬顶（毫秒）'), '流硬顶（毫秒）'],
    [rowNumberInput(host.tree, '流空闲超时（毫秒）'), '流空闲超时（毫秒）'],
    [rowNumberInput(host.tree, '标题超时（毫秒）'), '标题超时（毫秒）'],
    [rowNumberInput(host.tree, '历史裁剪阈值（字符）'), '历史裁剪阈值（字符）'],
    [rowNumberInput(host.tree, '上下文窗口（token）'), '上下文窗口（token）'],
  ];
  const cookieInput = findInput(
    findRow(host.tree, '手动粘贴 __Secure-ot_session'),
    (props) => typeof props.placeholder === 'string' && props.placeholder.includes('__Secure-ot_session'),
  );
  expectedInputs.push([cookieInput, '手动粘贴 __Secure-ot_session']);
  const consoleRow = findRow(host.tree, '控制台 Cookie（uin + skey）');
  expectedInputs.push([findInput(consoleRow, (props) => props.placeholder === 'uin'), '控制台 Cookie（uin + skey）uin']);
  expectedInputs.push([findInput(consoleRow, (props) => props.placeholder === 'skey'), '控制台 Cookie（uin + skey）skey']);
  for (const [input, label] of expectedInputs) assert.equal(input.props['aria-label'], label);

  const selectLabels = ['获取方式', '默认模型', '备用模型', '连通性测试', '推理强度'];
  for (const label of selectLabels) {
    const select = findAll(findRow(host.tree, label), (node) => node.type === 'select')[0];
    assert.ok(select, `missing select: ${label}`);
    assert.equal(select.props['aria-label'], label);
  }

  // Toggle 是按钮式开关：role=switch + aria-checked + 与行标签一致的 aria-label。
  const toggles = findAll(host.tree, (node) => typeof node.type === 'function' && node.type.name === 'Toggle');
  assert.equal(toggles.length, 6, `toggle 数量变化需同步检查：${toggles.length}`);
  for (const toggle of toggles) {
    const el = toggle.type(toggle.props);
    assert.equal(el.props.role, 'switch');
    assert.equal(el.props['aria-checked'], toggle.props.checked);
    assert.equal(el.props['aria-label'], toggle.props.label);
  }
  host.unmount();
});

test('档位按模型能力渲染：多档出下拉并与行标签 for/id 关联，单档出静态文本不出控件', async () => {
  // 多档模型：下拉是控件，必须有 id 与真 label 的 for 关联，选项来自该模型声明的档位。
  const multi = createHarness();
  await mount(multi);
  const multiRow = findRow(multi.host.tree, '推理强度');
  const multiSelect = findAll(multiRow, (node) => node.type === 'select')[0];
  assert.ok(multiSelect, '多档模型应渲染档位下拉');
  assert.equal(multiSelect.props.id, 'oc-reasoning-effort');
  assert.equal(multiSelect.props['aria-label'], '推理强度');
  assert.deepEqual(optionValues(multiSelect), ['low', 'high', 'max']);
  assert.equal(multiSelect.props.value, 'high', '应取该模型的默认档位');
  // Row 是函数组件，需执行一次才能取到它渲染出的 label 元素。
  const multiRowEl = multiRow.type(multiRow.props);
  const multiLabel = findAll(multiRowEl, (node) => node.type === 'label')[0];
  assert.ok(multiLabel, '档位下拉必须有对应 label 元素');
  assert.equal(multiLabel.props.htmlFor, multiSelect.props.id, 'label 的 for 必须指向下拉 id');
  assert.equal(nodeText(multiLabel), '推理强度');

  // 切换档位按模型落库，不污染其他模型的档位。
  multiSelect.props.onChange({ target: { value: 'max' } });
  await multi.host.flush();
  const saveCall = multi.api.latest('POST', '/config');
  assert.deepEqual(saveCall.body, { reasoningEffortByModel: { m1: 'max' } });
  await completeConfigSave(multi, saveCall, saveCall.body);
  multi.host.unmount();

  // 单档模型：静态文本呈现，不是控件，因此不参与「所有控件都有可访问名称」的统计。
  const single = createHarness();
  await mount(single, makeStatus({
    model: 'hy4',
    models: [
      { id: 'hy4', name: 'Hunyuan4', efforts: ['high'], defaultEffort: 'high' },
      { id: 'm1', name: 'Model One', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
    ],
  }));
  const singleRow = findRow(single.host.tree, '推理强度');
  assert.equal(findAll(singleRow, (node) => node.type === 'select').length, 0, '单档模型不得渲染档位下拉');
  const fixed = findAll(singleRow, (node) => node.props?.className === 'oc-effort-fixed')[0];
  assert.ok(fixed, '单档模型应渲染静态档位');
  assert.equal(nodeText(fixed), 'High');
  assert.match(singleRow.props.hint, /仅支持 High 档，不可调整/);
  const singleRowEl = singleRow.type(singleRow.props);
  assert.equal(findAll(singleRowEl, (node) => node.type === 'label').length, 0, '无控件时行标签保持纯文本标题');
  assert.equal(findAll(singleRowEl, (node) => node.type === 'select').length, 0, '无控件时行内不得有下拉');
  single.host.unmount();
});

test('toast 具 status/live 语义；手动刷新失败保留可关闭错误条与重试', async () => {
  const { api, host } = createHarness();
  await mount({ api, host });

  findButton(host.tree, '刷新状态').props.onClick();
  api.reject(api.latest('GET', '/status'), new Error('manual boom'));
  await host.flush();

  // 首屏已有状态时，失败不能只靠 6 秒 toast：常驻错误条必须出现。
  assert.match(nodeText(host.tree), /状态刷新失败：manual boom/);
  assert.equal(toastOf(host.tree)?.title, '状态读取失败');

  const toastNode = findAll(host.tree, (node) => node.type?.name === 'Toast')[0];
  const toastEl = toastNode.type({ ...toastNode.props, onClose: () => {} });
  assert.equal(toastEl.props.role, 'status');
  assert.equal(toastEl.props['aria-live'], 'polite');

  // 可关闭：关掉后错误条消失，旧状态仍在。
  findButton(host.tree, '关闭').props.onClick();
  await host.flush();
  assert.doesNotMatch(nodeText(host.tree), /状态刷新失败/);
  assert.equal(portInput(host.tree).props.value, '9223');

  // 再次失败后可从错误条直接重试，成功后清除。
  findButton(host.tree, '刷新状态').props.onClick();
  api.reject(api.latest('GET', '/status'), new Error('manual boom 2'));
  await host.flush();
  assert.match(nodeText(host.tree), /状态刷新失败：manual boom 2/);
  findButton(host.tree, '重试').props.onClick();
  const retryCall = [...api.calls].reverse().find((call) => call.method === 'GET' && call.path.endsWith('/status') && !call.settled);
  assert.ok(retryCall, '错误条重试应发起新的 /status');
  api.resolve(retryCall, makeStatus({ cdpPort: 9666 }));
  await host.flush();
  assert.doesNotMatch(nodeText(host.tree), /状态刷新失败/);
  assert.equal(portInput(host.tree).props.value, '9666');
  host.unmount();
});

test('imageSkipped 覆盖 messages.js / index.js 全部已知 reason 并各自归类', async () => {
  const { api, host } = createHarness();
  const reasons = [
    '当前模型 glm 不支持图片识别，已忽略图片',
    '没有 attachment',
    '不支持的图片格式 application/pdf',
    '图片数量超过 10 张',
    '读取附件失败：单张超过 10MB（实际 12345678）',
    '读取附件失败：附件不存在或无法读取',
    '图片内容与声明格式不匹配',
    '总量超过 50MB',
    '收集图片失败：boom',
    '一个完全未知的理由',
  ];
  await mount({ api, host }, makeStatus({}, {
    lastCall: {
      at: '2026-11-25T10:00:00.000Z',
      model: 'm1',
      purpose: 'chat',
      cid: 'cid-1',
      cidSource: 'session',
      promptChars: 1,
      messageCount: 1,
      toolCount: 0,
      imageCount: 0,
      imageSkipped: [...reasons.map((reason) => ({ reason })), { name: 'no-reason.png' }],
    },
  }));

  const text = lastCallText(host.tree);
  assert.doesNotMatch(text, /\[object Object\]/);
  assert.match(
    text,
    /0 张 · 跳过 11 张（模型不支持 1、读取失败 2、格式不支持 2、超量 1、单张过大 1、总量过大 1、收集失败 1、其他 1、未知原因 1）/,
  );
  host.unmount();
});

test('宿主未上报的配置字段如实提示，上报后消失', async () => {
  const { api, host } = createHarness();
  const partial = makeStatus();
  delete partial.config.streamTotalTimeoutMs;
  delete partial.config.titleTimeoutMs;
  delete partial.config.contextWindow;
  await mount({ api, host }, partial);

  // 夹具默认补齐所有数字字段，只故意移除这三个，避免其它字段被误判为宿主未上报。
  assert.match(
    nodeText(host.tree),
    /宿主未上报 流总超时（毫秒）、标题超时（毫秒）、上下文窗口（token）/,
  );
  // 缺省仍按本地默认值显示，便于用户直接编辑。
  assert.equal(rowNumberInput(host.tree, '流总超时（毫秒）').props.value, '240000');
  assert.equal(rowNumberInput(host.tree, '标题超时（毫秒）').props.value, '15000');
  assert.equal(rowNumberInput(host.tree, '上下文窗口（token）').props.value, '262144');

  findButton(host.tree, '刷新状态').props.onClick();
  api.resolve(api.latest('GET', '/status'), makeStatus({
    maxRetries: 2,
    connectTimeoutMs: 60000,
    streamTotalTimeoutMs: 240000,
    titleTimeoutMs: 15000,
    contextTrimChars: 0,
    contextWindow: 131072,
  }));
  await host.flush();
  assert.doesNotMatch(nodeText(host.tree), /宿主未上报/);
  host.unmount();
});

