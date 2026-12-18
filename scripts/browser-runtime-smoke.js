#!/usr/bin/env node
/** 来源 siyuan a9ee4f2：执行同包浏览器方法，验证 networkPolicy 原样传递。 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const { parse } = require("acorn");
const { key, literal, nodes, unique } = require("./patch-ast-util");

// 26.1209 的 CUA/Chrome 技能目录只保留 RPC 客户端，策略在这两份服务实现中处理。
const RUNTIME_SERVICES = [
  {
    entry: "cua_node/bin/node_modules/@oai/browser-desktop/scripts/browser-service.mjs",
    implementation: "cua_node/bin/node_modules/@oai/browser-desktop/scripts/browser-service-core.mjs",
  },
  {
    entry: "plugins/openai-bundled/plugins/browser/scripts/browser-service.mjs",
    implementation: "plugins/openai-bundled/plugins/browser/scripts/browser-service.mjs",
  },
];

function readPolicySource(resourcesRoot, { entry, implementation }) {
  const source = fs.readFileSync(path.join(resourcesRoot, entry), "utf8");
  if (entry === implementation) return source;
  // 桌面入口延迟导入 core；核对真实导入，避免只验证未被入口使用的文件。
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const bindings = new Map(ast.body.filter(node => node.type === "VariableDeclaration")
    .flatMap(node => node.declarations).filter(node => node.id.type === "Identifier")
    .map(node => [node.id.name, literal(node.init)]));
  const target = `./${path.posix.relative(path.posix.dirname(entry), implementation)}`;
  unique(nodes(ast, node => node.type === "ImportExpression" &&
    (node.source.type === "Identifier" ? bindings.get(node.source.name) : literal(node.source)) === target),
  `${entry} core 导入`);
  return fs.readFileSync(path.join(resourcesRoot, implementation), "utf8");
}

function attachmentDependencies(source, ast, method) {
  const declarations = new Map();
  for (const statement of ast.body) {
    if (statement.type === "FunctionDeclaration") declarations.set(statement.id.name, statement);
    if (statement.type !== "VariableDeclaration") continue;
    for (const item of statement.declarations) {
      if (item.id.type !== "Identifier") continue;
      if (typeof literal(item.init) === "number" ||
          (item.init?.type === "ClassExpression" && item.init.superClass?.name === "Error")) {
        declarations.set(item.id.name, item);
      }
    }
  }
  const selected = new Set();
  function collect(fn) {
    const parameters = new Set(fn.params.map(param => param.name));
    const references = nodes(fn.body, node =>
      ((node.type === "CallExpression" || node.type === "NewExpression") && node.callee.type === "Identifier") ||
      (node.type === "Property" && key(node.key) === "deadlineMs" && node.value.type === "BinaryExpression"));
    for (const ref of references) {
      const name = (ref.callee ?? ref.value.right).name;
      const declaration = declarations.get(name);
      if (!declaration || parameters.has(name) || selected.has(declaration)) continue;
      selected.add(declaration);
      if (declaration.type === "FunctionDeclaration") collect(declaration);
    }
  }
  collect(method.value);
  return [...selected].map(node => {
    const code = source.slice(node.start, node.end);
    return node.type === "VariableDeclarator" ? `const ${code};` : code;
  }).join("\n");
}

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
  const owner = unique(nodes(ast, node => node.type === "ClassBody" && node.body.includes(attachTab)), "attachTab 宿主");
  const attachmentMethods = owner.body.filter(method => method.type === "MethodDefinition" &&
    ["attachTab", "guardCurrentTabAttachment", "isTabAttached"].includes(key(method.key)));
  return { attach, attachmentMethods, dependencies: attachmentDependencies(source, ast, attachTab) };
}

async function verifyPolicySource(source) {
  const methods = inspectPolicyMethods(source);
  const load = (members, dependencies = "") => vm.runInNewContext(
    `${dependencies}\n(class {${members.map(method => source.slice(method.start, method.end)).join("\n")}})`,
    { setTimeout, clearTimeout }, { timeout: 1000 });
  const Client = load([methods.attach]), client = new Client();
  client.sendSessionRequest = (method, params) => ({ method, params });
  const policy = { timeoutMs: 1000, constraints: [{ kind: "origins", mode: "denylist", patterns: ["https://blocked.example"] }] };
  const CDP = load(methods.attachmentMethods, methods.dependencies), cdp = new CDP();
  const requests = [];
  Object.assign(cdp, {
    readNetworkPolicy: async () => policy,
    api: { attach: (tabId, value) => { requests.push(client.attach(tabId, value)); } },
    enableFocusEmulation: async () => {},
    attachedTabIds: new Set(), initializingTabIds: new Set(),
    tabAttachmentPromises: new Map([[7, Promise.resolve()]]),
    emit: () => {}, runTabAttachHandlers: async (_tab, options) => options?.assertAttachmentCurrent?.(),
    forgetAttachedTab: () => {},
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
  for (const service of RUNTIME_SERVICES) {
    try {
      await verifyPolicySource(readPolicySource(resourcesRoot, service));
    } catch (error) {
      throw new Error(`浏览器 networkPolicy 检查失败 ${service.entry} -> ${service.implementation}: ${error.message}`, { cause: error });
    }
    results.push({ entry: service.entry, file: service.implementation, passed: true });
  }
  return { passed: true, services: results };
}

if (require.main === module) {
  const resourcesRoot = process.argv[2];
  if (!resourcesRoot) throw new Error("需要指定 Windows resources 目录");
  verifyBrowserRuntime(path.resolve(resourcesRoot)).then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error(error); process.exitCode = 1; });
}
module.exports = { RUNTIME_SERVICES, verifyPolicySource, verifyBrowserRuntime };
