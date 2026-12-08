const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  assertWindowsPortableRuntime,
  createDmg,
  computeAsarHeaderHash,
  repackWindowsAsars,
  ensureWindowsPortableLauncher,
  isRetryableHdiutilError,
  keepUpstreamCodex,
  overlayPatchedExternalResources,
  patchWindowsAsarIntegrity,
} = require("./build-from-upstream");
const {
  getCodexBinarySource,
  getCometixCodexPackageSpec,
} = require("./codex-binary-policy");
const { registryCurlArgs, resolveCometixRegistryEntry } = require("./prepare-src");

function createTemporaryOutput(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-dmg-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return {
    directory,
    dmgPath: path.join(directory, "Codex.dmg"),
  };
}

test("识别 hdiutil 的瞬态资源占用错误", () => {
  assert.equal(isRetryableHdiutilError({ stderr: Buffer.from("hdiutil: create failed - Resource busy") }), true);
  assert.equal(isRetryableHdiutilError(new Error("Resource temporarily unavailable")), true);
  assert.equal(isRetryableHdiutilError(new Error("No space left on device")), false);
});

test("DMG 创建遇到资源占用时清理残留并退避重试", (t) => {
  const { directory, dmgPath } = createTemporaryOutput(t);
  const delays = [];
  let calls = 0;

  createDmg(directory, dmgPath, {
    attempts: 3,
    retryDelayMs: 10,
    log: () => {},
    wait: (delay) => delays.push(delay),
    run: (command, args) => {
      calls++;
      assert.equal(command, "hdiutil");
      assert.equal(args.at(-1), dmgPath);
      assert.equal(fs.existsSync(dmgPath), false);
      if (calls < 3) {
        fs.writeFileSync(dmgPath, "partial");
        const error = new Error("Command failed");
        error.stderr = Buffer.from("hdiutil: create failed - Resource busy");
        throw error;
      }
      fs.writeFileSync(dmgPath, "complete");
    },
  });

  assert.equal(calls, 3);
  assert.deepEqual(delays, [10, 20]);
  assert.equal(fs.readFileSync(dmgPath, "utf8"), "complete");
});

test("DMG 创建遇到确定性错误时立即失败", (t) => {
  const { directory, dmgPath } = createTemporaryOutput(t);
  let calls = 0;

  assert.throws(
    () => createDmg(directory, dmgPath, {
      attempts: 3,
      log: () => {},
      wait: () => assert.fail("不应等待重试"),
      run: () => {
        calls++;
        throw new Error("No space left on device");
      },
    }),
    /No space left on device/
  );
  assert.equal(calls, 1);
});

test("Windows Owl runtime 修补 ChatGPT.exe 中的 ASAR 哈希", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-owl-integrity-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const resourcesDir = path.join(directory, "resources");
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.writeFileSync(path.join(directory, "owl-shell-runtime.json"), "{}");
  fs.writeFileSync(path.join(resourcesDir, "owl-electron-app.json"), "{}");

  const oldHash = "a".repeat(64);
  const newHash = "b".repeat(64);
  const chatGptExe = path.join(directory, "ChatGPT.exe");
  const codexExe = path.join(directory, "Codex.exe");
  fs.writeFileSync(chatGptExe, `prefix:${oldHash}:suffix`);
  fs.writeFileSync(codexExe, "launcher-without-integrity-hash");

  assert.equal(patchWindowsAsarIntegrity(directory, oldHash, newHash), chatGptExe);
  assert.equal(fs.readFileSync(chatGptExe, "utf8"), `prefix:${newHash}:suffix`);
  assert.equal(fs.readFileSync(codexExe, "utf8"), "launcher-without-integrity-hash");
});

test("Windows Owl 便携包使用真实 runtime 覆盖 MSIX 启动存根", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-owl-launcher-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const resourcesDir = path.join(directory, "resources");
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.writeFileSync(path.join(directory, "owl-shell-runtime.json"), "{}");
  fs.writeFileSync(path.join(resourcesDir, "owl-electron-app.json"), "{}");
  fs.writeFileSync(path.join(directory, "ChatGPT.exe"), "owl-runtime");
  fs.writeFileSync(path.join(directory, "Codex.exe"), "msix-stub");

  assert.equal(
    ensureWindowsPortableLauncher(directory),
    path.join(directory, "Codex.exe"),
  );
  assert.equal(fs.readFileSync(path.join(directory, "Codex.exe"), "utf8"), "owl-runtime");
});

test("Windows Owl 便携构建拒绝依赖 MSIX 身份的清单", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-owl-manifest-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const manifestPath = path.join(directory, "package.json");
  fs.writeFileSync(manifestPath, JSON.stringify({ codexWindowsAppContainedCore: "1" }));
  assert.throws(() => assertWindowsPortableRuntime(directory), /MSIX package identity/);

  fs.writeFileSync(manifestPath, JSON.stringify({ codexWindowsAppContainedCore: "0" }));
  assert.equal(assertWindowsPortableRuntime(directory).codexWindowsAppContainedCore, "0");
});

test("macOS 和 Windows 保留上游 CLI，Linux 使用平台替换包", () => {
  assert.equal(getCodexBinarySource("mac-arm64"), "upstream");
  assert.equal(getCodexBinarySource("mac-x64"), "upstream");
  assert.equal(getCodexBinarySource("win"), "upstream");
  assert.equal(getCodexBinarySource("linux-x64"), "cometix");
  assert.equal(getCodexBinarySource("linux-arm64"), "cometix");
  assert.throws(() => getCodexBinarySource("freebsd-x64"), /Unsupported Codex binary platform/);
});

test("Cometix 平台包使用架构 dist-tag 而不是拼接主包版本", () => {
  const distTags = {
    latest: "0.144.4-cometix",
    "linux-x64": "0.144.3-cometix-linux-x64",
    "linux-arm64": "0.144.4-cometix-linux-arm64",
  };

  assert.equal(
    getCometixCodexPackageSpec("linux-x64", distTags),
    "@cometix/codex@0.144.3-cometix-linux-x64",
  );
  assert.equal(
    getCometixCodexPackageSpec("linux-arm64", distTags),
    "@cometix/codex@0.144.4-cometix-linux-arm64",
  );
  assert.throws(
    () => getCometixCodexPackageSpec("linux-x64", { latest: distTags.latest }),
    /Missing @cometix\/codex dist-tag/,
  );
});

test("Cometix registry 元数据固定架构版本、HTTPS tarball 与完整性摘要", () => {
  const integrity = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;
  const metadata = {
    "dist-tags": { "linux-x64": "1.2.3" },
    versions: { "1.2.3": { dist: { integrity, tarball: "https://registry.example/codex.tgz" } } },
  };
  assert.deepEqual(resolveCometixRegistryEntry("linux-x64", metadata), {
    integrity,
    spec: "@cometix/codex@1.2.3",
    tarball: "https://registry.example/codex.tgz",
    version: "1.2.3",
  });
  assert.throws(
    () => resolveCometixRegistryEntry("linux-x64", {
      ...metadata,
      versions: { "1.2.3": { dist: { tarball: "https://registry.example/codex.tgz" } } },
    }),
    /缺少可验证的 registry tarball/,
  );
  assert.throws(
    () => resolveCometixRegistryEntry("linux-x64", {
      ...metadata,
      versions: { "1.2.3": { dist: { integrity, tarball: "http://registry.example/codex.tgz" } } },
    }),
    /必须使用 HTTPS/,
  );
});

test("Cometix registry 下载禁止 HTTP 输入与降级重定向", () => {
  const args = registryCurlArgs("https://registry.example/codex.tgz", "package.tgz");
  assert.deepEqual(args.slice(0, 6), [
    "--fail", "--location", "--proto", "=https", "--proto-redir", "=https",
  ]);
});

test("保留上游 CLI 时不会改写二进制", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cli-policy-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const codexPath = path.join(directory, "codex");
  const original = Buffer.from("upstream-cli-same-release");
  fs.writeFileSync(codexPath, original);

  assert.equal(keepUpstreamCodex("mac-arm64", directory, "codex"), codexPath);
  assert.deepEqual(fs.readFileSync(codexPath), original);
  assert.throws(
    () => keepUpstreamCodex("linux-x64", directory, "codex"),
    /cannot use a replacement CLI/,
  );
});

test("macOS 26.1002 从 CodexCLI.app 保留 CLI，优先于旧路径", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-nested-cli-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const codexPath = path.join(directory, "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex");
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  const original = Buffer.from("upstream-26.1002-cli");
  fs.writeFileSync(codexPath, original);

  for (const platform of ["mac-arm64", "mac-x64"]) {
    assert.equal(keepUpstreamCodex(platform, directory, "codex"), codexPath);
  }
  assert.deepEqual(fs.readFileSync(codexPath), original);
  assert.equal(fs.existsSync(path.join(directory, "codex")), false);

  // 新版应用本身解析嵌套路径，遗留的平铺文件不能抢占它。
  fs.writeFileSync(path.join(directory, "codex"), "stale-flat-cli");
  assert.equal(keepUpstreamCodex("mac-arm64", directory, "codex"), codexPath);
  assert.deepEqual(fs.readFileSync(codexPath), original);
});

test("直打包流程覆盖 ASAR 外的插件与 CUA 补丁", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-external-overlay-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const platformDir = path.join(directory, "platform");
  const resourcesDir = path.join(directory, "resources");
  for (const relativePath of [
    path.join("plugins", "browser-service.mjs"),
    path.join("cua_node", "runtime.js"),
  ]) {
    fs.mkdirSync(path.dirname(path.join(platformDir, relativePath)), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(resourcesDir, relativePath)), { recursive: true });
    fs.writeFileSync(path.join(platformDir, relativePath), `patched:${relativePath}`);
    fs.writeFileSync(path.join(resourcesDir, relativePath), `upstream:${relativePath}`);
  }
  fs.writeFileSync(path.join(resourcesDir, "unrelated.txt"), "keep");

  assert.equal(overlayPatchedExternalResources(platformDir, resourcesDir), 2);
  assert.equal(
    fs.readFileSync(path.join(resourcesDir, "plugins", "browser-service.mjs"), "utf8"),
    `patched:${path.join("plugins", "browser-service.mjs")}`,
  );
  assert.equal(
    fs.readFileSync(path.join(resourcesDir, "cua_node", "runtime.js"), "utf8"),
    `patched:${path.join("cua_node", "runtime.js")}`,
  );
  assert.equal(fs.readFileSync(path.join(resourcesDir, "unrelated.txt"), "utf8"), "keep");
});

test("外置插件覆盖可替换上游只读配置并保留文件权限", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-readonly-overlay-test-"));
  const platformDir = path.join(directory, "platform");
  const resourcesDir = path.join(directory, "resources");
  const relative = path.join("plugins", "openai-bundled", "plugins", "unified-computer-use", ".mcp.json");
  const source = path.join(platformDir, relative);
  const destination = path.join(resourcesDir, relative);
  t.after(() => {
    // Windows cannot remove files carrying the read-only attribute.
    for (const file of [source, destination]) {
      if (fs.existsSync(file)) fs.chmodSync(file, 0o644);
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const patched = JSON.stringify({ mcpServers: { browser: { command: "patched-runtime" } } });
  fs.writeFileSync(source, patched);
  fs.writeFileSync(destination, JSON.stringify({ mcpServers: {} }));
  // macOS 26.1007.21159 arm64 ZIP marks this file as 0444; ditto keeps it.
  fs.chmodSync(source, 0o444);
  fs.chmodSync(destination, 0o444);
  const originalMode = fs.statSync(destination).mode & 0o777;

  assert.equal(overlayPatchedExternalResources(platformDir, resourcesDir), 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(destination, "utf8")), JSON.parse(patched));
  assert.equal(fs.statSync(destination).mode & 0o777, originalMode);
  assert.equal(fs.readFileSync(source, "utf8"), patched);
  assert.equal(fs.statSync(source).mode & 0o200, 0);
});


for (const split of [false, true]) {
  test(`Windows 真实 ASAR 重打包保留${split ? "双归档" : "单归档"}边界与补丁`, async (t) => {
    const { createPackageWithOptions, listPackage, extractFile, uncacheAll } = require("@electron/asar");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-windows-repack-test-"));
    t.after(() => { uncacheAll(); fs.rmSync(directory, { recursive: true, force: true }); });
    const source = path.join(directory, "source");
    const resources = path.join(directory, "resources");
    fs.mkdirSync(path.join(source, "webview", "assets"), { recursive: true });
    fs.mkdirSync(resources);
    fs.mkdirSync(path.join(source, "node_modules", "node-pty"), { recursive: true });
    fs.writeFileSync(path.join(source, "node_modules", "node-pty", "pty.node"), "native module");
    fs.writeFileSync(path.join(source, "package.json"), '{"main":"main.js"}');
    fs.writeFileSync(path.join(source, "main.js"), "original main");
    fs.writeFileSync(path.join(source, "webview", "index.html"), "original page");
    fs.writeFileSync(path.join(source, "webview", "assets", "patched.js"), "original asset");
    await createPackageWithOptions(source, path.join(resources, "app.asar"), split
      ? { globOptions: { ignore: [path.join(source, "webview").split(path.sep).join("/") + "{,/**}"] } } : {});
    if (split) await createPackageWithOptions(source, path.join(resources, "webview.asar"), { pattern: "/webview{,/**/*}" });
    fs.writeFileSync(path.join(source, "main.js"), "patched main");
    fs.writeFileSync(path.join(source, "webview", "index.html"), "patched page");
    fs.writeFileSync(path.join(source, "webview", "assets", "patched.js"), "patched asset");
    for (const name of split ? ["app.asar", "webview.asar"] : ["app.asar"]) {
      fs.mkdirSync(path.join(resources, `${name}.unpacked`), { recursive: true });
      fs.writeFileSync(path.join(resources, `${name}.unpacked`, "stale.txt"), "stale");
    }
    const archives = await repackWindowsAsars(source, resources);
    uncacheAll();
    assert.deepEqual(archives.map((entry) => entry.name), split ? ["app.asar", "webview.asar"] : ["app.asar"]);
    const app = path.join(resources, "app.asar");
    const webview = path.join(resources, split ? "webview.asar" : "app.asar");
    assert.equal(extractFile(app, "main.js").toString(), "patched main");
    assert.equal(fs.readFileSync(path.join(resources, "app.asar.unpacked", "node_modules", "node-pty", "pty.node"), "utf8"), "native module");
    assert.equal(fs.existsSync(path.join(resources, "app.asar.unpacked", "stale.txt")), false);
    if (split) assert.equal(fs.existsSync(path.join(resources, "webview.asar.unpacked")), false);
    assert.equal(extractFile(webview, path.join("webview", "index.html")).toString(), "patched page");
    assert.equal(extractFile(webview, path.join("webview", "assets", "patched.js")).toString(), "patched asset");
    assert.equal(listPackage(app).some((name) => name.replaceAll("\\", "/").startsWith("/webview")), !split);
    if (split) assert.ok(listPackage(webview).every((name) => name.replaceAll("\\", "/").startsWith("/webview")));
    for (const entry of archives) {
      assert.notEqual(entry.oldHash, entry.newHash);
      assert.equal(entry.newHash, computeAsarHeaderHash(path.join(resources, entry.name)));
    }
  });
}

test("独立 webview 源码缺失时在修改归档前失败", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-missing-webview-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, "app.asar"), "unchanged app");
  fs.writeFileSync(path.join(directory, "webview.asar"), "unchanged webview");
  await assert.rejects(repackWindowsAsars(path.join(directory, "source"), directory), /webview\/index.html/);
  assert.equal(fs.readFileSync(path.join(directory, "app.asar"), "utf8"), "unchanged app");
});


test("Windows 双归档完整性逐份替换且保留其它可执行文件字节", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-split-integrity-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const appOld = "a".repeat(64), appNew = "b".repeat(64);
  const webOld = "c".repeat(64), webNew = "d".repeat(64);
  const exe = path.join(directory, "ChatGPT.exe");
  const metadata = (app, web) => JSON.stringify([
    { file: "resources\\app.asar", alg: "SHA256", value: app },
    { file: "resources\\webview.asar", alg: "SHA256", value: web },
  ]);
  fs.writeFileSync(exe, "prefix" + metadata(appOld, webOld) + "suffix");
  const stub = path.join(directory, "Codex.exe");
  fs.writeFileSync(stub, "msix-stub");
  for (const [name, oldHash, newHash] of [["app.asar", appOld, appNew], ["webview.asar", webOld, webNew]]) {
    assert.equal(patchWindowsAsarIntegrity(directory, oldHash, newHash, { required: true, name }), exe);
  }
  assert.equal(fs.readFileSync(exe, "utf8"), "prefix" + metadata(appNew, webNew) + "suffix");
  assert.equal(fs.readFileSync(stub, "utf8"), "msix-stub");
  assert.throws(() => patchWindowsAsarIntegrity(directory, webOld, webNew, { required: true, name: "webview.asar" }), /webview.asar.*not found/);
  fs.writeFileSync(exe, webOld + webOld);
  assert.throws(() => patchWindowsAsarIntegrity(directory, webOld, webNew, { required: true }), /Ambiguous/);
  assert.equal(fs.readFileSync(exe, "utf8"), webOld + webOld);
});
