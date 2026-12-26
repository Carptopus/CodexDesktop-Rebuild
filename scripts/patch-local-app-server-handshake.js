#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("acorn");
const { applyEdits, key, nodes, unique } = require("./patch-ast-util");
const { SRC_DIR } = require("./patch-util");

const MARKER = "/* CodexRebuildLocalAppServerHandshake */";
const ADDRESS = "ws://127.0.0.1:47833";

function findWebSocketOptions(source) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const matches = [];
  for (const { arguments: [options] } of nodes(ast, (node) =>
    node.type === "NewExpression" && node.arguments.length === 1 &&
    node.arguments[0].type === "ObjectExpression")) {
    const properties = new Map(options.properties.filter((property) => property.type === "Property" &&
      !property.computed).map((property) => [key(property.key), property]));
    const url = properties.get("websocketUrl")?.value;
    const host = properties.get("hostConfig")?.value;
    const proxy = properties.get("socksProxyUrl")?.value;
    if (url?.type === "MemberExpression" && !url.computed && url.property.name === "url" &&
        url.object.type === "Identifier" && host?.type === "Identifier" &&
        proxy?.type === "MemberExpression" && !proxy.computed && proxy.property.name === "socksProxyUrl" &&
        proxy.object.name === url.object.name && properties.has("getWebsocketHandshake")) {
      matches.push({ options, launch: url.object.name, host: host.name, timeout: properties.get("handshakeTimeoutMs") });
    }
  }
  return unique(matches, "App Server WebSocket 构造参数");
}

function patchSource(source) {
  const { options, launch, host, timeout } = findWebSocketOptions(source);
  const condition = `${host}.kind==="local"&&${launch}.authHostId==null&&` +
    `(${launch}.url==="${ADDRESS}"||${launch}.url==="${ADDRESS}/")`;
  const field = `handshakeTimeoutMs:${condition}?45000:void 0`;
  if (timeout || source.includes(MARKER)) {
    if (timeout && source.split(MARKER).length === 2 &&
        source.slice(timeout.start - MARKER.length, timeout.end) === MARKER + field) return source;
    throw new Error("App Server WebSocket 握手超时字段已存在或补丁标记不一致");
  }
  // 新版 ws 的握手和 open 计时器共用该选项。其他连接继续取运行时默认值。
  return applyEdits(source, [{ start: options.start + 1, end: options.start + 1, text: `${MARKER}${field},` }]);
}

function main(args) {
  const platform = args.find((arg) => ["win", "mac-arm64", "mac-x64"].includes(arg));
  if (platform && platform !== "win") return;
  const file = path.join(SRC_DIR, "win", "_asar", ".vite", "build", "app-server-host.js");
  if (!platform && !fs.existsSync(file)) return;
  const source = fs.readFileSync(file, "utf8");
  const result = patchSource(source);
  if (result !== source && !args.includes("--check")) fs.writeFileSync(file, result, "utf8");
  console.log(`  [ok] Windows 本机共享 App Server 握手 45s${args.includes("--check") ? "；dry-run" : ""}`);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { patchSource };
