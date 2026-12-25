#!/usr/bin/env node
/** 执行补丁生成的组件和额度渲染链；--asar 可核验真实候选，不启动或修改 GUI。 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const { parse } = require("acorn");
const { key, literal, nodes, unique } = require("./patch-ast-util");
const { MODULE, MARKER, RAIL_MARKER, MENU_MARKER, COMPONENT, ACCOUNT_COMPONENT, RENDER, findSidebarTarget,
  findRspackSidebarTarget, findRspackUsageTarget, rspackUsageContext, usageMenuShape, patchUsageMenuSource,
  isSidebarSignature, patchSource, patchOwlUsage } = require("./patch-sidebar-usage");
const { isRspackFrontend, moduleImports } = require("./rspack-util");
const props = node => Object.fromEntries((node?.properties ?? [])
  .filter(property => property.type === "Property" && !property.computed)
  .map(property => [key(property.key), property.value]));

const fixture = `let usageAtom;
async function fetchUsage(){return http("/wham/usage")}
function initialize(){usageAtom=query(null,()=>{return{queryFn:()=>fetchUsage(),refetchInterval:()=>30000}})}
function Profile(input){
 const {compact,hideUsage}=input,auth=useAuth();
 const {accountId,authMethod,userId}=auth,width=read(widthAtom),intl=useIntl();
 const label=intl.formatMessage({id:"codex.profileFooter.settingsFallback"});
 const loading=intl.formatMessage({id:"codex.profileFooter.loadingProfile"});
 let picture;picture=authMethod==="chatgpt"?(0,ui.jsx)("span",{children:(0,ui.jsx)(Avatar,{colorKey:userId,name:label,size:"sm",src:null,fallback:null,loadingFallback:null})}):null;
 const icon=picture;let slot;slot=measuring?null:icon;
 const button=(0,ui.jsx)(Button,{compact,uniform:compact,iconSize:"lg","aria-label":label,onClick:openMenu,children:[loading,slot,label]});
 const alternate=(0,ui.jsx)(Alternate,{icon});
 const footer=(0,ui.jsx)(Menu,{sidebarFooter:{width:compact?null:width},hideUsage,triggerButton:button});
 let result;return result=(0,ui.jsx)("footer",{children:footer}),result;
}`;

async function verifyOwlUsage(source, rendererUrl) {
  const patched = patchOwlUsage(source);
  assert.equal(patchOwlUsage(patched.source).status, "already-patched");
  const ast = parse(patched.source, { ecmaVersion: "latest", sourceType: "module" });
  const text = node => patched.source.slice(node.start, node.end);
  const component = unique(ast.body.filter(node => node.id?.name === COMPONENT), "OWL 圆环组件");
  const render = unique(nodes(component, node => node.type === "CallExpression" &&
    node.callee.name === RENDER), "圆环渲染调用");
  const { jsx, tooltip } = props(render.arguments[0]);
  const hook = unique(nodes(component, node => node.type === "MemberExpression" &&
    key(node.property) === "useState"), "倒计时状态");
  const now = Date.now(), state = { now: now - 60000 };
  const element = (type, props) => ({ type, props });
  const context = {
    [RENDER]: (await import(rendererUrl)).renderSidebarUsage,
    [jsx.name]: { jsx: element, jsxs: element },
    [tooltip.object.name]: { [tooltip.property.name]: "Tooltip" },
    [hook.object.name]: { useState: () => [state.now, value => { state.now = value; }] },
  };
  const draw = vm.runInNewContext("(" + text(component) + ")", context);
  const usage = { account_id: "a", user_id: "u", rate_limit: {
    primary_window: { used_percent: 27, limit_window_seconds: 604800, reset_at: now / 1000 + 120 },
    secondary_window: { used_percent: 5, limit_window_seconds: 18000 },
  } };
  const profile = { authMethod: "chatgpt", auth: { accountId: "a", userId: "u" }, ambient: { usage } };
  const env = { profile, intl: { locale: "en-US", formatNumber: String,
    formatMessage: ({ defaultMessage }, values) => defaultMessage.replace(/\{(\w+)\}/g, (_, name) => values[name]) } };
  const tip = draw({ env });
  assert.equal(tip.type, "Tooltip");
  assert.equal(tip.props.openDelay, 100);
  assert.equal(tip.props.children.type, "span");
  const ring = () => draw({ env }).props.children.props.children.props;
  assert.equal(ring()["aria-label"], "Usage remaining: 73%");
  assert.match(tip.props.content.props.children, /Weekly: 73%.*3m/);
  tip.props.onOpenChange(true);
  assert.match(draw({ env }).props.content.props.children, /Weekly: 73%.*2m/);
  usage.rate_limit.secondary_window.used_percent = 90;
  assert.equal(ring()["aria-label"], "Usage remaining: 10%");
  profile.auth.userId = "other";
  assert.equal(ring()["aria-label"], "Usage remaining: —");
  profile.authMethod = "apikey";
  assert.equal(draw({ env }), null);
}

async function main() {
  const args = process.argv.slice(2);
  let source = fixture, relatedSources = [], rendererPath = path.join(__dirname, "runtime/sidebar-usage.mjs"), origin = "内置功能样本";
  let rendererUrl = pathToFileURL(rendererPath).href;
  let rspack;
  if (args[0] === "--assets" && args.length === 2) {
    const assets = path.resolve(args[1]);
    const sidebar = isRspackFrontend(assets) ? findRspackSidebarTarget(assets) : findSidebarTarget(assets);
    const target = sidebar.usageAtomExpression ? findRspackUsageTarget(assets) : sidebar;
    if (sidebar.owl) rspack = sidebar;
    else if (sidebar.usageAtomExpression) rspack = { ...target, usageContext: rspackUsageContext(sidebar, target), sidebar };
    source = target.source;
    if (!rspack && !source.includes("/wham/usage")) {
      const initial = unique(fs.readdirSync(assets).filter(name => /^app-initial-[^/\\]+\.js$/.test(name)), "共享账户额度 Bundle");
      relatedSources = [{ name: initial, source: fs.readFileSync(path.join(assets, initial), "utf8") }];
    }
    origin = `${assets}:${target.name ?? path.relative(assets, target.file)}${rspack ? `#${target.id}` : ""}`;
    if (rspack && source.includes(MARKER)) {
      const embedded = fs.readFileSync(path.join(assets, MODULE), "utf8");
      assert.equal(embedded.replace(/\r\n/g, "\n"), fs.readFileSync(rendererPath, "utf8").replace(/\r\n/g, "\n"));
      rendererUrl = `data:text/javascript;base64,${Buffer.from(embedded).toString("base64")}`;
    }
  } else if (["--asar", "--source-asar"].includes(args[0]) && args.length === 2) {
    const asar = await import("@electron/asar");
    const splitWebview = path.join(path.dirname(args[1]), "webview.asar");
    const archive = path.basename(args[1]) === "app.asar" && fs.existsSync(splitWebview)
      ? splitWebview : args[1];
    const readEntry = file => asar.extractFile(archive, file.replace(/^[/\\]/, "")).toString("utf8");
    const files = asar.listPackage(archive);
    const virtual = { files: files.map(file => file.replace(/^[/\\]/, ""))
      .filter(file => /^webview[/\\]assets[/\\].*\.js$/.test(file)),
      readFile: readEntry };
    if (isRspackFrontend(virtual)) {
      const sidebar = findRspackSidebarTarget(virtual);
      if (sidebar.owl) rspack = sidebar;
      else {
        const target = findRspackUsageTarget(virtual);
        rspack = { ...target, usageContext: rspackUsageContext(sidebar, target), sidebar };
      }
      source = rspack.source;
      origin = `${archive}:${rspack.file}#${rspack.id}`;
      if (args[0] === "--asar") {
        assert.ok(source.includes(MENU_MARKER), "成品 ASAR 必须已包含独立额度菜单补丁");
        assert.ok(rspack.chunkSource.includes(`from "../${MODULE}"`), "真实分块必须导入根目录渲染模块");
        const embedded = readEntry(path.join("webview", "assets", MODULE));
        assert.equal(embedded.replace(/\r\n/g, "\n"), fs.readFileSync(rendererPath, "utf8").replace(/\r\n/g, "\n"));
        rendererUrl = `data:text/javascript;base64,${Buffer.from(embedded).toString("base64")}`;
      }
    } else {
    const candidates = files.filter(name => /app-(?:primary|initial)-[^/\\]+\.js$/.test(name));
    const matches = candidates.map(name => ({ name, source: readEntry(name) }))
      .filter(file => isSidebarSignature(file.source));
    const entry = unique(matches, "真实侧栏 Bundle");
    source = entry.source;
    if (!source.includes("/wham/usage")) {
      const initial = unique(files.filter(name => /app-initial-[^/\\]+\.js$/.test(name)), "共享账户额度 Bundle");
      relatedSources = [{ name: path.basename(initial), source: readEntry(initial) }];
    }
    origin = `${archive}:${entry.name}`;
    if (args[0] === "--asar" && source.includes(MARKER)) {
      const embedded = readEntry(path.join(path.dirname(entry.name), MODULE));
      // Git 在 Windows 构建机可能检出 CRLF；校验源码内容后直接执行成品模块。
      assert.equal(embedded.replace(/\r\n/g, "\n"), fs.readFileSync(rendererPath, "utf8").replace(/\r\n/g, "\n"), "候选渲染模块与当前源码不一致");
      rendererUrl = `data:text/javascript;base64,${Buffer.from(embedded).toString("base64")}`;
    }
    }
  } else assert.equal(args.length, 0, "用法：node scripts/sidebar-usage-smoke.js [--assets PATH | --asar PATH | --source-asar PATH]");
  if (rspack?.owl) {
    if (source.includes(MARKER)) assert.ok(rspack.chunkSource.includes(`from "../${MODULE}"`));
    await verifyOwlUsage(source, rendererUrl);
    console.log(`[ok] ${origin} OWL 原生额度按钮、账户隔离与悬停倒计时`);
    return;
  }
  if (relatedSources.length && !source.includes(MARKER)) {
    const sourceAst = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    const linkedImport = unique(sourceAst.body.filter(node => node.type === "ImportDeclaration" &&
      path.basename(node.source.value) === path.basename(relatedSources[0].name)), "测试账户额度导入链");
    const broken = source.slice(0, linkedImport.source.start) + JSON.stringify("./missing-account-usage.js") + source.slice(linkedImport.source.end);
    const rejected = patchSource(broken, { relatedSources });
    assert.equal(rejected.status, "unexpected-shape");
    assert.match(rejected.reason, /账户额度导入链/);
  }
  const result = rspack ? patchUsageMenuSource(source, rspack.usageContext) : patchSource(source, { relatedSources });
  assert.ok(["patched", "already-patched"].includes(result.status), result.reason);
  assert.equal((rspack ? patchUsageMenuSource(result.source) : patchSource(result.source)).source, result.source, "重复应用必须幂等");
  const ast = parse(result.source, { ecmaVersion: "latest", sourceType: "module" });
  if (result.source.includes(RAIL_MARKER)) {
    const footer = unique(ast.body.filter(node => node.type === "FunctionDeclaration" &&
      result.source.slice(node.start, node.end).includes("codex.profileFooter.settingsFallback")), "真实头像组件");
    const call = unique(nodes(ast, node => node.type === "CallExpression" && node.arguments[0]?.name === footer.id.name &&
      props(node.arguments[1]).compact && props(node.arguments[1]).hideUsage), "真实导航栏头像调用");
    assert.equal(literal(props(call.arguments[1]).hideUsage), false, "官方独立额度启用后也不能隐藏头像数字");
    const host = unique(ast.body.filter(node => node.type === "FunctionDeclaration" &&
      node.start < call.start && node.end > call.end), "真实导航栏宿主");
    assert.equal(nodes(host, node => node.type === "CallExpression" &&
      ["currentAccount", "usage", "fallback", "children"].every(name => props(node.arguments?.[1])[name])).length,
    0, "旧版官方独立额度入口必须移除");
    const modern = nodes(host, node => node.type === "CallExpression" &&
      ["hideUpdate", "usage"].every(name => props(node.arguments?.[1])[name]));
    assert.ok(modern.length <= 1);
    if (modern.length) assert.equal(literal(props(modern[0].arguments[1]).usage), null,
      "新版官方独立额度渲染内容必须移除");
  }
  const outer = unique(ast.body.filter(node => node.id?.name === COMPONENT), "账号门槛组件");
  const account = unique(ast.body.filter(node => node.id?.name === ACCOUNT_COMPONENT), "额度组件");
  const declarations = nodes(account, node => node.type === "VariableDeclarator");
  const binding = name => unique(declarations.filter(node => node.id.name === name), name).init;
  const jsxCall = unique(nodes(outer, node => node.type === "CallExpression" && node.callee.type === "SequenceExpression"
    && node.callee.expressions.at(-1)?.property?.name === "jsx" &&
    node.arguments[0]?.name === ACCOUNT_COMPONENT), "组件 JSX");
  const jsxName = jsxCall.callee.expressions.at(-1).object.name;
  const atom = {}, fallback = { type: "native-avatar", props: {} }, state = {};
  const jsx = { jsx: (type, props) => typeof type === "function" &&
    !(state.deferUsageTrigger && type.name === COMPONENT) ? type(props) : { type, props } };
  jsx.jsxs = jsx.jsx;
  const { renderSidebarUsage } = await import(rendererUrl);
  const context = { [jsxName]: jsx, [RENDER]: renderSidebarUsage };
  const modules = new Map();
  const moduleOf = id => {
    if (!modules.has(id)) modules.set(id, {});
    return modules.get(id);
  };
  const bind = (expression, implementation) => {
    const node = expression.type === "SequenceExpression" ? expression.expressions.at(-1) : expression;
    if (node.type === "Identifier") context[node.name] = implementation;
    else {
      assert.equal(node.type, "MemberExpression");
      let target;
      if (node.object.type === "CallExpression") {
        assert.equal(node.object.callee.type, "Identifier");
        const id = literal(node.object.arguments[0]);
        assert.equal(typeof id, "string");
        context[node.object.callee.name] = moduleOf;
        target = moduleOf(id);
      } else {
        assert.equal(node.object.type, "Identifier");
        target = context[node.object.name] ??= {};
      }
      target[node.computed ? node.property.value : node.property.name] = implementation;
    }
  };
  bind(binding("auth").callee, () => state.auth);
  bind(binding("usage").callee, value => { assert.equal(value, atom); state.reads++; return { data: state.usage }; });
  const resetMessages = Object.fromEntries(Object.entries({
    resetsInDuration: "{duration} 后重置",
    resetsInDaysHours: "{days} 天 {hours} 小时后重置",
    resetsInHoursMinutes: "{hours} 小时 {minutes} 分钟后重置",
    resetsInMinutes: "{minutes} 分钟后重置",
    resetsNow: "立即重置",
  }).map(([key, message]) => [`settings.usage.personalLimits.${key}`, message]));
  bind(binding("intl").callee, () => ({
    locale: state.locale, defaultLocale: "en-US", messages: state.locale === "zh-CN" ? resetMessages : {},
    formatNumber: (number, options) => new Intl.NumberFormat(state.locale, options).format(number),
    formatMessage: ({ id, defaultMessage }, values = {}) =>
      ((state.locale === "zh-CN" ? resetMessages[id] : null) ?? defaultMessage)
        .replace(/\{(\w+)\}/g, (_, key) => values[key]),
  }));
  const tooltipState = declarations.find(node => node.id.type === "ArrayPattern" &&
    node.id.elements[0]?.name === "tooltipNow");
  if (tooltipState) bind(tooltipState.init.callee, initial => typeof initial === "function"
    ? [state.tooltipNow ?? initial(), value => { state.tooltipNow = value; }]
    : [state.usageMenuOpen ?? initial, value => { state.usageMenuOpen = value; }]);
  const usageReference = binding("usage").arguments[0];
  bind(usageReference, atom);
  const initialize = account.body.body[0];
  if (initialize.type === "ExpressionStatement") bind(initialize.expression.callee, () => {});
  const bridgeSource = [outer, account].map(node => result.source.slice(node.start, node.end)).join("\n");
  vm.createContext(context);
  vm.runInContext(bridgeSource, context, { timeout: 2000 });
  const mount = unique(nodes(ast, node => node.type === "CallExpression" &&
    node.arguments[0]?.name === COMPONENT), "真实额度展示挂载");
  let nativeButton, buttonProps, iconAlias, render;
  if (!rspack) {
    const host = unique(ast.body.filter(node => node.type === "FunctionDeclaration" &&
      node.start < mount.start && node.end > mount.end), "侧栏组件宿主");
    const avatarSlot = unique(nodes(host, node => node.type === "VariableDeclarator" && node.init === mount), "头像插槽初始化");
    nativeButton = unique(nodes(host, node => node.type === "CallExpression" &&
      node.arguments[1]?.type === "ObjectExpression" && ["compact", "uniform", "children"].every(name =>
        node.arguments[1].properties.some(property => property.key?.name === name))), "原生账户菜单按钮");
    buttonProps = Object.fromEntries(nativeButton.arguments[1].properties
      .filter(property => property.type === "Property")
      .map(property => [property.key.name ?? property.key.value, property.value]));
    iconAlias = buttonProps.children.elements[1].name;
    const iconForward = unique(nodes(host, node => node.type === "AssignmentExpression" &&
      node.left?.name === iconAlias && node.right.type === "ConditionalExpression" &&
      node.right.alternate?.name === avatarSlot.id.name), "原生按钮继续使用头像插槽");
    assert.ok(iconForward);
    const mountProps = Object.fromEntries(mount.arguments[1].properties.map(property => [property.key.name, property.value.name]));
    const mountSource = result.source.slice(mount.start, mount.end);
    render = (compact = true, hidden = false) => {
      state.reads = 0;
      context[mountProps.fallback] = fallback;
      context[mountProps.compact] = compact;
      context[mountProps.hidden] = hidden;
      return vm.runInContext(mountSource, context, { timeout: 2000 });
    };
  } else {
    assert.ok(!rspack.sidebar.source.includes(MARKER), "新版应保留原头像和两种侧栏入口，不能继续替换头像");
    render = (compact = true, hidden = false) => {
      state.reads = 0;
      return context[COMPONENT]({ fallback, compact, hidden });
    };
  }
  const all = tree => !tree || typeof tree !== "object" ? [] : [tree, ...[tree.props?.children].flat(Infinity).flatMap(all)];
  const value = tree => all(tree).find(node => node.props?.["data-codex-sidebar-usage-value"])?.props.children;
  const baseAuth = { authMethod: "chatgpt", accountId: "account", userId: "user" };
  const usage = used => ({ account_id: "account", user_id: "user", rate_limit: {
    primary_window: { used_percent: used, limit_window_seconds: 604800, reset_at: 1793000000 },
  } });
  state.auth = baseAuth; state.usage = usage(19); state.locale = "zh-CN";
  let tree = render();
  assert.equal(value(tree), "81"); assert.equal(state.reads, 1);
  assert.equal(tree.props["aria-label"], "剩余额度: 81%");
  assert.equal(tree.type, "span"); assert.equal(tree.props.style.width, 32);
  assert.equal(all(tree).filter(node => node.type === "button").length, 0, "不能在原按钮里嵌套新按钮");
  const ring = all(tree).find(node => node.type === "circle" && node.props.pathLength === 100);
  assert.equal(ring.props.strokeDasharray, "81 100");
  assert.equal(ring.props.strokeWidth, 2);
  assert.match(ring.props.stroke, /--color-usage-meter-fill/);
  const track = all(tree).find(node => node.type === "circle" && node.props.pathLength == null);
  assert.equal(track.props.strokeWidth, 2);
  assert.match(track.props.stroke, /--color-usage-meter-track/);
  const svg = all(tree).find(node => node.type === "svg");
  assert.equal(svg.props["data-no-autosize"], true, "必须避开官方按钮 SVG 自动缩放");
  assert.equal(svg.props.style.width, tree.props.style.width);
  assert.equal(svg.props.style.height, tree.props.style.height);
  const percentage = all(svg).find(node => node.props?.["data-codex-sidebar-usage-value"]);
  assert.equal(percentage.type, "text", "数字和圆环必须共用 SVG 坐标系");
  assert.equal(percentage.props.x, ring.props.cx);
  assert.equal(percentage.props.y, ring.props.cy);
  assert.equal(percentage.props.textAnchor, "middle");
  assert.equal(percentage.props.dominantBaseline, "central");
  assert.equal(percentage.props.style.fill, "var(--color-text)");
  assert.equal(percentage.props.style.fontWeight, 500);
  assert.ok(percentage.props.style.fontSize >= 13);
  assert.match(tree.props.title, /每周: 81%/);
  // 直接执行生成的悬停回调，同一份额度数据也应按当前时刻重新计算。
  const resetAt = state.usage.rate_limit.primary_window.reset_at;
  const originalNow = Date.now;
  const hover = tree.props.onMouseEnter;
  try {
    const target = { title: tree.props.title };
    for (const [secondsLeft, expected] of [
      [122_400, "1天10小时后重置"], [5_700, "1小时35分钟后重置"],
      [3_600, "1小时0分钟后重置"], [121, "3分钟后重置"],
      [1, "1分钟后重置"], [0, "立即重置"], [-60, "立即重置"],
    ]) {
      Date.now = () => (resetAt - secondsLeft) * 1000;
      hover({ currentTarget: target });
      assert.equal(target.title.replace(/\s/g, ""), `每周:81%，${expected}`);
    }
    assert.equal(state.reads, 1, "悬停刷新倒计时无需重新查询额度");
    state.usage.rate_limit.secondary_window = { used_percent: 80, limit_window_seconds: 18000 };
    assert.equal(render().props.title, "每周: 81%，立即重置\n5 小时: 20%");
  } finally {
    Date.now = originalNow;
    delete state.usage.rate_limit.secondary_window;
  }
  if (rspack) {
    // 执行真实原生菜单函数，验证展开和紧凑模式都在原按钮内显示数字，并保留菜单触发。
    const shape = usageMenuShape(result.source);
    const nativeShape = usageMenuShape(source);
    for (const item of moduleImports(rspack)) {
      const exports = moduleOf(item.id);
      context[item.local] = exports;
      if (item.local === jsxName) Object.assign(exports, jsx);
      for (const node of nodes(shape.menu, node => node.type === "MemberExpression" &&
        node.object.name === item.local)) {
        const name = key(node.property);
        if (name in exports) continue;
        exports[name] = ["c", "useState", "gh", "Zp", "g", "rU"].includes(name) ? ({
          c: size => Array(size).fill(Symbol.for("react.memo_cache_sentinel")),
          useState: initial => [initial, value => { state.usageMenuOpen = value; }],
          gh: () => ({ get: () => null }), Zp: () => () => {}, g: () => null,
          rU: used => Math.max(0, Math.min(100, 100 - used)),
        })[name] : props => ({ type: `native:${item.id}:${name}`, props });
      }
    }
    for (const fn of ast.body.filter(node => node.type === "FunctionDeclaration" &&
      ![shape.menu.id.name, COMPONENT, ACCOUNT_COMPONENT].includes(node.id.name))) {
      context[fn.id.name] = props => ({ type: `native:${fn.id.name}`, props });
    }
    vm.runInContext(result.source.slice(shape.menu.start, shape.menu.end), context);
    assert.equal(result.source.slice(shape.button.start, shape.button.end),
      source.slice(nativeShape.button.start, nativeShape.button.end), "必须原样保留原生额度按钮");
    assert.equal(result.source.slice(shape.dropdown.start, shape.dropdown.end),
      source.slice(nativeShape.dropdown.start, nativeShape.dropdown.end), "必须原样保留原生下拉菜单");
    for (const footer of [true, false]) {
      state.deferUsageTrigger = true;
      const menu = context[shape.menu.id.name]({ footer, menu: { actions: [], rows: [] },
        source: { kind: "included", heading: "Usage" }, usage: state.usage });
      state.deferUsageTrigger = false;
      const trigger = menu.props.triggerButton;
      const slotProps = { ref: { current: null }, "aria-expanded": false, "data-state": "closed", disabled: false,
        ...Object.fromEntries(["onClick", "onKeyDown", "onPointerDown", "onPointerEnter", "onPointerLeave"]
          .map(name => [name, () => { state[name] = true; }])) };
      const tooltip = jsx.jsx(trigger.type, { ...trigger.props, ...slotProps });
      for (const [name, value] of Object.entries(slotProps).filter(([name]) => name !== "disabled")) assert.equal(tooltip.props[name], value,
        `真实菜单的 Slot ${name} 不能被自定义组件丢弃`);
      assert.equal(tooltip.props.disabled, menu.props.open, "菜单打开时仍禁用外层 Tooltip");
      for (const name of ["onClick", "onKeyDown", "onPointerDown", "onPointerEnter", "onPointerLeave"]) {
        tooltip.props[name]();
        assert.equal(state[name], true);
      }
      assert.equal(tooltip.props.fallback, undefined);
      assert.equal(tooltip.props.hidden, undefined);
      assert.equal(tooltip.props.compact, undefined);
      assert.equal(tooltip.props.openDelay, 100);
      assert.equal(tooltip.props.requiresFocus, false);
      assert.equal(tooltip.props.side, footer ? "top" : "right");
      const button = tooltip.props.children;
      if (props(shape.button.arguments[1]).pill) assert.equal(button.props.pill, footer);
      assert.equal(value(button.props.children), "81", "真实原生触发按钮内必须显示百分比");
      assert.equal(all(button.props.children).filter(node => node.type === "svg").length, 1, "只保留我们的圆环图形");
      assert.equal(all(button).some(node => node.props?.title), false, "原生 Tooltip 下不能再有 HTML title");
      assert.match(tooltip.props.content.props.children, /每周: 81%/);
      assert.equal(typeof menu.props.onOpenChange, "function");
      menu.props.onOpenChange(true);
      assert.equal(state.usageMenuOpen, true, "原生菜单开关应继续生效");
    }
  } else {
    for (const node of nodes(nativeButton.arguments[1], node => node.type === "Identifier")) {
      if (!(node.name in context)) context[node.name] = null;
    }
    context[iconAlias] = tree;
    bind(nativeButton.arguments[0], props => jsx.jsx("button", props));
    context[buttonProps.onClick.name] = () => { state.menuOpened = true; };
    const button = vm.runInContext(result.source.slice(nativeButton.start, nativeButton.end), context, { timeout: 2000 });
    assert.equal(button.props.children[1], tree);
    button.props.onClick(); assert.equal(state.menuOpened, true, "点击仍走原生账户菜单事件");
  }
  state.usage = usage(28); assert.equal(value(render()), "72", "不打开菜单也应读取最新共享状态");
  tree = render(false); assert.equal(value(tree), "72");
  assert.equal(tree.props.style.width, 24);
  state.usage.rate_limit.secondary_window = { used_percent: 80, limit_window_seconds: 18000 };
  tree = render(); assert.equal(value(tree), "20", "多窗口取最紧张的额度");
  assert.match(all(tree).find(node => node.type === "circle" && node.props.pathLength === 100).props.stroke, /--color-usage-meter-fill/);
  state.usage = usage(90);
  assert.match(all(render()).find(node => node.type === "circle" && node.props.pathLength === 100).props.stroke, /--color-usage-meter-warning/);
  for (const [used, expected] of [[0, "100"], [100, "0"], [150, "0"], [-1, "100"], [null, "—"]]) {
    state.usage = usage(used); assert.equal(value(render()), expected);
  }
  state.usage = usage(19); state.auth = { ...baseAuth, accountId: "other" };
  assert.equal(value(render()), "—", "切换账号时不能显示旧账号额度");
  state.usage.account_id = "other"; state.usage.rate_limit.primary_window.used_percent = 46;
  assert.equal(value(render()), "54");
  state.auth = { ...baseAuth, isLoading: true }; assert.equal(value(render()), "—");
  state.auth = baseAuth; state.usage = null; assert.equal(value(render()), "—");
  state.usage = usage(19); state.locale = "en-US";
  assert.match(render().props.title, /Weekly: 81%/);
  state.auth = { ...baseAuth, authMethod: "apikey" };
  assert.equal(render(), fallback); assert.equal(state.reads, 0, "API 模式不挂载官方额度订阅");
  state.auth = baseAuth; assert.equal(render(true, true), fallback); assert.equal(state.reads, 0);
  if (source === fixture) {
    const factory = fixture.replace(
      'function initialize(){usageAtom=query(null,()=>{return{queryFn:()=>fetchUsage(),refetchInterval:()=>30000}})}',
      'function options(mode){return()=>({queryFn:()=>fetchUsage(),refetchInterval:()=>30000})}function initialize(){usageAtom=query(null,options("automatic"),pushSubscription);settingsAtom=query(null,options("usage-settings"))}');
    const factoryResult = patchSource(factory);
    assert.equal(factoryResult.status, "patched", factoryResult.reason);
    assert.equal(patchSource(factoryResult.source).status, "already-patched");
    assert.match(factoryResult.source, /usage=read\(usageAtom\)/);
    assert.equal(patchSource(factory.replace('options("automatic")', 'options("usage-settings")')).status, "unexpected-shape",
      "不能把设置页查询当成常驻共享查询");
    const rail = `function Rail(){const profile=jsx(Profile,{compact:true,hideUsage:enabled});const entry=enabled&&jsx(UsageMenu,{currentAccount:account,usage:usage,fallback:null,children:(data,actions)=>jsx(LazyUsage,{menu:data.menu,source:data.source,usage:usage,actions:actions})});return jsx(Layout,{leading:profile,trailing:entry})}`;
    const patched = patchSource(fixture + rail);
    assert.equal(patched.status, "patched", patched.reason);
    assert.equal(patchSource(patched.source).source, patched.source);
    const railAst = parse(patched.source, { ecmaVersion: "latest", sourceType: "module" });
    const railFunction = railAst.body.find(node => node.id?.name === "Rail");
    const railContext = vm.createContext({ enabled: true, account: {}, usage: {},
      Profile: input => render(input.compact, input.hideUsage), Layout: input => input,
      UsageMenu: () => { throw new Error("独立额度入口不应挂载"); },
      jsx: (component, input) => component(input) });
    vm.runInContext(patched.source.slice(railFunction.start, railFunction.end), railContext);
    assert.equal(value(railContext.Rail().leading), "81");
    assert.equal(railContext.Rail().trailing, null);
    railContext.enabled = false;
    assert.equal(value(railContext.Rail().leading), "81");
    const drift = patchSource(fixture + rail.replace("currentAccount:account,", ""));
    assert.equal(drift.status, "unexpected-shape");
    const modernRail = `function ModernRail(){const profile=jsx(Profile,{compact:true,hideUsage:visible||null!=entry});const update=jsx(Update,{hideUpdate:false});const usage=entry;return jsx(Layout,{leading:profile,trailing:jsx(UsageSurface,{hideUpdate:false,usage:usage,variant:"rail"})})}`;
    const modernPatched = patchSource(fixture + modernRail);
    assert.equal(modernPatched.status, "patched", modernPatched.reason);
    assert.equal(patchSource(modernPatched.source).source, modernPatched.source);
    const modernAst = parse(modernPatched.source, { ecmaVersion: "latest", sourceType: "module" });
    const modernFunction = modernAst.body.find(node => node.id?.name === "ModernRail");
    const modernContext = vm.createContext({
      visible: true, entry: {},
      Profile: input => render(input.compact, input.hideUsage),
      Layout: input => input, Update: input => input, UsageSurface: input => input,
      jsx: (component, input) => component(input),
    });
    vm.runInContext(modernPatched.source.slice(modernFunction.start, modernFunction.end), modernContext);
    const modernLayout = modernContext.ModernRail();
    assert.equal(value(modernLayout.leading), "81");
    assert.equal(modernLayout.trailing.usage, null, "新版独立额度渲染内容不能挂载");
    assert.equal(modernLayout.trailing.hideUpdate, false, "新版更新状态必须保留");
    assert.equal(modernLayout.trailing.variant, "rail", "新版额外 props 必须保留");
    const modernDrift = patchSource(fixture + modernRail.replaceAll("hideUpdate:false", "hidden:false"));
    assert.equal(modernDrift.status, "unexpected-shape");
    assert.equal(modernDrift.source, fixture + modernRail.replaceAll("hideUpdate:false", "hidden:false"));
    const invalid = fixture.replace('"/wham/usage"', '"/changed/usage"');
    assert.equal(patchSource(invalid).status, "unexpected-shape");
    assert.equal(patchSource(invalid).source, invalid);
  }
  console.log(`侧栏额度功能验证通过：${origin}；${rspack ? "原头像保留、展开及紧凑菜单按钮内显示圆环" : "头像插槽替换"}、原生菜单点击、常驻更新、未知/边界、双窗口、身份切换。未启动或修改 GUI。`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
