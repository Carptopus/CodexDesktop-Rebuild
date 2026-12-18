const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { verifyPolicySource, verifyBrowserRuntime } = require("./browser-runtime-smoke");
const { patchSource } = require("./patch-windows-browser-routing");

const SERVICE = `class Preferences {
  async getNetworkPolicy() { return [await this.config.readRequirements(), await this.config.readAll()] }
}
class Client { attach(tabId, policy) { return this.sendSessionRequest("attach", { tabId, networkPolicy: policy }) } }
class CDP { async attachTab(tabId) { await this.api.attach(tabId, await this.readNetworkPolicy()) } }`;

function packageFixture(t) {
  const root = path.resolve("browser-runtime-fixture");
  const desktop = "cua_node/bin/node_modules/@oai/browser-desktop/scripts";
  const plugin = "plugins/openai-bundled/plugins/browser/scripts/browser-service.mjs";
  const files = new Map([
    [`${desktop}/browser-service.mjs`, 'var core="./browser-service-core.mjs";var load=()=>import(core);export async function handleRpc(request){return(await load()).handleRpc(request)}'],
    [`${desktop}/browser-service-core.mjs`, SERVICE],
    [plugin, SERVICE],
  ]);
  t.mock.method(fs, "readFileSync", file => {
    const relative = path.relative(root, file).replaceAll("\\", "/");
    if (!files.has(relative)) throw Object.assign(new Error(`ENOENT: ${relative}`), { code: "ENOENT" });
    return files.get(relative);
  });
  return { root, desktop, plugin, files };
}

test("执行实际方法，策略原样传递且读取失败后不发送 attach", async () => {
  await verifyPolicySource(SERVICE);
  await assert.rejects(verifyPolicySource(SERVICE.replace("networkPolicy: policy", "networkPolicy: {}")), /networkPolicy/);
  await assert.rejects(verifyPolicySource(SERVICE.replace("this.readNetworkPolicy()", "Promise.resolve({})")), /attachTab/);
  await assert.rejects(verifyPolicySource(SERVICE.replace("await this.config.readRequirements()", "null")), /readRequirements/);
});

test("带期限的 attachTab 使用同模块声明，策略被替换或期限已过时检查失败", async () => {
  const source = SERVICE.slice(0, SERVICE.indexOf("class CDP")) + `
    var unused = initialiseBrowser(), limit = 30000, Expired = class extends Error {};
    function check(state) { if (Date.now() >= state.deadlineMs) throw new Expired("expired") }
    async function dispatch(state, send) { check(state); await send() }
    class CDP {
      async attachTab(tabId) {
        const state = { deadlineMs: Date.now() + limit };
        const policy = await this.readNetworkPolicy();
        await dispatch(state, () => this.api.attach(tabId, policy));
        this.attachedTabIds.add(tabId);
        await this.runTabAttachHandlers(tabId, { assertAttachmentCurrent: this.guardCurrentTabAttachment(tabId) });
      }
      guardCurrentTabAttachment(tabId) {
        return () => { if (!this.isTabAttached(tabId)) throw new Error("detached") }
      }
      isTabAttached(tabId) { return this.attachedTabIds.has(tabId) }
    }`;
  await verifyPolicySource(source);
  await assert.rejects(verifyPolicySource(source.replace("limit = 30000", "limit = 0")), /expired/);
  await assert.rejects(verifyPolicySource(source.replace("this.api.attach(tabId, policy)", "this.api.attach(tabId, {})")),
    /networkPolicy 必须原样传给扩展/);
});

test("新版包按入口检查两份真实服务，不要求客户端目录包含服务", async t => {
  const { root, desktop, plugin, files } = packageFixture(t);
  const result = await verifyBrowserRuntime(root);
  assert.deepEqual(result, { passed: true, services: [
    { entry: `${desktop}/browser-service.mjs`, file: `${desktop}/browser-service-core.mjs`, passed: true },
    { entry: plugin, file: plugin, passed: true },
  ] });
  for (const file of [`${desktop}/browser-service-core.mjs`, plugin]) {
    files.set(file, SERVICE.replace("networkPolicy: policy", "networkPolicy: {}"));
    await assert.rejects(verifyBrowserRuntime(root), /networkPolicy 必须原样传给扩展/);
    files.set(file, SERVICE);
  }
});

test("新版服务入口、core 和插件服务缺失或导入漂移时必须失败", async t => {
  const { root, desktop, plugin, files } = packageFixture(t);
  for (const file of [`${desktop}/browser-service.mjs`, `${desktop}/browser-service-core.mjs`, plugin]) {
    const source = files.get(file);
    files.delete(file);
    await assert.rejects(verifyBrowserRuntime(root), /ENOENT/);
    files.set(file, source);
  }
  const entry = `${desktop}/browser-service.mjs`;
  files.set(entry, files.get(entry).replace("./browser-service-core.mjs", "./unrelated.mjs"));
  await assert.rejects(verifyBrowserRuntime(root), /core 导入 数量异常（0）/);
});

test("浏览器指引保留原生技能和换行，重复执行稳定", () => {
  const source = '---\r\nname: computer-use\r\ndescription: Control Windows apps\r\n---\r\n## Initialize\r\nconst {sky}=await import("@oai/sky");\r\n';
  const first = patchSource(source, "skill");
  assert.equal(first.changed, true);
  assert.match(first.source, /description: 控制 Windows 原生桌面应用/);
  assert.match(first.source, /本回合停止操作/);
  assert.ok(first.source.endsWith(source.slice(source.indexOf("## Initialize"))));
  assert.equal(first.source.replaceAll("\r\n", "").includes("\n"), false);
  assert.deepEqual(patchSource(first.source, "skill"), { source: first.source, changed: false });
  const computer = 'let app = await cua.getApp("Example App");';
  assert.ok(patchSource(computer, "computer").source.endsWith(computer));
  assert.throws(() => patchSource("unknown upstream", "skill"), /未知/);
  assert.throws(() => patchSource(first.source.replace("<!-- /codex-windows-browser-routing -->", ""), "skill"), /不完整/);
});
