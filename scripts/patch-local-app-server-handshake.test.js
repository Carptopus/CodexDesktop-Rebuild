const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");
const { parse } = require("acorn");
const { key, nodes, unique } = require("./patch-ast-util");
const { patchSource } = require("./patch-local-app-server-handshake");

const example = `function connect(l, h) {
  return new transport.Client({websocketUrl:l.url,hostConfig:h,
    socksProxyUrl:l.socksProxyUrl,getWebsocketHandshake:undefined});
}`;

test("仅给 Windows 本机共享 App Server 地址注入 45 秒，并保留默认超时", () => {
  const official = process.env.CODEX_HANDSHAKE_BUNDLE;
  const source = official ? fs.readFileSync(official, "utf8") : example;
  const patched = patchSource(source);
  assert.notEqual(patched, source);
  assert.equal(patchSource(patched), patched);

  const ast = parse(patched, { ecmaVersion: "latest", sourceType: "module" });
  const { arguments: [options] } = unique(nodes(ast, (node) => node.type === "NewExpression" &&
    node.arguments[0]?.properties?.some((property) => key(property.key) === "handshakeTimeoutMs")),
  "打过补丁的 WebSocket 构造参数");
  const values = Object.fromEntries(options.properties.map((property) => [key(property.key), property.value]));
  const expression = patched.slice(values.handshakeTimeoutMs.start, values.handshakeTimeoutMs.end);
  const evaluate = (url, kind = "local", authHostId) => vm.runInNewContext(expression, {
    [values.websocketUrl.object.name]: { url, authHostId },
    [values.hostConfig.name]: { kind },
  });
  const address = "ws://127.0.0.1:47833";
  assert.equal(evaluate(address), 45000);
  assert.equal(evaluate(`${address}/`), 45000);
  assert.equal(evaluate(address, "ssh"), undefined);
  assert.equal(evaluate(address, "local", "desktop-account"), undefined);
  for (const url of ["wss://example.test", "ws://127.0.0.1:47834", `${address}/other`]) {
    assert.equal(evaluate(url), undefined, url);
  }
});

test("上游构造器重复或已自带超时选项时拒绝覆盖", () => {
  assert.throws(() => patchSource(example + example.replace("connect", "duplicate")), /数量异常/);
  assert.throws(() => patchSource(example.replace("hostConfig:h,", "hostConfig:h,handshakeTimeoutMs:20000,")),
    /超时字段已存在/);
});
