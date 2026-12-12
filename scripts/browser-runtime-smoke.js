#!/usr/bin/env node
/** 来源 siyuan a9ee4f2：执行同包浏览器方法，验证 networkPolicy 原样传递。 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const { parse } = require("acorn");
const { key, literal, nodes, unique } = require("./patch-ast-util");

const RUNTIME_DIRS = [
  "cua_node/bin/node_modules/@oai/browser-desktop/scripts",
  "cua_node/bin/node_modules/@oai/cua/dist/lib/js/oai_js_browser/dist/skill/scripts",
  "plugins/openai-bundled/plugins/browser/scripts",
  "plugins/openai-bundled/plugins/chrome/scripts",
];

function inspectPolicyMethods(source) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const methods = nodes(ast, node => node.type === "MethodDefinition");
  const preferences = unique(methods.filter(method => key(method.key) === "getNetworkPolicy"), "getNetworkPolicy");
  for (const name of ["readRequirements", "readAll"]) {
    unique(nodes(preferences.value.body, node => node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" && key(node.callee.property) === name &&
      node.callee.object.type === "MemberExpression" && key(node.callee.object.property) === "config" &&
      node.callee.object.object.type === "ThisExpression"), `networkPolicy.${name}`);
  }
  const attach = unique(methods.filter(method => key(method.key) === "attach" &&
    nodes(method.value.body, node => node.type === "CallExpression" &&
      key(node.callee.property) === "sendSessionRequest" && literal(node.arguments[0]) === "attach").length === 1), "browser attach");
  const attachTab = unique(methods.filter(method => key(method.key) === "attachTab" &&
    nodes(method.value.body, node => node.type === "CallExpression" &&
      key(node.callee.property) === "readNetworkPolicy").length === 1), "browser attachTab");
  return { attach, attachTab };
}

async function verifyPolicySource(source) {
  const methods = inspectPolicyMethods(source);
  const load = method => vm.runInNewContext(`(class {${source.slice(method.start, method.end)}})`, {}, { timeout: 1000 });
  const Client = load(methods.attach), client = new Client();
  client.sendSessionRequest = (method, params) => ({ method, params });
  const policy = { timeoutMs: 1000, constraints: [{ kind: "origins", mode: "denylist", patterns: ["https://blocked.example"] }] };
  const CDP = load(methods.attachTab), cdp = new CDP();
  const requests = [];
  Object.assign(cdp, {
    readNetworkPolicy: async () => policy,
    api: { attach: (tabId, value) => { requests.push(client.attach(tabId, value)); } },
    enableFocusEmulation: async () => {},
    attachedTabIds: new Set(), initializingTabIds: new Set(),
    emit: () => {}, runTabAttachHandlers: async () => {}, forgetAttachedTab: () => {},
  });
  await cdp.attachTab(7, {}, () => true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "attach");
  assert.equal(requests[0].params.tabId, 7);
  assert.equal(requests[0].params.networkPolicy, policy, "networkPolicy 必须原样传给扩展");
  cdp.readNetworkPolicy = async () => { throw new Error("policy unavailable"); };
  await assert.rejects(cdp.attachTab(8, {}, () => true), /policy unavailable/);
  assert.equal(requests.length, 1, "策略读取失败时不能发送 attach");
}

async function verifyBrowserRuntime(resourcesRoot) {
  const results = [];
  for (const relative of RUNTIME_DIRS) {
    const file = path.join(resourcesRoot, relative, "browser-service.mjs");
    try {
      await verifyPolicySource(fs.readFileSync(file, "utf8"));
    } catch (error) {
      throw new Error(`浏览器 networkPolicy 检查失败 ${relative}: ${error.message}`, { cause: error });
    }
    results.push({ file: `${relative}/browser-service.mjs`, passed: true });
  }
  return { passed: true, services: results };
}

if (require.main === module) {
  const resourcesRoot = process.argv[2];
  if (!resourcesRoot) throw new Error("需要指定 Windows resources 目录");
  verifyBrowserRuntime(path.resolve(resourcesRoot)).then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error(error); process.exitCode = 1; });
}
module.exports = { RUNTIME_DIRS, verifyPolicySource, verifyBrowserRuntime };
