const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { patchSource } = require("./patch-diff-limits");

test("新版 diff 默认和显式上限均限制为 8 MiB", async () => {
  const source = 'const diffArgs=["diff","--no-ext-diff"];async function run(root,args,host,options={}){let{binary:b=!1,maxOutputBytes:limit,configOverrides:c=[],...rest}=options,cap=limit==null?0x2000000:Math.min(limit,0x2000000);return execute(root,[...diffArgs,...args],host,{...rest,configOverrides:c,maxOutputBytes:cap})}';
  const result = patchSource(source);
  assert.equal(result.status, "patched");
  assert.equal(patchSource(result.source).status, "already-patched");
  const run = new Function("execute", `${result.source};return run`)((root, args, host, options) => options.maxOutputBytes);
  assert.equal(await run("r", [], "h"), 8 * 1024 * 1024);
  assert.equal(await run("r", [], "h", { maxOutputBytes: 1024 }), 1024);
  assert.equal(await run("r", [], "h", { maxOutputBytes: 64 * 1024 * 1024 }), 8 * 1024 * 1024);
  assert.equal(patchSource(source.replace("Math.min(limit,0x2000000)", "Math.min(limit,8*1024*1024)")).status, "unexpected-anchor-count");
  assert.equal(patchSource(source + source.slice(source.indexOf("async function")).replace("function run", "function other")).status, "unexpected-anchor-count");
  assert.equal(patchSource(source.replace("maxOutputBytes:cap", "maxOutputBytes:limit")).status, "unexpected-anchor-count");
});

test("CLI 按功能内容定位非 worker 的 build chunk", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-diff-limit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const build = path.join(root, "win", "_asar", ".vite", "build");
  fs.mkdirSync(build, { recursive: true });
  const source = 'const diffArgs=["diff","--no-ext-diff"],errorCode="diff-too-large";async function run(root,args,host,options={}){let{maxOutputBytes:limit}=options,cap=limit==null?0x2000000:Math.min(limit,0x2000000);return execute(root,[...diffArgs,...args],host,{maxOutputBytes:cap})}';
  const target = path.join(build, "early-bootstrap-999-test.js");
  fs.writeFileSync(target, source);
  fs.writeFileSync(path.join(build, "worker.js"), "const unrelated=true;");
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, "patch-diff-limits.js"), "win", ...args], {
    encoding: "utf8",
    env: { ...process.env, CODEX_PATCH_SOURCE_DIR: root },
  });

  const checked = run("--check");
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.match(checked.stdout, /early-bootstrap-999-test\.js/);
  assert.equal(fs.readFileSync(target, "utf8"), source);

  const applied = run();
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.match(fs.readFileSync(target, "utf8"), /8\*1024\*1024/);
  assert.equal(run("--check").status, 0);
});

test("CLI 对功能内容零命中显式失败", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-diff-missing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const build = path.join(root, "win", "_asar", ".vite", "build");
  fs.mkdirSync(build, { recursive: true });
  fs.writeFileSync(path.join(build, "worker.js"), "const unrelated=true;");
  const result = spawnSync(process.execPath, [path.join(__dirname, "patch-diff-limits.js"), "win", "--check"], {
    encoding: "utf8",
    env: { ...process.env, CODEX_PATCH_SOURCE_DIR: root },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /expected exactly 1 functional bundle, found 0/);
});
