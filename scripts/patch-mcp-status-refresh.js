#!/usr/bin/env node
/**
 * 合并 MCP 启动状态通知带来的目录刷新，并避免后台通知立即重拉 Full 目录。
 *
 * 上游已经提供 toolsAndAuthOnly 查询和请求级 coalescing；本补丁不改变 Full
 * 查询的内容，只把短时间内的启动通知合并为一次轻量刷新，并把 Full 查询
 * 标记为 stale、但不在后台立即 refetch。目标结构漂移时必须失败。
 */
const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("acorn");
const { frontendFiles, isRspackFrontend, findFrontendModules, replaceFrontendModule } = require("./rspack-util");
const { literal: staticValue, nodes, walk } = require("./patch-ast-util");
const { relPath, SRC_DIR } = require("./patch-util");

const MARKER = "/* CodexRebuildMcpStatusRefresh */";
const REFRESH_DELAY_MS = 250;
const REFRESH_TIMER_VAR = "__codexMcpRefreshTimer";
const REFRESH_HELPER = "__codexMcpRefresh";
const PLATFORMS = ["mac-arm64", "mac-x64", "win"];

function propertyName(member) {
  if (member?.type !== "MemberExpression") return null;
  if (!member.computed && member.property.type === "Identifier") return member.property.name;
  return staticValue(member.property);
}

function objectProperty(object, name) {
  return object?.type === "ObjectExpression"
    ? object.properties.find((item) => item.type === "Property" && propertyName({
      type: "MemberExpression",
      computed: item.computed,
      property: item.key,
    }) === name)
    : undefined;
}

function targetCase(ast, source) {
  const matches = [];
  walk(ast, (node) => {
    if (node.type === "SwitchCase" && staticValue(node.test) === "mcpServer/startupStatus/updated" &&
        (node.consequent[0]?.type === "ExpressionStatement" ||
          (node.consequent[0]?.type === "BlockStatement" &&
            (source.slice(node.start, node.end).includes("mention-discovery") ||
              source.slice(node.start, node.end).includes(`${REFRESH_HELPER}()`))))) {
      matches.push(node);
    }
  });
  if (matches.length !== 1) {
    throw new Error(`MCP 启动状态刷新分支数量异常（${matches.length}）`);
  }
  const branch = matches[0];
  if (branch.consequent.length === 1 && branch.consequent[0].type === "BlockStatement") {
    return branch;
  }
  if (branch.consequent.length !== 2 || branch.consequent[1].type !== "BreakStatement") {
    throw new Error("MCP 启动状态刷新分支结构异常");
  }
  return branch;
}

function analyzeOriginal(source, branch, ast) {
  const expression = branch.consequent[0].expression;
  if (expression.type !== "SequenceExpression" || expression.expressions.length !== 2) {
    throw new Error("MCP 启动状态刷新表达式结构异常");
  }
  const [readyRefresh, scopedRefresh] = expression.expressions;
  if (readyRefresh.type !== "ConditionalExpression" || scopedRefresh.type !== "ConditionalExpression") {
    throw new Error("MCP 启动状态刷新条件结构异常");
  }

  const readyText = source.slice(readyRefresh.test.start, readyRefresh.test.end);
  const readyMatch = readyText.match(/^([A-Za-z_$][\w$]*)\.params\.status===`ready`&&\1\.params\.threadId!=null$/);
  if (!readyMatch) throw new Error("MCP thread ready 条件结构异常");
  const notification = readyMatch[1];
  const globalText = source.slice(scopedRefresh.test.start, scopedRefresh.test.end);
  if (globalText !== `${notification}.params.threadId==null&&${notification}.params.status!==\`starting\``) {
    throw new Error("MCP global 状态条件结构异常");
  }

  let scheduled = readyRefresh.consequent;
  let pending = "";
  let callbackPrefix = "";
  let inventoryRefresh = "";
  let inventoryOwner;
  if (scheduled.type === "SequenceExpression" && scheduled.expressions.length === 2) {
    const accumulation = scheduled.expressions[0];
    if (accumulation.type !== "AssignmentExpression" || accumulation.operator !== "||=" ||
        accumulation.left.type !== "Identifier" || accumulation.right.type !== "CallExpression" ||
        source.slice(accumulation.right.arguments[0]?.start, accumulation.right.arguments[0]?.end) !== `${notification}.params.name`) {
      throw new Error("MCP inventory 累积结构异常");
    }
    pending = source.slice(accumulation.start, accumulation.end);
    scheduled = scheduled.expressions[1];
  }
  if (scheduled.type !== "AssignmentExpression" || scheduled.operator !== "??=" ||
      scheduled.left.type !== "Identifier" || scheduled.right.type !== "CallExpression" ||
      scheduled.right.callee.type !== "Identifier" || scheduled.right.callee.name !== "setTimeout" ||
      scheduled.right.arguments.length !== 2 || staticValue(scheduled.right.arguments[1]) !== 0) {
    throw new Error("MCP 轻量刷新定时器结构异常");
  }
  const timer = scheduled.left.name;
  const callback = scheduled.right.arguments[0];
  let bodyExpression = callback?.type === "ArrowFunctionExpression" &&
    callback.body.type === "BlockStatement" && callback.body.body.length === 1 &&
    callback.body.body[0].type === "ExpressionStatement"
    ? callback.body.body[0].expression
    : null;
  if (pending && callback?.body?.body.length === 3) {
    const [resetTimer, capture, work] = callback.body.body;
    const captured = capture.type === "VariableDeclaration" && capture.declarations.length === 1
      ? capture.declarations[0] : null;
    const sequence = work.type === "ExpressionStatement" ? work.expression : null;
    const clear = sequence?.type === "SequenceExpression" && sequence.expressions.length === 2
      ? sequence.expressions[0] : null;
    if (resetTimer.type !== "ExpressionStatement" || captured?.id.type !== "Identifier" ||
        captured.init?.type !== "Identifier" || !pending.startsWith(`${captured.init.name}||=`) ||
        clear?.type !== "AssignmentExpression" || clear.left.name !== captured.init.name ||
        source.slice(clear.right.start, clear.right.end) !== "!1") {
      throw new Error("MCP inventory 回调捕获结构异常");
    }
    callbackPrefix = `${source.slice(capture.start, capture.end)}${source.slice(clear.start, clear.end)},`;
    bodyExpression = { type: "SequenceExpression", expressions: [resetTimer.expression, sequence.expressions[1]] };
    const calls = sequence.expressions[1]?.right?.expressions;
    const inventory = calls?.length === 3 ? calls[1] : null;
    if (inventory?.type !== "CallExpression" || inventory.arguments.length !== 1 ||
        inventory.arguments[0].name !== captured.id.name) {
      throw new Error("MCP inventory 回调调用结构异常");
    }
    inventoryRefresh = source.slice(inventory.start, inventory.end);
  }
  if (bodyExpression?.type !== "SequenceExpression" || bodyExpression.expressions.length !== 2) {
    throw new Error("MCP 轻量刷新回调结构异常");
  }
  const reset = bodyExpression.expressions[0];
  const guarded = bodyExpression.expressions[1];
  if (reset.type !== "AssignmentExpression" || reset.left?.name !== timer ||
      guarded.type !== "LogicalExpression" || guarded.operator !== "&&" ||
      guarded.left?.type !== "LogicalExpression" || guarded.left.operator !== "&&" ||
      guarded.left.left?.type !== "Identifier" || guarded.right?.type !== "SequenceExpression" ||
      guarded.right.expressions.length !== (pending ? 3 : 2)) {
    throw new Error("MCP 轻量刷新守卫结构异常");
  }
  const active = guarded.left.left.name;
  const guard = source.slice(guarded.left.right.start, guarded.left.right.end);
  const toolsCall = guarded.right.expressions[0];
  const mentionCall = guarded.right.expressions.at(-1);
  const toolsText = source.slice(toolsCall.start, toolsCall.end);
  const mentionText = source.slice(mentionCall.start, mentionCall.end);
  if (!toolsText.includes("toolsAndAuthOnly") || !mentionText.includes("mention-discovery")) {
    throw new Error("MCP 轻量目录刷新调用结构异常");
  }

  const queryClient = source.slice(toolsCall.arguments[0].start, toolsCall.arguments[0].end);
  if (!queryClient.endsWith(".queryClient")) throw new Error("MCP queryClient 结构异常");
  const queryKey = objectProperty(toolsCall.arguments[1], "queryKey")?.value;
  if (queryKey?.type !== "ArrayExpression" || queryKey.elements.length !== 3 ||
      queryKey.elements[0]?.type !== "SpreadElement" ||
      queryKey.elements[0].argument.type !== "Identifier" ||
      queryKey.elements[1]?.type !== "Identifier" || staticValue(queryKey.elements[2]) !== "toolsAndAuthOnly") {
    throw new Error("MCP toolsAndAuthOnly query key 结构异常");
  }
  const queryBase = queryKey.elements[0].argument.name;
  const host = queryKey.elements[1].name;

  const installedText = source.slice(readyRefresh.alternate.start, readyRefresh.alternate.end);
  if (!pending && (!installedText.includes("installed-inventory") || !installedText.includes("installed"))) {
    throw new Error("MCP installed inventory 刷新结构异常");
  }
  if (pending) {
    const original = readyRefresh.alternate;
    const installedCall = original.type === "LogicalExpression" ? original.right : null;
    const pendingCall = readyRefresh.consequent.expressions[0].right;
    if (installedCall?.type !== "CallExpression" || installedCall.callee.name !==
        guarded.right.expressions[1].callee.name || installedCall.arguments.length !== 1 ||
        source.slice(installedCall.arguments[0].start, installedCall.arguments[0].end) !==
        source.slice(pendingCall.start, pendingCall.end)) {
      throw new Error("MCP installed inventory helper 调用结构异常");
    }
    const enclosing = [];
    walk(ast, node => {
      if (node.type === "FunctionDeclaration" && node.start < branch.start && node.end > branch.end) enclosing.push(node);
    });
    const owner = enclosing.sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
    inventoryOwner = owner;
    const helpers = [];
    if (owner) walk(owner, node => {
      if (node.type === "VariableDeclarator" && node.id.name === installedCall.callee.name &&
          node.init?.type === "ArrowFunctionExpression") helpers.push(node);
    }, { ownScope: true });
    const helperText = helpers.length === 1 ? source.slice(helpers[0].start, helpers[0].end) : "";
    if (!["installed-inventory", "installed", `${queryClient}`].every(term => helperText.includes(term)) ||
        !helperText.includes(`[2]===${host}`)) {
      throw new Error("MCP installed inventory helper 定义结构异常");
    }
  }
  const blanket = source.slice(scopedRefresh.consequent.start, scopedRefresh.consequent.end);
  if (!blanket.includes(`queryKey:[...${queryBase},${host}]`) || blanket.includes("refetchType")) {
    throw new Error("MCP Full blanket 刷新结构异常");
  }
  const threadRefresh = source.slice(scopedRefresh.alternate.start, scopedRefresh.alternate.end);
  if (!threadRefresh.includes(`${notification}.params.threadId`) || !threadRefresh.includes("`thread`")) {
    throw new Error("MCP thread 范围刷新结构异常");
  }

  return {
    expression,
    notification,
    timer,
    active,
    guard,
    toolsText,
    mentionText,
    queryClient,
    queryBase,
    host,
    readyText,
    globalText,
    installedText,
    threadRefresh,
    pending,
    callbackPrefix,
    inventoryRefresh,
    inventoryOwner,
  };
}

function count(source, value) {
  return source.split(value).length - 1;
}

function validatePatchedSource(source) {
  if (count(source, MARKER) !== 1) throw new Error(`${MARKER} 数量异常`);
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const branch = targetCase(ast, source);
  const branchText = source.slice(branch.start, branch.end);
  const blockBranch = branch.consequent[0].type === "BlockStatement";
  const refreshText = blockBranch
    ? (() => {
      const helper = nodes(ast, node => node.type === "VariableDeclarator" &&
        node.id?.type === "Identifier" && node.id.name === REFRESH_HELPER &&
        node.init?.type === "ArrowFunctionExpression");
      if (helper.length !== 1) throw new Error("MCP 共享刷新 helper 数量异常");
      return source.slice(helper[0].init.start, helper[0].init.end);
    })()
    : branchText;
  if (!refreshText.includes(MARKER) || !refreshText.includes(`},${REFRESH_DELAY_MS})`)) {
    throw new Error("MCP 刷新合并标记或时间窗口缺失");
  }
  if (!refreshText.includes("toolsAndAuthOnly") || !refreshText.includes("mention-discovery") ||
      !refreshText.includes("refetchType:`none`") || !refreshText.includes("===`full`")) {
    throw new Error("MCP 轻量刷新或 Full stale 规则缺失");
  }
  if (blockBranch && count(branchText, `${REFRESH_HELPER}()`) < 1) {
    throw new Error("MCP 块状通知未调用共享刷新 helper");
  }
  const calls = [];
  const callRoot = blockBranch ? ast : branch;
  walk(callRoot, (node) => {
    if (node.type === "CallExpression" && propertyName(node.callee) === "invalidateQueries") calls.push(node);
  });
  const staleOnly = calls.filter((call) => {
    const options = call.arguments[0];
    return staticValue(objectProperty(options, "refetchType")?.value) === "none";
  });
  if (staleOnly.length !== 1) throw new Error("MCP Full stale-only 调用数量异常");
}

function patchSource(source) {
  if (source.includes(MARKER)) {
    try {
      validatePatchedSource(source);
      return { status: "already-patched", source };
    } catch (error) {
      return { status: "unexpected-shape", source, reason: error.message };
    }
  }
  if (!source.includes("mcpServer/startupStatus/updated") ||
      !source.includes("toolsAndAuthOnly") || !source.includes("mention-discovery")) {
    return { status: "not-applicable", source };
  }
  try {
    const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    const branch = targetCase(ast, source);
    const shape = analyzeOriginal(source, branch, ast);
    if (shape.pending && source.includes("__codexMcpThreadReadyPending")) {
      throw new Error("MCP thread-ready pending binding 已存在但缺少补丁标记");
    }
    const fullStale = `${shape.queryClient}.invalidateQueries({queryKey:[...${shape.queryBase},${shape.host}],predicate:({queryKey:e})=>e.length===${shape.queryBase}.length+2&&e[${shape.queryBase}.length+1]===\`full\`,refetchType:\`none\`})${MARKER}`;
    const inventoryCapture = shape.pending ? "let __codexMcpRefreshInventory=__codexMcpThreadReadyPending;__codexMcpThreadReadyPending=!1;" : "";
    const schedule = `${shape.pending ? `${shape.readyText}&&(__codexMcpThreadReadyPending=!0,${shape.pending}),` : ""}${shape.timer}??=setTimeout(()=>{${shape.timer}=void 0;${inventoryCapture}${shape.callbackPrefix}${shape.active}&&(${shape.guard})&&(${shape.toolsText},${shape.inventoryRefresh ? `__codexMcpRefreshInventory&&${shape.inventoryRefresh},` : ""}${shape.mentionText},${fullStale})},${REFRESH_DELAY_MS})`;
    const globalOnly = `${shape.notification}.params.threadId==null&&(${shape.installedText})`;
    const replacement = `(${shape.readyText}||${shape.globalText})&&(${schedule}),${globalOnly},${shape.threadRefresh}`;
    let next = source.slice(0, shape.expression.start) + replacement + source.slice(shape.expression.end);
    if (shape.inventoryOwner) {
      const start = shape.inventoryOwner.body.start + 1;
      next = next.slice(0, start) + "let __codexMcpThreadReadyPending=!1;" + next.slice(start);
    }
    validatePatchedSource(next);
    return { status: "patched", source: next };
  } catch (error) {
    return { status: "unexpected-shape", source, reason: error.message };
  }
}

function targetDirectories(platform) {
  const requested = platform ? [platform] : PLATFORMS;
  return requested.map((item) => ({
    platform: item,
    path: path.join(SRC_DIR, item, "_asar", "webview", "assets"),
  })).filter((item) => fs.existsSync(item.path));
}

function verifyRspackInventory(source, owner, inventory, globalReady) {
  const inventoryCall = globalReady?.type === "LogicalExpression" && globalReady.operator === "&&" ? globalReady.right : null;
  if (inventoryCall?.type !== "CallExpression" || inventoryCall.callee.type !== "Identifier" || inventoryCall.arguments.length !== 1) {
    throw new Error("Rspack MCP 全局 inventory 调用漂移");
  }
  const binding = name => {
    const matches = nodes(owner.body, node => node.type === "VariableDeclarator" && node.id.name === name, { ownScope: true });
    if (matches.length !== 1) throw new Error("Rspack MCP inventory helper 缺失或不唯一");
    return matches[0].init;
  };
  const directName = inventoryCall.callee.name;
  const direct = binding(directName);
  const directText = source.slice(direct?.start, direct?.end);
  if (direct?.type !== "ArrowFunctionExpression" || !["installed-inventory", "installed"].every(term => directText.includes(term))) {
    throw new Error("Rspack MCP inventory helper 结构漂移");
  }
  if (inventory.callee.name === directName && inventory.arguments.length === 1) return;

  // 新版在会话就绪的 inventory 刷新外加了防抖。保留该调用及原取消逻辑。
  const deferred = binding(inventory.callee.name);
  const callback = deferred?.arguments?.[0];
  if (inventory.arguments.length !== 0 || deferred?.type !== "CallExpression" || callback?.type !== "ArrowFunctionExpression" ||
      deferred.arguments.length !== 2 || !(staticValue(deferred.arguments[1]) > 0) ||
      nodes(callback.body, node => node.type === "CallExpression" && node.callee.name === directName && node.arguments.length === 1).length !== 1 ||
      nodes(owner.body, node => node.type === "CallExpression" && propertyName(node.callee) === "cancel" && node.callee.object.name === inventory.callee.name).length !== 1) {
    throw new Error("Rspack MCP inventory 防抖结构漂移");
  }
}

function rspackOwner(ast, branch) {
  const owners = nodes(ast, node => node.type === "FunctionDeclaration" &&
    node.start < branch.start && node.end > branch.end);
  if (owners.length !== 1) {
    throw new Error(`Rspack MCP 通知处理函数数量异常（${owners.length}）`);
  }
  return owners[0];
}

function rspackBinding(owner, name) {
  const matches = nodes(owner.body, node => node.type === "VariableDeclarator" &&
    node.id?.type === "Identifier" && node.id.name === name, { ownScope: true });
  if (matches.length !== 1) {
    throw new Error(`Rspack MCP 通知绑定缺失或不唯一：${name}（${matches.length}）`);
  }
  return matches[0];
}

function booleanValue(node) {
  if (node?.type === "Literal" && typeof node.value === "boolean") return node.value;
  if (node?.type === "UnaryExpression" && node.operator === "!" && node.argument?.type === "Literal") {
    if (node.argument.value === 0) return true;
    if (node.argument.value === 1) return false;
  }
  return undefined;
}

function verifyRspackRefreshHelper(source, owner, name, queryClient) {
  const declaration = rspackBinding(owner, name);
  const helper = declaration.init;
  if (helper?.type !== "ArrowFunctionExpression" || helper.params.length !== 1 ||
      helper.params[0].type !== "Identifier") {
    throw new Error("Rspack MCP 刷新 helper 结构异常");
  }
  const body = helper.body.type === "BlockStatement" && helper.body.body.length === 1 &&
    helper.body.body[0].type === "ExpressionStatement"
    ? helper.body.body[0].expression : helper.body;
  if (body?.type !== "CallExpression" || body.arguments.length !== 3 ||
      source.slice(body.arguments[0].start, body.arguments[0].end) !== queryClient ||
      booleanValue(objectProperty(body.arguments[2], "cancelRefetch")?.value) !== false) {
    throw new Error("Rspack MCP 刷新 helper 参数结构异常");
  }
  const queryKey = objectProperty(body.arguments[1], "queryKey")?.value;
  if (queryKey?.type !== "Identifier" || queryKey.name !== helper.params[0].name) {
    throw new Error("Rspack MCP 刷新 helper queryKey 结构异常");
  }
}

function patchRspackBlockSource(source, ast, branch, block) {
  const text = node => source.slice(node.start, node.end);
  const compare = (node, operator, value, identifier) => node?.type === "BinaryExpression" &&
    node.operator === operator &&
    ((staticValue(node.left) === value && node.right?.type === "Identifier" &&
      node.right.name === identifier) ||
      (staticValue(node.right) === value && node.left?.type === "Identifier" &&
        node.left.name === identifier));
  const statements = block.body;
  if (statements.length !== 6) throw new Error("Rspack MCP 块状通知语句数量异常");

  if (statements[0].type !== "ExpressionStatement" ||
      !text(statements[0].expression).includes(".params") ||
      !text(statements[0].expression).includes("?.")) {
    throw new Error("Rspack MCP 块状认证前置 hook 结构异常");
  }
  const hookText = text(statements[0].expression);

  const paramsDeclaration = statements[1];
  const paramsPattern = paramsDeclaration.type === "VariableDeclaration" &&
    paramsDeclaration.declarations.length === 1 ? paramsDeclaration.declarations[0] : null;
  if (paramsPattern?.id.type !== "ObjectPattern" || paramsPattern.init?.type !== "MemberExpression" ||
      paramsPattern.init.computed || propertyName(paramsPattern.init) !== "params" ||
      paramsPattern.init.object?.type !== "Identifier") {
    throw new Error("Rspack MCP 块状通知参数解构结构异常");
  }
  const fields = {};
  for (const property of paramsPattern.id.properties) {
    if (property.type !== "Property" || property.computed || property.key?.type !== "Identifier" ||
        property.value?.type !== "Identifier") {
      throw new Error("Rspack MCP 块状通知字段结构异常");
    }
    fields[property.key.name] = property.value.name;
  }
  if (Object.keys(fields).sort().join(",") !== "name,status,threadId") {
    throw new Error("Rspack MCP 块状通知字段集合异常");
  }

  const starting = statements[2];
  if (starting.type !== "IfStatement" || !compare(starting.test, "===", "starting", fields.status) ||
      starting.consequent?.type !== "BreakStatement" || starting.alternate != null) {
    throw new Error("Rspack MCP 块状 starting 分支结构异常");
  }

  const globalBranch = statements[3];
  if (globalBranch.type !== "IfStatement" || !compare(globalBranch.test, "==", null, fields.threadId) ||
      globalBranch.alternate != null || globalBranch.consequent?.type !== "BlockStatement" ||
      globalBranch.consequent.body.length !== 2) {
    throw new Error("Rspack MCP 块状 global 分支结构异常");
  }
  const globalBody = globalBranch.consequent.body;
  const globalSequence = globalBody[0].type === "ExpressionStatement" ? globalBody[0].expression : null;
  const globalReady = globalSequence?.type === "SequenceExpression" &&
    globalSequence.expressions.length === 2 ? globalSequence.expressions[0] : null;
  const blanket = globalSequence?.type === "SequenceExpression" &&
    globalSequence.expressions.length === 2 ? globalSequence.expressions[1] : null;
  if (globalReady?.type !== "LogicalExpression" || globalReady.operator !== "&&" ||
      !compare(globalReady.left, "===", "ready", fields.status) ||
      globalReady.right?.type !== "CallExpression" || globalReady.right.callee?.type !== "Identifier") {
    throw new Error("Rspack MCP 块状 global ready inventory 结构异常");
  }
  if (blanket?.type !== "CallExpression" || blanket.callee?.type !== "Identifier" ||
      blanket.arguments.length !== 1 || blanket.arguments[0]?.type !== "Identifier" ||
      globalBody[1].type !== "BreakStatement") {
    throw new Error("Rspack MCP 块状 global Full 刷新结构异常");
  }
  const refreshName = blanket.callee.name;
  const base = blanket.arguments[0].name;

  const main = statements[4].type === "ExpressionStatement" ? statements[4].expression : null;
  if (main?.type !== "SequenceExpression" || main.expressions.length !== 3) {
    throw new Error("Rspack MCP 块状通知主表达式结构异常");
  }
  const readyLogical = main.expressions[0];
  if (readyLogical?.type !== "LogicalExpression" || readyLogical.operator !== "&&" ||
      !compare(readyLogical.left, "===", "ready", fields.status) ||
      readyLogical.right?.type !== "SequenceExpression" || readyLogical.right.expressions.length !== 2) {
    throw new Error("Rspack MCP 块状 ready 分支结构异常");
  }
  const [accumulation, timerLogical] = readyLogical.right.expressions;
  if (accumulation.type !== "AssignmentExpression" || accumulation.operator !== "=" ||
      accumulation.left?.type !== "Identifier" || accumulation.right?.type !== "LogicalExpression" ||
      accumulation.right.operator !== "||" || accumulation.right.left?.type !== "Identifier" ||
      accumulation.right.left.name !== accumulation.left.name) {
    throw new Error("Rspack MCP 块状 inventory 累积结构异常");
  }
  if (timerLogical.type !== "LogicalExpression" || timerLogical.operator !== "&&" ||
      timerLogical.left?.type !== "BinaryExpression" || timerLogical.left.operator !== "==" ||
      timerLogical.left.left?.type !== "Literal" || timerLogical.left.left.value !== null ||
      timerLogical.left.right?.type !== "Identifier" ||
      timerLogical.right?.type !== "AssignmentExpression" || timerLogical.right.operator !== "=" ||
      timerLogical.right.left?.type !== "Identifier" ||
      timerLogical.right.left.name !== timerLogical.left.right.name ||
      timerLogical.right.right?.type !== "CallExpression" ||
      timerLogical.right.right.callee?.type !== "Identifier" ||
      timerLogical.right.right.callee.name !== "setTimeout" ||
      timerLogical.right.right.arguments.length !== 2 ||
      staticValue(timerLogical.right.right.arguments[1]) !== 0) {
    throw new Error("Rspack MCP 块状 ready 计时器结构异常");
  }
  const readyTimer = timerLogical.right.left.name;
  const zeroCallback = timerLogical.right.right.arguments[0];
  if (zeroCallback?.type !== "ArrowFunctionExpression" || zeroCallback.body?.type !== "BlockStatement" ||
      zeroCallback.body.body.length !== 1 || zeroCallback.body.body[0].type !== "ExpressionStatement" ||
      zeroCallback.body.body[0].expression.type !== "SequenceExpression" ||
      zeroCallback.body.body[0].expression.expressions.length !== 2) {
    throw new Error("Rspack MCP 块状 ready 回调结构异常");
  }
  const [timerClear, zeroGuard] = zeroCallback.body.body[0].expression.expressions;
  if (timerClear.type !== "AssignmentExpression" || timerClear.operator !== "=" ||
      timerClear.left?.name !== readyTimer ||
      timerClear.right?.type !== "UnaryExpression" || timerClear.right.operator !== "void" ||
      staticValue(timerClear.right.argument) !== 0) {
    throw new Error("Rspack MCP 块状 ready 计时器清理结构异常");
  }
  const zeroWork = zeroGuard?.type === "LogicalExpression" && zeroGuard.operator === "&&"
    ? zeroGuard.right : null;
  if (zeroGuard?.left?.type !== "CallExpression" || zeroGuard.left.callee?.type !== "Identifier" ||
      zeroGuard.left.arguments.length !== 0 || zeroWork?.type !== "SequenceExpression" ||
      zeroWork.expressions.length !== 2) {
    throw new Error("Rspack MCP 块状 ready 回调守卫结构异常");
  }
  const inventoryTrigger = zeroWork.expressions[0];
  const mentionCall = zeroWork.expressions[1];
  let inventoryTriggerCall = null;
  if (inventoryTrigger.type === "CallExpression" && inventoryTrigger.callee?.type === "Identifier") {
    inventoryTriggerCall = inventoryTrigger;
  } else if (inventoryTrigger.type === "LogicalExpression" && inventoryTrigger.operator === "&&" &&
      inventoryTrigger.right?.type === "CallExpression" &&
      inventoryTrigger.right.callee?.type === "Identifier") {
    inventoryTriggerCall = inventoryTrigger.right;
  }
  if (!inventoryTriggerCall || inventoryTriggerCall.arguments.length !== 0) {
    throw new Error("Rspack MCP 块状 inventory 触发结构异常");
  }
  if (mentionCall.type !== "CallExpression" || mentionCall.callee?.type !== "Identifier" ||
      mentionCall.callee.name !== refreshName || mentionCall.arguments.length !== 1 ||
      mentionCall.arguments[0].type !== "ArrayExpression" ||
      mentionCall.arguments[0].elements.length !== 2 ||
      mentionCall.arguments[0].elements[0]?.type !== "SpreadElement" ||
      mentionCall.arguments[0].elements[0].argument?.type !== "Identifier" ||
      mentionCall.arguments[0].elements[0].argument.name !== base ||
      staticValue(mentionCall.arguments[0].elements[1]) !== "mention-discovery") {
    throw new Error("Rspack MCP 块状 mention 刷新调用结构异常");
  }

  const threadAdd = main.expressions[1];
  if (threadAdd.type !== "CallExpression" || threadAdd.callee?.type !== "MemberExpression" ||
      propertyName(threadAdd.callee) !== "add" || threadAdd.arguments.length !== 1 ||
      threadAdd.arguments[0]?.type !== "Identifier" ||
      threadAdd.arguments[0].name !== fields.threadId) {
    throw new Error("Rspack MCP 块状 thread 累积结构异常");
  }
  const threadLogical = main.expressions[2];
  if (threadLogical?.type !== "LogicalExpression" || threadLogical.operator !== "&&" ||
      threadLogical.left?.type !== "BinaryExpression" || threadLogical.left.operator !== "==" ||
      threadLogical.left.left?.type !== "Literal" || threadLogical.left.left.value !== null ||
      threadLogical.left.right?.type !== "Identifier" ||
      threadLogical.right?.type !== "AssignmentExpression" || threadLogical.right.operator !== "=" ||
      threadLogical.right.left?.type !== "Identifier" ||
      threadLogical.right.left.name !== threadLogical.left.right.name ||
      threadLogical.right.right?.type !== "CallExpression" ||
      threadLogical.right.right.callee?.name !== "setTimeout" ||
      threadLogical.right.right.arguments.length !== 2 ||
      staticValue(threadLogical.right.right.arguments[1]) !== 0) {
    throw new Error("Rspack MCP 块状 thread 刷新计时器结构异常");
  }
  const threadCallback = threadLogical.right.right.arguments[0];
  if (threadCallback?.type !== "ArrowFunctionExpression" ||
      threadCallback.body?.type !== "BlockStatement") {
    throw new Error("Rspack MCP 块状 thread 回调结构异常");
  }
  const threadInvalidations = nodes(threadCallback.body, node => node.type === "CallExpression" &&
    propertyName(node.callee) === "invalidateQueries");
  if (threadInvalidations.length !== 1) {
    throw new Error("Rspack MCP 块状 thread 失效调用结构异常");
  }
  const threadInvalidation = threadInvalidations[0];
  const threadOptions = threadInvalidation.arguments[0];
  const threadKey = objectProperty(threadOptions, "queryKey")?.value;
  if (threadOptions?.type !== "ObjectExpression" || threadKey?.type !== "ArrayExpression" ||
      threadKey.elements.length !== 2 || threadKey.elements[0]?.type !== "SpreadElement" ||
      threadKey.elements[0].argument?.type !== "Identifier" ||
      threadKey.elements[0].argument.name !== base ||
      staticValue(threadKey.elements[1]) !== "thread") {
    throw new Error("Rspack MCP 块状 thread queryKey 结构异常");
  }
  const queryClient = text(threadInvalidation.callee.object);
  if (!/^[A-Za-z_$][\w$]*\.queryClient$/.test(queryClient)) {
    throw new Error("Rspack MCP 块状 queryClient 结构异常");
  }

  const owner = rspackOwner(ast, branch);
  const baseDeclaration = rspackBinding(owner, base);
  if (baseDeclaration.init?.type !== "ArrayExpression" || baseDeclaration.init.elements.length !== 2 ||
      baseDeclaration.init.elements[0]?.type !== "SpreadElement" ||
      baseDeclaration.init.elements[1]?.type !== "Identifier" ||
      baseDeclaration.init.elements[1].name !== owner.params[1]?.name) {
    throw new Error("Rspack MCP 块状基础 queryKey 结构异常");
  }
  verifyRspackRefreshHelper(source, owner, refreshName, queryClient);
  verifyRspackInventory(source, owner, inventoryTriggerCall, globalReady);
  rspackBinding(owner, readyTimer);
  rspackBinding(owner, threadLogical.right.left.name);
  if (source.includes(REFRESH_TIMER_VAR) || source.includes(REFRESH_HELPER)) {
    throw new Error("Rspack MCP 刷新计时器已存在但缺少补丁标记");
  }

  const guardText = text(zeroGuard.left);
  const toolsCall = `${refreshName}([...${base},\`toolsAndAuthOnly\`])`;
  const mentionText = text(mentionCall);
  const fullStale = `${queryClient}.invalidateQueries({queryKey:[...${base}],predicate:({queryKey:e})=>e.length===${base}.length+1&&e[${base}.length]===\`full\`,refetchType:\`none\`})${MARKER}`;
  const helper = `${REFRESH_HELPER}=()=>{${REFRESH_TIMER_VAR}??=setTimeout(()=>{${REFRESH_TIMER_VAR}=void 0;${guardText}&&(${toolsCall},${mentionText},${fullStale})},${REFRESH_DELAY_MS})}`;
  const scheduleCall = `${REFRESH_HELPER}()`;

  const edits = [
    { start: owner.body.start + 1, end: owner.body.start + 1, replacement: `let ${REFRESH_TIMER_VAR},${helper};` },
    { start: zeroWork.start, end: zeroWork.end, replacement: text(inventoryTrigger) },
    { start: readyLogical.right.end, end: readyLogical.right.end, replacement: `,${scheduleCall}` },
    { start: blanket.start, end: blanket.end, replacement: scheduleCall },
  ].sort((left, right) => right.start - left.start);
  let next = source;
  for (const edit of edits) next = next.slice(0, edit.start) + edit.replacement + next.slice(edit.end);
  for (const [name, preserved] of [
    ["认证前置 hook", hookText],
    ["inventory 累积", text(accumulation)],
    ["inventory 触发", text(inventoryTrigger)],
    ["global inventory", text(globalReady.right)],
    ["thread 范围刷新", text(threadInvalidation)],
  ]) {
    if (!next.includes(preserved)) {
      throw new Error(`Rspack MCP 块状通知保留逻辑缺失：${name}（${preserved.slice(0, 160)}）`);
    }
  }
  const patchedAst = parse(next, { ecmaVersion: "latest", sourceType: "module" });
  const patchedBranch = targetCase(patchedAst, next);
  const immediateBlanket = nodes(patchedBranch, node => node.type === "CallExpression" &&
    node.callee?.type === "Identifier" && node.callee.name === refreshName &&
    node.arguments.length === 1 && node.arguments[0]?.type === "Identifier" &&
    node.arguments[0].name === base);
  if (immediateBlanket.length) throw new Error("Rspack MCP 原始 Full 立即刷新仍存在");
  validatePatchedSource(next);
  return { status: "patched", source: next };
}

function patchRspackThreePartSource(source, ast, branch, sequence) {
  const [hook, ready, scoped] = sequence.expressions;
  if (ready.type !== "ConditionalExpression" || scoped.type !== "ConditionalExpression") {
    throw new Error("Rspack MCP 三段通知条件结构异常");
  }
  const text = node => source.slice(node.start, node.end);
  const readyText = text(ready.test);
  const notification = readyText.match(/([A-Za-z_$][\w$]*)\.params\.status/)?.[1];
  if (!notification || !readyText.includes("params.threadId") || !readyText.includes("ready")) {
    throw new Error("Rspack MCP thread ready 条件结构异常");
  }

  const scheduled = ready.consequent?.type === "SequenceExpression"
    ? ready.consequent.expressions[1] : null;
  const timerGuard = scheduled?.type === "LogicalExpression" && scheduled.operator === "&&"
    ? scheduled.left : null;
  const assignment = scheduled?.right;
  const timeout = assignment?.right;
  const callback = timeout?.arguments?.[0];
  if (!timerGuard || assignment?.type !== "AssignmentExpression" ||
      assignment.left?.type !== "Identifier" || timeout?.type !== "CallExpression" ||
      timeout.callee?.type !== "Identifier" || timeout.callee.name !== "setTimeout" ||
      staticValue(timeout.arguments[1]) !== 0 ||
      callback?.type !== "ArrowFunctionExpression" || callback.body?.type !== "BlockStatement") {
    throw new Error("Rspack MCP 三段刷新计时器结构异常");
  }

  const callbackWork = callback.body.body.at(-1)?.type === "ExpressionStatement"
    ? callback.body.body.at(-1).expression : null;
  if (callbackWork?.type !== "SequenceExpression" || callbackWork.expressions.length !== 2) {
    throw new Error("Rspack MCP 三段刷新回调结构异常");
  }
  const guarded = callbackWork.expressions[1];
  if (guarded?.type !== "LogicalExpression" || guarded.operator !== "&&" ||
      guarded.left?.type !== "CallExpression" || guarded.left.callee?.type !== "Identifier" ||
      guarded.right?.type !== "SequenceExpression" || guarded.right.expressions.length !== 2) {
    throw new Error("Rspack MCP 三段刷新守卫结构异常");
  }
  const inventoryTrigger = guarded.right.expressions[0];
  const mentionCall = guarded.right.expressions[1];
  if (mentionCall?.type !== "CallExpression" ||
      mentionCall.callee?.type !== "Identifier" || mentionCall.arguments.length !== 1 ||
      !text(mentionCall.arguments[0]).includes("mention-discovery")) {
    throw new Error("Rspack MCP 三段轻量刷新调用结构异常");
  }

  // 26.1209 在 inventory 防抖触发前增加了认证前置条件，该表达式必须原样保留。
  const inventoryName = inventoryTrigger?.type === "CallExpression"
    && inventoryTrigger.callee?.type === "Identifier"
    && inventoryTrigger.arguments.length === 0
    ? inventoryTrigger.callee.name
    : inventoryTrigger?.type === "LogicalExpression"
      && inventoryTrigger.operator === "&&"
      && inventoryTrigger.right?.type === "CallExpression"
      && inventoryTrigger.right.callee?.type === "Identifier"
      && inventoryTrigger.right.arguments.length === 0
      ? inventoryTrigger.right.callee.name
      : null;
  if (!inventoryName) throw new Error("Rspack MCP 三段 inventory 触发结构异常");

  const mentionKey = mentionCall.arguments[0];
  if (mentionKey?.type !== "ArrayExpression" || mentionKey.elements.length !== 3 ||
      mentionKey.elements[0]?.type !== "SpreadElement" ||
      mentionKey.elements[1]?.type !== "Identifier") {
    throw new Error("Rspack MCP 三段轻量 query key 结构异常");
  }
  const base = text(mentionKey.elements[0].argument);
  const host = text(mentionKey.elements[1]);
  const refreshName = mentionCall.callee.name;
  const scopedText = text(scoped.test);

  const globalReady = ready.alternate;
  if (globalReady?.type !== "LogicalExpression" || globalReady.operator !== "&&" ||
      globalReady.right?.type !== "CallExpression" || globalReady.right.callee?.type !== "Identifier") {
    throw new Error("Rspack MCP global ready inventory 结构异常");
  }
  const globalReadyTest = text(globalReady.left);
  const globalInventoryCall = text(globalReady.right);
  const directInventoryName = globalReady.right.callee.name;

  const accumulation = ready.consequent.expressions[0];
  if (accumulation?.type !== "AssignmentExpression" || accumulation.operator !== "=" ||
      accumulation.left?.type !== "Identifier" ||
      accumulation.right?.type !== "LogicalExpression" || accumulation.right.operator !== "||" ||
      accumulation.right.left?.type !== "Identifier" ||
      accumulation.right.left.name !== accumulation.left.name) {
    throw new Error("Rspack MCP inventory 累积结构异常");
  }
  const inventoryState = accumulation.left.name;

  const clientReferences = nodes(scoped.alternate, node => node.type === "MemberExpression" &&
    propertyName(node) === "queryClient")
    .map(node => text(node));
  const queryClient = [...new Set(clientReferences)].find(value => /^\w+\.queryClient$/.test(value));
  if (!queryClient) throw new Error("Rspack MCP 三段 queryClient 结构异常");

  const owner = rspackOwner(ast, branch);
  const stateBinding = rspackBinding(owner, inventoryState);
  const activeBinding = rspackBinding(owner, guarded.left.callee.name);
  const refreshBinding = rspackBinding(owner, refreshName);
  const deferredInventoryBinding = rspackBinding(owner, inventoryName);
  const directInventoryBinding = rspackBinding(owner, directInventoryName);
  const activeText = source.slice(activeBinding.init.start, activeBinding.init.end);
  const refreshText = source.slice(refreshBinding.init.start, refreshBinding.init.end);
  const deferredText = source.slice(deferredInventoryBinding.init.start,
    deferredInventoryBinding.init.end);
  const directText = source.slice(directInventoryBinding.init.start, directInventoryBinding.init.end);
  const failedHelpers = [
    source.slice(stateBinding.init.start, stateBinding.init.end) === "!1" ? null : "inventory state",
    activeText.includes("()=>") ? null : "active guard",
    refreshText.includes(queryClient) && refreshText.includes("queryKey") &&
      refreshText.includes("cancelRefetch:")
      ? null : "query refresh",
    deferredText.includes("=>") && deferredText.includes(inventoryState) &&
      deferredText.includes(`${directInventoryName}(`) ? null : "deferred inventory",
    nodes(owner.body, node => node.type === "CallExpression"
      && propertyName(node.callee) === "cancel"
      && node.callee.object?.name === inventoryName).length === 1
      ? null : "inventory cancel",
    ["installed-inventory", "installed"].every(term => directText.includes(term))
      ? null : "direct inventory",
  ].filter(Boolean);
  if (failedHelpers.length) {
    throw new Error(`Rspack MCP 三段辅助函数结构异常：${failedHelpers.join("、")}`);
  }
  if (source.includes("__codexMcpThreadReadyPending")) {
    throw new Error("Rspack MCP thread-ready pending binding 已存在但缺少补丁标记");
  }

  const timer = assignment.left.name;
  const toolsKey = `[...${base},${host},\`toolsAndAuthOnly\`]`;
  const toolsCall = `${refreshName}(${toolsKey})`;
  const fullStale = `${queryClient}.invalidateQueries({queryKey:[...${base},${host}],predicate:({queryKey:e})=>e.length===${base}.length+2&&e[${base}.length+1]===\`full\`,refetchType:\`none\`})${MARKER}`;
  const schedule = `(${readyText}||${scopedText})&&(${readyText}&&(${text(accumulation)},__codexMcpThreadReadyPending=!0),${timer}??=setTimeout(()=>{${timer}=void 0;let __codexReady=__codexMcpThreadReadyPending;__codexMcpThreadReadyPending=!1;${text(guarded.left)}&&(${toolsCall},__codexReady&&${text(inventoryTrigger)},${text(mentionCall)},${fullStale})},${REFRESH_DELAY_MS}))`;
  const globalInventoryTest = `null==${notification}.params.threadId&&${globalReadyTest}`;
  const replacement = `${text(hook)},${schedule},${globalInventoryTest}&&${globalInventoryCall},${text(scoped.alternate)}`;
  let next = source.slice(0, sequence.start) + replacement + source.slice(sequence.end);
  for (const [name, preserved] of [
    ["认证前置 hook", text(hook)],
    ["inventory 触发", text(inventoryTrigger)],
    ["global inventory", globalInventoryCall],
    ["thread 范围刷新", text(scoped.alternate)],
  ]) {
    if (!next.includes(preserved)) {
      throw new Error(`Rspack MCP 三段通知保留逻辑缺失：${name}（${preserved.slice(0, 160)}）`);
    }
  }
  next = next.slice(0, owner.body.start + 1) +
    "let __codexMcpThreadReadyPending=!1;" + next.slice(owner.body.start + 1);
  validatePatchedSource(next);
  return { status: "patched", source: next };
}

function patchRspackSource(source) {
  if (source.includes(MARKER)) { validatePatchedSource(source); return { status: "already-patched", source }; }
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const branch = targetCase(ast, source);
  const first = branch.consequent[0];
  if (first.type === "BlockStatement") return patchRspackBlockSource(source, ast, branch, first);
  if (first.type !== "ExpressionStatement") throw new Error("Rspack MCP 通知分支结构漂移");
  const sequence = first.expression;
  if (sequence.type !== "SequenceExpression") throw new Error("Rspack MCP 通知表达式漂移");
  if (sequence.expressions.length === 3) return patchRspackThreePartSource(source, ast, branch, sequence);
  if (sequence.expressions.length !== 2) throw new Error("Rspack MCP 通知表达式漂移");
  const [ready, scoped] = sequence.expressions;
  const text = node => source.slice(node.start, node.end);
  const notification = text(ready.test).match(/([\w$]+)\.params\.status/)?.[1];
  const scheduled = ready.consequent?.expressions?.[1];
  const timerGuard = scheduled?.type === "LogicalExpression" && scheduled.operator === "&&" ? scheduled.left : null;
  const assignment = scheduled?.right;
  const timeout = assignment?.right;
  if (!notification || timerGuard?.type !== "BinaryExpression" || timeout?.callee?.name !== "setTimeout"
    || staticValue(timeout.arguments[1]) !== 0 || assignment.left.type !== "Identifier") throw new Error("Rspack MCP 刷新计时器漂移");
  const callback = timeout.arguments[0];
  const work = callback.body.body.at(-1)?.expression;
  const guarded = work?.expressions?.at(-1);
  const calls = guarded?.right?.expressions;
  if (calls?.length !== 2 || !text(calls[1]).includes("mention-discovery")) throw new Error("Rspack MCP 刷新回调漂移");
  const inventory = calls[0], mention = calls[1];
  const queryKey = objectProperty(mention.arguments[1], "queryKey")?.value;
  if (inventory.type !== "CallExpression" || inventory.callee.type !== "Identifier" || queryKey?.elements.length !== 3
    || queryKey.elements[0]?.type !== "SpreadElement" || queryKey.elements[1]?.type !== "Identifier") throw new Error("Rspack MCP 目录调用漂移");
  const queryClient = text(mention.arguments[0]), base = text(queryKey.elements[0].argument), host = text(queryKey.elements[1]);
  const refresh = `(${text(mention.callee)})`;
  const light = `${refresh}(${queryClient},{queryKey:[...${base},${host},\`toolsAndAuthOnly\`],exact:!0},{cancelRefetch:!1})`;
  const full = `${queryClient}.invalidateQueries({queryKey:[...${base},${host}],predicate:({queryKey:e})=>e.length===${base}.length+2&&e[${base}.length+1]===\`full\`,refetchType:\`none\`})${MARKER}`;
  const owner = [];
  walk(ast, node => { if (node.type === "FunctionDeclaration" && node.start < branch.start && node.end > branch.end) owner.push(node); });
  const fn = owner.sort((a,b) => a.end-a.start-(b.end-b.start))[0];
  if (!fn || scoped.type !== "ConditionalExpression" || !text(scoped.consequent).includes(`queryKey:[...${base},${host}]`)) throw new Error("Rspack MCP 全局刷新漂移");
  verifyRspackInventory(source, fn, inventory, ready.alternate);
  const readyCapture = ready.consequent.expressions[0];
  const callbackPrefix = source.slice(callback.body.start + 1, guarded.start);
  const replacement = `(${text(ready.test)}||${text(scoped.test)})&&(${text(ready.test)}&&(__codexMcpThreadReadyPending=!0,${text(readyCapture)}),${text(assignment.left)}??=setTimeout(()=>{let __codexReady=__codexMcpThreadReadyPending;__codexMcpThreadReadyPending=!1;${callbackPrefix}${text(guarded.left)}&&(${light},__codexReady&&${text(inventory)},${text(mention)},${full})},${REFRESH_DELAY_MS})),${notification}.params.threadId==null&&(${text(ready.alternate)}),${text(scoped.alternate)}`;
  let next = source.slice(0, sequence.start) + replacement + source.slice(sequence.end);
  next = next.slice(0, fn.body.start+1) + "let __codexMcpThreadReadyPending=!1;" + next.slice(fn.body.start+1);
  validatePatchedSource(next);
  return { status: "patched", source: next };
}

function patchRspack(directory, check) {
  const targets = findFrontendModules(directory, { all: ["mcpServer/startupStatus/updated", "mention-discovery", "toolsAndAuthOnly"],
    test: source => { try { targetCase(parse(source, { ecmaVersion: "latest", sourceType: "module" }), source); return true; } catch { return false; } } });
  if (!targets.length || new Set(targets.map(target => target.id)).size !== 1) throw new Error("Rspack MCP 状态模块不唯一");
  const plans = targets.map(target => ({ target, result: patchRspackSource(target.source) }));
  for (const { target, result } of plans) if (!check && result.status === "patched") fs.writeFileSync(target.file, replaceFrontendModule(target, result.source), "utf8");
  console.log(`  [ok] Rspack MCP 250ms 轻量刷新与 Full stale 已核对${check ? "；dry-run" : ""}`);
}

function main() {
  const args = process.argv.slice(2);
  const platform = args.find((arg) => PLATFORMS.includes(arg));
  const check = args.includes("--check");
  const directories = targetDirectories(platform);
  let failed = 0;
  let patched = 0;
  for (const directory of directories) {
    try {
      if (isRspackFrontend(directory.path)) { patchRspack(directory.path, check); continue; }
      const results = frontendFiles(directory.path)
        .map(file => ({ name: path.basename(file), path: file }))
        .map((file) => ({ ...file, source: fs.readFileSync(file.path, "utf8") }))
        .map((file) => ({ file, result: patchSource(file.source) }))
        .filter((item) => item.result.status !== "not-applicable");
      if (results.length !== 1) throw new Error(`MCP 状态 Bundle 数量异常（${results.length}）`);
      const target = results[0];
      if (target.result.status === "unexpected-shape") throw new Error(target.result.reason);
      console.log(`  [${directory.platform}] ${relPath(target.file.path)}`);
      if (target.result.status === "already-patched") {
        console.log("    [ok] MCP 启动状态刷新已治理");
      } else if (check) {
        console.log("    [ok] MCP 启动状态刷新结构已核对；dry-run 未写文件");
      } else {
        fs.writeFileSync(target.file.path, target.result.source, "utf8");
        patched++;
        console.log("    [ok] 已合并轻量刷新并阻止后台 Full 目录立即重拉");
      }
    } catch (error) {
      console.error(`  [x] ${directory.platform}: ${error.message}`);
      failed++;
    }
  }
  if (!directories.length) {
    console.error("  [x] 缺少目标平台界面资源");
    failed++;
  }
  if (failed) process.exitCode = 1;
  else console.log(`  [ok] ${patched} platform bundle(s) patched`);
}

if (require.main === module) main();
module.exports = { MARKER, REFRESH_DELAY_MS, patchSource, patchRspackSource };
