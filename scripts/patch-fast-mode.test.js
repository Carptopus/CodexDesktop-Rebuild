const test = require("node:test");
const assert = require("node:assert/strict");
const { patchRspackSource } = require("./patch-fast-mode");

test("Rspack memo 缓存随 API-key、ChatGPT 和 Bedrock 认证切换更新", () => {
  const source = 'function useAccess(){let t,n,u,d=cache,c=host,p=c,m=auth,g=m?.authMethod==="chatgpt"||m?.authMethod==="personalAccessToken"||m?.authMethod==="amazonBedrock",f=m?.authMethod??null;d[0]!==p||d[1]!==f?(t={authMethod:f,hostId:p},d[0]=p,d[1]=f,d[2]=t):t=d[2];let{data:h,isPending:v}=query(t),w=!!m?.isLoading||g&&v;d[3]!==h||d[4]!==w||d[5]!==g?(n=g&&!w&&null!=h?map(h):null,d[3]=h,d[4]=w,d[5]=g,d[6]=n):n=d[6];let b=n;return d[7]!==w||d[8]!==b?(u={serviceTierAccess:b,isLoading:w},d[7]=w,d[8]=b,d[9]=u):u=d[9],u}';
  const result = patchRspackSource(source, "settings");
  const cache = Array(10).fill(Symbol());
  let auth, pending = true;
  const run = Function("cache", "host", "query", "map", "readAuth", `return function(){let auth=readAuth();${result.source};return useAccess()}`)(
    cache, "local", () => ({ data: { fast: false, ultrafast: true }, isPending: pending }), value => value, () => auth);
  auth = { authMethod: "apikey", isLoading: false };
  assert.deepEqual(run(), { serviceTierAccess: { fast: true, ultrafast: true }, isLoading: false });
  auth = { authMethod: "chatgpt", isLoading: false };
  assert.deepEqual(run(), { serviceTierAccess: null, isLoading: true });
  pending = false;
  assert.deepEqual(run().serviceTierAccess, { fast: false, ultrafast: true });
  auth = { authMethod: "amazonBedrock", isLoading: false };
  assert.deepEqual(run().serviceTierAccess, { fast: false, ultrafast: true });
  assert.equal(patchRspackSource(result.source, "settings").status, "already-patched");
});

function helperSettingsFixture() {
  return [
    'function authSupported(e){return"chatgpt"===e||"personalAccessToken"===e||"amazonBedrock"===e}',
    "function useAccess(host,query,map){",
    "let t,loading,access,pending=query.isPending,h=host.authMethod;",
    "t=authSupported(h);let gate=t;",
    "loading=!!host.isLoading||gate&&pending;",
    "access=gate&&!loading&&null!=query.data?map(query.data):null;",
    "return{serviceTierAccess:access,isLoading:loading}}",
  ].join("");
}

test("独立的认证白名单 helper 与 memo 消费者一起适配", () => {
  const result = patchRspackSource(helperSettingsFixture(), "settings");
  assert.equal(result.status, "patched");
  assert.match(result.source, /return\(e\)===`apikey`\?\/\* CodexRebuildServiceTierApiKeyAuth \*\/`apikey`:/);
  assert.match(result.source, /gate!==`apikey`&&\(gate&&pending\)/);
  assert.match(result.source, /gate===`apikey`\?\{fast:!0,ultrafast:!0\}\/\* CodexRebuildServiceTierApiKeyAccess \*\/:/);

  const runtime = Function("host", "query", "map", `${result.source};return useAccess(host,query,map)`);
  assert.deepEqual(runtime({ authMethod: "apikey", isLoading: false },
    { data: null, isPending: true }, () => null),
  { serviceTierAccess: { fast: true, ultrafast: true }, isLoading: false });
  assert.deepEqual(runtime({ authMethod: "amazonBedrock", isLoading: false },
    { data: { fast: false }, isPending: false }, value => value),
  { serviceTierAccess: { fast: false }, isLoading: false });
  assert.equal(runtime({ authMethod: "copilot", isLoading: false },
    { data: { fast: false }, isPending: false }, value => value).serviceTierAccess, null);
  assert.equal(patchRspackSource(result.source, "settings").status, "already-patched");
});

test("认证 helper 已拆出但消费者门槛结构未知时明确失败", () => {
  const source = helperSettingsFixture().replace("gate&&pending", "pending");
  assert.throws(() => patchRspackSource(source, "settings"), /设置门槛数量异常/);
});

function requestHelperFixture() {
  return 'async function readTier(e,t){let n=await getAuth(e,t);' +
    'if("chatgpt"!==n&&"personalAccessToken"!==n&&"amazonBedrock"!==n)return null;' +
    'let s=await getRequirements(e,t,{priority:"critical"});' +
    "return e.query.setData(key,{authMethod:n,hostId:t},s),map(s)}";
}

test("请求权限 helper 在读取认证后、账户查询前接入 API-key", async () => {
  const result = patchRspackSource(requestHelperFixture(), "request");
  assert.equal(result.status, "patched");
  assert.match(result.source, /if\(n===`apikey`\)return\{fast:!0,ultrafast:!0\}\/\* CodexRebuildServiceTierApiKeyRequest \*\/;/);
  let requirements = 0;
  const runtime = Function("getAuth", "getRequirements", "map", "key",
    `${result.source};return readTier`)(async () => "apikey",
  async () => { requirements++; return null; }, value => value, "key");
  const context = { query: { setData() {} } };
  assert.deepEqual(await runtime(context, "local"), { fast: true, ultrafast: true });
  assert.equal(requirements, 0);
  assert.equal(patchRspackSource(result.source, "request").status, "already-patched");
});

const {
  REQUEST_ACCESS_MARKER,
  SETTINGS_ACCESS_MARKER,
  SETTINGS_AUTH_MARKER,
  patchSource,
} = require("./patch-fast-mode");

function fixture() {
  return [
    "function mapRequirements(value){return value.access}",
    "function useTierAccess(auth,result,pending){",
    "let accountAuth=auth?.authMethod===`chatgpt`||auth?.authMethod===`personalAccessToken`,",
    "method=auth?.authMethod??null,loading=!!auth?.isLoading||accountAuth&&pending,access;",
    "access=accountAuth&&!loading&&result!=null?mapRequirements(result):null;",
    "return{serviceTierAccess:access,isLoading:loading,method}}",
    "async function readTierAccess(context,host){let auth=await context.getAuth(host);",
    "if(auth!==`chatgpt`&&auth!==`personalAccessToken`)return null;",
    "let requirements=await context.getRequirements(host);return mapRequirements(requirements)}",
    "async function readTierForRequest(context,host){try{let access=await readTierAccess(context,host);",
    "return access}catch(error){console.error(`Failed to read service tier for request`,error);return null}}",
  ].join("");
}

function load(source) {
  return Function(`${source};return {useTierAccess,readTierForRequest}`)();
}

test("API-key 设置和请求绕过账户 requirements，同时保持模型档位门槛", async () => {
  const first = patchSource(fixture());

  assert.equal(first.status, "patched");
  assert.ok(first.source.includes(SETTINGS_AUTH_MARKER));
  assert.ok(first.source.includes(SETTINGS_ACCESS_MARKER));
  assert.ok(first.source.includes(REQUEST_ACCESS_MARKER));
  assert.equal(patchSource(first.source).status, "already-patched");

  const runtime = load(first.source);
  assert.deepEqual(runtime.useTierAccess({ authMethod: "apikey" }, null, true), {
    serviceTierAccess: { fast: true, ultrafast: true },
    isLoading: false,
    method: "apikey",
  });
  assert.deepEqual(runtime.useTierAccess({ authMethod: "chatgpt" }, {
    access: { fast: false, ultrafast: true },
  }, false).serviceTierAccess, { fast: false, ultrafast: true });
  assert.equal(runtime.useTierAccess({ authMethod: "copilot" }, null, false).serviceTierAccess, null);

  let accountRequests = 0;
  const context = {
    async getAuth() { return "apikey"; },
    async getRequirements() { accountRequests++; return { access: { fast: false } }; },
  };
  assert.deepEqual(await runtime.readTierForRequest(context, "local"), {
    fast: true,
    ultrafast: true,
  });
  assert.equal(accountRequests, 0);

  const access = runtime.useTierAccess({ authMethod: "apikey" }, null, false).serviceTierAccess;
  const availableOptions = [
    { value: null },
    { value: "fast" },
  ].filter((option) => option.value == null || access[option.value]);
  assert.deepEqual(availableOptions.map((option) => option.value), [null, "fast"]);
  assert.deepEqual([{ value: null }].map((option) => option.value), [null],
    "补丁不为没有 serviceTierOptions 的模型创造 Fast 档位");
});

test("ChatGPT 与 personalAccessToken 继续读取官方账户权限", async () => {
  const runtime = load(patchSource(fixture()).source);
  for (const authMethod of ["chatgpt", "personalAccessToken"]) {
    let accountRequests = 0;
    const context = {
      async getAuth() { return authMethod; },
      async getRequirements() {
        accountRequests++;
        return { access: { fast: false, ultrafast: false } };
      },
    };
    assert.deepEqual(await runtime.readTierForRequest(context, "local"), {
      fast: false,
      ultrafast: false,
    });
    assert.equal(accountRequests, 1);
  }
});

test("无关 fast_mode 字符串不再被误判为速度入口", () => {
  const source = "function homeBeacon(auth){return auth===`chatgpt`&&flags.fast_mode}";
  const result = patchSource(source);

  assert.equal(result.status, "not-applicable");
  assert.equal(result.source, source);
});

test("未知 serviceTierAccess 结构明确失败", () => {
  const source = fixture().replace("accountAuth&&pending", "pending");
  const result = patchSource(source);

  assert.equal(result.status, "unexpected-shape");
  assert.match(result.reason, /设置门槛/);
});

test("残缺补丁标记明确失败", () => {
  const result = patchSource(fixture() + SETTINGS_AUTH_MARKER);

  assert.equal(result.status, "unexpected-shape");
  assert.match(result.reason, /数量异常/);
});
