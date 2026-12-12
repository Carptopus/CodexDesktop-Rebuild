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
