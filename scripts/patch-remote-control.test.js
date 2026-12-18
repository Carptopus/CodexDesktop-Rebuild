const assert = require("node:assert/strict");
const test = require("node:test");

const { MARKER, patchSource, validatePatchedSource } = require("./patch-remote-control");
const { patchRspackSource } = require("./patch-remote-control");

test("Rspack 两个 Remote Control 入口随完整账户状态禁用、启用及等待认证", () => {
  const source = 'function p3(){let e,t,n=(0,c.c)(4),a=(0,E.gh)(T.u),i=(0,E.Ul)(rn.mi);return n[0]!==i||n[1]!==a?(e=()=>{null!=i&&(0,p1.V)(a,i).catch(e=>{(0,p2.l)(a,e),v.v.error("Failed to sync local remote control enablement",{safe:{},sensitive:{error:e}})})},t=[i,a],n[0]=i,n[1]=a,n[2]=e,n[3]=t):(e=n[2],t=n[3]),(0,u.useEffect)(e,t),null}function p5(){let e,t,n,a,i=(0,c.c)(10),{checkGate:r,isLoading:s}=(0,eg.cn)();i[0]!==r?(e=r(rt.Qg),i[0]=r,i[1]=e):e=i[1];let o=e;i[2]!==r||i[3]!==o?(t=r("1042620455")||o,i[2]=r,i[3]=o,i[4]=t):t=i[4];let l=t;return i[5]!==s||i[6]!==o||i[7]!==l?(n=()=>{let e=t5.appServices.remoteConnections;s||null==e||e.setRemoteControlEnabled({enabled:l,oneToOnePairingInAppEnabled:o}).catch(e=>{v.v.warning("[remote-connections/gate-bridge] sync_failed",{safe:{remoteControlConnectionsEnabled:l},sensitive:{error:e}})})},a=[s,o,l],i[5]=s,i[6]=o,i[7]=l,i[8]=n,i[9]=a):(n=i[8],a=i[9]),(0,u.useEffect)(n,a),null}';
  const options = { requireName: "n", authId: "account", authExport: "PO" };
  const result = patchRspackSource(source, options), atom = {}, calls = [];
  let auth = { authMethod: "apikey", authLoading: true };
  const bindings = { n: () => ({ PO: atom }), E: { gh: () => ({}), Ul: value => value === atom ? auth : true },
    T: {}, rn: {}, p1: { V: (context, enabled) => { calls.push(enabled); return Promise.resolve(); } },
    p2: {}, v: { v: {} }, u: { useEffect: callback => callback() }, eg: { cn: () => ({ checkGate: () => true, isLoading: false }) },
    rt: {}, t5: { appServices: { remoteConnections: { setRemoteControlEnabled: value => { calls.push(value); return Promise.resolve(); } } } } };
  const runtime = Function(...Object.keys(bindings), `${result.source};return {sync:p3,bridge:p5}`)(...Object.values(bindings));
  runtime.sync(); runtime.bridge();
  assert.deepEqual(calls, []);
  auth = { authMethod: "apikey", authLoading: false };
  runtime.sync(); runtime.bridge();
  assert.deepEqual(calls.splice(0), [false, { enabled: false, oneToOnePairingInAppEnabled: false }]);
  auth = { authMethod: "chatgpt", authLoading: false };
  runtime.sync(); runtime.bridge();
  assert.deepEqual(calls.splice(0), [true, { enabled: true, oneToOnePairingInAppEnabled: true }]);
  auth = { authMethod: "personalAccessToken", authLoading: false };
  runtime.sync(); runtime.bridge();
  assert.deepEqual(calls.splice(0), [false, { enabled: false, oneToOnePairingInAppEnabled: false }]);
  assert.equal(patchRspackSource(result.source, options).status, "already-patched");
});

function fixture() {
  return [
    "function remoteSync(){let e=(0,cache.c)(4),t=get(Container),[n]=shared(`local_remote_control_enabled`),r,i;return e[0]!==n||e[1]!==t?(r=()=>{n!=null&&sync(t,n).catch(e=>{handle(t,e),log.error(`Failed to sync local remote control enablement`,{error:e})})},i=[n,t],e[0]=n,e[1]=t,e[2]=r,e[3]=i):(r=e[2],i=e[3]),react.useEffect(r,i),null}",
    "var cache,react;",
    "function remoteInit(){return(remoteInit=once((()=>{cache=compiled(),base(),react=reactModule(),sharedInit(),syncInit()})))()}",
    "function currentAccess(){return useAtom(accountAccess)}",
    "var accountAtom,accountAccess;",
    "function accountInit(){return(accountInit=once((()=>{accountAtom=atom(Store,()=>({accountId:null,accountLoading:!0,authLoading:!0,authMethod:null,authenticatedAccountId:null,hasChatGptToken:void 0,requiresAuth:!0,supportedSurface:null})),accountAccess=selector(Store,({get:e})=>e(accountAtom).authMethod)})))()}",
    "function gateBridge(){let e=(0,gateCache.c)(10),{checkGate:t,isLoading:n}=useGates(),r;e[0]===t?r=e[1]:(r=t(oneToOneGate),e[0]=t,e[1]=r);let i=r,a;e[2]!==t||e[3]!==i?(a=t(`1042620455`)||i,e[2]=t,e[3]=i,e[4]=a):a=e[4];let o=a,s,c;return e[5]!==n||e[6]!==i||e[7]!==o?(s=()=>{n||ipc(`set-remote-control-connections-enabled`,{params:{enabled:o,oneToOnePairingInAppEnabled:i}}).catch(e=>{log.warning(`[remote-connections/gate-bridge] sync_failed`,{error:e})})},c=[n,i,o],e[5]=n,e[6]=i,e[7]=o,e[8]=s,e[9]=c):(s=e[8],c=e[9]),react.useEffect(s,c),null}",
    "var gateCache;",
    "function gateInit(){return(gateInit=once((()=>{gateCache=compiled(),gateDeps()})))()}",
  ].join("");
}

test("API-key 清除旧启用值并禁用 Remote Control，ChatGPT 保留官方同步", () => {
  const result = patchSource(fixture());
  assert.equal(result.status, "patched", result.reason);
  validatePatchedSource(result.source);
  assert.equal(result.source.split(MARKER).length - 1, 1);
  assert.match(result.source, /__codexRemoteAccount\?\.authMethod!==`chatgpt`/);
  assert.match(result.source, /n===!0&&__codexSetRemoteEnabled\(!1\),sync\(t,!1\)/);
  assert.match(result.source, /n!=null&&sync\(t,n\)/);
  assert.match(result.source, /function remoteInit\(\).*accountInit\(\),/);
  assert.match(result.source, /function gateInit\(\).*accountInit\(\),/);
  assert.match(result.source, /__codexRemoteGateAccount\?\.authMethod===`chatgpt`/);
  assert.match(result.source, /if\(n\|\|__codexRemoteGateAccount\?\.authLoading\)return/);
  assert.match(result.source, /enabled:o,oneToOnePairingInAppEnabled:i/);
  assert.doesNotMatch(result.source, /codex-remote-gate:/);
});

test("重复应用保持幂等", () => {
  const first = patchSource(fixture());
  assert.equal(first.status, "patched", first.reason);
  const second = patchSource(first.source);
  assert.equal(second.status, "already-patched", second.reason);
  assert.equal(second.source, first.source);
});

test("拒绝继续处理曾经强开 gate 的污染 Bundle", () => {
  const source = `${fixture()}const enabled=!0/*codex-remote-gate:1042620455*/;`;
  const result = patchSource(source);
  assert.equal(result.status, "unexpected-shape");
  assert.match(result.reason, /官方资源重新生成/);
});

test("没有 Remote Control 同步组件时不适用", () => {
  assert.equal(patchSource("const value=1;").status, "not-applicable");
});

test("catalog 模式要求 enabled selector、完整认证 atom 及初始化器的真实导入", () => {
  const source = 'import{catalog as enabledAtom,account as currentAccount,initialize as initAuth}from"./app-initial-fixture.js";' +
    fixture().replace('[n]=shared(`local_remote_control_enabled`)', 'n=useAtom(enabledAtom)');
  const dependency = "var enabled,account;function init(){enabled=select(({get:e})=>e(catalog)?.localRemoteControlEnabled),account=atom(()=>({accountLoading:true,authLoading:true,authMethod:null,authenticatedAccountId:null,hasChatGptToken:null,requiresAuth:true,supportedSurface:null}))}export{enabled as catalog,account,init as initialize};";
  const result = patchSource(source, { resolveModule: () => dependency });
  assert.equal(result.status, "patched", result.reason);
  assert.equal(patchSource(result.source).status, "already-patched");
  assert.equal(patchSource(source).status, "unexpected-shape");
  assert.equal(patchSource(source, { resolveModule: () => dependency.replace("localRemoteControlEnabled", "otherEnabled") }).status, "unexpected-shape");
  assert.equal(patchSource(source, { resolveModule: () => dependency.replace("account,init as", "other as account,init as") }).status, "unexpected-shape");
});

test("执行生成组件验证认证加载、存储清理及两个 Remote Control 同步入口", async () => {
  const result = patchSource(fixture());
  assert.equal(result.status, "patched", result.reason);
  const { parse } = require("acorn");
  const vm = require("node:vm");
  const functions = parse(result.source, { ecmaVersion: "latest", sourceType: "module" }).body
    .filter(node => node.type === "FunctionDeclaration" && ["remoteSync", "gateBridge"].includes(node.id.name));
  assert.equal(functions.length, 2);
  const events = [], container = {};
  let account, enabled, gateLoading = false, remoteGate = true, pairingGate = true;
  const context = vm.createContext({
    get: () => container, Container: {}, accountAtom: {}, useAtom: () => account,
    shared: () => [enabled, value => { enabled = value; events.push(["storage", value]); }],
    sync: async (target, value) => { assert.equal(target, container); events.push(["sync", value]); },
    react: { useEffect: effect => effect() }, oneToOneGate: "pairing",
    useGates: () => ({ isLoading: gateLoading, checkGate: gate => gate === "pairing" ? pairingGate : remoteGate }),
    ipc: async (method, value) => events.push([method, JSON.parse(JSON.stringify(value.params))]),
  });
  vm.runInContext(functions.map(node => result.source.slice(node.start, node.end)).join(";"), context);
  for (const authMethod of ["apikey", "chatgpt", "copilot"]) {
    enabled = true;
    events.length = 0;
    account = { authMethod, authLoading: true };
    context.remoteSync(); context.gateBridge();
    assert.deepEqual(events, [], "认证加载期间不能同步或清理存储");
    account.authLoading = false;
    context.remoteSync(); context.gateBridge();
    await Promise.resolve();
    const chatgpt = authMethod === "chatgpt";
    assert.deepEqual(events, [
      ...chatgpt ? [] : [["storage", false]], ["sync", chatgpt],
      ["set-remote-control-connections-enabled", { enabled: chatgpt, oneToOnePairingInAppEnabled: chatgpt }],
    ]);
  }
  events.length = 0;
  account = { authMethod: "chatgpt", authLoading: false };
  remoteGate = false; pairingGate = false;
  context.gateBridge();
  assert.deepEqual(events.at(-1), ["set-remote-control-connections-enabled", {
    enabled: false, oneToOnePairingInAppEnabled: false,
  }], "ChatGPT 仍遵循官方 gate，不能被强制开启");
  events.length = 0;
  gateLoading = true;
  context.gateBridge();
  assert.deepEqual(events, [], "gate 加载期间不提前发送状态");
});

function retryFixture() {
  return [
    'function vh(){let e,t,n=(0,p.c)(4),a=R.g(U.u),r=R.y(sH.m);return n[0]!==r||n[1]!==a?(e=()=>{null!=r&&vu.V(a,r).catch(e=>{vp.l(a,e),_.v.error("Failed to sync local remote control enablement",{safe:{},sensitive:{error:e}})})},t=[r,a],n[0]=r,n[1]=a,n[2]=e,n[3]=t):(e=n[2],t=n[3]),(0,h.useEffect)(e,t),null}',
    'function vm(){let e,t,n,a,r=(0,p.c)(10),{checkGate:i,isLoading:s}=eq.c();r[0]!==i?(e=i(sq.Q),r[0]=i,r[1]=e):e=r[1];let l=e;r[2]!==i||r[3]!==l?(t=i("1042620455")||l,r[2]=i,r[3]=l,r[4]=t):t=r[4];let o=t;return r[5]!==s||r[6]!==l||r[7]!==o?(n=()=>{let e,t=v.appServices.remoteConnections;if(s||null==t)return;let n=new AbortController,a=[5e3,3e4,6e4],r=()=>{window.clearTimeout(e),window.removeEventListener("focus",r),t.setRemoteControlEnabled({enabled:o,oneToOnePairingInAppEnabled:l}).catch(t=>{o&&!n.signal.aborted&&(document.hasFocus()&&a.length>0&&(e=window.setTimeout(r,a.shift())),window.addEventListener("focus",r,{once:!0,signal:n.signal})),_.v.warning("[remote-connections/gate-bridge] sync_failed",{safe:{remoteControlConnectionsEnabled:o},sensitive:{error:t}})})};return r(),()=>{window.clearTimeout(e),n.abort()}},a=[s,l,o],r[5]=s,r[6]=l,r[7]=o,r[8]=n,r[9]=a):(n=r[8],a=r[9]),(0,h.useEffect)(n,a),null}',
  ].join("");
}

function createRemoteHarness(source, { requireName, authId, authExport }) {
  const { parse } = require("acorn");
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "script", allowReturnOutsideFunction: true });
  const authDeclaration = ast.body.find(node => node.type === "VariableDeclaration" &&
    node.declarations.some(item => item.id?.name === "__codexRemoteAuth"));
  assert.ok(authDeclaration, "补丁应注入认证模块读取");
  const functions = ast.body.filter(node => node.type === "FunctionDeclaration");
  const syncFunction = functions.filter(node =>
    source.slice(node.start, node.end).includes("Failed to sync local remote control enablement"));
  const gateFunction = functions.filter(node =>
    source.slice(node.start, node.end).includes("remote-connections/gate-bridge"));
  assert.equal(syncFunction.length, 1);
  assert.equal(gateFunction.length, 1);

  const authAtom = {}, container = {};
  const syncCalls = [], bridgeCalls = [], controllers = [], timers = [], listeners = [], warnings = [];
  const pairingId = { id: "one-to-one-pairing" };
  let account = { authMethod: "apikey", authLoading: false };
  let catalogState = true, gateLoading = false, remoteGate = true, pairingGate = true, focused = true;
  let rejectNextSync = false, rejectNextBridge = false, effectSink = null;
  class FakeAbortController {
    constructor() {
      this.signal = { aborted: false };
      controllers.push(this);
    }
    abort() {
      this.signal.aborted = true;
    }
  }
  const bindings = {
    [requireName]: id => {
      assert.equal(id, authId);
      return { [authExport]: authAtom };
    },
    R: {
      g: () => container,
      y: value => value === authAtom ? account : catalogState,
    },
    U: { u: {} },
    sH: { m: {} },
    h: {
      useEffect: (callback, dependencies) => {
        assert.ok(effectSink, "useEffect 应在组件渲染期间调用");
        effectSink.push({ callback, dependencies });
      },
    },
    vu: {
      V: (target, value) => {
        assert.equal(target, container);
        syncCalls.push(value);
        if (rejectNextSync) {
          rejectNextSync = false;
          return Promise.reject(new Error("sync failed"));
        }
        return Promise.resolve();
      },
    },
    vp: { l: () => {} },
    _: { v: { error: () => {}, warning: (...args) => warnings.push(args) } },
    eq: {
      c: () => ({
        checkGate: id => id === pairingId ? pairingGate : remoteGate,
        isLoading: gateLoading,
      }),
    },
    sq: { Q: pairingId },
    v: {
      appServices: {
        remoteConnections: {
          setRemoteControlEnabled: options => {
            bridgeCalls.push({ ...options });
            if (rejectNextBridge) {
              rejectNextBridge = false;
              return Promise.reject(new Error("gate sync failed"));
            }
            return Promise.resolve();
          },
        },
      },
    },
    window: {
      clearTimeout: timer => {
        if (timer) timer.cleared = true;
      },
      setTimeout: (callback, delay) => {
        const timer = { callback, delay, cleared: false };
        timers.push(timer);
        return timer;
      },
      addEventListener: (event, callback, options) => {
        listeners.push({ event, callback, options, removed: false });
      },
      removeEventListener: (event, callback) => {
        const listener = listeners.find(item => item.event === event && item.callback === callback && !item.removed);
        if (listener) listener.removed = true;
      },
    },
    document: { hasFocus: () => focused },
    AbortController: FakeAbortController,
  };
  const keys = Object.keys(bindings);
  const factory = Function(...keys,
    `${source.slice(authDeclaration.start, authDeclaration.end)};`
    + `${source.slice(syncFunction[0].start, syncFunction[0].end)};`
    + `${source.slice(gateFunction[0].start, gateFunction[0].end)};`
    + `return {sync:${syncFunction[0].id.name},bridge:${gateFunction[0].id.name}};`);
  const runtime = factory(...keys.map(key => bindings[key]));

  const render = fn => {
    const localEffects = [];
    effectSink = localEffects;
    try {
      assert.equal(fn(), null);
    } finally {
      effectSink = null;
    }
    assert.equal(localEffects.length, 1, "每个 Remote Control 组件应只安装一个 effect");
    return localEffects[0];
  };
  return {
    syncCalls, bridgeCalls, controllers, timers, listeners, warnings,
    renderSync: () => render(runtime.sync),
    renderBridge: () => render(runtime.bridge),
    setAccount: value => { account = value; },
    setCatalogState: value => { catalogState = value; },
    setGateLoading: value => { gateLoading = value; },
    setGates: ({ remote, pairing }) => {
      remoteGate = remote;
      pairingGate = pairing;
    },
    setFocused: value => { focused = value; },
    rejectNext: kind => {
      if (kind === "sync") rejectNextSync = true;
      else rejectNextBridge = true;
    },
    flush: () => new Promise(resolve => setImmediate(resolve)),
  };
}

async function assertRspackRemoteBehavior(source, options) {
  let harness = createRemoteHarness(source, options);
  harness.setAccount({ authMethod: "apikey", authLoading: true });
  let effect = harness.renderSync();
  assert.equal(effect.callback(), undefined, "认证加载期间同步组件不应执行 effect");
  effect = harness.renderBridge();
  assert.equal(effect.callback(), undefined, "认证加载期间 gate bridge 不应执行 effect");
  assert.deepEqual(harness.syncCalls, []);
  assert.deepEqual(harness.bridgeCalls, []);
  assert.equal(harness.controllers.length, 0, "认证加载期间不能创建重试控制器");

  harness = createRemoteHarness(source, options);
  harness.setAccount({ authMethod: "apikey", authLoading: false });
  harness.setCatalogState(true);
  harness.setGates({ remote: true, pairing: true });
  harness.setFocused(true);
  harness.rejectNext("bridge");
  effect = harness.renderSync();
  effect.callback();
  effect = harness.renderBridge();
  let cleanup = effect.callback();
  assert.equal(typeof cleanup, "function");
  await harness.flush();
  assert.deepEqual(harness.syncCalls, [false], "非 ChatGPT 必须向 app-server 同步 false");
  assert.deepEqual(harness.bridgeCalls, [{ enabled: false, oneToOnePairingInAppEnabled: false }],
    "非 ChatGPT 必须禁用 gate，即使本地 gate 和存储仍为 true");
  assert.equal(harness.timers.length, 0, "禁用失败不能进入 ChatGPT 重试循环");
  assert.equal(harness.listeners.length, 0, "禁用失败不能注册 focus 重试");
  assert.equal(harness.controllers.length, 1);
  assert.equal(harness.controllers[0].signal.aborted, false);
  cleanup();
  assert.equal(harness.controllers[0].signal.aborted, true);
  assert.equal(harness.warnings.length, 1);

  harness = createRemoteHarness(source, options);
  harness.setAccount({ authMethod: "chatgpt", authLoading: false });
  harness.setCatalogState(true);
  harness.setGates({ remote: true, pairing: true });
  harness.setFocused(true);
  harness.rejectNext("bridge");
  effect = harness.renderSync();
  effect.callback();
  effect = harness.renderBridge();
  cleanup = effect.callback();
  assert.equal(typeof cleanup, "function");
  await harness.flush();
  assert.deepEqual(harness.syncCalls, [true]);
  assert.deepEqual(harness.bridgeCalls, [{ enabled: true, oneToOnePairingInAppEnabled: true }]);
  assert.equal(harness.controllers.length, 1);
  assert.deepEqual(harness.timers.map(timer => timer.delay), [5000]);
  assert.equal(harness.listeners.length, 1);
  assert.equal(harness.listeners[0].event, "focus");
  assert.equal(harness.listeners[0].options.once, true);
  assert.equal(harness.listeners[0].options.signal, harness.controllers[0].signal);
  harness.timers[0].callback();
  await harness.flush();
  assert.deepEqual(harness.bridgeCalls, [
    { enabled: true, oneToOnePairingInAppEnabled: true },
    { enabled: true, oneToOnePairingInAppEnabled: true },
  ], "ChatGPT 的官方定时重试必须保留");
  assert.equal(harness.timers[0].cleared, true);
  assert.equal(harness.listeners[0].removed, true);
  cleanup();
  assert.equal(harness.controllers[0].signal.aborted, true);

  harness = createRemoteHarness(source, options);
  harness.setAccount({ authMethod: "chatgpt", authLoading: false });
  harness.setCatalogState(null);
  effect = harness.renderSync();
  effect.callback();
  await harness.flush();
  assert.deepEqual(harness.syncCalls, [], "ChatGPT 仍遵循上游 null 状态，不强制发送");

  harness = createRemoteHarness(source, options);
  harness.setAccount({ authMethod: "chatgpt", authLoading: false });
  harness.setGates({ remote: true, pairing: false });
  effect = harness.renderBridge();
  cleanup = effect.callback();
  await harness.flush();
  assert.deepEqual(harness.bridgeCalls, [{ enabled: true, oneToOnePairingInAppEnabled: false }],
    "ChatGPT gate 继续遵循官方 checkGate 计算");
  cleanup();

  harness = createRemoteHarness(source, options);
  harness.setAccount({ authMethod: "chatgpt", authLoading: false });
  harness.setGateLoading(true);
  harness.setGates({ remote: true, pairing: true });
  effect = harness.renderBridge();
  assert.equal(effect.callback(), undefined, "gate 加载期间应保持原实现的提前返回");
  await harness.flush();
  assert.equal(harness.controllers.length, 0);
  assert.deepEqual(harness.bridgeCalls, []);
}

test("26.1215 重试 effect 原样保留并受认证隔离约束", async () => {
  const options = { requireName: "n", authId: "account", authExport: "PO" };
  const result = patchRspackSource(retryFixture(), options);
  assert.equal(result.status, "patched", result.reason);
  validatePatchedSource(result.source);
  assert.equal(result.source.split(MARKER).length - 1, 1);
  assert.match(result.source, /return \(\(\)=>\{let e,t=v\.appServices\.remoteConnections;.*new AbortController/);
  assert.match(result.source, /\.catch\(t=>\{o&&!n\.signal\.aborted/);
  assert.equal(patchRspackSource(result.source, options).status, "already-patched");
  await assertRspackRemoteBehavior(result.source, options);
});

test("重试 effect 结构漂移时明确失败", () => {
  const options = { requireName: "n", authId: "account", authExport: "PO" };
  assert.throws(
    () => patchRspackSource(retryFixture().replace("new AbortController", "{}"), options),
    /重试 effect 结构漂移/,
  );
  assert.throws(
    () => patchRspackSource(retryFixture().replace("oneToOnePairingInAppEnabled:l", "other:l"), options),
    /enabled binding 漂移/,
  );
});

test("26.1215 真实 DdoP 模块生成函数保留认证隔离与官方重试", {
  skip: !process.env.CODEX_REBUILD_1215_BUNDLE,
}, async () => {
  const path = require("node:path");
  const { parse } = require("acorn");
  const { findFrontendModules, moduleExports } = require("./rspack-util");
  const { nodes } = require("./patch-ast-util");
  const directory = process.env.CODEX_REBUILD_1215_BUNDLE;
  const accounts = findFrontendModules(directory, {
    all: ["authenticatedAccountId", "authLoading", "supportedSurface", "hasChatGptToken"],
    test: source => /accountId:null,accountLoading:!0,/.test(source),
  });
  assert.equal(new Set(accounts.map(item => item.id)).size, 1);
  const auth = accounts[0];
  const authAst = parse(auth.source, { ecmaVersion: "latest", sourceType: "module" });
  const atoms = nodes(authAst, node => node.type === "VariableDeclarator" &&
    node.id.type === "Identifier" && node.init?.type === "CallExpression" &&
    ["accountLoading", "authLoading", "requiresAuth", "supportedSurface"]
      .every(term => auth.source.slice(node.init.start, node.init.end).includes(term)));
  assert.equal(atoms.length, 1);
  const exported = moduleExports(auth).filter(item => item.value === atoms[0].id.name);
  assert.equal(exported.length, 1);
  assert.equal(auth.id, "CWeU");
  assert.equal(exported[0].exported, "P");

  const targets = findFrontendModules(directory, {
    all: ["Failed to sync local remote control enablement", "remote-connections/gate-bridge"],
  });
  assert.equal(targets.length, 1);
  const target = targets[0];
  assert.equal(target.id, "DdoP");
  assert.equal(path.basename(target.file), "979207.283d12de3d.js");
  const options = { requireName: target.requireName, authId: auth.id, authExport: exported[0].exported };
  const result = patchRspackSource(target.source, options);
  assert.equal(result.status, "patched", result.reason);
  validatePatchedSource(result.source);
  assert.equal(patchRspackSource(result.source, options).status, "already-patched");
  await assertRspackRemoteBehavior(result.source, options);
});
