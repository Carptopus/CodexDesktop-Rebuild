const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-isolation-"));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const source = path.join(root, "source");
  const asar = path.join(source, "win", "_asar");
  const build = path.join(asar, ".vite", "build");
  fs.mkdirSync(build, { recursive: true });
  fs.writeFileSync(path.join(asar, "package.json"), JSON.stringify({ main: ".vite/build/entry.cjs" }));
  fs.writeFileSync(path.join(build, "entry.cjs"), 'require("./startup.js");');
  fs.writeFileSync(path.join(build, "startup.js"), [
    "exports.modules={100(module,exports,require){",
    "var electron=require(1),resolver=require(200);",
    'let explicit=!!process.env.CODEX_ELECTRON_USER_DATA_PATH;',
    'electron.app.setPath("userData",(0,resolver.F)({appDataPath:electron.app.getPath("appData"),buildFlavor:"prod",env:process.env})),electron.app.setName("Codex");',
    'if(!explicit||electron.app.requestSingleInstanceLock({startupTask:false})){}',
    "}};",
  ].join(""));
  fs.writeFileSync(path.join(build, "paths.js"), [
    "exports.modules={200(module,exports,require){var path=require(2);",
    "require.d(exports,{},{F:function({appDataPath,buildFlavor,env}){",
    "let override=env.CODEX_ELECTRON_USER_DATA_PATH?.trim();",
    'return override?path.resolve(override):path.join(appDataPath,"Codex")}})}};',
  ].join(""));
  const run = (...args) => spawnSync(process.execPath, [
    path.join(__dirname, "patch-test-isolation.js"), "win", ...args,
  ], { encoding: "utf8", env: { ...process.env, CODEX_PATCH_SOURCE_DIR: source } });
  return { root, build, run };
}

test("导入式原生目录解析器：预检无写入、幂等，实际隔离先于单实例锁", async t => {
  const { root, build, run } = fixture(t);
  const original = fs.readFileSync(path.join(build, "startup.js"), "utf8");
  let result = run("--check");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(build, "startup.js"), "utf8"), original);
  assert.equal(fs.existsSync(path.join(build, "codex-rebuild-test-isolation.cjs")), false);
  result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const generated = fs.readFileSync(path.join(build, "startup.js"), "utf8");
  for (const args of [[], ["--check"]]) {
    result = run(...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(fs.readFileSync(path.join(build, "startup.js"), "utf8"), generated);
  }
  const order = [], paths = { appData: root };
  const app = {
    setName() {},
    setPath(name, value) { paths[name] = value; order.push(name); },
    getPath(name) { return paths[name]; },
    whenReady: () => Promise.resolve(),
    requestSingleInstanceLock() { order.push("lock"); assert.equal(paths.userData, paths.sessionData); return true; },
    exit() { assert.fail("隔离核验不应退出"); },
  };
  const tables = {}, cache = {};
  const process = { env: { CODEX_REBUILD_TEST_ROOT: path.join(root, "profile") }, pid: 1, execPath: "test-desktop", on() {} };
  const requireModule = id => {
    if (id === 1 || id === "electron") return { app };
    if (id === 2) return path;
    if (typeof id === "string") {
      if (id.startsWith("node:")) return require(id);
      if (id === "./startup.js") return requireModule(100);
      return vm.runInNewContext(fs.readFileSync(path.join(build, id), "utf8"), { process, require: requireModule });
    }
    if (cache[id]) return cache[id];
    const exports = cache[id] = {};
    tables[id]({}, exports, requireModule);
    return exports;
  };
  requireModule.d = (exports, unused, values) => Object.assign(exports, values);
  for (const file of ["startup.js", "paths.js"]) {
    const exports = {};
    vm.runInNewContext(fs.readFileSync(path.join(build, file), "utf8"), { exports, process });
    Object.assign(tables, exports.modules);
  }
  vm.runInNewContext(fs.readFileSync(path.join(build, "entry.cjs"), "utf8"), { process, require: requireModule });
  await Promise.resolve();
  assert.deepEqual(order, ["userData", "sessionData", "lock"]);
  assert.equal(process.env.CODEX_HOME, path.join(root, "profile", "codex-home"));
  const proof = JSON.parse(fs.readFileSync(path.join(root, "profile", "isolation-runtime.json")));
  assert.equal(proof.userData, paths.userData);
  assert.equal(proof.sessionData, paths.sessionData);
});

test("导入解析器的环境读取或调用环境漂移时拒绝应用，保留原始资源", t => {
  for (const drift of ["resolver", "caller"]) {
    const { build, run } = fixture(t);
    const file = path.join(build, drift === "resolver" ? "paths.js" : "startup.js");
    const source = fs.readFileSync(file, "utf8").replace(
      drift === "resolver" ? "env.CODEX_ELECTRON_USER_DATA_PATH" : "env:process.env",
      drift === "resolver" ? "env.OTHER_DIRECTORY" : "env:{}",
    );
    fs.writeFileSync(file, source);
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /User Data/);
    assert.equal(fs.readFileSync(file, "utf8"), source);
    assert.equal(fs.existsSync(path.join(build, "codex-rebuild-test-isolation.cjs")), false);
  }
});
