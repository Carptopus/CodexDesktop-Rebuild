#!/usr/bin/env node
/** 复用官方额度查询，在侧栏展示剩余额度圆环。 */
const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("acorn");
const { applyEdits, key, literal, nodes, unique } = require("./patch-ast-util");
const { SRC_DIR, relPath } = require("./patch-util");
const { isRspackFrontend, findFrontendModules, replaceFrontendModule, moduleImports,
  frontendFiles, rspackModules, moduleExports } = require("./rspack-util");
const MODULE = "codex-rebuild-sidebar-usage.js";
const MARKER = "/* CodexRebuildSidebarUsage */";
const RAIL_MARKER = "/* CodexRebuildSidebarUsageRail */";
const MENU_MARKER = "/* CodexRebuildSidebarUsageMenu */";
const COMPONENT = "__CodexSidebarUsage";
const ACCOUNT_COMPONENT = "__CodexAccountSidebarUsage";
const RENDER = "__codexRenderSidebarUsage";
const contains = (source, node, value) => source.slice(node.start, node.end).includes(value);
const props = node => Object.fromEntries((node?.properties ?? [])
  .filter(property => property.type === "Property" && !property.computed)
  .map(property => [key(property.key), property.value]));

function isSidebarSignature(source) {
  const markers = ["codex.profileFooter.settingsFallback", "codex.profileFooter.loadingProfile", "sidebarFooter", "hideUsage"];
  if (!markers.every(marker => source.includes(marker))) return false;
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  return ast.body.some(node => node.type === "FunctionDeclaration" && markers.every(marker =>
    source.slice(node.start, node.end).includes(marker)));
}

function findSidebarTarget(directory) {
  const candidates = fs.readdirSync(directory).filter(name => name.endsWith(".js"))
    .map(name => ({ name, path: path.join(directory, name), source: fs.readFileSync(path.join(directory, name), "utf8") }))
    .filter(file => isSidebarSignature(file.source));
  return unique(candidates, "原生头像侧栏资源");
}

function findRspackModuleCopies(directory, id) {
  const result = [];
  for (const file of frontendFiles(directory)) {
    const chunkSource = typeof directory === "object"
      ? directory.readFile(file) : fs.readFileSync(file, "utf8");
    // 26.1120 使用 `id:(function...)`，共享查找器的 `id(` 预筛选无法命中。
    if (!chunkSource.includes(`${id}:`) && !chunkSource.includes(`${JSON.stringify(id)}:`)) continue;
    for (const module of rspackModules(chunkSource)) {
      if (module.id === id) result.push({ ...module, file, chunkSource });
    }
  }
  if (!result.length) throw new Error(`Rspack 依赖模块缺失：${id}`);
  return result;
}

function findRspackSidebarTarget(directory) {
  const target = unique(findFrontendModules(directory, {
    all: ["codex.profileFooter.settingsFallback", "hideUsage"],
    test: source => isSidebarSignature(source) ||
      ["profile_subtext", "sidebarWidth:", "ambientSubtext:", "profileIdentity:"].every(key => source.includes(key)),
  }), "头像侧栏模块");
  const ast = parse(target.source, { ecmaVersion: "latest" });
  // 26.1218 将账户数据移入独立 Hook。React 菜单与 OWL 壳层同时存在，运行时才选择。
  const split = !isSidebarSignature(target.source);
  const footer = split ? ast : unique(ast.body.filter(node => node.type === "FunctionDeclaration" &&
    contains(target.source, node, "codex.profileFooter.settingsFallback")), "头像函数");
  const subscription = unique(nodes(footer, node => node.type === "CallExpression" &&
    node.arguments.length === 2 && node.arguments[0]?.type === "ConditionalExpression" &&
    literal(node.arguments[0].consequent) === null && node.arguments[0].alternate.type === "MemberExpression" &&
    node.arguments[1]?.type === "Identifier"), "头像原生额度订阅");
  const nativeReference = subscription.arguments[0].alternate;
  const nativeImport = unique(moduleImports(target).filter(item => item.local === nativeReference.object.name), "原生额度依赖");
  const native = unique(findRspackModuleCopies(directory, nativeImport.id), "原生额度派生模块");
  const nativeExport = unique(moduleExports(native).filter(item => item.exported === key(nativeReference.property)), "原生额度导出");
  const nativeAst = parse(native.source, { ecmaVersion: "latest" });
  const derived = unique(nativeAst.body.flatMap(node => node.type === "VariableDeclaration" ? node.declarations : [])
    .filter(node => node.id.name === nativeExport.value), "原生额度派生 Atom");
  if (!contains(native.source, derived, "ambient_usage") || !contains(native.source, derived, "authMethod")) {
    throw new Error("原生额度身份过滤与展示数据结构未知");
  }
  const imports = moduleImports(native);
  const queryRead = unique(nodes(derived, node => node.type === "VariableDeclarator" && node.id.type === "ObjectPattern" &&
    props(node.id).data && node.init?.type === "CallExpression" && node.init.callee.type === "Identifier" &&
    node.init.arguments.length === 1 && node.init.arguments[0]?.type === "MemberExpression" &&
    imports.some(item => item.local === node.init.arguments[0].object.name)), "原生额度共享查询读取");
  const queryReference = queryRead.init.arguments[0];
  const queryImport = unique(imports.filter(item => item.local === queryReference.object.name), "共享额度查询依赖");
  const queryModule = unique(findRspackModuleCopies(directory, queryImport.id), "共享额度查询模块");
  const queryExport = unique(moduleExports(queryModule).filter(item => item.exported === key(queryReference.property)), "共享额度查询导出");
  const queryAst = parse(queryModule.source, { ecmaVersion: "latest" });
  const query = unique(queryAst.body.flatMap(node => node.type === "VariableDeclaration" ? node.declarations : [])
    .filter(node => node.id.name === queryExport.value), "共享额度查询 Atom");
  const options = unique(nodes(query.init, node => node.type === "CallExpression" && node.callee.type === "Identifier" &&
    node.arguments.length === 1 && literal(node.arguments[0]) === "automatic"), "自动额度查询选项");
  const factory = unique(queryAst.body.filter(node => node.type === "FunctionDeclaration" && node.id.name === options.callee.name), "自动额度选项工厂");
  const fetch = unique(queryAst.body.filter(node => node.type === "FunctionDeclaration" &&
    nodes(node, child => literal(child) === "/wham/usage").length), "官方额度请求");
  if (!contains(queryModule.source, factory, "queryFn") || !contains(queryModule.source, factory, "refetchInterval") ||
      !nodes(factory, node => node.type === "CallExpression" && node.callee.name === fetch.id.name).length) {
    throw new Error("原生自动查询与官方额度请求关系未知");
  }
  return { ...target, split, usageAtomModule: queryImport.id, usageAtomExport: queryExport.exported,
    usageAtomExpression: `${target.requireName}(${JSON.stringify(queryImport.id)})[${JSON.stringify(queryExport.exported)}]` };
}

// OWL 持有按钮和菜单。React 只通过同一侧栏的 portal 提供按钮内容，不另建查询。
function patchOwlUsage(source) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const text = node => source.slice(node.start, node.end);
  const functions = ast.body.filter(node => node.type === "FunctionDeclaration");
  const find = (label, ...anchors) => unique(functions.filter(fn =>
    anchors.every(anchor => contains(source, fn, anchor))), label);
  const host = find("侧栏宿主", "sidebarInvite:", "profile_menu", "getInput:", "collapsed:", ".auth.userId",
    "account_id:", "user_id:", "isCurrent:", "ambient:", "environment:", "profile:", "intl:");
  const portal = find("侧栏 React portal", ".createPortal)", ".useState)", "attach:", "content:");
  const trigger = find("OWL 额度按钮", "reserveRemaining:", '"$oclick"', '"aria-expanded"', '"aria-describedby"');
  const menu = find("OWL 额度菜单", "codex.ambientUsage.usageMenu.manageUsage", ".cleanups", "/settings/usage");
  const match = (value, regex, label) => unique([...value.matchAll(regex)], label);
  const [, state] = match(text(portal), /\(0,([\w$]+\.useState)\)\(null\)/g, "portal 状态");
  const [, jsx, tooltip] = match(source,
    /\(0,([\w$]+)\.jsx\)\(([\w$]+\.[\w$]+),\{content:[\w$]+\.tooltip,disabled:[\w$]+,openDelay:250,side:"bottom",maxWidth:512/g,
    "侧栏原生悬停提示");
  const [, attach, detach] = match(text(menu),
    /([\w$]+\.[\w$]+)\([\w$]+,[\w$]+,[\w$]+\),\([\w$]+\.cleanups\?\?=\[\]\)\.push\(\(\)=>[\w$]+&&([\w$]+\.[\w$]+)\([\w$]+\.b,[\w$]+\.a\)\)/g,
    "OWL 原生 ref 生命周期");
  const input = unique(nodes(host, node => node.type === "ObjectExpression" &&
    props(node).collapsed && node.properties[0]?.type === "SpreadElement"), "侧栏输入");
  const model = input.properties[0].argument.name;
  const result = unique(host.body.body.filter(node => node.type === "ReturnStatement"), "侧栏返回值");
  if (!model || !contains(source, result, "(0," + jsx + ".jsx)") || !contains(source, result, text(input))) {
    throw new Error("侧栏宿主输入关系未知");
  }
  const scope = trigger.params[1].name;
  const args = unique(nodes(trigger, node => node.type === "VariableDeclarator" &&
    node.id.type === "ObjectPattern" && node.init?.name === trigger.params[2].name), "额度按钮参数");
  const env = props(args.id)[2]?.name;
  const usageView = unique(nodes(ast, node => node.type === "FunctionExpression" &&
    props(node.params[0]).env && props(node.params[0]).model && contains(source, node, "ambient_usage")), "额度视图");
  const viewEnv = props(usageView.params[0]).env.name;
  const dispatch = unique(nodes(usageView, node => node.type === "CallExpression" &&
    node.arguments[4]?.name === trigger.id.name), "额度按钮调用");
  if (!env || dispatch.arguments[7]?.consequent?.elements?.[2]?.name !== viewEnv) throw new Error("额度视图环境传递已变化");
  const click = unique(nodes(trigger, node => node.type === "CallExpression" &&
    literal(node.arguments[1]) === "$oclick" && contains(source, node, ".currentTarget")), "额度按钮点击");
  const button = click.arguments[0].name;
  const slot = index => unique(nodes(trigger, node => node.type === "CallExpression" &&
    node.arguments[0]?.name === scope && literal(node.arguments[1]) === index &&
    node.arguments.length >= 8), "额度插槽 " + index);
  const graphics = [slot(2), slot(3)];
  if (!button || slot(4).arguments[4]?.name !== menu.id.name || literal(graphics[0].arguments[5]) !== null ||
      !graphics.every(node => text(node.arguments[2]) === text(slot(1).arguments[2]))) {
    throw new Error("额度按钮和菜单关联未知");
  }
  const info = unique(nodes(trigger, node => node.type === "ObjectPattern" &&
    props(node).description && props(node).label && props(node).reserveRemaining), "额度说明");
  const titles = nodes(trigger, node => node.type === "LogicalExpression" && node.operator === "??" &&
    node.left.name === props(info).description.name && node.right.name === props(info).label.name);
  if (titles.length !== 2) throw new Error("额度 title 初始化或更新未知");

  const bridge = [
    MARKER, MENU_MARKER,
    'function __codexBindUsage(scope,ref,button){if(ref){' + attach + '(scope,ref,button);(scope.cleanups??=[]).push(()=>' + detach + '(ref,button))}}',
    'function ' + COMPONENT + '({env}){const [tooltipNow,onTooltipOpen]=(0,' + state + ')(Date.now);',
    'const {authMethod,auth,ambient}=env.profile;if(authMethod!=="chatgpt"||!auth||!ambient)return null;',
    'return ' + RENDER + '({auth,usage:ambient.usage,intl:env.intl,jsx:' + jsx + ',compact:true,tooltip:' + tooltip +
    ',tooltipProps:{side:"top"},buttonType:"span",buttonProps:{style:{display:"inline-flex"}},tooltipNow,onTooltipOpen})}',
  ].join("\n");
  const setup = 'const __usagePortal=' + portal.id.name + '((0,' + jsx + '.jsx)(' + COMPONENT + ',{env:' + model + '.environment}));';
  const binding = '__codexBindUsage(' + scope + ',__usageRef,' + button + ')';
  const ref = 'const __usageRef=' + env + '.__usageAttach;';
  const inputProp = ',environment:{...' + model + '.environment,__usageAttach:' + model +
    '.environment.profile.authMethod==="chatgpt"?__usagePortal.attach:null}';
  // 两个图形分支仍占用原来的 OWL 插槽。关闭中心图标时也要关闭它的备用图标。
  const hidden = [...graphics.map(node => node.arguments[3]), graphics[1].arguments[5]];
  if (source.includes(MARKER)) {
    if (![bridge, MODULE, setup, binding, ref, inputProp, '__usagePortal.content'].every(value => source.split(value).length === 2) ||
        !hidden.every(node => text(node).startsWith("__usageRef?null:")) ||
        !titles.every(node => source.slice(0, node.start).endsWith("__usageRef?void 0:"))) {
      throw new Error("OWL 额度补丁不完整");
    }
    return { status: "already-patched", source };
  }
  if ([COMPONENT, RENDER, "__usagePortal", "__usageRef", "__usageAttach", "__codexBindUsage", MODULE, MENU_MARKER]
    .some(value => source.includes(value))) throw new Error("OWL 额度注入名称已占用");
  const insert = (start, text) => ({ start, end: start, text });
  const patched = applyEdits(source, [
    insert(0, 'import {renderSidebarUsage as ' + RENDER + '} from "./' + MODULE + '";\n'),
    insert(host.start, bridge + "\n"),
    insert(result.start, setup),
    insert(input.end - 1, inputProp),
    insert(result.argument.start, '(0,' + jsx + '.jsxs)(' + jsx + '.Fragment,{children:[('),
    insert(result.argument.end, '),__usagePortal.content]})'),
    insert(trigger.body.body[0].end, ref),
    insert(click.end, ';' + binding),
    ...hidden.map(node => insert(node.start, "__usageRef?null:")),
    ...titles.map(node => insert(node.start, "__usageRef?void 0:")),
  ]);
  return { status: "patched", source: patched };
}

function findRspackUsageTarget(directory) {
  return unique(findFrontendModules(directory, {
    all: ["triggerButton", "reserveRemaining", "AmbientUsage"],
    any: ["codex.ambientUsage.railMenu.usage", "ambientUsage.footer.weeklyRemaining"],
    test: (source, module) => moduleExports(module).some(item =>
      ["AmbientUsageRailMenu", "AmbientUsageSidebarMenu"].includes(item.exported)),
  }), "侧栏独立额度菜单模块");
}

function findUsageTargets(directory) {
  const sidebar = findRspackSidebarTarget(directory);
  const react = findRspackUsageTarget(directory);
  const shells = findFrontendModules(directory, {
    all: ["codex.ambientUsage.usageMenu.manageUsage", "reserveRemaining", "ambient_usage", "hideUsage", "sidebarInvite"],
  });
  const owl = sidebar.split || shells.length ? unique(shells, "OWL 侧栏额度模块") : null;
  if (owl && owl.file === react.file) throw new Error("两套额度入口共用分块，拒绝覆盖");
  return { sidebar, react, owl };
}

function usageMenuShape(source) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const exported = unique(nodes(ast, node => node.type === "Property" &&
    ["AmbientUsageRailMenu", "AmbientUsageSidebarMenu"].includes(key(node.key)) &&
    node.value.type === "ArrowFunctionExpression" &&
    node.value.body.type === "Identifier"), "原生额度菜单导出");
  const menu = unique(ast.body.filter(node => node.type === "FunctionDeclaration" &&
    node.id.name === exported.value.body.name), "原生额度菜单组件");
  const custom = nodes(menu, node => node.type === "CallExpression" && node.arguments[0]?.name === COMPONENT);
  const indicators = nodes(menu, node => node.type === "CallExpression" &&
    ["source", "remaining", "reserveRemaining", "creditBalance", "interactive"]
      .every(name => props(node.arguments[1])[name]));
  const indicator = unique(indicators, "原生额度图形");
  const mount = custom.length ? unique(custom, "独立额度圆环挂载") : indicator;
  const assignment = unique(nodes(menu, node => node.type === "AssignmentExpression" &&
    node.left.type === "Identifier" && node.right === indicator), "额度图形赋值");
  const button = unique(nodes(menu, node => node.type === "CallExpression" &&
    ["aria-label", "aria-description", "children"].every(name => props(node.arguments[1])[name]) &&
    props(node.arguments[1]).children.name === assignment.left.name), "原生额度菜单按钮");
  const buttonAssignment = unique(nodes(menu, node => node.type === "AssignmentExpression" &&
    node.left.type === "Identifier" && node.right === button), "额度菜单按钮赋值");
  const dropdown = unique(nodes(menu, node => node.type === "CallExpression" &&
    ["open", "onOpenChange", "triggerButton", "children"].every(name => props(node.arguments[1])[name])),
  "原生额度下拉菜单");
  const trigger = props(dropdown.arguments[1]).triggerButton;
  if (trigger.type !== "Identifier") throw new Error("额度菜单触发器结构未知");
  const tooltip = unique(nodes(menu, node => node.type === "CallExpression" &&
    ["content", "disabled", "requiresFocus", "side", "children"].every(name => props(node.arguments[1])[name]) &&
    props(node.arguments[1]).children.name === buttonAssignment.left.name), "原生额度悬停提示");
  if (custom.length && props(mount.arguments[1]).fallback !== tooltip) throw new Error("原生额度提示回退关系未知");
  const triggerAssignment = unique(nodes(menu, node => node.type === "AssignmentExpression" &&
    node.left.name === trigger.name && node.right === (custom.length ? mount : tooltip)), "额度菜单触发器赋值");
  const jsx = indicator.callee.type === "SequenceExpression" ? indicator.callee.expressions.at(-1) : indicator.callee;
  if (jsx.type !== "MemberExpression" || key(jsx.property) !== "jsx" || jsx.object.type !== "Identifier") {
    throw new Error("独立额度 JSX 结构未知");
  }
  return { ast, menu, indicator, mount, button, dropdown, tooltip,
    triggerAssignment, buttonName: buttonAssignment.left.name, jsx: jsx.object.name };
}

function profileHooks(source, ast) {
  const declarations = nodes(ast, node => node.type === "VariableDeclarator");
  const auth = unique(declarations.filter(node => node.id.type === "ObjectPattern" &&
    ["accountId", "authMethod", "userId"].every(name => props(node.id)[name])), "账户身份解构");
  const layout = unique(nodes(ast, node => node.type === "ObjectExpression" &&
    props(node).sidebarWidth && props(node).ambientSubtext), "账户布局");
  const label = unique(nodes(ast, node => node.type === "CallExpression" &&
    key(node.callee.property) === "formatMessage" &&
    literal(props(node.arguments[0]).id) === "codex.profileFooter.settingsFallback"), "账户菜单翻译");
  const hook = (owner, ref, count) => {
    if (ref?.type !== "Identifier") throw new Error("账户 Hook 引用结构未知");
    const scope = unique(nodes(ast, node => node.type === "FunctionExpression" &&
      node.start < owner.start && owner.end < node.end &&
      nodes(node.body, child => child === owner, { ownScope: true }).length), "账户 Hook 作用域");
    const call = unique(nodes(scope.body, node => node.type === "VariableDeclarator" &&
      node.id.name === ref.name && node.init?.type === "CallExpression" &&
      node.init.arguments.length === count, { ownScope: true }), "账户 Hook 绑定").init;
    return source.slice(call.callee.start, call.callee.end);
  };
  return { authHook: hook(auth, auth.init, 0), intlHook: hook(label, label.callee.object, 0),
    readHook: hook(layout, props(layout).sidebarWidth, 1) };
}

function rspackUsageContext(sidebar, target) {
  if (sidebar.source.includes(MARKER) || sidebar.source.includes(RAIL_MARKER)) {
    throw new Error("检测到旧头像替换补丁，请使用本版官方原始资源重新应用");
  }
  const ast = parse(sidebar.source, { ecmaVersion: "latest" });
  const shape = sidebar.split ? profileHooks(sidebar.source, ast) : analyze(sidebar.source, ast, [], sidebar);
  const imports = moduleImports(sidebar);
  const hook = expression => {
    const parsed = parse(`(${expression})`, { ecmaVersion: "latest" }).body[0].expression;
    const reference = parsed.type === "SequenceExpression" ? parsed.expressions.at(-1) : parsed;
    if (reference.type !== "MemberExpression" || reference.object.type !== "Identifier") throw new Error("共享账户 Hook 引用未知");
    const imported = unique(imports.filter(item => item.local === reference.object.name), "共享账户 Hook 依赖");
    return `(0,${target.requireName}(${JSON.stringify(imported.id)})[${JSON.stringify(key(reference.property))}])`;
  };
  const menu = usageMenuShape(target.source).menu;
  const stateHook = unique(nodes(menu, node => node.type === "CallExpression" &&
    node.callee.type === "SequenceExpression" &&
    node.callee.expressions.at(-1)?.type === "MemberExpression" &&
    key(node.callee.expressions.at(-1).property) === "useState"), "原生额度菜单状态 Hook");
  return { authHook: hook(shape.authHook), readHook: hook(shape.readHook), intlHook: hook(shape.intlHook),
    stateHook: `(${target.source.slice(stateHook.callee.start, stateHook.callee.end)})`,
    usageAtom: `${target.requireName}(${JSON.stringify(sidebar.usageAtomModule)})[${JSON.stringify(sidebar.usageAtomExport)}]`,
    jsx: usageMenuShape(target.source).jsx };
}

function componentBridges(shape) {
  const state = shape.stateHook
    ? `const [tooltipNow,setTooltipNow]=${shape.stateHook}(Date.now);` : "";
  const tooltip = shape.stateHook ? ",tooltipNow,onTooltipOpen:setTooltipNow" : "";
  const fallback = shape.stateHook
    ? `const {fallback,hidden,compact,tooltip,tooltipProps,buttonType,buttonProps,...triggerProps}=props;return tooltip?(0,${shape.jsx}.jsx)(tooltip,{...triggerProps,...tooltipProps}):fallback;`
    : "return props.fallback;";
  return `\n${MARKER}\nfunction ${COMPONENT}(props){const auth=${shape.authHook}();if(props.hidden||auth.authMethod!==\`chatgpt\`){${fallback}}return (0,${shape.jsx}.jsx)(${ACCOUNT_COMPONENT},props);}\n`
    + `function ${ACCOUNT_COMPONENT}(props){${shape.initialize ? `${shape.initialize}();` : ""}const auth=${shape.authHook}(),usage=${shape.readHook}(${shape.usageAtom}),intl=${shape.intlHook}();${state}return ${RENDER}({...props,auth,usage:usage.data,intl,jsx:${shape.jsx}${tooltip}});}\n`;
}

function patchUsageMenuSource(source, context) {
  try {
    const shape = usageMenuShape(source);
    if (source.includes(MENU_MARKER)) {
      const injected = props(shape.mount.arguments[1]);
      const same = (left, right) => left && right &&
        source.slice(left.start, left.end) === source.slice(right.start, right.end);
      if (source.split(MENU_MARKER).length !== 2 || source.split(MARKER).length !== 2 ||
          !source.includes(MODULE) || shape.mount === shape.indicator ||
          literal(injected.compact) !== true || literal(injected.hidden) !== false ||
          !same(injected.tooltip, shape.tooltip.arguments[0]) ||
          !same(injected.tooltipProps, shape.tooltip.arguments[1]) ||
          !same(injected.buttonType, shape.button.arguments[0]) ||
          !same(injected.buttonProps, shape.button.arguments[1]) ||
          !shape.ast.body.some(node => node.id?.name === ACCOUNT_COMPONENT)) {
        throw new Error("独立额度菜单补丁标记不完整");
      }
      return { status: "already-patched", source };
    }
    if (!context || [COMPONENT, ACCOUNT_COMPONENT, RENDER, MODULE, MARKER].some(value => source.includes(value))) {
      throw new Error("独立额度依赖缺失或注入名称已占用");
    }
    if (!context.stateHook) throw new Error("缺少原生额度状态 Hook");
    const text = node => source.slice(node.start, node.end);
    const mount = `(0,${shape.jsx}.jsx)(${COMPONENT},{fallback:${text(shape.tooltip)},compact:true,hidden:false,`
      + `tooltip:${text(shape.tooltip.arguments[0])},tooltipProps:${text(shape.tooltip.arguments[1])},`
      + `buttonType:${text(shape.button.arguments[0])},buttonProps:${text(shape.button.arguments[1])}})`;
    const patched = applyEdits(source, [
      { start: shape.menu.start, end: shape.menu.start, text: `${MENU_MARKER}\n` },
      // 同一原生触发器内渲染圆环与 Tooltip，复用一次共享订阅并保持菜单事件。
      { start: shape.tooltip.start, end: shape.tooltip.end, text: mount },
    ]);
    const result = `import {renderSidebarUsage as ${RENDER}} from "./${MODULE}";\n`
      + patched + componentBridges({ ...context, jsx: shape.jsx });
    usageMenuShape(result);
    return { status: "patched", source: result };
  } catch (error) {
    return { status: "unexpected-shape", source, reason: error.message };
  }
}

function usageAssignments(ast, fetchName) {
  const isQuery = argument => nodes(argument, node => node.type === "ObjectExpression" &&
    props(node).refetchInterval && props(node).queryFn && nodes(props(node).queryFn, call =>
      call.type === "CallExpression" && call.callee.type === "Identifier" &&
      call.callee.name === fetchName).length > 0).length > 0;
  return nodes(ast, node => node.type === "AssignmentExpression" && node.operator === "=" &&
    node.left.type === "Identifier" && node.right.type === "CallExpression" &&
    node.right.arguments.some(argument => {
      if (argument.type === "ArrowFunctionExpression") return isQuery(argument);
      // 26.1027 的 automatic 查询工厂与 usage-settings 共享实现；只订阅前者。
      if (argument.type !== "CallExpression" || argument.callee.type !== "Identifier" ||
          argument.arguments.length !== 1 || literal(argument.arguments[0]) !== "automatic") return false;
      const factory = ast.body.filter(item => item.type === "FunctionDeclaration" &&
        item.id.name === argument.callee.name);
      return factory.length === 1 && isQuery(factory[0]);
    }));
}

function analyze(source, ast, relatedSources = [], rspack) {
  const footer = unique(ast.body.filter(node => node.type === "FunctionDeclaration" &&
    contains(source, node, "codex.profileFooter.settingsFallback") &&
    contains(source, node, "codex.profileFooter.loadingProfile")), "原生头像侧栏组件");
  const declarations = nodes(footer, node => node.type === "VariableDeclarator", { ownScope: true });
  const hookFor = name => {
    const declaration = unique(declarations.filter(node => node.id?.name === name), `侧栏变量 ${name}`);
    if (declaration.init?.type !== "CallExpression" || !["Identifier", "SequenceExpression", "MemberExpression"].includes(declaration.init.callee.type) ||
        declaration.init.arguments.length !== 0) throw new Error(`侧栏 Hook ${name} 结构未知`);
    return declaration.init.callee.type === "Identifier" ? declaration.init.callee.name : `(${source.slice(declaration.init.callee.start, declaration.init.callee.end)})`;
  };
  const authBinding = unique(declarations.filter(node => node.id.type === "ObjectPattern" &&
    ["accountId", "authMethod", "userId"].every(name => props(node.id)[name])), "账户身份解构");
  if (authBinding.init?.type !== "Identifier") throw new Error("账户身份来源未知");
  const authHook = hookFor(authBinding.init.name);
  const profileCall = unique(nodes(footer, node => node.type === "CallExpression" &&
    node.arguments[1]?.type === "ObjectExpression" &&
    ["sidebarFooter", "hideUsage", "triggerButton"].every(name => props(node.arguments[1])[name])), "头像菜单调用");
  const profileProps = props(profileCall.arguments[1]);
  const width = props(profileProps.sidebarFooter).width;
  if (width?.type !== "ConditionalExpression" || width.test.type !== "Identifier" ||
      width.alternate.type !== "Identifier" || profileProps.hideUsage.type !== "Identifier") {
    throw new Error("侧栏宽度和额度可见性结构未知");
  }
  const widthRead = unique(declarations.filter(node => node.id?.name === width.alternate.name), "侧栏宽度读取");
  if (widthRead.init?.type !== "CallExpression" || !["Identifier", "SequenceExpression", "MemberExpression"].includes(widthRead.init.callee.type)) {
    throw new Error("原生状态订阅读取结构未知");
  }
  const readHook = widthRead.init.callee.type === "Identifier" ? widthRead.init.callee.name : `(${source.slice(widthRead.init.callee.start, widthRead.init.callee.end)})`;
  const intlCall = unique(nodes(footer, node => node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" && key(node.callee.property) === "formatMessage" &&
    node.arguments[0]?.type === "ObjectExpression" &&
    literal(props(node.arguments[0]).id) === "codex.profileFooter.settingsFallback"), "侧栏国际化");
  const intlHook = hookFor(intlCall.callee.object.name);
  const jsx = profileCall.callee.type === "SequenceExpression" ? profileCall.callee.expressions.at(-1) : profileCall.callee;
  if (jsx?.type !== "MemberExpression" || jsx.object.type !== "Identifier" || key(jsx.property) !== "jsx") {
    throw new Error("原生侧栏 JSX 结构未知");
  }
  let usageAtom, initialize;
  const usageFetch = ast.body.filter(node => node.type === "FunctionDeclaration" &&
    nodes(node, child => literal(child) === "/wham/usage").length > 0);
  if (rspack) {
    if (!rspack.usageAtomExpression) throw new Error("缺少经原生消费链核验的共享额度 Atom");
    usageAtom = { left: { name: rspack.usageAtomExpression } };
    initialize = { id: { name: null } };
  } else if (usageFetch.length) {
    const fetch = unique(usageFetch, "官方额度请求");
    usageAtom = unique(usageAssignments(ast, fetch.id.name), "共享额度查询");
    initialize = unique(ast.body.filter(node => node.type === "FunctionDeclaration" &&
      node.start < usageAtom.start && node.end > usageAtom.end), "额度查询初始化器");
  } else {
    const linked = relatedSources.map(related => {
      const relatedAst = parse(related.source, { ecmaVersion: "latest", sourceType: "module" });
      const fetch = unique(relatedAst.body.filter(node => node.type === "FunctionDeclaration" &&
        nodes(node, child => literal(child) === "/wham/usage").length > 0), "共享官方额度请求");
      const assignments = usageAssignments(relatedAst, fetch.id.name);
      const atom = unique(assignments, "共享账户额度 Atom");
      const initializer = unique(relatedAst.body.filter(node => node.type === "FunctionDeclaration" &&
        node.start < atom.start && node.end > atom.end), "共享账户额度初始化器");
      const exported = name => unique(relatedAst.body.flatMap(node => node.type === "ExportNamedDeclaration"
        ? (node.specifiers ?? []).filter(specifier => specifier.local.name === name).map(specifier => specifier.exported.name) : []),
      `额度导出 ${name}`);
      const atomExport = exported(atom.left.name), initExport = exported(initializer.id.name);
      const filename = path.basename(related.name);
      const importDeclaration = unique(ast.body.filter(node => node.type === "ImportDeclaration" &&
        path.basename(node.source.value) === filename &&
        node.specifiers.some(specifier => specifier.imported?.name === atomExport) &&
        node.specifiers.some(specifier => specifier.imported?.name === initExport)), "账户额度导入链");
      const importedLocal = name => unique(importDeclaration.specifiers.filter(specifier =>
        specifier.imported?.name === name).map(specifier => specifier.local.name), `账户额度本地绑定 ${name}`);
      return { atom: importedLocal(atomExport), initialize: importedLocal(initExport) };
    });
    const binding = unique(linked, "共享账户额度来源");
    usageAtom = { left: { name: binding.atom } };
    initialize = { id: { name: binding.initialize } };
  }
  const avatar = unique(nodes(footer, node => node.type === "CallExpression" &&
    node.arguments[1]?.type === "ObjectExpression" &&
    ["colorKey", "name", "size", "src", "fallback", "loadingFallback"].every(name => props(node.arguments[1])[name])), "原生头像");
  const avatarAssignment = unique(nodes(footer, node => node.type === "AssignmentExpression" &&
    node.left.type === "Identifier" && node.right.type === "ConditionalExpression" &&
    node.right.start < avatar.start && node.right.end > avatar.end), "头像渲染分支");
  const avatarSlot = unique(declarations.filter(node => node.init?.type === "Identifier" &&
    node.init.name === avatarAssignment.left.name), "账户按钮头像插槽");
  if (!nodes(footer, node => node.type === "Property" && key(node.key) === "icon" &&
    node.value?.type === "Identifier" && node.value.name === avatarSlot.id.name).length) {
    throw new Error("原生账户按钮头像引用未知");
  }
  return { footer, avatarSlot, authHook, readHook,
    intlHook, jsx: jsx.object.name, compact: width.test.name, hidden: profileProps.hideUsage.name,
    usageAtom: usageAtom.left.name, initialize: initialize.id.name };
}

// 独立额度入口启用后，官方会隐藏头像处额度；只调整导航栏宿主。
function patchRail(source, footerName) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const avatars = nodes(ast, node => node.type === "CallExpression" &&
    node.arguments[0]?.name === footerName && node.arguments[1]?.type === "ObjectExpression" &&
    (literal(props(node.arguments[1]).compact) === true ||
      props(node.arguments[1]).compact?.type === "UnaryExpression" &&
      props(node.arguments[1]).compact.operator === "!" && literal(props(node.arguments[1]).compact.argument) === 0) &&
    props(node.arguments[1]).hideUsage);
  if (!avatars.length && !source.includes("AmbientUsageRailMenu")) return source;
  const avatar = unique(avatars, "导航栏紧凑头像调用");
  const host = unique(ast.body.filter(node => node.type === "FunctionDeclaration" &&
    node.start < avatar.start && node.end > avatar.end), "导航栏头像宿主");
  const legacyMenus = nodes(host, node => node.type === "CallExpression" &&
    node.arguments[1]?.type === "ObjectExpression" &&
    ["currentAccount", "usage", "fallback", "children"].every(name => props(node.arguments[1])[name]) &&
    nodes(props(node.arguments[1]).children, child => child.type === "ObjectExpression" &&
      ["menu", "source", "usage", "actions"].every(name => props(child)[name])).length === 1);
  // 26.1209 将导航栏独立额度入口收进通用渲染表面，只保留更新状态和 usage 两个数据槽。
  const modernEntries = nodes(host, node => node.type === "CallExpression" &&
    node.arguments[1]?.type === "ObjectExpression" &&
    ["hideUpdate", "usage"].every(name => props(node.arguments[1])[name]));
  const hidden = props(avatar.arguments[1]).hideUsage;
  if (source.includes(RAIL_MARKER)) {
    const hiddenModern = modernEntries.length === 1 && literal(props(modernEntries[0].arguments[1]).usage) === null;
    if (source.split(RAIL_MARKER).length !== 2 || literal(hidden) !== false || legacyMenus.length ||
        modernEntries.length > 1 || (modernEntries.length === 1 && !hiddenModern)) {
      throw new Error("导航栏额度替换标记不完整");
    }
    return source;
  }
  const legacy = legacyMenus.length === 1 && modernEntries.length === 0;
  const modern = legacyMenus.length === 0 && modernEntries.length === 1;
  if (!legacy && !modern) {
    throw new Error(`官方独立额度入口 数量异常（旧版 ${legacyMenus.length}，新版 ${modernEntries.length}）`);
  }
  const modernUsage = modern ? props(modernEntries[0].arguments[1]).usage : null;
  const edits = [
    { start: host.start, end: host.start, text: `${RAIL_MARKER}\n` },
    { start: hidden.start, end: hidden.end, text: "false" },
  ];
  if (legacy) edits.push({ start: legacyMenus[0].start, end: legacyMenus[0].end, text: "null" });
  else edits.push({ start: modernUsage.start, end: modernUsage.end, text: "null" });
  return applyEdits(source, edits);
}

function patchSource(source, { relatedSources = [], rspack } = {}) {
  if (!source.includes("codex.profileFooter.settingsFallback")) return { status: "not-applicable", source };
  try {
    const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    if (source.includes(MARKER)) {
      if (source.split(MARKER).length !== 2 || !source.includes(MODULE) ||
          !source.includes(`jsx)(${COMPONENT},{fallback:`) ||
          !ast.body.some(node => node.type === "FunctionDeclaration" && node.id?.name === ACCOUNT_COMPONENT)) {
        throw new Error("侧栏额度补丁标记不完整");
      }
      const footer = unique(ast.body.filter(node => node.type === "FunctionDeclaration" &&
        contains(source, node, "codex.profileFooter.settingsFallback")), "已补丁头像组件");
      const updated = patchRail(source, footer.id.name);
      return { status: updated === source ? "already-patched" : "patched", source: updated };
    }
    if ([COMPONENT, ACCOUNT_COMPONENT, RENDER, MODULE].some(value => source.includes(value))) {
      throw new Error("侧栏额度注入名称已占用");
    }
    const shape = analyze(source, ast, relatedSources, rspack);
    const call = `(0,${shape.jsx}.jsx)(${COMPONENT},{fallback:${shape.avatarSlot.init.name},compact:${shape.compact},hidden:${shape.hidden}})`;
    const bridges = componentBridges(shape);
    const patched = applyEdits(source, [{ start: shape.avatarSlot.init.start, end: shape.avatarSlot.init.end, text: call }]);
    const result = patchRail(`import {renderSidebarUsage as ${RENDER}} from "./${MODULE}";\n` + patched + bridges,
      shape.footer.id.name);
    parse(result, { ecmaVersion: "latest", sourceType: "module" });
    return { status: "patched", source: result };
  } catch (error) {
    return { status: "unexpected-shape", source, reason: error.message };
  }
}

function main() {
  const args = process.argv.slice(2), platform = args.find(arg => ["win", "mac-arm64", "mac-x64"].includes(arg));
  const check = args.includes("--check");
  let count = 0;
  for (const name of platform ? [platform] : ["win", "mac-arm64", "mac-x64"]) {
    const directory = path.join(SRC_DIR, name, "_asar", "webview", "assets");
    if (!platform && !fs.existsSync(directory)) continue;
    if (isRspackFrontend(directory)) {
      const { sidebar, react, owl } = findUsageTargets(directory);
      const plans = [[react, patchUsageMenuSource(react.source, rspackUsageContext(sidebar, react))]];
      if (owl) plans.push([owl, patchOwlUsage(owl.source)]);
      const importLine = 'import {renderSidebarUsage as '+RENDER+'} from "./'+MODULE+'";';
      const chunks = plans.map(([target, result]) => {
        if (!["patched", "already-patched"].includes(result.status)) throw new Error(result.reason ?? result.status);
        const body = result.source.replace(importLine, '/* '+MODULE+' */');
        return [target.file, replaceFrontendModule(target, body, [importLine.replace('./'+MODULE,'../'+MODULE)])];
      });
      if (!check) {
        for (const [file, chunk] of chunks) fs.writeFileSync(file, chunk);
        fs.copyFileSync(path.join(__dirname, "runtime", "sidebar-usage.mjs"), path.join(directory, MODULE));
      }
      console.log(`[ok] Rspack React${owl ? " + OWL" : ""} 侧栏额度${check ? "结构检查通过" : "已应用"}`);
      count++;
      continue;
    }
    const targetFile = findSidebarTarget(directory);
    const target = targetFile.path;
    let relatedSources = [];
    if (!targetFile.source.includes("/wham/usage")) {
      const initial = unique(fs.readdirSync(directory).filter(file => /^app-initial-.*\.js$/.test(file)), "官方账户额度资源");
      relatedSources = [{ name: initial, source: fs.readFileSync(path.join(directory, initial), "utf8") }];
    }
    const result = patchSource(targetFile.source, { relatedSources });
    if (!["patched", "already-patched"].includes(result.status)) throw new Error(result.reason ?? result.status);
    if (!check) {
      if (result.status === "patched") fs.writeFileSync(target, result.source, "utf8");
      fs.copyFileSync(path.join(__dirname, "runtime", "sidebar-usage.mjs"), path.join(directory, MODULE));
    }
    console.log(`[ok] ${relPath(target)}: 侧栏额度圆环${check ? "结构检查通过，未写文件" : "已加入"}`);
    count++;
  }
  if (!count) throw new Error("缺少侧栏额度目标资源");
}
if (require.main === module) main();
module.exports = { MODULE, MARKER, RAIL_MARKER, MENU_MARKER, COMPONENT, ACCOUNT_COMPONENT, RENDER, findSidebarTarget,
  findRspackSidebarTarget, findUsageTargets, rspackUsageContext, usageMenuShape, patchUsageMenuSource,
  isSidebarSignature, patchRail, patchSource, patchOwlUsage };
