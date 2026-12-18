const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { CAP_BYTES, hasGitExecutor, patchSource } = require("./patch-git-output-cap");

test("共享 chunk 按参数解构识别 Git 执行器，不把调用方误判为目标", () => {
  assert.equal(hasGitExecutor('function run(o){let{maxOutputBytes:n,collectOutput:c=!0}=o;return {outputLimitExceeded:false}}'), true);
  assert.equal(hasGitExecutor('const options={maxOutputBytes:1024,collectOutput:false};const result={outputLimitExceeded:false};'), false);
  assert.throws(
    () => hasGitExecutor('function run(o){let{maxOutputBytes:n,collectOutput:c=!0}=o;return {outputLimitExceeded:false};'),
    SyntaxError,
  );
});

test("Git 输出上限兼容压缩变量名变化", () => {
  const source =
    "async function run(r={}){let{maxOutputBytes:u,collectOutput:d=!0}=r;return [u,d]}";

  const result = patchSource(source);

  assert.equal(result.status, "patched");
  assert.match(
    result.source,
    new RegExp(`maxOutputBytes:u=${CAP_BYTES},collectOutput:d=!0`),
  );
  assert.equal(patchSource(result.source).status, "already-patched");
});

test("不含 Git 执行器的代码不被修改", () => {
  const source = "function run(){return true}";

  assert.equal(patchSource(source).status, "not-applicable");
});

test("Git 执行器结构漂移时明确失败", () => {
  const source =
    "function run(){const maxOutputBytes=1,collectOutput=true,outputLimitExceeded=false}";

  assert.equal(patchSource(source).status, "unexpected-shape");
});

test("CLI 发现共享 chunk 执行器且跳过同名文件中的调用方", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-git-output-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const build = path.join(root, "win", "_asar", ".vite", "build");
  fs.mkdirSync(build, { recursive: true });
  const executor = 'function run(o){let{maxOutputBytes:u,collectOutput:d=!0}=o;return {outputLimitExceeded:"outputLimitExceeded",maxOutputBytes:u,collectOutput:d}}';
  const target = path.join(build, "early-bootstrap-999-test.js");
  fs.writeFileSync(target, executor);
  const caller = 'const options={maxOutputBytes:1024,collectOutput:false};const result={outputLimitExceeded:false};';
  const callerPath = path.join(build, "worker.js");
  fs.writeFileSync(callerPath, caller);
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, "patch-git-output-cap.js"), "win", ...args], {
    encoding: "utf8",
    env: { ...process.env, CODEX_PATCH_SOURCE_DIR: root },
  });

  const checked = run("--check");
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.match(checked.stdout, /early-bootstrap-999-test\.js/);
  assert.doesNotMatch(checked.stdout, /worker\.js/);
  assert.equal(fs.readFileSync(target, "utf8"), executor);

  const applied = run();
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.match(fs.readFileSync(target, "utf8"), new RegExp(`maxOutputBytes:u=${CAP_BYTES}`));
  assert.equal(fs.readFileSync(callerPath, "utf8"), caller);
  assert.equal(run("--check").status, 0);
});

test("CLI 对 Git 执行器零命中显式失败", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-git-output-missing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const build = path.join(root, "win", "_asar", ".vite", "build");
  fs.mkdirSync(build, { recursive: true });
  fs.writeFileSync(path.join(build, "worker.js"), "const unrelated=true;");
  const result = spawnSync(process.execPath, [path.join(__dirname, "patch-git-output-cap.js"), "win", "--check"], {
    encoding: "utf8",
    env: { ...process.env, CODEX_PATCH_SOURCE_DIR: root },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /no Git executor bundle found/);
});
