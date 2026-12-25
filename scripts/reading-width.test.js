const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const { parse } = require("acorn");
const { nodes, unique } = require("./patch-ast-util");
const { findFrontendModules, moduleExports, moduleImports, replaceFrontendModule } = require("./rspack-util");
const { findRspackDialogTarget, patchDialogs, patchSettings } = require("./patch-reading-layout");

async function readingModule() {
  return import(pathToFileURL(path.join(__dirname, "runtime", "reading-width.mjs")).href);
}

const defaults = {
  readingWidthPercent: 50,
  markdownBoldColorMode: "default",
  markdownBoldCustomColor: "#7c3aed",
};
let snapshot = { ...defaults };
const listeners = new Set();
globalThis.electronBridge = { rebuildSettings: {
  read: () => ({ ...snapshot }),
  async write(patch) {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener({ ...snapshot });
    return { ...snapshot };
  },
  onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
} };

test.afterEach(() => {
  snapshot = { ...defaults };
  for (const listener of listeners) listener({ ...snapshot });
});

test("正文宽度提供 50% 到 100% 的 5% 步进", async () => {
  const reading = await readingModule();
  assert.equal(reading.MIN_WIDTH_PERCENT, 50);
  assert.equal(reading.MAX_WIDTH_PERCENT, 100);
  assert.equal(reading.WIDTH_STEP, 5);
  assert.deepEqual(reading.WIDTHS, ["50", "55", "60", "65", "70", "75", "80", "85", "90", "95", "100"]);
});

test("所有百分比都保留官方宽度下限且不接受旧 default", async () => {
  const { WIDTHS, readingCss } = await readingModule();
  for (const width of WIDTHS) {
    const css = readingCss(width);
    assert.match(css, new RegExp(`max\\(48rem,${width}%\\)`));
    assert.match(css, new RegExp(`max\\(40rem,${width}%\\)`));
  }
  assert.throws(() => readingCss("default"), /未知的正文宽度档位/);
});

test("外观设置使用范围滑杆并读取独立配置默认值", async () => {
  const reading = await readingModule();
  const react = {
    Fragment: Symbol("Fragment"),
    useState: initial => [typeof initial === "function" ? initial() : initial, () => {}],
    useEffect: () => {},
  };
  const ui = {
    jsx: (type, props, key) => ({ type, props, key }),
    jsxs: (type, props, key) => ({ type, props, key }),
  };
  const Row = () => null;
  const tree = reading.renderReadingWidth(react, ui, Row, { locale: "zh-CN" });
  const widthRow = tree.props.children[0];
  const [slider, output] = widthRow.props.control.props.children;
  assert.equal(slider.type, "input");
  assert.equal(slider.props.type, "range");
  assert.equal(slider.props.min, 50);
  assert.equal(slider.props.max, 100);
  assert.equal(slider.props.step, 5);
  assert.equal(slider.props.value, "50");
  assert.equal(slider.props.style["--codex-rebuild-width-progress"], "0%");
  assert.equal(output.props.children, "50%");
});

test("宽度滑杆显示强调色进度、主题轨道和键盘焦点", async () => {
  const { readingCss } = await readingModule();
  const css = readingCss("80");

  assert.match(css, /\[data-codex-rebuild-width-control\]::\-webkit-slider-runnable-track/);
  assert.match(css, /linear-gradient\(to right,var\(--app-color-text-accent/);
  assert.match(css, /color-mix\(in srgb,currentColor 18%,transparent\)/);
  assert.match(css, /\[data-codex-rebuild-width-control\]:focus-visible/);
  assert.match(css, /\[data-codex-rebuild-width-control\]:disabled/);
});

function settingsSource({ duplicateRow = false } = {}) {
  const row = `(0,n.jsx)(L.GC,{entry:eD.vx.uiFontSize,description:e,control:r})`;
  return [
    "function Appearance(){const marker=\"settings.appearance.visualStyle\";const[state]=(0,r.useState)(50);return[(0,e.jsx)(Theme,{section:\"visual\"})]}",
    "function Theme(){return(0,e.jsx)(Variant,{section:\"visual\",showVariantTitle:!0,variant:\"dark\"})}",
    "function Variant(props){const{section,showVariantTitle,variant}=props;return(0,e.jsx)(Card,{headerControl:null,children:[null]})}",
    "function Font(){const e=(0,n.jsx)(Format,{id:\"settings.appearance.uiFontSize.description\"});let u=(0,x.A)();const t=u.formatMessage({id:\"settings.general.appearance.sansFontSize\"});const r=(0,n.jsx)(\"div\",{});",
    `return ${row}`,
    ...(duplicateRow ? [`;${row}`] : []),
    "}",
  ].join("\n");
}

test("26.1120 使用 entry 的原生设置行可唯一注入阅读设置", () => {
  const source = settingsSource();
  const patched = patchSettings(source);

  assert.match(patched, /codex-rebuild-reading-width:visual-card/);
  assert.ok(patched.includes("__renderCodexReadingWidth(r,e,L.GC,(0,x.A)());"));
  assert.equal(patchSettings(patched), patched);
});

test("26.1120 原生设置行不唯一时明确失败", () => {
  assert.throws(() => patchSettings(settingsSource({ duplicateRow: true })),
    /原生外观设置行 数量异常（2）/);
});

test("26.1201 使用原生设置行要求的 entry 渲染本地标题", () => {
  const source = settingsSource().split("function Font()")[0].replace(
    "children:[null]", 'children:[(0,e.jsx)(L.GC,{entry:prefs.contrast,size:"compact",control:intl.formatMessage({id:"contrast"})})]',
  ).replace("return(0,e.jsx)(Card", "const intl=(0,x.A)();return(0,e.jsx)(Card");
  const patched = patchSettings(source);
  assert.equal(patchSettings(patched), patched);
  const context = {
    e: { jsx: (component, props) => component(props) },
    L: { GC: props => props },
  };
  const row = vm.runInNewContext(patched.slice(patched.indexOf("\n") + 1)
    + '\n__CodexRebuildReadingRow({label:"正文宽度",description:"说明",control:42})', context);
  assert.equal(row.entry.title.localizedText, "正文宽度");
  assert.equal(row.anchored, false);
  assert.equal(row.description, "说明");
  assert.equal(row.control, 42);
});

function executeGeneratedSettings(source, bindings) {
  const row = source.indexOf("function __CodexRebuildReadingRow");
  const start = row >= 0 ? row : source.indexOf("function __CodexRebuildReadingWidth");
  assert.ok(start >= 0);
  const context = {
    ...bindings,
    Symbol,
    __renderCodexReadingWidth: (...args) => args,
  };
  return vm.runInNewContext(`${source.slice(start)}\n__CodexRebuildReadingWidth()`, context);
}

test("26.1209 生成的外观入口实际调用阅读设置函数", () => {
  const source = settingsSource().split("function Font()")[0].replace(
    "children:[null]", 'children:[(0,e.jsx)(L.GC,{entry:prefs.contrast,size:"compact",control:intl.formatMessage({id:"contrast"})})]',
  ).replace("return(0,e.jsx)(Card", "const intl=(0,x.A)();return(0,e.jsx)(Card");
  const patched = patchSettings(source);
  const react = {
    Fragment: Symbol("Fragment"),
    useState: initial => [typeof initial === "function" ? initial() : initial, () => {}],
    useEffect: () => {},
  };
  const ui = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
  const args = executeGeneratedSettings(patched, {
    L: { GC: function NativeRow() {} },
    e: ui,
    r: react,
    x: { A: () => ({ locale: "zh-CN" }) },
  });
  assert.equal(args[0], react);
  assert.equal(args[1], ui);
  assert.equal(typeof args[2], "function");
  assert.equal(args[3].locale, "zh-CN");
  const row = args[2]({ label: "正文宽度", control: 42 });
  assert.equal(row.props.entry.title.localizedText, "正文宽度");
  assert.equal(row.props.anchored, false);
  assert.equal(row.props.control, 42);
});

test("26.1215 直接成员语言 Hook 保持调用上下文并生成外观入口", () => {
  const source = settingsSource().replace("let u=(0,x.A)();", "let u=x.A();");
  const patched = patchSettings(source);
  assert.equal(patchSettings(patched), patched);
  assert.match(patched, /__renderCodexReadingWidth\(r,e,L\.GC,\(x\.A\)\(\)\)/);
  const react = {
    Fragment: Symbol("Fragment"),
    useState: initial => [typeof initial === "function" ? initial() : initial, () => {}],
    useEffect: () => {},
  };
  const ui = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
  let context;
  const x = { A() { context = this; return { locale: "zh-CN" }; } };
  const args = executeGeneratedSettings(patched, {
    L: { GC: function NativeRow() {} },
    e: ui,
    r: react,
    x,
  });
  assert.equal(context, x);
  assert.equal(args[0], react);
  assert.equal(args[1], ui);
  assert.equal(args[3].locale, "zh-CN");
});

function dynamicColorSettingsSource() {
  return settingsSource().split("function Font()")[0].replace(
    "children:[null]", 'children:[colors.map(color=>(0,e.jsx)(L.GC,{entry:prefs.appearance[color.role],anchored:true,size:"compact",control:color.ariaLabel},color.role))]',
  ).replace("return(0,e.jsx)(Card", 'const intl=x.A();const colors=[{role:"accent",ariaLabel:intl.formatMessage({id:"accent"})},{role:"surface"},{role:"ink"}];return(0,e.jsx)(Card');
}

test("26.1218 动态颜色配置表保留原生行及本地 entry 标题契约", () => {
  const patched = patchSettings(dynamicColorSettingsSource());
  assert.equal(patchSettings(patched), patched);
  const NativeRow = function NativeRow() {};
  const ui = { jsx: (type, props) => ({ type, props }) };
  const react = {};
  const args = executeGeneratedSettings(patched, {
    L: { GC: NativeRow }, e: ui, r: react, x: { A: () => ({ locale: "zh-CN" }) },
  });
  assert.equal(args[0], react);
  assert.equal(args[1], ui);
  assert.equal(args[3].locale, "zh-CN");
  const row = args[2]({ label: "正文宽度", control: 42 });
  assert.equal(row.type, NativeRow);
  assert.equal(row.props.entry.title.localizedText, "正文宽度");
  assert.equal(row.props.anchored, false);
  assert.equal(row.props.control, 42);
});

test("动态设置行的配置表或 entry 绑定漂移时明确失败", () => {
  for (const source of [
    dynamicColorSettingsSource().replace('role:"ink"', 'role:"unknown"'),
    dynamicColorSettingsSource().replace("[color.role]", "[other.role]"),
    dynamicColorSettingsSource().replace('size:"compact"', 'size:"large"'),
  ]) assert.throws(() => patchSettings(source), /原生外观设置行 数量异常（0）/);
});

function executeDialogSizeRenderer(source) {
  const names = ["default", "narrow", "feature", "compact", "wide", "xwide", "xxwide", "editor"];
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "script", allowReturnOutsideFunction: true });
  const mapping = unique(nodes(ast, node => node.type === "ObjectExpression"
    && names.every(name => node.properties.some(property => property.type === "Property"
      && (property.key?.name ?? property.key?.value) === name))), "真实对话框尺寸对象");
  const declaration = unique(nodes(ast, node => node.type === "VariableDeclarator"
    && node.init === mapping && node.id?.type === "Identifier"), "真实对话框尺寸变量");
  const name = declaration.id.name;
  const renderer = unique(nodes(ast, node => node.type === "FunctionDeclaration"
    && source.slice(node.start, node.end).includes(`Object.hasOwn(${name},`)
    && source.slice(node.start, node.end).includes(`${name}.default`)), "真实对话框尺寸渲染器");
  const selection = unique(nodes(renderer, node =>
    (node.type === "VariableDeclarator" || node.type === "AssignmentExpression")
    && (node.init ?? node.right)?.type === "SequenceExpression"
    && source.slice((node.init ?? node.right).start, (node.init ?? node.right).end)
      .includes(`Object.hasOwn(${name},`)), "真实对话框尺寸选择");
  const selectionSource = selection.init ?? selection.right;
  const classNames = (...values) => values.filter(Boolean).join(" ");
  const value = new Function("A", "c", `return (${source.slice(mapping.start, mapping.end)});`)({
    A: {
      catalogSetup: "catalog-setup",
      splitCatalog: "split-catalog",
      editor: "_editor_native_",
      responsiveSheet: "responsive-sheet",
      edgeToEdgeSheet: "edge-to-edge-sheet",
    },
  }, { A: classNames });
  const render = new Function("I", "k", "eb", "c",
    `let o,eT;return (${source.slice(selectionSource.start, selectionSource.end)});`
  );
  return (size, variant = "default") => render(value, size, variant, { A: classNames });
}

const dialogEvidence = process.env.CODEX_REBUILD_READING_EVIDENCE;
test("26.1209 完整官方资源上的设置、正文与真实桌面对话框函数回归", {
  skip: !dialogEvidence && "未提供 26.1209 完整 assets 目录",
}, () => {
  assert.ok(fs.existsSync(dialogEvidence), `完整资源目录不存在：${dialogEvidence}`);
  const target = findRspackDialogTarget(dialogEvidence);
  assert.equal(target.id, "fUne");
  assert.equal(path.basename(target.file), "897228.23e5da3446.js");
  const fileHash = crypto.createHash("sha256")
    .update(fs.readFileSync(target.file)).digest("hex");
  assert.equal(fileHash, "1454e830dc8069d4e7beadf253754dfc2cf859162638f5ac7050a6076ea26e66");

  const initializeApp = unique(findFrontendModules(dialogEvidence, {
    all: ["fUne", "initializeApp"],
  }), "26.1209 Desktop 初始化入口");
  assert.ok(moduleImports(initializeApp).some(module => module.id === "fUne"));
  assert.ok(moduleExports(initializeApp).some(entry => entry.exported === "initializeApp"));
  const guest = unique(findFrontendModules(dialogEvidence, {
    all: ["loadDashboardSourcesGuest", "pinEntry", "xxwide"],
  }), "Dashboard guest 反例");
  assert.notEqual(guest.file, target.file);
  assert.throws(() => patchDialogs(guest.source), /真实桌面对话框尺寸映射/);

  const settings = unique(findFrontendModules(dialogEvidence, {
    all: ["settings.appearance.visualStyle", "chatgptAccentPicker.ChatGptAccentPicker.updateError"],
  }), "26.1209 外观模块");
  const settingsPatched = patchSettings(settings.source);
  assert.equal(patchSettings(settingsPatched), settingsPatched);
  const react = {
    Fragment: Symbol("Fragment"),
    useState: initial => [typeof initial === "function" ? initial() : initial, () => {}],
    useEffect: () => {},
  };
  const ui = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
  const args = executeGeneratedSettings(settingsPatched, {
    F: { GC: function NativeRow() {} },
    s: ui,
    x: react,
    y: { A: () => ({ locale: "zh-CN" }) },
  });
  assert.equal(args[0], react);
  assert.equal(args[1], ui);
  assert.equal(typeof args[2], "function");
  assert.equal(args[3].locale, "zh-CN");
  const row = args[2]({ label: "正文宽度", control: 42 });
  assert.equal(row.props.entry.title.localizedText, "正文宽度");
  assert.equal(row.props.anchored, false);

  const entries = findFrontendModules(dialogEvidence, {
    all: ["thread-content-responsive-max-width"],
    any: ["@container/app-shell-main-content", "@max-thread-expanded/app-shell-main-content:"],
  });
  assert.ok(entries.length);
  const outputFiles = [settings.file, ...entries.map(module => module.file), target.file];
  assert.equal(new Set(outputFiles).size, outputFiles.length);

  const dialogsPatched = patchDialogs(target.source);
  assert.equal(patchDialogs(dialogsPatched), dialogsPatched);
  const render = executeDialogSizeRenderer(dialogsPatched);
  for (const name of ["default", "narrow", "feature", "compact", "wide", "xwide", "xxwide"]) {
    assert.equal(render(name), `codex-rebuild-dialog-${name}`);
  }
  assert.equal(render("editor"), "_editor_native_ codex-rebuild-dialog-editor");
  assert.equal(render("unknown"), "codex-rebuild-dialog-default");
  assert.equal(render("wide", "image"), "inset-0 flex h-full w-full flex-col");

  const afterHash = crypto.createHash("sha256")
    .update(fs.readFileSync(target.file)).digest("hex");
  assert.equal(afterHash, fileHash);
});

test("26.1215 真实外观模块接受直接成员语言 Hook 并执行生成设置函数", {
  skip: !process.env.CODEX_REBUILD_1215_READING_EVIDENCE &&
    "未提供 26.1215 完整 assets 目录",
}, () => {
  const evidence = process.env.CODEX_REBUILD_1215_READING_EVIDENCE;
  assert.ok(fs.existsSync(evidence), `完整资源目录不存在：${evidence}`);
  const settings = unique(findFrontendModules(evidence, {
    all: ["settings.appearance.visualStyle", "chatgptAccentPicker.ChatGptAccentPicker.updateError"],
  }), "26.1215 外观模块");
  assert.equal(settings.id, "npdN");
  assert.equal(path.basename(settings.file), "632125.6dec7cd5b4.js");
  assert.ok(settings.source.includes("m.w()"));
  const fileHash = crypto.createHash("sha256").update(fs.readFileSync(settings.file)).digest("hex");
  const patched = patchSettings(settings.source);
  assert.notEqual(patched, settings.source);
  assert.equal(patchSettings(patched), patched);
  assert.match(patched, /__renderCodexReadingWidth\(h,a,__CodexRebuildReadingRow,\(m\.w\)\(\)\)/);

  const react = {
    Fragment: Symbol("Fragment"),
    useState: initial => [typeof initial === "function" ? initial() : initial, () => {}],
    useEffect: () => {},
  };
  const ui = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
  let context;
  const m = { w() { context = this; return { locale: "zh-CN" }; } };
  const NativeRow = function NativeRow() {};
  const args = executeGeneratedSettings(patched, {
    h: react,
    a: ui,
    m,
    E: { G: NativeRow },
  });
  assert.equal(context, m);
  assert.equal(args[0], react);
  assert.equal(args[1], ui);
  assert.equal(typeof args[2], "function");
  assert.equal(args[3].locale, "zh-CN");
  const row = args[2]({ label: "正文宽度", control: 42 });
  assert.equal(row.type, NativeRow);
  assert.equal(row.props.entry.title.localizedText, "正文宽度");
  assert.equal(row.props.anchored, false);
  assert.equal(row.props.control, 42);

  const dialog = findRspackDialogTarget(evidence);
  const dialogsPatched = patchDialogs(dialog.source);
  assert.notEqual(dialogsPatched, dialog.source);
  assert.equal(patchDialogs(dialogsPatched), dialogsPatched);
  assert.match(dialogsPatched, /codex-rebuild-dialog-default/);

  const entries = findFrontendModules(evidence, {
    all: ["thread-content-responsive-max-width"],
    any: ["@container/app-shell-main-content", "@max-thread-expanded/app-shell-main-content:"],
  });
  assert.ok(entries.length);
  assert.equal(new Set([settings.file, dialog.file, ...entries.map(entry => entry.file)]).size,
    2 + new Set(entries.map(entry => entry.file)).size);
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(settings.file)).digest("hex"), fileHash);
});

test("26.1218 真实动态外观行保持渲染契约且单双主题只挂载一次", {
  skip: !process.env.CODEX_REBUILD_1218_READING_EVIDENCE && "未提供 26.1218 webview 资源目录",
}, () => {
  const evidence = process.env.CODEX_REBUILD_1218_READING_EVIDENCE;
  const settings = unique(findFrontendModules(evidence, {
    all: ["settings.appearance.visualStyle", "chatgptAccentPicker.ChatGptAccentPicker.updateError"],
  }), "26.1218 外观模块");
  assert.equal(settings.id, "Ytra");
  assert.equal(path.basename(settings.file), "950469.01942da596.js");
  const hash = () => crypto.createHash("sha256").update(fs.readFileSync(settings.file)).digest("hex");
  assert.equal(hash(), "cc4be64bab2a37e2dfa44b0c7b14b697c4e1d19b9e13c9982c14b8f36b5362c4");
  const patched = patchSettings(settings.source);
  assert.equal(patchSettings(patched), patched);
  const react = {};
  const ui = { jsx: (type, props) => ({ type, props }) };
  const NativeRow = function NativeRow() {};
  let context;
  const m = { w() { context = this; return { locale: "zh-CN" }; } };
  const args = executeGeneratedSettings(patched, { h: react, a: ui, O: { G: NativeRow }, m });
  assert.equal(context, m);
  assert.equal(args[0], react);
  assert.equal(args[1], ui);
  assert.equal(args[3].locale, "zh-CN");
  const row = args[2]({ label: "正文宽度", control: 42 });
  assert.equal(row.type, NativeRow);
  assert.equal(row.props.entry.title.localizedText, "正文宽度");
  assert.equal(row.props.anchored, false);
  assert.equal(row.props.control, 42);

  const ast = parse(patched, { ecmaVersion: "latest", sourceType: "module" });
  const call = unique(nodes(ast, node => node.type === "CallExpression"
    && node.arguments[0]?.name === "__CodexRebuildReadingWidth"), "阅读设置挂载");
  const guard = nodes(ast, node => node.type === "LogicalExpression"
    && node.start <= call.start && node.end >= call.end).sort((left, right) => left.start - right.start)[0];
  const mount = new Function("C", "_", "M", "a", "__CodexRebuildReadingWidth",
    `return ${patched.slice(guard.start, guard.end)}`);
  for (const section of ["visual", "advanced"]) {
    for (const variants of [["light"], ["dark"], ["light", "dark"]]) {
      const mounted = variants.filter(variant => mount(section, variants.length > 1, variant, ui, NativeRow));
      assert.equal(mounted.length, section === "visual" ? 1 : 0);
    }
  }
  const importLine = 'import {renderReadingWidth as __renderCodexReadingWidth} from "./codex-rebuild-reading-width.js";';
  const chunk = replaceFrontendModule(settings, patched.replace(importLine, "/* codex-rebuild-reading-width.js */"),
    [importLine.replace("./codex", "../codex")]);
  parse(chunk, { ecmaVersion: "latest", sourceType: "module" });
  const entries = findFrontendModules(evidence, {
    all: ["thread-content-responsive-max-width"],
    any: ["@container/app-shell-main-content", "@max-thread-expanded/app-shell-main-content:"],
  });
  assert.deepEqual(entries.map(entry => entry.id).sort(), ["lVuL", "nJ1j"]);
  assert.equal(new Set(entries.map(entry => entry.file)).size, 1);
  parse(replaceFrontendModule(entries[0], entries[0].source, ['import "../codex-rebuild-reading-width.js";']),
    { ecmaVersion: "latest", sourceType: "module" });
  assert.equal(hash(), "cc4be64bab2a37e2dfa44b0c7b14b697c4e1d19b9e13c9982c14b8f36b5362c4");
});
