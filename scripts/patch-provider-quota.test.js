const test = require("node:test");
const assert = require("node:assert/strict");

const { MARKER, getProviderMetadata, patchSource } = require("./patch-provider-quota");
const { patchRspackComposer, patchRspackQuotaCaller } = require("./patch-provider-quota");

test("Rspack 按实际 Provider 隔离两项额度原因，保留其他禁发原因与 Hook", () => {
  const source = 'function Composer(){let scope=useScope(),conversation=thread(),host=hostId(),saved=(0,read.thread)(deps.host,conversation),context;'
    + 'cache()?(context={conversationId:conversation,hostId:host}):context=cached();'
    + 'let config=useConfig(context),reserve=read.thread(quota.hard,host),usage=(0,read.value)("local"===host&&quota.usage);'
    + 'save(config.isConfigDataPending,config.resolvedConfig,scope.value.kind);'
    + 'let other=external&&"caller-disabled",blocked=reserve&&"reserve-limit",limited=usage&&"usage-limit";'
    + 'return {submitDisabledReasons:[other,blocked,limited].filter(Boolean).join(",")}}';
  const options = { providerModule: "provider", providerExport: "saved", imports: [{ local: "deps", id: "provider" }] };
  const patched = patchRspackComposer(source, options);
  assert.equal(patchRspackComposer(patched, options), patched);
  const vm = require("node:vm");
  let state = {}, hookCalls;
  const deps = { host: {}, saved: {} }, quota = { hard: {}, usage: {} };
  const context = vm.createContext({ URL, deps, quota, external: true, useScope: () => ({ value: state.scope ?? { kind: "local" } }),
    thread: () => "thread-a", hostId: () => "local", cache: () => true, save() {}, useConfig: () => ({
      isConfigDataPending: state.pending ?? false, resolvedConfig: {
        model_provider: state.provider ?? "custom", model_providers: { custom: { base_url: state.baseUrl ?? "https://proxy.example/v1" } },
      } }), read: { thread: atom => { hookCalls++; return atom === deps.saved ? state.savedProvider ?? null : true; },
      value: () => { hookCalls++; return true; } } });
  vm.runInContext(patched, context);
  for (const [scenario, expected] of [
    [{}, "caller-disabled"],
    [{ baseUrl: "https://chatgpt.com/backend-api/codex" }, "caller-disabled,reserve-limit,usage-limit"],
    [{ pending: true }, "caller-disabled,reserve-limit,usage-limit"],
    [{ savedProvider: "openai" }, "caller-disabled,reserve-limit,usage-limit"],
    [{ provider: "openai" }, "caller-disabled,reserve-limit,usage-limit"],
    [{ scope: { kind: "cloud" } }, "caller-disabled,reserve-limit,usage-limit"],
    [{ scope: { kind: "new", cloudThreadPrototype: true } }, "caller-disabled,reserve-limit,usage-limit"],
  ]) {
    state = scenario; hookCalls = 0;
    assert.equal(context.Composer().submitDisabledReasons, expected);
    assert.equal(hookCalls, 4, "原有 Hook 与新增 Provider Hook 每次仍无条件执行");
  }
  assert.throws(() => patchRspackComposer(source.replace('"usage-limit"', '"different-limit"'), options), /quota composer/);
});

test("26.1120 在资格选择器消费端按同一 Provider 语义隔离额度原因", () => {
  const source = [
    "function Caller(){",
    'let thread="thread-a",host=(0,read)(u.qX,thread),controller=useController(),',
    "quota=(0,read)(P.o,host),other=external&&\"caller-disabled\",otherBlocked=blocked&&\"provider-blocked\",joined;",
    "let{configData:config}=(0,read.config)({conversationId:thread,hostId:host});",
    "save(config.isConfigDataPending,config.resolvedConfig,controller.value.kind);",
    "cache()?(joined=[other,otherBlocked,quota].filter(Boolean)):joined=cached;",
    'let result=joined.join(",");return{submitDisabledReasons:result}}',
  ].join("");
  const options = { providerModule: "tl5a", providerExport: "jR",
    selectorModule: "a6kU", selectorExport: "o",
    imports: [{ local: "u", id: "tl5a" }, { local: "P", id: "a6kU" }] };
  const patched = patchRspackQuotaCaller(source, options);
  assert.equal(patchRspackQuotaCaller(patched, options), patched);
  const vm = require("node:vm");
  let state = {}, hookCalls = 0;
  const provider = {}, selector = {}, host = {};
  const readHook = (atom, key) => {
    if (atom === host) {
      hookCalls++;
      assert.equal(key, "thread-a");
      return "local";
    }
    if (atom === provider) {
      hookCalls++;
      assert.equal(key, "thread-a");
      return state.threadProvider ?? null;
    }
    if (atom === selector) {
      hookCalls++;
      assert.equal(key, "local");
      return "reserve-limit,usage-limit";
    }
    throw new Error("unknown atom");
  };
  readHook.config = () => ({ configData: {
    isConfigDataPending: state.pending ?? false,
    resolvedConfig: {
      model_provider: state.provider ?? "custom",
      model_providers: { custom: { base_url: state.baseUrl ?? "https://proxy.example/v1" } },
    },
  } });
  const context = vm.createContext({
    URL, external: true, blocked: true, cached: [], save() {},
    u: { qX: host, jR: provider }, P: { o: selector },
    useController: () => ({ value: state.controller ?? { kind: "local" } }),
    read: readHook,
    cache: () => true,
  });
  vm.runInContext(patched, context);
  for (const [scenario, expected] of [
    [{}, "caller-disabled,provider-blocked"],
    [{ baseUrl: "https://chatgpt.com/backend-api/codex" },
      "caller-disabled,provider-blocked,reserve-limit,usage-limit"],
    [{ pending: true }, "caller-disabled,provider-blocked,reserve-limit,usage-limit"],
    [{ threadProvider: "openai" }, "caller-disabled,provider-blocked,reserve-limit,usage-limit"],
    [{ provider: "openai" }, "caller-disabled,provider-blocked,reserve-limit,usage-limit"],
    [{ controller: { kind: "cloud" } },
      "caller-disabled,provider-blocked,reserve-limit,usage-limit"],
    [{ controller: { kind: "new", cloudThreadPrototype: true } },
      "caller-disabled,provider-blocked,reserve-limit,usage-limit"],
  ]) {
    state = scenario;
    hookCalls = 0;
    assert.equal(context.Caller().submitDisabledReasons, expected);
    assert.equal(hookCalls, 3, "主机、Provider 与资格选择器读取必须无条件执行");
  }
  assert.throws(() => patchRspackQuotaCaller(
    source.replace("other,otherBlocked,quota", "other,otherBlocked"), options),
  /submit reasons array/);
});

function fixture() {
  return [
    "import{provider as threadProvider,quota as quotaAtom,hard as hardBlockAtom,host as hostAtom}from'./initial.js';",
    "function providerFor(store,id,config){return store.get(threadProvider,id)??config.model_provider}",
    "function Composer(props){",
    "let{submitDisabled:external}=props,scope=useScope(),conversation=currentConversation(),host=read(hostAtom,conversation),context;",
    "cacheMiss()?(context=conversation==null?null:{conversationId:conversation,hostId:host}):context=cached();",
    "let accountQuota=read(quotaAtom,context),config=useConfig(target),hardQuota=value(host===`local`&&hardBlockAtom);",
    "let disabled=external||accountQuota||config.isLoading||hardQuota;",
    "save(config.isConfigDataPending?null:config.resolvedConfig,scope.value.kind);",
    "return jsx(Editor,{submitDisabled:disabled})",
    "}",
  ].join("");
}

function legacyFixture() {
  return fixture().replace(
    "hardQuota=value(host===`local`&&hardBlockAtom)",
    "hardQuota=value(hardBlockAtom)&&host===`local`",
  );
}

test("按新版 Composer 数据流隔离第三方 Provider 的官方额度门槛", () => {
  const result = patchSource(fixture());

  assert.equal(result.status, "patched", result.reason);
  assert.ok(result.code.includes(MARKER));
  assert.match(result.code, /const __codexQuotaThreadProvider=read\(threadProvider,conversation\)/);
  assert.match(result.code, /\(!__codexUsesCustomProvider&&accountQuota\)/);
  assert.match(result.code, /\(!__codexUsesCustomProvider&&hardQuota\)/);
  assert.equal(patchSource(result.code).status, "already");
});

test("多个 Provider 读取仍要求指向同一个会话 Provider atom", () => {
  const source = fixture().replace(
    "function Composer(props){",
    "function another(get,id,config){return get(threadProvider,id)??config.model_provider}function Composer(props){",
  );

  assert.equal(getProviderMetadata(source).threadProviderAtom, "threadProvider");
  const result = patchSource(source);
  assert.equal(result.status, "patched", result.reason);
});

test("兼容 26.1007 的独立本地主机额度门槛", () => {
  const result = patchSource(legacyFixture());

  assert.equal(result.status, "patched", result.reason);
  assert.match(result.code, /\(!__codexUsesCustomProvider&&hardQuota\)/);
  assert.equal(patchSource(result.code).status, "already");
});

test("会话 Provider atom 不唯一时拒绝补丁", () => {
  const source = fixture().replace(
    "function Composer(props){",
    "function other(get,id,config){return get(otherProvider,id)??config.model_provider}function Composer(props){",
  );
  const result = patchSource(source);

  assert.equal(result.status, "error");
  assert.match(result.reason, /thread-provider lookup is ambiguous/);
});

test("拆分 Composer 只沿真实初始模块导出识别 Provider atom", () => {
  const source = fixture().replace(/import[^;]+;/,
    'import{quota as quotaAtom,hard as hardBlockAtom,host as hostAtom}from"./app-initial-fixture.js";')
    .replace("function providerFor(store,id,config){return store.get(threadProvider,id)??config.model_provider}", "");
  const dependency = "var atom;function init(){atom=cj(({summary:e})=>e.modelProvider||null)}function providerFor(get,id,config){return get(atom,id)??config.model_provider}export{atom as provider,init as initialize};";
  const options = { resolveModule: name => { assert.equal(name, "./app-initial-fixture.js"); return dependency; } };
  const result = patchSource(source, options);
  assert.equal(result.status, "patched", result.reason);
  assert.match(result.code, /provider as __codexQuotaThreadProviderAtom/);
  assert.match(result.code, /initialize as __codexQuotaThreadProviderInit/);
  assert.match(result.code, /__codexQuotaThreadProviderInit\(\),read\(__codexQuotaThreadProviderAtom,conversation\)/);
  assert.equal(patchSource(result.code, options).status, "already");
  assert.equal(patchSource(source).status, "error");
  assert.equal(patchSource(source, { resolveModule: () => dependency.replace("modelProvider", "otherProvider") }).status, "error");
  assert.equal(patchSource(source, { resolveModule: () => dependency.replace("atom as provider", "other as provider") }).status, "error");
});

test("拆分 Composer 执行时不调用被参数遮蔽的官方导入名", () => {
  const source = fixture().replace(/import[^;]+;/,
    'import{provider as p,initialize as Ie,quota as quotaAtom,hard as hardBlockAtom,host as hostAtom}from"./app-initial-fixture.js";')
    .replace("function providerFor(store,id,config){return store.get(threadProvider,id)??config.model_provider}", "")
    .replace("let{submitDisabled:external}=props", "let{submitDisabled:external,composerController:Ie,provider:p}=props");
  const dependency = "var atom;function init(){atom=cj(({summary:e})=>e.modelProvider||null)}function providerFor(get,id,config){return get(atom,id)??config.model_provider}export{atom as provider,init as initialize};";
  const options = { resolveModule: () => dependency };
  const result = patchSource(source, options);
  assert.equal(result.status, "patched", result.reason);
  assert.equal(patchSource(result.code, options).status, "already");
  const { parse } = require("acorn"), vm = require("node:vm");
  const ast = parse(result.code, { ecmaVersion: "latest", sourceType: "module" });
  const composer = ast.body.find(node => node.type === "FunctionDeclaration" && node.id.name === "Composer");
  const atom = {}, context = vm.createContext({ URL, target: {}, Editor: {},
    __codexQuotaThreadProviderAtom: atom,
    __codexQuotaThreadProviderInit: () => { context.initialized = true; },
    quotaAtom: "quota", hardBlockAtom: "hard", hostAtom: "host",
    cacheMiss: () => true, currentConversation: () => "thread-a",
    useScope: () => ({ value: { kind: "local" } }),
    useConfig: () => ({ isConfigDataPending: false, resolvedConfig: {
      model_provider: "custom", model_providers: { custom: { base_url: "https://proxy.example/v1" } } } }),
    read: item => {
      if (item === atom) { assert.equal(context.initialized, true); return context.savedProvider; }
      return item === "host" ? "local" : true;
    }, value: () => true, save: () => {}, jsx: (_, props) => props });
  vm.runInContext(result.code.slice(composer.start, composer.end), context);
  assert.equal(context.Composer({ composerController: {}, provider: "shadow" }).submitDisabled, false);
  assert.equal(context.Composer({ submitDisabled: true }).submitDisabled, true);
  context.savedProvider = "openai";
  assert.equal(context.Composer({}).submitDisabled, true, "官方会话额度门槛保留");
});

test("实际生成的发送门槛只忽略明确第三方端点的官方额度", () => {
  const result = patchSource(fixture());
  assert.equal(result.status, "patched", result.reason);
  const { parse } = require("acorn");
  const composer = parse(result.code, { ecmaVersion: "latest", sourceType: "module" }).body
    .find(node => node.type === "FunctionDeclaration" && node.id.name === "Composer");
  const source = result.code.slice(composer.start, composer.end);
  const vm = require("node:vm");
  let state;
  const context = vm.createContext({
    URL, threadProvider: "provider", quotaAtom: "quota", hardBlockAtom: "hard", hostAtom: "host",
    target: {}, Editor: {}, cacheMiss: () => true, currentConversation: () => "thread-a",
    useScope: () => ({ value: state.scope ?? { kind: "local" } }),
    useConfig: () => ({ isLoading: false, isConfigDataPending: state.pending ?? false,
      resolvedConfig: { model_provider: "custom", model_providers: state.providers } }),
    read: atom => atom === "provider" ? state.threadProvider : atom === "host" ? "local" : true,
    value: () => true, save: () => {}, jsx: (_, props) => props,
  });
  vm.runInContext(source, context);
  for (const endpoint of ["https://proxy.example/v1", "http://127.0.0.1:8080/v1"]) {
    state = { providers: { custom: { base_url: endpoint, requires_openai_auth: true } } };
    assert.equal(context.Composer({}).submitDisabled, false, endpoint);
    assert.equal(context.Composer({ submitDisabled: true }).submitDisabled, true,
      "外部禁用条件不能因自定义 Provider 被忽略");
  }
  for (const endpoint of [undefined, "", "https://chatgpt.com/backend-api/codex",
    "https://sub.chatgpt.com./codex", "https://chat.openai.com/codex", "file:///tmp/api", "invalid"]) {
    state = { providers: { custom: { base_url: endpoint } } };
    assert.equal(context.Composer({}).submitDisabled, true, String(endpoint));
  }
  state = { providers: { custom: { base_url: "https://proxy.example/v1" } }, pending: true };
  assert.equal(context.Composer({}).submitDisabled, true, "待解析配置不能绕过额度");
  state = { providers: { custom: { base_url: "https://proxy.example/v1" } }, threadProvider: "openai" };
  assert.equal(context.Composer({}).submitDisabled, true, "已保存会话 Provider 优先于当前配置");
  state = { providers: { custom: { base_url: "https://proxy.example/v1" } }, scope: { kind: "cloud" } };
  assert.equal(context.Composer({}).submitDisabled, true, "云会话不能绕过官方额度");
});

test("真实 ASAR 的 Composer 参数作用域内执行额度补丁", { skip: !process.env.CODEX_REBUILD_QUOTA_ASAR }, () => {
  const asar = require("@electron/asar"), vm = require("node:vm");
  const { parse } = require("acorn"), { walk } = require("./patch-ast-util");
  const file = process.env.CODEX_REBUILD_QUOTA_ASAR;
  const candidates = asar.listPackage(file).filter(name => /codex-composer-adapter-.*\.js$/.test(name))
    .map(name => asar.extractFile(file, name.slice(1)).toString())
    .filter(source => source.includes("isConfigDataPending"));
  assert.equal(candidates.length, 1);
  const options = { resolveModule: name => asar.extractFile(file,
    `webview\\assets\\${name.replace("./", "")}`).toString() };
  const result = patchSource(candidates[0], options);
  assert.notEqual(result.status, "error", result.reason);
  assert.equal(patchSource(result.code, options).status, "already");
  const ast = parse(result.code, { ecmaVersion: "latest", sourceType: "module" });
  const composer = ast.body.find(node => node.type === "FunctionDeclaration" &&
    node.body.body.some(statement => statement.declarations?.[0]?.id.name === "__codexQuotaThreadProvider"));
  assert.ok(composer);
  const guard = composer.body.body.find(node => node.declarations?.[0]?.id.name === "__codexQuotaThreadProvider");
  const lookup = guard.declarations[0].init;
  assert.equal(lookup.type, "SequenceExpression");
  const read = lookup.expressions.at(-1);
  let config, scope;
  walk(guard, node => {
    if (node.type === "MemberExpression" && node.property.name === "isConfigDataPending") config = node.object.name;
    if (node.type === "MemberExpression" && node.property.name === "kind") scope = node.object.object.name;
  });
  // 保留真实参数解构，不能在全局伪造 Ie 函数后单独执行 guard 掩盖遮蔽。
  const pattern = composer.body.body.flatMap(node => node.declarations ?? [])
    .find(node => node.id.type === "ObjectPattern" && node.id.properties.some(prop => prop.key?.name === "composerController"))?.id;
  assert.ok(pattern);
  let savedProvider = null, initialized = false;
  const atom = {}, context = vm.createContext({ URL, props: { composerController: {} },
    __codexQuotaThreadProviderAtom: atom,
    __codexQuotaThreadProviderInit: () => { initialized = true; },
    [read.callee.name]: value => { assert.equal(value, atom); assert.ok(initialized); return savedProvider; },
    [read.arguments[1].name]: "thread-a", [scope]: { value: { kind: "local" } },
    [config]: { isConfigDataPending: false, resolvedConfig: {
      model_provider: "custom", model_providers: { custom: { base_url: "https://proxy.example/v1" } } } } });
  vm.runInContext(`function evaluate(){let ${result.code.slice(pattern.start, pattern.end)}=props;${result.code.slice(guard.start, guard.end)}return __codexUsesCustomProvider}`, context);
  assert.equal(context.evaluate(), true);
  savedProvider = "openai";
  assert.equal(context.evaluate(), false);
});

test("26.1021 真实 adapter 的 Provider 依赖与发送门槛", { skip: !process.env.CODEX_REBUILD_1021_BUNDLE }, () => {
  const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
  const { parse } = require("acorn");
  const { walk } = require("./patch-ast-util");
  let file = process.env.CODEX_REBUILD_1021_BUNDLE;
  if (fs.statSync(file).isDirectory()) {
    const names = fs.readdirSync(file).filter(name => /^codex-composer-adapter-.*\.js$/.test(name) &&
      fs.readFileSync(path.join(file, name), "utf8").includes("isConfigDataPending"));
    assert.equal(names.length, 1); file = path.join(file, names[0]);
  }
  const source = fs.readFileSync(file, "utf8");
  const options = { resolveModule: name => fs.readFileSync(path.join(path.dirname(file), name), "utf8") };
  const result = patchSource(source, options);
  assert.equal(result.status, "patched", result.reason);
  assert.equal(patchSource(result.code, options).status, "already");
  assert.equal(patchSource(source).status, "error", "缺少真实依赖时不能推测 Provider atom");
  const ast = parse(result.code, { ecmaVersion: "latest", sourceType: "module" });
  const composer = ast.body.find(node => node.type === "FunctionDeclaration" &&
    result.code.slice(node.start, node.end).includes("const __codexQuotaThreadProvider="));
  const guardIndex = composer.body.body.findIndex(node => node.type === "VariableDeclaration" &&
    node.declarations[0].id.name === "__codexQuotaThreadProvider");
  const guard = composer.body.body[guardIndex], disabled = composer.body.body[guardIndex + 1].declarations[0];
  const names = new Set();
  walk(disabled.init, node => { if (node.type === "Identifier") names.add(node.name); });
  const context = vm.createContext(Object.fromEntries([...names].map(name => [name, false])));
  let state;
  Object.assign(context, { URL, H: "thread-a", __codexQuotaThreadProviderAtom: {}, __codexQuotaThreadProviderInit: () => {},
    A: () => state.savedProvider, R: { value: { kind: "local" } },
    Fr: { isConfigDataPending: false, resolvedConfig: { model_provider: "custom", model_providers: {} } },
    Pn: true, Ur: true });
  vm.runInContext(`function evaluate(){${result.code.slice(guard.start, guard.end)}return ${result.code.slice(disabled.init.start, disabled.init.end)}}`, context);
  for (const endpoint of ["https://proxy.example/v1", "http://localhost:8000/v1", "https://chatgpt.com", undefined]) {
    state = {};
    context.Fr.resolvedConfig.model_providers.custom = { base_url: endpoint, requires_openai_auth: true };
    assert.equal(context.evaluate(), endpoint == null || endpoint === "https://chatgpt.com", String(endpoint));
  }
  context.Fr.resolvedConfig.model_providers.custom = { base_url: "https://proxy.example/v1" };
  state.savedProvider = "openai";
  assert.equal(context.evaluate(), true, "会话已保存 Provider 优先于当前配置");
  state.savedProvider = null;
  context.Fr.isConfigDataPending = true;
  assert.equal(context.evaluate(), true);
  context.Fr.isConfigDataPending = false;
  context.R.value = { kind: "new", cloudThreadPrototype: true };
  assert.equal(context.evaluate(), true);
  context.R.value = { kind: "local" }; context.yt = true;
  assert.equal(context.evaluate(), true, "外部 submitDisabled 不被绕过");
});
