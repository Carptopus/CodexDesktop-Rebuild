const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { parse } = require("acorn");
const { MARKER, findTarExtractionHelpers, patchSource } = require("./patch-primary-runtime-extraction");

const SAMPLE = "async function ew(e,t,r){let n=d().dirname(d().resolve(t)),s=d().resolve(r)," +
  "i=await eI([eS(),e,d().basename(t),\"-C\",\"win32\"===process.platform?d().relative(n,s):s]," +
  "n,\"win32\"!==process.platform&&void 0);if(0!==i.code)" +
  "throw Error(`Failed to extract primary runtime archive: ${i.stderr}`)}";

let officialPromise;
function loadOfficialBundle() {
  if (!officialPromise) officialPromise = (async () => {
    const file = process.env.CODEX_PRIMARY_RUNTIME_BUNDLE;
    if (file) {
      return { entry: path.resolve(file), source: fs.readFileSync(path.resolve(file), "utf8") };
    }
    const archive = process.env.CODEX_PRIMARY_RUNTIME_ASAR;
    if (!archive) return null;
    const { extractFile, listPackage } = await import("@electron/asar");
    const entries = listPackage(path.resolve(archive));
    const requested = process.env.CODEX_PRIMARY_RUNTIME_ENTRY;
    const candidates = entries.filter((entry) => {
      const normalized = entry.replaceAll("\\", "/").replace(/^\//, "");
      if (requested) return normalized === requested.replaceAll("\\", "/").replace(/^\//, "");
      return /^\.vite\/build\/(?:early-bootstrap|main)[^/]*\.js$/.test(normalized);
    });
    for (const entry of candidates) {
      const source = extractFile(path.resolve(archive), entry.replace(/^[\\/]/, "")).toString("utf8");
      if (source.includes("Failed to extract primary runtime archive")) {
        return { entry, source };
      }
    }
    throw new Error(`未在 ${archive} 找到 Primary Runtime tar 解压 helper`);
  })();
  return officialPromise;
}

function helperSource(source) {
  const helper = findTarExtractionHelpers(parse(source, { ecmaVersion: "latest", sourceType: "script" }));
  assert.equal(helper.length, 1);
  return source.slice(helper[0].node.start, helper[0].node.end);
}

function tarExecutable() {
  if (process.platform === "win32") {
    return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  }
  return process.platform === "darwin" ? "/usr/bin/tar" : "tar";
}

function runHelper(source, { platform = process.platform, spawn = async () => ({ code: 0, stdout: "", stderr: "" }) } = {}) {
  const calls = [];
  const eI = async (args, cwd, mask) => {
    calls.push({ args: [...args], cwd, mask });
    return spawn(args, cwd);
  };
  const factory = new Function("d", "eS", "eI", "process", `return (${helperSource(source)});`);
  return {
    extract: factory(() => path, () => tarExecutable(), eI, { platform }),
    calls,
  };
}

function realSpawn(args, cwd) {
  const result = spawnSync(args[0], args.slice(1), {
    cwd,
    encoding: "utf8",
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr || result.error?.message || "",
  };
}

function projectCacheRoot() {
  const configured = String(process.env.CODEX_REBUILD_CACHE_ROOT || "").trim();
  if (!configured) return null;
  try {
    return fs.realpathSync(configured);
  } catch {
    return null;
  }
}

function makeTarFixture(t, payload = "isolated-runtime-payload\n") {
  const cacheRoot = projectCacheRoot();
  const base = cacheRoot && fs.existsSync(cacheRoot) ? cacheRoot : os.tmpdir();
  const root = fs.mkdtempSync(path.join(base, "primary-runtime-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const physical = path.join(root, "physical-cache");
  const archives = path.join(physical, "archives");
  fs.mkdirSync(source);
  fs.mkdirSync(archives, { recursive: true });
  fs.writeFileSync(path.join(source, "payload.txt"), payload, "utf8");
  const archive = path.join(archives, "runtime.tar.gz");
  const created = spawnSync(tarExecutable(), ["-czf", archive, "payload.txt"], {
    cwd: source,
    encoding: "utf8",
  });
  if (created.error || created.status !== 0) return { unavailable: created.error?.message || created.stderr || "tar failed" };
  return { root, physical, archives, archive, payload, cacheRoot };
}

test("示例 helper 被结构唯一识别，Windows realpath 分支不会改动其他源码", () => {
  const surrounding = "async function zip(e,t){return e+t}async function safe(e){return e}";
  const source = `${surrounding}${SAMPLE}const tail="retained";`;
  const original = findTarExtractionHelpers(parse(source, { ecmaVersion: "latest", sourceType: "script" }))[0];
  const patched = patchSource(source);
  assert.notEqual(patched, source);
  assert.equal(patchSource(patched), patched);
  assert.equal(patched.split(MARKER).length - 1, 1);
  assert.equal(patched.slice(0, original.node.start), source.slice(0, original.node.start));
  assert.equal(
    patched.slice(patched.length - (source.length - original.node.end)),
    source.slice(original.node.end),
  );
  assert.match(patched, /if \("win32" === process\.platform\)/);
  assert.match(patched, /await import\("node:fs\/promises"\)/);
  assert.match(patched, /d\(\)\.relative\(n,s\)/);
});

test("非 Windows 分支保持原有 tar 参数和路径，不执行 realpath", async () => {
  const patched = patchSource(SAMPLE);
  const archive = path.resolve("isolated-cache", "archives", "runtime.tar.gz");
  const target = path.resolve("isolated-cache", "output");
  const { extract, calls } = runHelper(patched, { platform: "linux" });
  await extract("-xzf", archive, target);
  assert.deepEqual(calls, [{
    args: [tarExecutable(), "-xzf", "runtime.tar.gz", "-C", target],
    cwd: path.dirname(archive),
    mask: undefined,
  }]);
});

test("重复 helper、重复或错位标记及结构漂移均明确拒绝", () => {
  assert.throws(() => patchSource(SAMPLE + SAMPLE.replace("function ew", "function ex")), /数量异常（2）/);
  assert.throws(() => patchSource(SAMPLE.replace("i=await eI(", `${MARKER}i=await eI(`)), /标记/);
  const patched = patchSource(SAMPLE);
  assert.throws(() => patchSource(patched.replace(MARKER, "")), /缺少补丁标记/);
  assert.throws(() => patchSource(`${patched}${MARKER}`), /标记重复/);
  assert.throws(() => patchSource(patched.replace("n = await realpath(n);", "n  = await realpath(n);")), /标记内容/);
  assert.throws(() => patchSource(SAMPLE.replace("\"-C\"", "\"--strip-components=1\"")), /数量异常（0）/);
});

test("真实系统 tar 在普通路径和符号链接路径上均可解压", async (t) => {
  const fixture = makeTarFixture(t);
  if (fixture.unavailable) {
    t.skip(`系统 tar 不可用：${fixture.unavailable}`);
    return;
  }
  const official = await loadOfficialBundle();
  const originalSource = official?.source ?? SAMPLE;
  const patchedSource = patchSource(originalSource);
  const { physical, archives, archive, payload } = fixture;

  const normalTarget = path.join(physical, "normal-output");
  fs.mkdirSync(normalTarget);
  const normal = runHelper(patchedSource, { spawn: realSpawn });
  await normal.extract("-xzf", archive, normalTarget);
  assert.equal(fs.readFileSync(path.join(normalTarget, "payload.txt"), "utf8"), payload);
  if (process.platform === "win32") {
    const archiveDir = fs.realpathSync.native(archives);
    assert.equal(normal.calls[0].cwd, archiveDir);
    assert.equal(
      normal.calls[0].args[4],
      path.relative(archiveDir, fs.realpathSync.native(normalTarget)),
    );
  }

  let link;
  const homeCache = path.join(os.homedir(), ".cache");
  const homeCacheTarget = fixture.cacheRoot && fs.existsSync(homeCache) &&
    fs.lstatSync(homeCache).isSymbolicLink() ? fs.realpathSync(homeCache) : null;
  const relativeToHomeCache = homeCacheTarget ? path.relative(homeCacheTarget, fixture.root) : "..";
  const existingCacheLink = homeCacheTarget && relativeToHomeCache &&
    !relativeToHomeCache.startsWith("..") && !path.isAbsolute(relativeToHomeCache);
  if (existingCacheLink) {
    link = path.join(homeCache, relativeToHomeCache);
  } else {
    const linkRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-primary-runtime-link-"));
    t.after(() => fs.rmSync(linkRoot, { recursive: true, force: true }));
    link = path.join(linkRoot, "cache-link");
    try {
      fs.symlinkSync(physical, link, "dir");
    } catch (error) {
      t.skip(`当前环境不能创建临时目录链接：${error.code || error.message}`);
      return;
    }
  }
  const linkedArchives = existingCacheLink
    ? path.join(link, path.relative(fixture.root, archives))
    : path.join(link, "archives");
  const linkedArchive = path.join(linkedArchives, "runtime.tar.gz");
  assert.notEqual(fs.realpathSync(link), path.resolve(link));

  if (process.platform === "win32") {
    const originalTarget = path.join(link, "original-output");
    fs.mkdirSync(originalTarget);
    const original = runHelper(originalSource, { spawn: realSpawn });
    await assert.rejects(original.extract("-xzf", linkedArchive, originalTarget),
      /Failed to extract primary runtime archive: [\s\S]*Cannot extract through symlink/);
  }

  const linkedTarget = path.join(link, "linked-output");
  fs.mkdirSync(linkedTarget);
  const linked = runHelper(patchedSource, { spawn: realSpawn });
  await linked.extract("-xzf", linkedArchive, linkedTarget);
  assert.equal(fs.readFileSync(path.join(linkedTarget, "payload.txt"), "utf8"), payload);
  if (process.platform === "win32") {
    const archiveDir = fs.realpathSync.native(archives);
    assert.equal(linked.calls[0].cwd, archiveDir);
    assert.equal(
      linked.calls[0].args[4],
      path.relative(archiveDir, fs.realpathSync.native(linkedTarget)),
    );
  }
});

test("CLI 仅处理 win，--check 不写入且可重复应用", (t) => {
  const root = fs.mkdtempSync(path.join(projectCacheRoot() ?? os.tmpdir(), "codex-primary-runtime-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const build = path.join(root, "win", "_asar", ".vite", "build");
  fs.mkdirSync(build, { recursive: true });
  const target = path.join(build, "early-bootstrap-999-test.js");
  fs.writeFileSync(target, SAMPLE, "utf8");
  const script = path.join(__dirname, "patch-primary-runtime-extraction.js");
  const run = (...args) => spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, CODEX_PATCH_SOURCE_DIR: root },
  });

  const skipped = run("mac-arm64", "--check");
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.match(skipped.stdout, /\[skip\]/);

  const checked = run("win", "--check");
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.match(checked.stdout, /early-bootstrap-999-test\.js/);
  assert.equal(fs.readFileSync(target, "utf8"), SAMPLE);

  const applied = run("win");
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const patched = fs.readFileSync(target, "utf8");
  assert.match(patched, /CodexRebuildPrimaryRuntimeRealpath/);
  const again = run("win");
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /已修补/);
  assert.equal(fs.readFileSync(target, "utf8"), patched);
});
