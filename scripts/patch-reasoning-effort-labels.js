#!/usr/bin/env node
/**
 * 为简体中文推理强度名称补充实际协议参数，并明确 Ultra 的特殊语义。
 *
 * 上游语言包由构建产物生成，文件名包含哈希，直接修改会在下次同步时丢失。
 * 本补丁按稳定的 i18n 消息 ID 定位文本，因此可在每次同步后重复执行。
 *
 * 26.1120 起语言包不再写进 JS 分片：zh-CN 导入映射指向的 chunk 只负责在运行时
 * 拉取 assets/locales 下的 gzip JSON 目录，其中 keys.<hash>.json.codex-gzip 保存
 * 消息 ID 数组，zh-CN.keys.<hash>.<hash>.json.codex-gzip 保存同序的译文数组。
 * 更早的版本把译文直接写进语言包分片，脚本同时保留这两种形态。
 *
 * Usage:
 *   node scripts/patch-reasoning-effort-labels.js [platform]
 *   node scripts/patch-reasoning-effort-labels.js --check
 */
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { parse } = require("acorn");
const { SRC_DIR, relPath } = require("./patch-util");

const { frontendFiles } = require("./rspack-util");
const { nodes } = require("./patch-ast-util");
const PLATFORMS = ["mac-arm64", "mac-x64", "win"];
const LOCALE_ASSET_PREFIX = "assets/locales/";

const TRANSLATION_SPECS = Object.freeze([
  { messageIds: ["composer.mode.local.reasoning.none.label"], translation: "无（none）" },
  { messageIds: ["composer.mode.local.reasoning.minimal.label"], translation: "极低（minimal）" },
  {
    // 26.803 将 low 的消息 ID 升级为 v2；保留旧 ID 以兼容历史安装包。
    messageIds: [
      "composer.mode.local.reasoning.low.label.v2",
      "composer.mode.local.reasoning.low.label",
    ],
    translation: "轻度（low）",
  },
  { messageIds: ["composer.mode.local.reasoning.medium.label"], translation: "中（medium）" },
  { messageIds: ["composer.mode.local.reasoning.high.label"], translation: "高（high）" },
  { messageIds: ["composer.mode.local.reasoning.xhigh.label"], translation: "极高（xhigh）" },
  { messageIds: ["composer.mode.local.reasoning.max.label"], translation: "最高（max）" },
  { messageIds: ["composer.mode.local.reasoning.ultra.label"], translation: "Ultra（ultra）" },
  { messageIds: ["composer.mode.local.reasoning.persistent.label"], translation: "持续（persistent）" },
  {
    // 26.1120 的模型选择器在 power 视图把 medium/high 改显示为 标准/深度，
    // 协议取值不变，这里同样标注出来。
    messageIds: ["composer.modelPicker.work.reasoning.standard.label"], translation: "标准（medium）" },
  { messageIds: ["composer.modelPicker.work.reasoning.extended.label"], translation: "深度（high）" },
  {
    messageIds: ["composer.modelPicker.power.ultraUsageWarning"],
    translation: "自动任务委派，更快消耗使用额度",
  },
]);

const TRANSLATIONS = Object.freeze(
  Object.fromEntries(
    TRANSLATION_SPECS.map(({ messageIds, translation }) => [messageIds[0], translation]),
  ),
);

function escapeTemplateLiteral(value) {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/\$\{/g, "\\${");
}

function findTemplateLiteralEnd(source, start) {
  for (let index = start; index < source.length; index++) {
    if (source[index] !== "`") continue;

    let backslashes = 0;
    for (let cursor = index - 1; cursor >= start && source[cursor] === "\\"; cursor--) {
      backslashes++;
    }
    if (backslashes % 2 === 0) return index;
  }
  return -1;
}

function findOccurrences(source, marker) {
  const indexes = [];
  let offset = 0;
  while ((offset = source.indexOf(marker, offset)) !== -1) {
    indexes.push(offset);
    offset += marker.length;
  }
  return indexes;
}

function patchSource(source) {
  if (source.slice(0, 220).includes("exports=JSON.parse(")) {
    const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    const calls = nodes(ast, node => node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" && node.callee.object.name === "JSON" &&
      node.callee.property.name === "parse" && node.arguments[0]?.type === "Literal");
    if (calls.length !== 1) {
      return { status: "unexpected-entry-count", invalidEntries: [{ messageId: "JSON locale", count: calls.length }], source };
    }
    const argument = calls[0].arguments[0], data = JSON.parse(argument.value);
    const patches = [], invalidEntries = [];
    for (const { messageIds, translation } of TRANSLATION_SPECS) {
      const ids = messageIds.filter(id => Object.hasOwn(data, id));
      if (ids.length !== 1) {
        invalidEntries.push({ messageId: messageIds.join(" or "), count: ids.length });
        continue;
      }
      const id = ids[0];
      if (data[id] !== translation) {
        patches.push({ messageId: id, original: data[id], replacement: translation });
        data[id] = translation;
      }
    }
    if (invalidEntries.length) return { status: "unexpected-entry-count", invalidEntries, source };
    if (!patches.length) return { status: "already-patched", patches, source };
    const nextSource = source.slice(0, argument.start) + JSON.stringify(JSON.stringify(data)) + source.slice(argument.end);
    parse(nextSource, { ecmaVersion: "latest", sourceType: "module" });
    return { status: "patched", patches, source: nextSource };
  }
  const patches = [];
  const invalidEntries = [];

  for (const { messageIds, translation } of TRANSLATION_SPECS) {
    const candidates = messageIds.flatMap((messageId) => {
      const marker = `"${messageId}":\``;
      return findOccurrences(source, marker).map((offset) => ({ messageId, marker, offset }));
    });
    if (candidates.length !== 1) {
      invalidEntries.push({ messageId: messageIds.join(" or "), count: candidates.length });
      continue;
    }

    const [{ messageId, marker, offset }] = candidates;
    const start = offset + marker.length;
    const end = findTemplateLiteralEnd(source, start);
    if (end === -1) {
      invalidEntries.push({ messageId, count: 0, unterminated: true });
      continue;
    }

    const replacement = escapeTemplateLiteral(translation);
    const original = source.slice(start, end);
    if (original !== replacement) {
      patches.push({ messageId, start, end, original, replacement });
    }
  }

  if (invalidEntries.length > 0) {
    return {
      status: "unexpected-entry-count",
      invalidEntries,
      source,
    };
  }

  if (patches.length === 0) {
    return { status: "already-patched", patches, source };
  }

  let nextSource = source;
  for (const patch of [...patches].sort((a, b) => b.start - a.start)) {
    nextSource =
      nextSource.slice(0, patch.start) +
      patch.replacement +
      nextSource.slice(patch.end);
  }

  try {
    parse(nextSource, { ecmaVersion: "latest", sourceType: "module" });
  } catch (error) {
    return { status: "parse-failed", error, patches, source };
  }

  return { status: "patched", patches, source: nextSource };
}

function getPlatforms(platform, srcDir = SRC_DIR) {
  if (platform) return [platform];
  return PLATFORMS.filter((item) =>
    fs.existsSync(path.join(srcDir, item, "_asar", "webview", "assets")),
  );
}

function decodeLocaleCatalog(buffer) {
  return zlib.gunzipSync(buffer).toString("utf8");
}

function encodeLocaleCatalog(text, originalBuffer) {
  // 官方用 zlib 默认级别打包，OS 字节为 3；沿用原包的 OS 字节可保证未修改时逐字节还原。
  const gzip = zlib.gzipSync(Buffer.from(text, "utf8"), { level: 6 });
  if (originalBuffer && originalBuffer.length > 9) gzip[9] = originalBuffer[9];
  return gzip;
}

/**
 * 按消息 ID 数组与译文数组的对应关系打补丁。
 *
 * 语言包目录与 keys 目录按下标一一对应，因此先在 keys 里定位消息 ID 的下标，
 * 再替换译文中同一下标的条目，避免误改同名的其他文案。
 */
function patchLocaleCatalog(catalogText, keysText) {
  let keys;
  let catalog;
  try {
    keys = JSON.parse(keysText);
    catalog = JSON.parse(catalogText);
  } catch (error) {
    return {
      status: "parse-failed",
      stage: "decode",
      error,
      invalidEntries: [],
      patches: [],
      source: catalogText,
    };
  }

  if (!Array.isArray(keys) || !Array.isArray(catalog) || keys.length !== catalog.length) {
    return {
      status: "unexpected-entry-count",
      invalidEntries: [{ messageId: "locale catalog", count: 0 }],
      patches: [],
      source: catalogText,
    };
  }

  const positions = new Map();
  for (let index = 0; index < keys.length; index += 1) {
    if (positions.has(keys[index])) {
      return {
        status: "unexpected-entry-count",
        invalidEntries: [{ messageId: String(keys[index]), count: 2 }],
        patches: [],
        source: catalogText,
      };
    }
    positions.set(keys[index], index);
  }

  const patches = [];
  const invalidEntries = [];
  for (const { messageIds, translation } of TRANSLATION_SPECS) {
    const ids = messageIds.filter((messageId) => positions.has(messageId));
    if (ids.length !== 1) {
      invalidEntries.push({ messageId: messageIds.join(" or "), count: ids.length });
      continue;
    }
    const messageId = ids[0];
    const index = positions.get(messageId);
    if (catalog[index] !== translation) {
      patches.push({
        messageId,
        index,
        original: catalog[index],
        replacement: translation,
      });
      catalog[index] = translation;
    }
  }

  if (invalidEntries.length > 0) {
    return { status: "unexpected-entry-count", invalidEntries, patches, source: catalogText };
  }
  if (patches.length === 0) {
    return { status: "already-patched", patches, source: catalogText };
  }
  return { status: "patched", patches, source: JSON.stringify(catalog) };
}

function findMappingChunkIds(source) {
  const ids = new Set();
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  for (const property of nodes(ast, node =>
    node.type === "Property" && node.key?.value === "../locales/zh-CN.json")) {
    for (const call of nodes(property.value, node =>
      node.type === "CallExpression" &&
      node.callee?.type === "MemberExpression" &&
      node.callee.property?.name === "e" &&
      node.arguments.length === 1 &&
      node.arguments[0]?.type === "Literal" &&
      typeof node.arguments[0].value === "number")) {
      ids.add(String(call.arguments[0].value));
    }
  }
  return ids;
}

/**
 * 从语言包加载 chunk 中取出运行时真正请求的语言包资源路径。
 *
 * 26.1120 的加载器形如 Promise.all([t("assets/locales/keys.<hash>.json.codex-gzip"),
 * t("assets/locales/zh-CN.keys.<hash>.<hash>.json.codex-gzip")])，顺序即 keys 在前、
 * 译文在后，与运行时 Object.fromEntries(keys.map((id, i) => [id, locale[i]])) 一致。
 */
function findLocaleCatalogPaths(source) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  for (const call of nodes(ast, node =>
    node.type === "CallExpression" &&
    node.callee?.type === "MemberExpression" &&
    node.callee.object?.name === "Promise" &&
    node.callee.property?.name === "all" &&
    node.arguments.length === 1 &&
    node.arguments[0]?.type === "ArrayExpression")) {
    const paths = call.arguments[0].elements.map(element => {
      const argument = element?.type === "CallExpression" ? element.arguments[0] : null;
      return argument?.type === "Literal" && typeof argument.value === "string" ? argument.value : null;
    });
    if (paths.length === 2 && paths.every(item => item && item.startsWith(LOCALE_ASSET_PREFIX))) {
      return paths;
    }
  }

  const literals = [];
  for (const call of nodes(ast, node =>
    node.type === "CallExpression" &&
    node.arguments.length === 1 &&
    node.arguments[0]?.type === "Literal" &&
    typeof node.arguments[0].value === "string" &&
    node.arguments[0].value.startsWith(LOCALE_ASSET_PREFIX))) {
    literals.push({ path: call.arguments[0].value, start: call.arguments[0].start });
  }
  literals.sort((left, right) => left.start - right.start);
  const paths = literals.map(item => item.path)
    .filter((value, index, all) => all.indexOf(value) === index);
  return paths.length === 2 ? paths : [];
}

function resolveLocaleAsset(webviewDir, assetsDir, assetPath) {
  const relative = assetPath.replace(/^\/+/, "");
  for (const candidate of [
    path.join(webviewDir, relative),
    path.join(assetsDir, path.basename(relative)),
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 定位 zh-CN 语言包的来源分片。
 *
 * 26.1120 起该分片只是加载器，真正的语言包在 assets/locales 下的 gzip 目录里；
 * 更早的版本分片本身就直接包含译文。
 */
function findLocaleChunks(directory) {
  const files = frontendFiles(directory);
  const chunkIds = new Set();
  let mappingFiles = 0;
  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    if (!source.includes("../locales/zh-CN.json")) continue;
    mappingFiles++;
    for (const id of findMappingChunkIds(source)) chunkIds.add(id);
  }
  if (chunkIds.size > 0) {
    return files.filter(file => chunkIds.has(path.basename(file).split(".")[0]));
  }
  if (mappingFiles > 0) {
    throw new Error("Found zh-CN locale import mapping but no numeric chunk id");
  }

  // 旧版 Vite 直接使用带语言名的文件名，不需要导入映射。
  return files.filter(file => /^zh-CN-.*\.js$/.test(path.basename(file)));
}

/**
 * 把来源分片解析成真正会被改写的语言包目标。
 *
 * 老版本直接返回含译文的 JS 分片；26.1120 起 zh-CN 分片只是加载器，
 * 需要顺着它请求的资源路径找到 assets/locales 下的 gzip 语言包目录。
 */
function resolveLocaleTargets(chunks, assetsDir) {
  const webviewDir = path.resolve(assetsDir, "..");
  const targets = [];
  for (const file of chunks) {
    const source = fs.readFileSync(file, "utf8");
    const catalogPaths = findLocaleCatalogPaths(source);
    if (catalogPaths.length !== 2) {
      targets.push({ kind: "chunk", path: file });
      continue;
    }
    const resolved = catalogPaths.map(assetPath =>
      resolveLocaleAsset(webviewDir, assetsDir, assetPath));
    if (resolved.some(item => !item)) {
      targets.push({
        kind: "chunk",
        path: file,
        error: `语言包资源缺失：${catalogPaths.join(", ")}`,
      });
      continue;
    }
    const [keysPath, catalogPath] = resolved;
    targets.push({ kind: "catalog", path: catalogPath, keysPath });
  }
  return targets;
}

function findLocaleTargets(assetsDir) {
  return resolveLocaleTargets(findLocaleChunks(assetsDir), assetsDir);
}

/**
 * 返回补丁会改写的语言包文件，供 patch-all.js 的回滚快照使用。
 *
 * 26.1120 起改写的是 assets/locales 下的 gzip 语言包目录，而不是加载器分片，
 * 因此这里必须返回最终目标，失败回滚才能把上游文件原样恢复。
 */
function findTranslationFiles(directory) {
  return findLocaleTargets(directory).map(target => target.path);
}

function findTargets(platform, srcDir = SRC_DIR) {
  const targets = [];
  const invalidPlatforms = [];

  for (const currentPlatform of getPlatforms(platform, srcDir)) {
    const assetsDir = path.join(
      srcDir,
      currentPlatform,
      "_asar",
      "webview",
      "assets",
    );
    const files = findLocaleTargets(assetsDir);

    if (files.length !== 1) {
      invalidPlatforms.push({ platform: currentPlatform, count: files.length });
      continue;
    }

    targets.push({
      platform: currentPlatform,
      ...files[0],
    });
  }

  return { invalidPlatforms, targets };
}

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const platform = args.find((item) => PLATFORMS.includes(item));
  let invalidPlatforms;
  let targets;
  try {
    ({ invalidPlatforms, targets } = findTargets(platform));
  } catch (error) {
    console.log(`  [x] reasoning-effort-labels: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  let failed = invalidPlatforms.length;
  let changed = 0;

  for (const item of invalidPlatforms) {
    console.log(
      `  [x] ${item.platform}: expected 1 zh-CN bundle, found ${item.count}`,
    );
  }

  if (targets.length === 0 && invalidPlatforms.length === 0) {
    console.log("  [skip] No generated platform sources found");
    return;
  }

  for (const target of targets) {
    const label = relPath(target.path);
    if (target.error) {
      console.log(`  [x] ${label}: ${target.error}`);
      failed++;
      continue;
    }
    let result;
    let write = null;
    try {
      if (target.kind === "catalog") {
        const original = fs.readFileSync(target.path);
        const keys = fs.readFileSync(target.keysPath);
        result = patchLocaleCatalog(
          decodeLocaleCatalog(original),
          decodeLocaleCatalog(keys),
        );
        if (result.status === "patched") {
          write = () => fs.writeFileSync(
            target.path,
            encodeLocaleCatalog(result.source, original),
          );
        }
      } else {
        result = patchSource(fs.readFileSync(target.path, "utf-8"));
        if (result.status === "patched") {
          write = () => fs.writeFileSync(target.path, result.source, "utf-8");
        }
      }
    } catch (error) {
      console.log(`  [x] ${label}: ${error.message}`);
      failed++;
      continue;
    }

    if (result.status === "already-patched") {
      console.log(`  [ok] ${label}: already patched`);
      continue;
    }

    if (result.status === "unexpected-entry-count") {
      for (const entry of result.invalidEntries) {
        const reason = entry.unterminated
          ? "unterminated template literal"
          : `expected 1 entry, found ${entry.count}`;
        console.log(`  [x] ${label}: ${entry.messageId}: ${reason}`);
      }
      failed++;
      continue;
    }

    if (result.status === "parse-failed") {
      const reason = result.stage === "decode"
        ? "language catalog parse failed"
        : "post-patch parse failed";
      console.log(`  [x] ${label}: ${reason}: ${result.error.message}`);
      failed++;
      continue;
    }

    if (isCheck) {
      console.log(
        `  [?] ${label}: would update ${result.patches.length} translation(s)`,
      );
    } else {
      write();
      console.log(
        `  [ok] ${label}: updated ${result.patches.length} translation(s)`,
      );
    }
    changed++;
  }

  console.log(
    `  [done] ${isCheck ? "would patch" : "patched"} ${changed} file(s)`,
  );
  if (failed > 0) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = {
  TRANSLATIONS,
  TRANSLATION_SPECS,
  decodeLocaleCatalog,
  encodeLocaleCatalog,
  findLocaleCatalogPaths,
  findLocaleTargets,
  findTranslationFiles,
  findTargets,
  patchLocaleCatalog,
  patchSource,
};
