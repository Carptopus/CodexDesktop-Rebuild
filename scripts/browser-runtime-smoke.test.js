const test = require("node:test");
const assert = require("node:assert/strict");
const { verifyPolicySource } = require("./browser-runtime-smoke");
const { patchSource } = require("./patch-windows-browser-routing");

const SERVICE = `class Preferences {
  async getNetworkPolicy() { return [await this.config.readRequirements(), await this.config.readAll()] }
}
class Client { attach(tabId, policy) { return this.sendSessionRequest("attach", { tabId, networkPolicy: policy }) } }
class CDP { async attachTab(tabId) { await this.api.attach(tabId, await this.readNetworkPolicy()) } }`;

test("执行实际方法，策略原样传递且读取失败后不发送 attach", async () => {
  await verifyPolicySource(SERVICE);
  await assert.rejects(verifyPolicySource(SERVICE.replace("networkPolicy: policy", "networkPolicy: {}")), /networkPolicy/);
  await assert.rejects(verifyPolicySource(SERVICE.replace("this.readNetworkPolicy()", "Promise.resolve({})")), /attachTab/);
  await assert.rejects(verifyPolicySource(SERVICE.replace("await this.config.readRequirements()", "null")), /readRequirements/);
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
