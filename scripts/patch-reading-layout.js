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

function patchDialogs(source) {
  if (source.includes("export const __webpack_modules__=")) throw new Error("应传入对话框模块工厂正文");
  if (source.includes("codex-rebuild-dialog-default")) return source;
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const functions = ast.body.filter(node => node.type === "FunctionDeclaration" && node.params.length === 1 && node.body.body.length === 1
    && node.body.body[0].type === "ReturnStatement" && ["narrow", "compact", "wide", "xwide", "xxwide", "editor"].every(value => source.slice(node.start, node.end).includes(`\`${value}\``))
    && source.slice(node.start, node.end).includes("w-[380px]"));
  if (!functions.length) {
    const branches = nodes(ast, node => node.type === "ConditionalExpression" &&
      node.test.type === "BinaryExpression" && ["narrow", "feature", "compact", "wide", "xwide", "xxwide", "editor"].includes(literal(node.test.left)) && typeof literal(node.consequent) === "string");
    if (branches.length !== 7 || new Set(branches.map(branch => literal(branch.test.left))).size !== 7) {
      throw new Error("原生内联对话框尺寸映射结构未知");
    }
    const edits = branches.map(branch => {
      const size = literal(branch.test.left), classes = literal(branch.consequent);
      if (size === "editor" && /^editor-[\w-]+$/.test(classes)) {
        // 原生 CSS Module 同时设置宽高，扩宽时保留它的高度和 Electron 限制。
        return { start: branch.consequent.start, end: branch.consequent.end, text: JSON.stringify(`${classes} codex-rebuild-dialog-editor`) };
      }
      if (!/(?:^|\s)w-(?:\[[^\]]+\]|[\w.]+)/.test(classes)) throw new Error(`对话框 ${size} 宽度结构未知`);
      const replaced = classes.replace(/(?:^|\s)w-(?:\[[^\]]+\]|[\w.]+)/, " codex-rebuild-dialog-" + size).trim();
      return { start: branch.consequent.start, end: branch.consequent.end, text: JSON.stringify(replaced) };
    });
    const defaults = nodes(ast, node => literal(node) === "w-130");
    const fallback = unique(defaults, "默认对话框宽度");
    edits.push({start:fallback.start,end:fallback.end,text:'"codex-rebuild-dialog-default"'});
    return applyEdits(source, edits);
  }
  if (functions.length !== 1) throw new Error("原生对话框尺寸映射结构未知");
  const edits = [], seen = new Set();
  let branch = functions[0].body.body[0].argument;
  while (branch.type === "ConditionalExpression") {
    const name = literal(branch.test.right);
    if (["narrow", "feature", "compact", "wide", "xwide", "xxwide", "editor"].includes(name)) {
      const classes = literal(branch.consequent);
      if (typeof classes !== "string" || !/(?:^|\s)w-(?:\[[^\]]+\]|[\w.]+)/.test(classes)) throw new Error(`对话框 ${name} 宽度结构未知`);
      const replaced = classes.replace(/(?:^|\s)w-(?:\[[^\]]+\]|[\w.]+)/, ` codex-rebuild-dialog-${name}`).trim();
      edits.push({ start: branch.consequent.start, end: branch.consequent.end, text: JSON.stringify(replaced) }); seen.add(name);
    }
    branch = branch.alternate;
  }
  if (seen.size !== 7 || literal(branch) !== "w-130") throw new Error("原生默认对话框宽度结构未知");
  edits.push({ start: branch.start, end: branch.end, text: '"codex-rebuild-dialog-default"' });
  let patched = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) patched = patched.slice(0, edit.start) + edit.text + patched.slice(edit.end);
  parse(patched, { ecmaVersion: "latest", sourceType: "module" });
  return patched;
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
  const rowCall = unique(rows, "原生外观设置行");
  const row = source.slice(rowCall.arguments[0].start, rowCall.arguments[0].end);
  // 从原生设置组件的 formatMessage 接收者，反向识别 useIntl 调用。
  const fontDeclarations = [];
  walk(rowContext, node => { if (node.type === "VariableDeclarator") fontDeclarations.push(node); });
  walk(rowContext, node => {
    if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && key(node.callee.property) === "formatMessage") {
      const declaration = fontDeclarations.find(item => item.id.name === node.callee.object.name && item.init?.type === "CallExpression" && ["Identifier", "SequenceExpression"].includes(item.init.callee.type));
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
    const entries = findFrontendModules(directory, {all:["thread-content-responsive-max-width", "@max-thread-expanded/app-shell-main-content:"]});
    if (!entries.length) throw new Error("正文响应宽度模块缺失");
    const dialogs = unique(findFrontendModules(directory, {all:["codex-dialog"], any:['"w-[380px]"', "codex-rebuild-dialog-default"]}), "对话框模块");
    let settingsPatched = patchSettings(settings.source);
    const importLine = 'import {renderReadingWidth as __renderCodexReadingWidth} from "./'+MODULE+'";';
    settingsPatched = settingsPatched.replace(importLine, "/* "+MODULE+" */");
    const settingsChunk = replaceFrontendModule(settings, settingsPatched, [importLine.replace('./'+MODULE,'../'+MODULE)]);
    const entryChunks = [...new Map(entries.map(entry=>[entry.file, entry])).values()].map(entry=>({file:entry.file, source:replaceFrontendModule(entry, entry.source, ['import "../'+MODULE+'";'])}));
    const dialogChunk = replaceFrontendModule(dialogs, patchDialogs(dialogs.source));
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
module.exports = { patchSettings, patchDialogs };
