const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const worker = require("./patch-worker-limits");
const cdp = require("./patch-cdp-screenshot");

// 26.1027.6604.0 early-bootstrap-499 的真实 Worker 构造表达式。
const workerExpression = "new eMg.Worker(r,{name:this.id,workerData:{...a,sentryRpcPort:n.port2,mainRpcPort:i?.port2??null},transferList:[n.port2,...null==i?[]:[i.port2]]})";
test("1027 Worker 限额保留名称、RPC 端口和 transferList", () => {
  const result = worker.patchSource("function create(){return " + workerExpression + "}");
  assert.equal(result.status, "patched");
  const run = vm.runInNewContext("(" + result.source + ")", { eMg: { Worker: class { constructor(file, options) { this.file = file; this.options = options; } } }, r: "worker.js", a: { task: "git" }, n: { port2: "sentry" }, i: { port2: "main" } });
  const instance = run.call({ id: "git-worker" });
  assert.equal(instance.file, "worker.js");
  assert.deepEqual(JSON.parse(JSON.stringify(instance.options)), { name: "git-worker", workerData: { task: "git", sentryRpcPort: "sentry", mainRpcPort: "main" }, transferList: ["sentry", "main"], resourceLimits: { maxOldGenerationSizeMb: 1024, maxYoungGenerationSizeMb: 128 } });
  assert.equal(worker.patchSource(result.source).status, "already-patched");
  assert.equal(worker.patchSource("function absent(){}").status, "unexpected-anchor-count");
  assert.equal(worker.patchSource(result.source + result.source).status, "unexpected-anchor-count");
});

test("Git utility process 使用 Electron 堆参数，保留其他参数与线程限额", () => {
  const source = `function thread(){return ${workerExpression}};
    function utility(){return ei.utilityProcess.fork(n,[],{serviceName:"Git worker",execArgv:["--inspect=0"],env:{sample:"value"}})};
    function snapshot(){return ei.utilityProcess.fork(n,[],{serviceName:"Snapshot"})}`;
  const result = worker.patchSource(source);
  assert.equal(result.status, "patched");
  const calls = [];
  const run = vm.runInNewContext(result.source + ";utility", {
    n: "git-worker.js", ei: { utilityProcess: { fork: (...args) => { calls.push(args); return "child"; } } },
  });
  assert.equal(run(), "child");
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), ["git-worker.js", [], {
    serviceName: "Git worker", execArgv: ["--inspect=0", worker.UTILITY_HEAP_FLAG], env: { sample: "value" },
  }]);
  assert.ok(result.source.includes('serviceName:"Snapshot"})'));
  assert.equal(worker.patchSource(result.source).status, "already-patched");
  const noArgs = worker.patchSource(source.replace('execArgv:["--inspect=0"],', ""));
  assert.equal(noArgs.status, "patched");
  assert.ok(noArgs.source.includes(worker.UTILITY_HEAP_FLAG));
  for (const invalid of ['["--max-old-space-size=512"]', '["--js-flags=--trace-gc"]', "getArgs()"] ) {
    assert.equal(worker.patchSource(source.replace('["--inspect=0"]', invalid)).status, "unexpected-existing-limits");
  }
});

// 同一 chunk 的真实 sendDebuggerCommand，包含新增的结果包装器。
const forwarder = 'async sendDebuggerCommand(e,t,r,n={},i=this.cdpCommandTimeoutMs){let s=n.sessionId??(null==n.targetId?void 0:this.debuggerSessionIdForTarget(e,n.targetId)??void 0);if(null!=n.targetId&&n.targetId!==eeY(e)&&null==s)throw Error(`No in-app browser debugger session is attached for target ${n.targetId}`);return(0,ea.LcI)(t,await ets(e.webContents.debugger.sendCommand(t,r,s),i,`Timed out running CDP command "${t}" for tab ${e.cdpTabId}`))}';
test("1027 CDP 包装返回值和超时语义保留，仅修改整页截图副本", async () => {
  const result = cdp.patchSource("class BrowserHost{" + forwarder + "}");
  assert.equal(result.status, "patched");
  let sent, timeout, wrapped;
  const BrowserHost = vm.runInNewContext(result.source + ";BrowserHost", { ets: async (promise, ms) => { timeout = ms; return promise; }, ea: { LcI: (method, value) => { wrapped = method; return { value }; } } });
  const host = new BrowserHost();
  host.cdpCommandTimeoutMs = 456;
  const tab = { webContents: { debugger: { sendCommand: async (...args) => { sent = args; return "response"; } } } };
  const params = { captureBeyondViewport: true, clip: { width: 10000, height: 10000 }, format: "png", other: 9 };
  const response = await host.sendDebuggerCommand(tab, "Page.captureScreenshot", params, { sessionId: "session" });
  assert.equal(response.value, "response");
  assert.equal(wrapped, "Page.captureScreenshot");
  assert.equal(timeout, 456);
  assert.equal(sent[2], "session");
  assert.deepEqual(JSON.parse(JSON.stringify(sent[1])), { captureBeyondViewport: false, format: "jpeg", quality: 60, other: 9 });
  assert.equal(params.captureBeyondViewport, true);
  assert.ok(params.clip);
  const viewport = { captureBeyondViewport: false, clip: { width: 10, height: 10 }, format: "png" };
  await host.sendDebuggerCommand(tab, "Page.captureScreenshot", viewport);
  assert.equal(sent[1], viewport);
  await host.sendDebuggerCommand(tab, "Page.navigate", params);
  assert.equal(sent[1], params);
  const jpeg = { captureBeyondViewport: true, format: "jpeg", quality: 85 };
  await host.sendDebuggerCommand(tab, "Page.captureScreenshot", jpeg);
  assert.equal(sent[1].quality, 85);
  assert.equal(cdp.patchSource(result.source).status, "already-patched");
  assert.equal(cdp.patchSource("class X{" + forwarder + forwarder + "}").status, "unexpected-shape");
});
