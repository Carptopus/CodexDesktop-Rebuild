const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  inspectWindowsAsarIntegrity,
  verifyPackagedFrontend,
} = require("./windows-maintenance");

function write(root, relative, content) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

for (const split of [false, true]) {
  test(`Windows ${split ? "双" : "单"} ASAR 成品覆盖完整性与前端封装`, async (t) => {
    const asar = require("@electron/asar");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-windows-maintenance-"));
    t.after(() => {
      asar.uncacheAll();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    const source = path.join(directory, "source");
    const resources = path.join(directory, "app", "resources");
    write(source, "package.json", '{"main":"main.js"}');
    write(source, "main.js", "main");
    write(source, "webview/index.html", "page");
    write(source, "webview/assets/app-initial-test.js", "patched");
    fs.mkdirSync(resources, { recursive: true });
    await asar.createPackageWithOptions(source, path.join(resources, "app.asar"), split
      ? { globOptions: { ignore: [path.join(source, "webview").split(path.sep).join("/") + "{,/**}"] } }
      : {});
    if (split) {
      await asar.createPackageWithOptions(source, path.join(resources, "webview.asar"), {
        pattern: "/webview{,/**/*}",
      });
    }
    asar.uncacheAll();

    const appDirectory = path.join(directory, "app");
    write(appDirectory, "owl-shell-runtime.json", "{}");
    write(resources, "owl-electron-app.json", "{}");
    const hashes = ["app.asar", ...(split ? ["webview.asar"] : [])].map((name) => {
      const buffer = fs.readFileSync(path.join(resources, name));
      const size = buffer.readUInt32LE(12);
      return { name, value: require("node:crypto").createHash("sha256")
        .update(buffer.subarray(16, 16 + size)).digest("hex") };
    });
    const metadata = JSON.stringify(hashes.map(({ name, value }) => ({
      file: `resources\\${name}`, alg: "SHA256", value,
    })));
    write(appDirectory, "ChatGPT.exe", `prefix:${metadata}:suffix`);

    const integrity = inspectWindowsAsarIntegrity(appDirectory);
    assert.equal(integrity.passed, true);
    assert.equal(integrity.split, split);
    assert.equal(integrity.runtimeExecutable, "ChatGPT.exe");
    assert.deepEqual(integrity.archives.map((entry) => entry.name),
      split ? ["app.asar", "webview.asar"] : ["app.asar"]);

    const frontend = verifyPackagedFrontend(resources, source);
    assert.equal(frontend.passed, true);
    assert.equal(frontend.layout, split ? "split" : "legacy");
    assert.equal(frontend.fileCount, 1);

    if (split) {
      const damaged = JSON.stringify(hashes.map(({ name, value }) => ({
        file: `resources\\${name}`, alg: "SHA256",
        value: name === "webview.asar" ? "0".repeat(64) : value,
      })));
      write(appDirectory, "ChatGPT.exe", damaged);
      assert.equal(inspectWindowsAsarIntegrity(appDirectory).passed, false);
    }

    write(source, "webview/assets/app-initial-test.js", "changed-after-packaging");
    assert.throws(() => verifyPackagedFrontend(resources, source), /不一致/);
  });
}
