const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const {
  TRANSLATIONS,
  decodeLocaleCatalog,
  encodeLocaleCatalog,
  findLocaleCatalogPaths,
  findTargets,
  findTranslationFiles,
  patchLocaleCatalog,
  patchSource,
} = require("./patch-reasoning-effort-labels");

function createLocaleSource(overrides = {}) {
  const translations = { ...TRANSLATIONS, ...overrides };
  const entries = Object.keys(TRANSLATIONS).map(
    (messageId) => `"${messageId}":\`${translations[messageId]}\``,
  );
  return `const messages={${entries.join(",")}};export{messages as default};`;
}

function createLocaleCatalogs(overrides = {}) {
  const keys = [
    ...Object.keys(TRANSLATIONS),
    "composer.unrelated.label",
  ];
  const catalog = keys.map((messageId) =>
    overrides[messageId] ?? (messageId in TRANSLATIONS ? "原始文案" : "无关文案"));
  return { keys: JSON.stringify(keys), catalog: JSON.stringify(catalog) };
}

function encodeFixtureCatalog(text) {
  const gzip = zlib.gzipSync(Buffer.from(text, "utf8"), { level: 6 });
  gzip[9] = 0x03;
  return gzip;
}

test("为全部推理强度补充实际参数并说明 Ultra", () => {
  const source = createLocaleSource({
    "composer.mode.local.reasoning.low.label.v2": "轻度",
    "composer.mode.local.reasoning.ultra.label": "极高",
    "composer.modelPicker.power.ultraUsageWarning": "更快消耗使用额度",
  });

  const result = patchSource(source);

  assert.equal(result.status, "patched");
  for (const [messageId, translation] of Object.entries(TRANSLATIONS)) {
    assert.match(result.source, new RegExp(`"${messageId.replaceAll(".", "\\.")}":\`${translation}\``));
  }
});

test("兼容旧版 low 消息 ID", () => {
  const source = createLocaleSource({
    "composer.mode.local.reasoning.low.label.v2": "轻度",
  }).replace(
    "composer.mode.local.reasoning.low.label.v2",
    "composer.mode.local.reasoning.low.label",
  );

  const result = patchSource(source);

  assert.equal(result.status, "patched");
  assert.match(
    result.source,
    /"composer\.mode\.local\.reasoning\.low\.label":`轻度（low）`/,
  );
});

test("重复执行不会再次修改语言包", () => {
  const source = createLocaleSource();
  const result = patchSource(source);

  assert.equal(result.status, "already-patched");
  assert.equal(result.source, source);
});

test("关键消息缺失时失败，避免静默产生不完整补丁", () => {
  const source = createLocaleSource().replace(
    /"composer\.mode\.local\.reasoning\.max\.label":`[^`]*`,?/,
    "",
  );
  const result = patchSource(source);

  assert.equal(result.status, "unexpected-entry-count");
  assert.deepEqual(result.invalidEntries, [
    {
      messageId: "composer.mode.local.reasoning.max.label",
      count: 0,
    },
  ]);
});

test("Rspack JSON 语言包保留其他翻译和转义，重复补丁保持幂等", () => {
  const translations = { ...TRANSLATIONS, unrelated: "引号\"、反斜杠\\和换行\n" };
  translations["composer.mode.local.reasoning.none.label"] = "无";
  const source = `export const __webpack_modules__={locale(e){e.exports=JSON.parse(${JSON.stringify(JSON.stringify(translations))})}};`;
  const result = patchSource(source);
  assert.equal(result.status, "patched");
  const { parse } = require("acorn");
  const { nodes } = require("./patch-ast-util");
  const ast = parse(result.source, { ecmaVersion: "latest", sourceType: "module" });
  const call = nodes(ast, node => node.type === "CallExpression" && node.callee.property?.name === "parse")[0];
  const data = JSON.parse(call.arguments[0].value);
  assert.equal(data.unrelated, translations.unrelated);
  assert.equal(data["composer.mode.local.reasoning.none.label"], "无（none）");
  assert.equal(patchSource(result.source).status, "already-patched");
});

test("按 zh-CN 导入映射定位数字分片，不根据中文文案误选其他语言", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-locale-map-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "win", "_asar", "webview", "assets");
  fs.mkdirSync(path.join(assets, "async"), { recursive: true });
  fs.writeFileSync(
    path.join(assets, "async", "registry.hash.js"),
    'const locales={"../locales/zh-CN.json":function(){return i.e(1561).then(i.t.bind(i,"cn",19))},"../locales/zh-TW.json":function(){return i.e(256801).then(i.t.bind(i,"tw",19))}};',
  );
  const decoy = `export const __webpack_modules__={locale(e){e.exports=JSON.parse(${JSON.stringify(JSON.stringify({
    ...TRANSLATIONS,
    "composer.mode.local.reasoning.none.label": "无",
  }))})}};`;
  const target = path.join(assets, "async", "1561.hash.js");
  const unrelated = path.join(assets, "async", "256801.hash.js");
  fs.writeFileSync(target, decoy);
  fs.writeFileSync(unrelated, decoy);

  assert.deepEqual(findTranslationFiles(assets), [target]);
  assert.deepEqual(findTargets("win", root).targets, [
    { platform: "win", kind: "chunk", path: target },
  ]);
});

test("旧版 zh-CN 命名语言包仍可定位", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-locale-named-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "win", "_asar", "webview", "assets");
  fs.mkdirSync(assets, { recursive: true });
  const target = path.join(assets, "zh-CN-old.js");
  fs.writeFileSync(target, createLocaleSource());

  assert.deepEqual(findTranslationFiles(assets), [target]);
});

test("导入映射缺失或重复目标时由 findTargets 明确报告", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-locale-invalid-target-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "win", "_asar", "webview", "assets");
  fs.mkdirSync(path.join(assets, "async"), { recursive: true });
  const registry = path.join(assets, "async", "registry.hash.js");
  fs.writeFileSync(registry, 'const locales={"../locales/zh-CN.json":function(){return i.e(1561)}};');

  assert.deepEqual(findTargets("win", root).invalidPlatforms, [{ platform: "win", count: 0 }]);
  fs.writeFileSync(path.join(assets, "async", "1561.a.js"), "export const id=1;");
  fs.writeFileSync(path.join(assets, "async", "1561.b.js"), "export const id=2;");
  assert.deepEqual(findTargets("win", root).invalidPlatforms, [{ platform: "win", count: 2 }]);
});

test("无法解析映射或映射中没有数字 chunk id 时明确失败", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-locale-invalid-map-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "win", "_asar", "webview", "assets");
  fs.mkdirSync(path.join(assets, "async"), { recursive: true });
  const registry = path.join(assets, "async", "registry.hash.js");

  fs.writeFileSync(registry, 'const locales={"../locales/zh-CN.json":');
  assert.throws(() => findTranslationFiles(assets));

  fs.writeFileSync(registry, 'const locales={"../locales/zh-CN.json":function(){return loadLocale()}};');
  assert.throws(() => findTranslationFiles(assets), /no numeric chunk id/);
});

test("推理强度标注覆盖 Codex 协议的全部推理强度取值", () => {
  const efforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
  const annotated = Object.entries(TRANSLATIONS)
    .filter(([messageId]) => messageId.startsWith("composer.mode.local.reasoning."))
    .map(([, translation]) => translation.match(/（(.+)）$/)[1]);

  assert.deepEqual([...annotated].sort(), [...efforts].sort());
});

test("加载 chunk 按 Promise.all 顺序给出 keys 与译文语言包路径", () => {
  const source = 'export const __webpack_modules__={F4or(e,o,s){s.a(e,async function(e,a){let t=e=>fetch(o.p+e);let[p,c]=await Promise.all([t("assets/locales/keys.4f00.json.codex-gzip"),t("assets/locales/zh-CN.keys.4f00.1d0a.json.codex-gzip")]);a()},1)}};';

  assert.deepEqual(findLocaleCatalogPaths(source), [
    "assets/locales/keys.4f00.json.codex-gzip",
    "assets/locales/zh-CN.keys.4f00.1d0a.json.codex-gzip",
  ]);
  assert.deepEqual(findLocaleCatalogPaths("export const id=1;"), []);
});

test("gzip 语言包按 keys 数组下标替换译文且重复执行保持幂等", () => {
  const { keys, catalog } = createLocaleCatalogs();
  const result = patchLocaleCatalog(catalog, keys);

  assert.equal(result.status, "patched");
  assert.equal(result.patches.length, Object.keys(TRANSLATIONS).length);

  const patched = JSON.parse(result.source);
  const keysList = JSON.parse(keys);
  keysList.forEach((messageId, index) => {
    assert.equal(patched[index], TRANSLATIONS[messageId] ?? "无关文案");
  });
  assert.equal(patchLocaleCatalog(result.source, keys).status, "already-patched");
});

test("gzip 语言包缺少关键消息时明确失败，不产生不完整补丁", () => {
  const keys = Object.keys(TRANSLATIONS)
    .filter((messageId) => messageId !== "composer.mode.local.reasoning.max.label");
  const result = patchLocaleCatalog(
    JSON.stringify(keys.map(() => "原始文案")),
    JSON.stringify(keys),
  );

  assert.equal(result.status, "unexpected-entry-count");
  assert.deepEqual(result.invalidEntries, [
    {
      messageId: "composer.mode.local.reasoning.max.label",
      count: 0,
    },
  ]);
});

test("gzip 语言包沿用官方打包参数，未修改时逐字节还原", () => {
  const text = JSON.stringify(["中文文案", "english"]);
  const buffer = encodeFixtureCatalog(text);

  assert.equal(decodeLocaleCatalog(buffer), text);
  assert.deepEqual(encodeLocaleCatalog(text, buffer), buffer);

  const other = Buffer.from(buffer);
  other[9] = 0x0a;
  assert.equal(encodeLocaleCatalog(text, other)[9], 0x0a);
});

test("按 zh-CN 导入映射定位加载 chunk，再定位 gzip 语言包目录", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-locale-gzip-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "win", "_asar", "webview", "assets");
  fs.mkdirSync(path.join(assets, "async"), { recursive: true });
  fs.mkdirSync(path.join(assets, "locales"), { recursive: true });
  fs.writeFileSync(
    path.join(assets, "async", "registry.hash.js"),
    'const locales={"../locales/zh-CN.json":function(){return i.e(547807).then(i.bind(i,"F4or"))}};',
  );
  fs.writeFileSync(
    path.join(assets, "async", "547807.hash.js"),
    'export const __webpack_modules__={F4or(e,o,s){s.a(e,async function(e,a){let t=e=>fetch(o.p+e);let[p,c]=await Promise.all([t("assets/locales/keys.4f00.json.codex-gzip"),t("assets/locales/zh-CN.keys.4f00.1d0a.json.codex-gzip")]);a()},1)}};',
  );

  const { keys, catalog } = createLocaleCatalogs();
  const keysPath = path.join(assets, "locales", "keys.4f00.json.codex-gzip");
  const catalogPath = path.join(assets, "locales", "zh-CN.keys.4f00.1d0a.json.codex-gzip");
  fs.writeFileSync(keysPath, encodeFixtureCatalog(keys));
  fs.writeFileSync(catalogPath, encodeFixtureCatalog(catalog));

  const found = findTargets("win", root);

  assert.deepEqual(found.invalidPlatforms, []);
  assert.deepEqual(found.targets, [
    { platform: "win", kind: "catalog", path: catalogPath, keysPath },
  ]);
  // patch-all.js 用它做失败回滚快照，必须覆盖真正被改写的 gzip 语言包目录。
  assert.deepEqual(findTranslationFiles(path.join(root, "win", "_asar", "webview", "assets")), [
    catalogPath,
  ]);
});
