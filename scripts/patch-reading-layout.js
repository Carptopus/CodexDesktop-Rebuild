#!/usr/bin/env node
/** 保留原生外观设置页，追加正文宽度偏好与限定作用域的排版样式。 */
const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("acorn");
const { SRC_DIR } = require("./patch-util");
const { isRspackFrontend, findFrontendModules, replaceFrontendModule } = require("./rspack-util");
const { nodes, unique, applyEdits } = require("./patch-ast-util");
const MODULE = "codex-rebuild-reading-width.js";
const MARKER = "__CodexRebuildReadingWidth";
const PLACEMENT_MARKER = "/* codex-rebuild-reading-width:visual-card */";
const DIALOG_SIZE_NAMES = ["narrow", "feature", "compact", "wide", "xwide", "xxwide", "editor"];
const DIALOG_MAPPING_NAMES = ["default", ...DIALOG_SIZE_NAMES];

function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  if (node.type) visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(child => walk(child, visit));
    else if (value?.type) walk(value, visit);
  }
}
function key(node) { return node?.name ?? node?.value; }
function literal(node) { return node?.type === "Literal" ? node.value : node?.type === "TemplateLiteral" && !node.expressions.length ? node.quasis[0].value.cooked : null; }

function dialogSizeMapping(source) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "script", allowReturnOutsideFunction: true });
  const mappings = nodes(ast, node => {
    if (node.type !== "ObjectExpression") return false;
    const names = new Set(node.properties.filter(property => property.type === "Property").map(property => key(property.key)));
    return DIALOG_MAPPING_NAMES.every(name => names.has(name));
  });
  const associated = mappings.map(mapping => {
    const declarations = nodes(ast, node => node.type === "VariableDeclarator"
      && node.init === mapping && node.id?.type === "Identifier");
    if (declarations.length !== 1) return null;
    const name = declarations[0].id.name;
    const renderers = nodes(ast, node => {
      if (node.type !== "FunctionDeclaration") return false;
      const text = source.slice(node.start, node.end);
      return text.includes(`Object.hasOwn(${name},`) && text.includes(`${name}.default`);
    });
    return renderers.length === 1 ? { mapping, name, renderer: renderers[0] } : null;
  }).filter(Boolean);
  if (associated.length !== 1) {
    throw new Error(`真实桌面对话框尺寸映射无法唯一关联（${associated.length}）`);
  }
  return associated[0];
}

function desktopDialogFactory(source) {
  const mapping = dialogSizeMapping(source);
  const createsDialog = nodes(mapping.renderer, node => {
    const value = literal(node);
    return typeof value === "string" && value.split(/\s+/).includes("codex-dialog");
  }).length > 0;
  if (!createsDialog) throw new Error("真实桌面对话框尺寸映射缺少 codex-dialog 创建逻辑");
  return mapping;
}

function findRspackDialogTarget(directory) {
  const targets = findFrontendModules(directory, {
    all: ["pinEntry", "xxwide", "Object.hasOwn("],
    test: source => {
      try {
        desktopDialogFactory(source);
        return true;
      } catch {
        return false;
      }
    },
  });
  if (targets.length !== 1) throw new Error(`真实桌面对话框尺寸模块数量异常（${targets.length}）`);
  return targets[0];
}

function patchDialogs(source) {
  if (source.includes("export const __webpack_modules__=")) throw new Error("应传入对话框模块工厂正文");
  const { mapping } = dialogSizeMapping(source);
  const properties = new Map(mapping.properties
    .filter(property => property.type === "Property")
    .map(property => [key(property.key), property]));
  const markerFor = name => `codex-rebuild-dialog-${name}`;
  const existing = DIALOG_MAPPING_NAMES.filter(name => source.slice(
    properties.get(name).value.start,
    properties.get(name).value.end,
  ).includes(markerFor(name)));
  if (existing.length === DIALOG_MAPPING_NAMES.length) return source;
  if (existing.length) throw new Error(`阅读布局对话框标记不完整：${DIALOG_MAPPING_NAMES.filter(name => !existing.includes(name)).join(",")}`);
  const edits = DIALOG_MAPPING_NAMES.map(name => {
    const value = properties.get(name).value;
    const marker = markerFor(name);
    if (name === "editor") {
      const classes = literal(value);
      if (typeof classes === "string") {
        return { start: value.start, end: value.end, text: JSON.stringify(`${classes} ${marker}`) };
      }
      // 原生 CSS Module 同时设置宽高；追加作用域标记以保留高度和 Electron 限制。
      return {
        start: value.start,
        end: value.end,
        text: "`${" + source.slice(value.start, value.end) + "} " + marker + "`",
      };
    }
    const classes = literal(value);
    if (typeof classes !== "string" || !/(?:^|\s)w-(?:\[[^\]]+\]|[\w./-]+)/.test(classes)) {
      throw new Error(`真实桌面对话框 ${name} 宽度结构未知`);
    }
    return {
      start: value.start,
      end: value.end,
      text: JSON.stringify(classes.replace(/(?:^|\s)w-(?:\[[^\]]+\]|[\w./-]+)/, ` ${marker}`).trim()),
    };
  });
  return applyEdits(source, edits);
}

function patchSettings(source) {
  if (source.includes(MARKER)) {
    if (!source.includes(MODULE) || !source.includes(`jsx)(${MARKER}`) || !source.includes(PLACEMENT_MARKER)) {
      throw new Error("阅读布局标记不完整或仍使用旧版卡片外布局");
    }
    return source;
  }
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const sections = ast.body.filter(node => node.type === "FunctionDeclaration" && source.slice(node.start, node.end).includes("settings.appearance.visualStyle"));
  if (sections.length !== 1) throw new Error("原生外观设置分区结构未知");
  const section = sections[0], arrays = [], states = [], intlCalls = [];
  walk(section, node => {
    if (node.type === "ArrayExpression" && node.elements.some(element => element?.type === "CallExpression" && element.arguments[1]?.type === "ObjectExpression"
      && element.arguments[1].properties.some(prop => key(prop.key) === "section" && literal(prop.value) === "visual"))) arrays.push(node);
    if (node.type === "CallExpression" && node.callee.type === "SequenceExpression") {
      const callee = node.callee.expressions.at(-1);
      if (callee.type === "MemberExpression" && key(callee.property) === "useState") states.push(callee.object.name);
    }
  });
  if (arrays.length !== 1 || !states.length || new Set(states).size !== 1) throw new Error("外观设置 React/行结构未知");
  const child = arrays[0].elements.find(element => element?.type === "CallExpression" && element.arguments[1]?.properties?.some(prop => key(prop.key) === "section" && literal(prop.value) === "visual"));
  const jsx = child.callee.expressions.at(-1).object.name;
  const themeComponent = child.arguments[0]?.name;
  const themeFunctions = ast.body.filter(node => node.type === "FunctionDeclaration" && node.id?.name === themeComponent);
  if (themeFunctions.length !== 1) throw new Error("原生主题卡片列表结构未知");
  const variantCalls = [];
  walk(themeFunctions[0], node => {
    if (node.type !== "CallExpression" || node.arguments[0]?.type !== "Identifier" || node.arguments[1]?.type !== "ObjectExpression") return;
    const names = node.arguments[1].properties.map(prop => key(prop.key));
    if (["section", "showVariantTitle", "variant"].every(name => names.includes(name))) variantCalls.push(node);
  });
  if (variantCalls.length !== 1) throw new Error("原生主题变体组件结构未知");
  const variantComponent = variantCalls[0].arguments[0].name;
  const variantFunctions = ast.body.filter(node => node.type === "FunctionDeclaration" && node.id?.name === variantComponent);
  if (variantFunctions.length !== 1) throw new Error("原生主题设置卡片结构未知");
  let appearanceProps;
  walk(variantFunctions[0], node => {
    if (appearanceProps || node.type !== "VariableDeclarator" || node.id?.type !== "ObjectPattern") return;
    const entries = Object.fromEntries(node.id.properties.filter(prop => prop.value?.type === "Identifier").map(prop => [key(prop.key), prop.value.name]));
    if (["section", "showVariantTitle", "variant"].every(name => entries[name])) appearanceProps = entries;
  });
  const cardCalls = [];
  walk(variantFunctions[0], node => {
    if (node.type !== "CallExpression" || node.arguments[1]?.type !== "ObjectExpression") return;
    const properties = Object.fromEntries(node.arguments[1].properties.map(prop => [key(prop.key), prop]));
    if (properties.headerControl && properties.children?.value?.type === "ArrayExpression") cardCalls.push({ node, children: properties.children.value });
  });
  if (!appearanceProps || cardCalls.length !== 1) throw new Error("原生主题设置卡片内容结构未知");
  const cardCallee = cardCalls[0].node.callee.expressions?.at(-1);
  if (cardCallee?.type !== "MemberExpression" || cardCallee.object?.type !== "Identifier") throw new Error("原生主题设置 JSX 结构未知");
  const cardJsx = cardCallee.object.name;
  const fonts = ast.body.filter(node => node.type === "FunctionDeclaration" && source.slice(node.start, node.end).includes("settings.appearance.uiFontSize.description"));
  if (fonts.length > 1) throw new Error("原生设置行结构未知");
  const rowContext = fonts[0] ?? variantFunctions[0];
  const entryName = fonts.length ? "uiFontSize" : "contrast";
  const rows = [];
  walk(rowContext, node => {
    if (node.type !== "CallExpression" || node.arguments[1]?.type !== "ObjectExpression") return;
    const properties = Object.fromEntries(node.arguments[1].properties.map(prop => [key(prop.key), prop.value]));
    if (properties.entry?.type === "MemberExpression" && key(properties.entry.property) === entryName
      && properties.control && (fonts.length ? properties.description : literal(properties.size) === "compact")) rows.push(node);
  });
  // 新版颜色行由 accent/surface/ink 配置表动态渲染，确认表与 map 回调后复用原生行。
  if (!rows.length && !fonts.length) {
    walk(rowContext, node => {
      if (node.type !== "CallExpression" || node.callee?.type !== "MemberExpression"
        || key(node.callee.property) !== "map" || node.callee.object.type !== "Identifier") return;
      const callback = node.arguments[0];
      if (callback?.type !== "ArrowFunctionExpression" || callback.params.length !== 1
        || callback.params[0].type !== "Identifier" || callback.body.type !== "CallExpression") return;
      const declarations = nodes(rowContext, item => item.type === "VariableDeclarator"
        && item.id?.name === node.callee.object.name && item.init?.type === "ArrayExpression");
      if (declarations.length !== 1) return;
      const roles = declarations[0].init.elements.map(item => item?.type === "ObjectExpression"
        ? literal(item.properties.find(prop => key(prop.key) === "role")?.value) : null);
      if (roles.length !== 3 || !["accent", "surface", "ink"].every(role => roles.includes(role))) return;
      const call = callback.body;
      if (call.arguments[1]?.type !== "ObjectExpression") return;
      const props = Object.fromEntries(call.arguments[1].properties.map(prop => [key(prop.key), prop.value]));
      const entry = props.entry;
      if (entry?.type === "MemberExpression" && entry.computed && entry.object.type === "MemberExpression"
        && entry.property.type === "MemberExpression" && entry.property.object.name === callback.params[0].name
        && key(entry.property.property) === "role" && props.anchored && props.control
        && literal(props.size) === "compact") rows.push(call);
    });
  }
  const rowCall = unique(rows, "原生外观设置行");
  const row = source.slice(rowCall.arguments[0].start, rowCall.arguments[0].end);
  // 从原生设置组件的 formatMessage 接收者，反向识别 useIntl 调用。
  const fontDeclarations = [];
  walk(rowContext, node => { if (node.type === "VariableDeclarator") fontDeclarations.push(node); });
  walk(rowContext, node => {
    if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && key(node.callee.property) === "formatMessage") {
      const declaration = fontDeclarations.find(item => item.id.name === node.callee.object.name && item.init?.type === "CallExpression" && ["Identifier", "MemberExpression", "SequenceExpression"].includes(item.init.callee.type));
      if (declaration) intlCalls.push(source.slice(declaration.init.callee.start, declaration.init.callee.end));
    }
  });
  if (!intlCalls.length || new Set(intlCalls).size !== 1) throw new Error("原生设置语言上下文未知");
  const at = cardCalls[0].children.end - 1;
  const placement = `,${PLACEMENT_MARKER}${appearanceProps.section}===\`visual\`&&(!${appearanceProps.showVariantTitle}||${appearanceProps.variant}===\`dark\`)&&(0,${cardJsx}.jsx)(${MARKER},{})`;
  // 新版设置行从 entry.title 取标题，仍可使用原生行渲染本地提供的标题和控件。
  const rowAdapter = fonts.length ? "" : `\nfunction __CodexRebuildReadingRow({label,...props}){return (0,${cardJsx}.jsx)(${row},{...props,entry:{title:{localizedText:label}},anchored:false});}`;
  const result = `import {renderReadingWidth as __renderCodexReadingWidth} from "./${MODULE}";\n`
    + source.slice(0, at) + placement + source.slice(at)
    + rowAdapter + `\nfunction ${MARKER}(){return __renderCodexReadingWidth(${states[0]},${jsx},${fonts.length ? row : "__CodexRebuildReadingRow"},(${intlCalls[0]})());}\n`;
  parse(result, { ecmaVersion: "latest", sourceType: "module" });
  return result;
}

function main() {
  if (!process.argv.includes("win")) { console.log("[skip] Windows reading layout patch not applicable"); return; }
  const directory = path.join(SRC_DIR, "win", "_asar", "webview", "assets");
  if (isRspackFrontend(directory)) {
    const settings = unique(findFrontendModules(directory, {all:["settings.appearance.visualStyle", "chatgptAccentPicker.ChatGptAccentPicker.updateError"]}), "外观模块");
    const entries = findFrontendModules(directory, {
      all: ["thread-content-responsive-max-width"],
      any: ["@container/app-shell-main-content", "@max-thread-expanded/app-shell-main-content:"],
    });
    if (!entries.length) throw new Error("正文响应宽度模块缺失");
    const dialogs = findRspackDialogTarget(directory);
    let settingsPatched = patchSettings(settings.source);
    const importLine = 'import {renderReadingWidth as __renderCodexReadingWidth} from "./'+MODULE+'";';
    settingsPatched = settingsPatched.replace(importLine, "/* "+MODULE+" */");
    const settingsChunk = replaceFrontendModule(settings, settingsPatched, [importLine.replace('./'+MODULE,'../'+MODULE)]);
    const entryChunks = [...new Map(entries.map(entry=>[entry.file, entry])).values()].map(entry=>({file:entry.file, source:replaceFrontendModule(entry, entry.source, ['import "../'+MODULE+'";'])}));
    const dialogChunk = replaceFrontendModule(dialogs, patchDialogs(dialogs.source));
    const outputFiles = [settings.file, ...entryChunks.map(entry => entry.file), dialogs.file];
    if (new Set(outputFiles).size !== outputFiles.length) throw new Error("Rspack 阅读布局目标发生同文件多模块写入");
    if (process.argv.includes("--check")) { console.log("[ok] Rspack 阅读布局结构检查通过"); return; }
    fs.writeFileSync(settings.file, settingsChunk);
    for (const entry of entryChunks) fs.writeFileSync(entry.file, entry.source);
    fs.writeFileSync(dialogs.file, dialogChunk);
    fs.copyFileSync(path.join(__dirname, "runtime", "reading-width.mjs"), path.join(directory, MODULE));
    console.log("[ok] Rspack 阅读布局与对话框扩宽已应用");
    return;
  }
  const files = fs.readdirSync(directory).filter(name => name.endsWith(".js"));
  const settings = files.filter(name => /^general-settings-/.test(name)
    && fs.readFileSync(path.join(directory, name), "utf8").includes("settings.appearance.visualStyle"));
  if (settings.length !== 1) throw new Error("原生设置资源缺失或不唯一");
  const entry = files.filter(name => /^app-initial-/.test(name) && fs.readFileSync(path.join(directory, name), "utf8").includes("thread-content-responsive-max-width"));
  if (entry.length !== 1) throw new Error("正文响应式宽度结构未知");
  const settingsPath = path.join(directory, settings[0]);
  const settingsSource = fs.readFileSync(settingsPath, "utf8"), patched = patchSettings(settingsSource);
  const entryPath = path.join(directory, entry[0]), source = fs.readFileSync(entryPath, "utf8");
  const loader = `import "./${MODULE}";\n`;
  const entryPatched = source.includes(MODULE) ? source : loader + source;
  parse(entryPatched, { ecmaVersion: "latest", sourceType: "module" });
  const dialogTargets = files.filter(name => /^app-shared-/.test(name) && fs.readFileSync(path.join(directory, name), "utf8").includes("codex-dialog"));
  if (dialogTargets.length !== 1) throw new Error("原生对话框资源缺失或不唯一");
  const dialogPath = path.join(directory, dialogTargets[0]);
  const dialogPatched = patchDialogs(fs.readFileSync(dialogPath, "utf8"));
  if (process.argv.includes("--check")) { console.log("[ok] 原生外观设置/响应式正文结构已核对，百分比扩宽档位可注入主题卡片"); return; }
  fs.writeFileSync(settingsPath, patched);
  fs.writeFileSync(entryPath, entryPatched);
  fs.writeFileSync(dialogPath, dialogPatched);
  fs.copyFileSync(path.join(__dirname, "runtime", "reading-width.mjs"), path.join(directory, MODULE));
  console.log("[ok] 已加入原生正文宽度设置、代码/表格宽度同步、对话框扩宽及粗体着色");
}
if (require.main === module) main();
module.exports = { patchSettings, patchDialogs, findRspackDialogTarget };
