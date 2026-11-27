#!/usr/bin/env node
/**
 * 补齐 API-key 模式的首页导航记录。
 *
 * 上游的读取端会使用 auth:apikey 查找最近位置，但写入端同时受
 * 新导航模式和 ChatGPT capability 限制，导致 API-key 下从不写入。
 * 官方公共首页恢复函数也只在 ChatGPT capability 可用时保持当前首页位置；
 * API-key 因而会把仍在使用的当前会话判为不可恢复并回退到空的 `/` 路由。
 * 这里让 auth:apikey 仅在请求 home 且当前位置仍属于 home 时复用官方短路，
 * 离开首页后仍由官方记录恢复逻辑处理，不再逐个修改具体按钮入口。
 * 补丁不开启 ChatGPT 账户能力，也不改变其他认证方式或其他导航区域。
 */
const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("acorn");
const { applyEdits, literal, nodes, unique } = require("./patch-ast-util");
const { SRC_DIR, relPath } = require("./patch-util");
const { isRspackFrontend, findFrontendModules } = require("./rspack-util");

const MARKER = "/* Codex：API-key 首页使用官方记录器。 */";
const BROKEN_TRACKER_MARKER = "/* Codex：API-key 首页记录真实会话。 */";
const INVALID_TRACKER_MARKER = "/* Codex：API-key 首页恢复写入。 */";
const HOME_CURRENT_MARKER = "/* Codex：API-key 首页保持当前位置。 */";
const HOME_STATE_MARKER = "/* Codex：API-key 首页保持当前。 */";
const HOME_RESTORE_MARKER = "/* Codex：API-key 首页从其他页面恢复会话。 */";
const LEGACY_MARKERS = [
  "/* Codex：API-key 当前首页保持会话。 */",
  "/* Codex：API-key 首页恢复最近会话。 */",
  "/* Codex：API-key 首页保持状态会话。 */",
];
const PLATFORMS = ["mac-arm64", "mac-x64", "win", "unix"];

function propertyName(property) {
  if (property?.type !== "Property") return null;
  if (!property.computed && property.key.type === "Identifier") return property.key.name;
  return literal(property.key);
}

function objectBinding(pattern, name) {
  const property = pattern.properties.find(item => propertyName(item) === name);
  return property?.value?.type === "Identifier" ? property.value.name : null;
}

function optionBinding(pattern, name) {
  const property = pattern.properties.find(item => propertyName(item) === name);
  if (property?.value?.type === "Identifier") return property.value.name;
  return property?.value?.type === "AssignmentPattern" && property.value.left?.type === "Identifier"
    ? property.value.left.name : null;
}

function memberName(node) {
  if (node?.type === "ChainExpression") node = node.expression;
  if (node?.type !== "MemberExpression") return null;
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  return literal(node.property);
}

function memberRoot(node) {
  let current = node;
  while (current?.type === "MemberExpression" || current?.type === "ChainExpression") {
    current = current.type === "ChainExpression" ? current.expression : current.object;
  }
  return current?.type === "Identifier" ? current.name : null;
}

function isTrue(node) {
  return literal(node) === true || node?.type === "UnaryExpression" &&
    node.operator === "!" && literal(node.argument) === 0;
}

function returnsTrue(node) {
  if (node?.type === "ReturnStatement") return isTrue(node.argument);
  return node?.type === "BlockStatement" && node.body.length === 1 &&
    node.body[0].type === "ReturnStatement" && isTrue(node.body[0].argument);
}

function equalityWithIdentifier(node, identifier) {
  if (node?.type !== "BinaryExpression" || !["===", "=="].includes(node.operator)) return null;
  if (node.left?.type === "Identifier" && node.left.name === identifier) return node.right;
  if (node.right?.type === "Identifier" && node.right.name === identifier) return node.left;
  return null;
}

function isNotNullComparison(node, identifier) {
  if (node?.type !== "BinaryExpression" || !["!=", "!=="].includes(node.operator)) return false;
  return (node.left?.type === "Identifier" && node.left.name === identifier &&
    literal(node.right) === null) ||
    (node.right?.type === "Identifier" && node.right.name === identifier &&
    literal(node.left) === null);
}

function firstAndOperand(node) {
  let current = node;
  while (current?.type === "LogicalExpression" && current.operator === "&&") current = current.left;
  return current;
}

function logicalOperands(node, operator) {
  if (node?.type !== "LogicalExpression" || node.operator !== operator) return [node];
  return [...logicalOperands(node.left, operator), ...logicalOperands(node.right, operator)];
}

function comparison(node, identifier, value) {
  if (node?.type !== "BinaryExpression" || !["===", "=="].includes(node.operator)) return false;
  return (node.left?.type === "Identifier" && node.left.name === identifier &&
    literal(node.right) === value) ||
    (node.right?.type === "Identifier" && node.right.name === identifier &&
    literal(node.left) === value);
}

function isApiKeyHomeGate(node, capability, accountKey, area) {
  if (node?.type !== "LogicalExpression" || node.operator !== "||" ||
    node.left?.type !== "Identifier" || node.left.name !== capability) return false;
  const conditions = logicalOperands(node.right, "&&");
  return conditions.length === 2 &&
    conditions.some(item => comparison(item, accountKey, "auth:apikey")) &&
    conditions.some(item => comparison(item, area, "home"));
}

function currentHomeMatch(node, current, area) {
  if (node?.type !== "BinaryExpression" || !["===", "=="].includes(node.operator)) return null;
  const left = node.left;
  if (left?.type !== "CallExpression" || left.arguments.length !== 2 ||
      left.callee?.type !== "Identifier" || left.arguments[1]?.type !== "Identifier" ||
      left.arguments[1].name !== current || node.right?.type !== "Identifier" ||
      node.right.name !== area) return null;
  return left.callee.name;
}

function sidebarThreadMember(node, current) {
  const member = node?.type === "ChainExpression" ? node.expression : node;
  return member?.type === "MemberExpression" && member.optional === true &&
    member.object?.type === "MemberExpression" && member.object.optional !== true &&
    member.object.object?.type === "Identifier" && member.object.object.name === current &&
    member.object.property?.type === "Identifier" && member.object.property.name === "state" &&
    member.property?.type === "Identifier" && member.property.name === "sidebarThreadLocationId"
    ? member : null;
}

function isSidebarThreadLocationMember(node, current) {
  return sidebarThreadMember(node, current) != null;
}

function sidebarThreadLocationPresence(node, current) {
  if (node?.type !== "BinaryExpression" || !["!=", "!=="].includes(node.operator)) return null;
  return isSidebarThreadLocationMember(node.left, current) && literal(node.right) === null ? node : null;
}

function currentHomeDirect(node, current, area) {
  const classifier = currentHomeMatch(node, current, area);
  return classifier == null ? null : { classifier, home: node, state: null };
}

function findCurrentHomeCheck(fn, current, area, source) {
  const candidates = [];
  const branchRange = nodes(fn,
    item => item.type === "IfStatement" && item.consequent.type === "ReturnStatement" &&
      item.test?.type === "LogicalExpression" && item.test.operator === "&&",
    { ownScope: true })
    .map(item => item.test)
    .find(item => nodes(item, node => currentHomeDirect(node, current, area) != null).length >= 1) ?? null;
  const orExpressions = nodes(fn,
    item => item.type === "LogicalExpression" && item.operator === "||",
    { ownScope: true });
  for (const node of nodes(fn, item => item.type === "BinaryExpression" &&
    ["===", "=="].includes(item.operator), { ownScope: true })) {
    const direct = currentHomeDirect(node, current, area);
    if (direct == null) continue;
    const alternatives = orExpressions
      .filter(item => item.start <= node.start && item.end >= node.end)
      .map(item => ({ item, parts: logicalOperands(item, "||") }))
      .filter(({ parts }) => parts.length === 2 && parts.includes(node))
      .map(({ item, parts }) => {
        const state = parts.find(part => part !== node);
        return sidebarThreadLocationPresence(state, current) == null
          ? null : { item, state };
      })
      .filter(Boolean)
      .sort((left, right) => left.item.end - left.item.start - (right.item.end - right.item.start));
    const alternative = alternatives[0] ?? null;
    const patchedRange = alternative?.item ?? node;
    const markerRange = branchRange == null ? patchedRange : {
      start: Math.min(patchedRange.start, branchRange.start),
      end: Math.max(patchedRange.end, branchRange.end),
    };
    const markerPresent = source.slice(markerRange.start, markerRange.end).includes(HOME_STATE_MARKER);
    const statePatched = alternative?.state != null && markerPresent;
    candidates.push({
      ...direct,
      state: statePatched ? alternative.state : null,
      node: patchedRange,
      markerPresent,
    });
  }
  if (candidates.length !== 1) throw new Error(`首页当前位置判定 数量异常（${candidates.length}）`);
  return candidates[0];
}

function findHomeRestore(ast, source) {
  const candidates = [];
  for (const fn of nodes(ast, node => ["FunctionDeclaration", "FunctionExpression"].includes(node.type))) {
    if (fn.params.length < 2 || fn.params[0]?.type !== "Identifier" ||
      fn.params[1]?.type !== "ObjectPattern") continue;
    const store = fn.params[0].name;
    const options = fn.params[1];
    const bindings = Object.fromEntries(["accountKey", "auth", "area", "navigate", "productMode", "state"]
      .map(name => [name, optionBinding(options, name)]));
    if (Object.values(bindings).some(value => value == null)) continue;

    for (const branch of nodes(fn, node => node.type === "IfStatement" && returnsTrue(node.consequent),
      { ownScope: true })) {
      const areaCalls = nodes(branch.test, node => {
        const other = equalityWithIdentifier(node, bindings.area);
        return other?.type === "CallExpression";
      }).map(node => equalityWithIdentifier(node, bindings.area));
      const currentNames = areaCalls.flatMap(call => call.arguments
        .filter(argument => argument?.type === "Identifier" && argument.name !== store)
        .map(argument => argument.name));
      const current = [...new Set(currentNames)].find(name =>
        nodes(branch.test, node => isNotNullComparison(node, name)).length === 1);
      if (current == null) continue;

      const productChecks = nodes(branch.test,
        node => equalityWithIdentifier(node, bindings.productMode)?.type === "CallExpression");
      if (productChecks.length !== 1) continue;

      const operands = logicalOperands(branch.test, "&&");
      const gate = operands.find(operand => {
        const name = operand.type === "Identifier" ? operand.name :
          operand.type === "LogicalExpression" && operand.operator === "||" ? operand.left?.name : null;
        return name &&
        fn.body.body.filter(node => node.type === "VariableDeclaration")
          .flatMap(node => node.declarations).some(node => node.id.name === name &&
            memberName(node.init?.callee) === "get" && memberRoot(node.init.callee) === store);
      })
        ?? firstAndOperand(branch.test);
      const capability = gate?.type === "Identifier" ? gate.name :
        gate?.type === "LogicalExpression" && gate.operator === "||" &&
        gate.left?.type === "Identifier" ? gate.left.name : null;
      if (capability == null) continue;
      const capabilityDeclarations = fn.body.body
        .filter(node => node.type === "VariableDeclaration")
        .flatMap(node => node.declarations)
        .filter(node => node.id?.type === "Identifier" && node.id.name === capability &&
          node.init?.type === "CallExpression" && memberName(node.init.callee) === "get" &&
          memberRoot(node.init.callee) === store);
      if (capabilityDeclarations.length !== 1) continue;
      let currentHome;
      try {
        currentHome = findCurrentHomeCheck(fn, current, bindings.area, source);
      } catch {
        continue;
      }

      candidates.push({
        accountKey: bindings.accountKey,
        area: bindings.area,
        capability,
        current,
        currentHome,
        gate,
        preparedRestore: findPreparedRestoreCheck(fn, store, capability, bindings),
        markerPresent: currentHome.markerPresent,
      });
    }
  }
  if (candidates.length > 1) throw new Error(`公共首页恢复当前位置分支 数量异常（${candidates.length}）`);
  return candidates[0] ?? null;
}

function isPreparedRestoreBlock(branch, store, state) {
  if (branch.alternate != null || branch.consequent?.type !== "BlockStatement") return false;
  const [declaration, exit] = branch.consequent.body;
  if (branch.consequent.body.length !== 2 || declaration?.type !== "VariableDeclaration" ||
    declaration.declarations.length !== 1 || exit?.type !== "ReturnStatement") return false;
  const [{ id, init }] = declaration.declarations;
  if (id?.type !== "Identifier" || init?.type !== "CallExpression" ||
    init.arguments.length !== 3 || init.arguments[0]?.name !== store ||
    init.arguments[1]?.type !== "Identifier") return false;
  const options = init.arguments[2];
  if (options?.type !== "ObjectExpression" || !options.properties.some(property =>
    property.type === "SpreadElement" && property.argument?.name === state) ||
    !options.properties.some(property => propertyName(property) === "sidebarDestinationId")) return false;
  const returned = exit.argument;
  return returned?.type === "SequenceExpression" &&
    returned.expressions.at(-1)?.type === "Identifier" && returned.expressions.at(-1).name === id.name;
}

function findPreparedRestoreCheck(fn, store, capability, { accountKey, area, state }) {
  const candidates = nodes(fn, item => {
    if (!["ConditionalExpression", "IfStatement"].includes(item.type)) return false;
    const test = item.test;
    if (!(test.type === "Identifier" && test.name === capability) &&
      !isApiKeyHomeGate(test, capability, accountKey, area)) return false;
    // 新版先执行完整恢复，再按其结果通知 onNavigate；只替换入口条件。
    if (item.type === "IfStatement") return isPreparedRestoreBlock(item, store, state);
    const prepared = item.consequent;
    return prepared?.type === "CallExpression" && prepared.arguments[0]?.type === "Identifier" &&
      prepared.arguments[0].name === store && prepared.arguments[1]?.type === "Identifier" &&
      item.alternate?.type === "SequenceExpression";
  }, { ownScope: true });
  if (candidates.length !== 1) {
    throw new Error(`首页完整恢复分支 数量异常（${candidates.length}）`);
  }
  return { node: candidates[0].test };
}

function activeDestinationStatement(tracker) {
  // 交给官方记录器处理 atom、路由分类及离开时间；空 destinationId 会阻止记录。
  return `${MARKER}if(${tracker.authMethod}===\`apikey\`){` +
    `${tracker.recorder}(${tracker.store},{accountKey:\`auth:apikey\`,` +
    `auth:${tracker.auth},location:${tracker.location},productMode:${tracker.productMode}});return;}`;
}

function findActiveDestinationTracker(ast, source) {
  const candidates = [];
  for (const fn of ast.body.filter(node => node.type === "FunctionDeclaration")) {
    const all = nodes(fn, () => true);
    const calls = all.filter(node => node.type === "CallExpression" &&
      ["Identifier", "SequenceExpression"].includes(node.callee?.type) &&
      node.arguments.length === 2 && node.arguments[0]?.type === "Identifier" &&
      node.arguments[1]?.type === "ObjectExpression");
    // 已补丁的回调会多一个 API-key 调用；以官方包含 destinationId 的调用为锚点。
    // 压缩器会重命名记录器；以完整官方调用契约定位，不能绑定 QBa 等临时名。
    const officialCalls = calls.filter(node => {
      const properties = node.arguments[1].properties;
      return properties.length === 5 &&
        ["accountKey", "auth", "location", "productMode", "destinationId"]
          .every(name => properties.filter(item => propertyName(item) === name &&
            item.value?.type === "Identifier").length === 1);
    });
    if (officialCalls.length !== 1) continue;
    const call = officialCalls[0];
    const callback = all.filter(node => node.type === "ArrowFunctionExpression" &&
      node.start <= call.start && node.end >= call.end).at(-1);
    if (callback?.body.type !== "BlockStatement") continue;
    const properties = Object.fromEntries(call.arguments[1].properties
      .filter(item => item.type === "Property")
      .map(item => [propertyName(item), item.value]));
    if (["accountKey", "auth", "location", "productMode", "destinationId"]
      .some(name => properties[name]?.type !== "Identifier")) continue;
    const auth = all.filter(node => node.type === "VariableDeclarator" &&
      node.init?.name === properties.auth.name && node.id?.type === "ObjectPattern")
      .map(node => ({ accountId: objectBinding(node.id, "accountId"),
        authMethod: objectBinding(node.id, "authMethod") }))
      .find(item => item.accountId && item.authMethod);
    if (auth == null) continue;
    const marker = source.slice(callback.start, callback.end).includes(MARKER);
    const sharedAuth = usesSharedAuth(callback, auth) ||
      nodes(callback.body, node => node.type === "Identifier" && node.name === properties.auth.name).length > 0;
    const details = { authMethod: auth.authMethod, callback,
      recorder: call.callee.type === "Identifier" ? call.callee.name : `(${source.slice(call.callee.start, call.callee.end)})`, auth: properties.auth.name, productMode: properties.productMode.name,
      destinationId: properties.destinationId.name, location: properties.location.name,
      store: call.arguments[0].name, alreadyPatched: marker };
    if (!marker && !sharedAuth) continue;
    candidates.push(details);
  }
  if (candidates.length > 1) {
    throw new Error(`首页活动目标跟踪器 数量异常（${candidates.length}）`);
  }
  return candidates[0] ?? null;
}

function usesSharedAuth(callback, auth) {
  if (auth == null || callback?.type !== "ArrowFunctionExpression") return false;
  return nodes(callback.body, node => node.type === "Identifier" &&
    (node.name === auth.accountId || node.name === auth.authMethod)).length > 0;
}


function patchSource(source) {
  if (source.includes(BROKEN_TRACKER_MARKER)) {
    return { status: "unexpected-shape", source,
      reason: "检测到错误的状态仓库写入补丁；必须从干净的上游 Bundle 重新构建" };
  }
  const previousMarker = source.includes(INVALID_TRACKER_MARKER);
  if (previousMarker) {
    return { status: "unexpected-shape", source, reason: "检测到上一版首页恢复补丁；必须从未应用旧补丁的上游 Bundle 重新构建" };
  }
  const legacyMarker = LEGACY_MARKERS.find(marker => source.includes(marker));
  if (legacyMarker != null) {
    return {
      status: "unexpected-shape",
      source,
      reason: "检测到旧入口级首页补丁；必须从未应用旧补丁的上游 Bundle 重新构建",
    };
  }
  if (!["authMethod", "accountKey", "productMode", "auth:", "chatgpt:"].every(value =>
    source.includes(value))) {
    if (source.includes(INVALID_TRACKER_MARKER) || source.includes(MARKER) || source.includes(HOME_CURRENT_MARKER)) {
      return { status: "unexpected-shape", source, reason: "补丁标记存在但首页导航结构未知" };
    }
    return { status: "not-applicable", source };
  }
  try {
    const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    const tracker = findActiveDestinationTracker(ast, source);
    if (tracker == null) {
      if ([MARKER, HOME_CURRENT_MARKER, HOME_STATE_MARKER, HOME_RESTORE_MARKER]
        .some(marker => source.includes(marker))) throw new Error("补丁标记存在但首页活动目标跟踪器缺失");
      // 多个 chunk 会共享账户字段；只有完整原生记录调用所在文件才是补丁目标。
      return { status: "not-applicable", source };
    }
    const homeRestore = findHomeRestore(ast, source);
    if (tracker == null || homeRestore == null) {
      if (source.includes(MARKER) || source.includes(HOME_CURRENT_MARKER)) {
        throw new Error("补丁标记存在但首页导航结构未知");
      }
      return { status: "not-applicable", source };
    }

    const trackerPatched = tracker.alreadyPatched;
    const gatePatched = isApiKeyHomeGate(homeRestore.gate, homeRestore.capability,
      homeRestore.accountKey, homeRestore.area);
    const currentHomePatched = homeRestore.currentHome.state != null &&
      homeRestore.currentHome.markerPresent;
    const preparedRestorePatched = isApiKeyHomeGate(homeRestore.preparedRestore.node,
      homeRestore.capability, homeRestore.accountKey, homeRestore.area);
    if (trackerPatched && !source.slice(tracker.callback.start, tracker.callback.end).includes(MARKER)) {
      throw new Error("API-key 放行逻辑存在但缺少本项目标记");
    }
    if (gatePatched && !source.slice(homeRestore.gate.start, homeRestore.gate.end)
      .includes(HOME_CURRENT_MARKER)) {
      throw new Error("API-key 首页放行逻辑存在但缺少本项目标记");
    }
    if (currentHomePatched && !homeRestore.currentHome.markerPresent) {
      throw new Error("API-key 首页当前位置逻辑存在但缺少本项目标记");
    }
    if (preparedRestorePatched && !source.slice(homeRestore.preparedRestore.node.start,
      homeRestore.preparedRestore.node.end).includes(HOME_RESTORE_MARKER)) {
      throw new Error("API-key 首页完整恢复逻辑存在但缺少本项目标记");
    }
    if (!trackerPatched && (source.includes(MARKER) ||
      tracker.callback.body.type !== "BlockStatement")) {
      throw new Error("导航模式与 ChatGPT capability 条件结构未知");
    }
    if (!gatePatched && (source.includes(HOME_CURRENT_MARKER) ||
      homeRestore.gate.type !== "Identifier")) {
      throw new Error("公共首页恢复当前位置逻辑不完整");
    }
    if (!currentHomePatched && source.includes(HOME_STATE_MARKER) &&
        !homeRestore.currentHome.markerPresent) {
      throw new Error("API-key 首页当前状态逻辑不完整");
    }
    if (!preparedRestorePatched && source.includes(HOME_RESTORE_MARKER)) {
      throw new Error("API-key 首页完整恢复逻辑不完整");
    }
    if (trackerPatched && gatePatched && currentHomePatched && preparedRestorePatched) {
      return { status: "already-patched", source };
    }

    const home = homeRestore.currentHome;
    const next = applyEdits(source, [
      {
        start: trackerPatched ? source.length : tracker.callback.body.start + 1,
        end: trackerPatched ? source.length : tracker.callback.body.start + 1,
        replacement: trackerPatched ? "" : activeDestinationStatement(tracker),
      },
      {
        start: homeRestore.gate.start,
        end: homeRestore.gate.end,
        replacement: gatePatched ? source.slice(homeRestore.gate.start, homeRestore.gate.end) :
          `(${homeRestore.capability}||${HOME_CURRENT_MARKER}` +
          `${homeRestore.accountKey}===\`auth:apikey\`&&${homeRestore.area}===\`home\`)`,
      },
      {
        start: home.node.start,
        end: home.node.end,
        replacement: currentHomePatched ? source.slice(home.node.start, home.node.end) :
          `(${source.slice(home.home.start, home.home.end)}||` +
          `${HOME_STATE_MARKER}${homeRestore.current}.state?.sidebarThreadLocationId!=null)`,
      },
      {
        start: homeRestore.preparedRestore.node.start,
        end: homeRestore.preparedRestore.node.end,
        replacement: preparedRestorePatched ? source.slice(homeRestore.preparedRestore.node.start,
          homeRestore.preparedRestore.node.end) :
          `(${homeRestore.capability}||${HOME_RESTORE_MARKER}` +
          `${homeRestore.accountKey}===\`auth:apikey\`&&${homeRestore.area}===\`home\`)`,
      },
    ]);
    return { status: "patched", source: next };
  } catch (error) {
    return { status: "unexpected-shape", source, reason: error.message };
  }
}

function targetDirectories(platform) {
  const directories = (platform ? [platform] : PLATFORMS)
    .map(name => ({ platform: name, path: path.join(SRC_DIR, name, "_asar", "webview", "assets") }))
    .filter(item => fs.existsSync(item.path));
  const legacy = path.join(SRC_DIR, "webview", "assets");
  if (!directories.length && fs.existsSync(legacy)) directories.push({ platform: "legacy", path: legacy });
  return directories;
}

function patchRspackNavigation(source, role) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  if (role === "tracker") {
    const tracker = findActiveDestinationTracker(ast, source);
    if (!tracker) throw new Error("Rspack 首页活动目标跟踪器缺失");
    if (tracker.alreadyPatched) return { status: "already-patched", source };
    const next = applyEdits(source, [{ start: tracker.callback.body.start + 1,
      end: tracker.callback.body.start + 1, replacement: activeDestinationStatement(tracker) }]);
    parse(next, { ecmaVersion: "latest", sourceType: "module" });
    if (!findActiveDestinationTracker(parse(next, { ecmaVersion: "latest", sourceType: "module" }), next)?.alreadyPatched) {
      throw new Error("Rspack 首页记录器应用后验证失败");
    }
    return { status: "patched", source: next };
  }
  const restore = findHomeRestore(ast, source);
  if (!restore) throw new Error("Rspack 公共首页恢复函数缺失");
  const home = restore.currentHome;
  const markers = [HOME_CURRENT_MARKER, HOME_STATE_MARKER, HOME_RESTORE_MARKER];
  if (markers.every(marker => source.includes(marker))) {
    if (!isApiKeyHomeGate(restore.gate, restore.capability, restore.accountKey, restore.area)
      || home.state == null || !home.markerPresent ||
      !isApiKeyHomeGate(restore.preparedRestore.node, restore.capability, restore.accountKey, restore.area)) {
      throw new Error("首页恢复补丁结构异常");
    }
    return { status: "already-patched", source };
  }
  if (markers.some(marker => source.includes(marker))) throw new Error("首页恢复补丁标记不完整");
  const override = marker => `(${restore.capability}||${marker}${restore.accountKey}===\`auth:apikey\`&&${restore.area}===\`home\`)`;
  const next = applyEdits(source, [
    { start: restore.gate.start, end: restore.gate.end, replacement: override(HOME_CURRENT_MARKER) },
    { start: home.node.start, end: home.node.end,
      replacement: `(${source.slice(home.home.start, home.home.end)}||${HOME_STATE_MARKER}${restore.current}.state?.sidebarThreadLocationId!=null)` },
    { start: restore.preparedRestore.node.start, end: restore.preparedRestore.node.end, replacement: override(HOME_RESTORE_MARKER) },
  ]);
  patchRspackNavigation(next, role);
  return { status: "patched", source: next };
}

function patchRspack(directory, check) {
  const plans = [];
  for (const [role, all] of [["tracker", ["activeDestinationId", "destinationId:", "accountId", "authMethod"]],
    ["restore", ["accountKey", "departedAt", "prepareNavigation", "sidebarThreadLocationId"]]]) {
    const targets = findFrontendModules(directory, { all,
      test: source => role === "tracker" ? findActiveDestinationTracker(parse(source, { ecmaVersion: "latest", sourceType: "module" }), source) != null
        : findHomeRestore(parse(source, { ecmaVersion: "latest", sourceType: "module" }), source) != null });
    if (!targets.length || new Set(targets.map(target => target.id)).size !== 1) throw new Error(`首页 ${role} 模块不唯一`);
    for (const target of targets) plans.push({ target, result: patchRspackNavigation(target.source, role) });
  }
  const updates = new Map();
  for (const { target, result } of plans) {
    if (result.status !== "patched") continue;
    if (!updates.has(target.file)) updates.set(target.file, []);
    updates.get(target.file).push({ target, replacement: result.source });
  }
  const patchedChunks = [...updates].map(([file, edits]) => {
    const source = fs.readFileSync(file, "utf8");
    if (edits.some(({ target }) => target.chunkSource !== source)) {
      throw new Error(`首页 Rspack 分块在定位后发生变化：${relPath(file)}`);
    }
    return { file, source: applyEdits(source, edits.map(({ target, replacement }) => ({
      start: target.start, end: target.end, replacement,
    }))) };
  });
  if (!check) {
    for (const chunk of patchedChunks) fs.writeFileSync(chunk.file, chunk.source, "utf8");
  }
  console.log(`  [ok] Rspack 首页记录与恢复 ${plans.length} 个模块已核对${check ? "；dry-run" : ""}`);
}

function main() {
  const args = process.argv.slice(2);
  const platform = args.find(arg => PLATFORMS.includes(arg));
  const check = args.includes("--check");
  const directories = targetDirectories(platform);
  let failed = 0;
  let patched = 0;
  for (const directory of directories) {
    try {
      if (isRspackFrontend(directory.path)) { patchRspack(directory.path, check); continue; }
      const results = fs.readdirSync(directory.path).filter(name => name.endsWith(".js"))
        .map(name => ({ name, path: path.join(directory.path, name) }))
        .map(file => ({ ...file, source: fs.readFileSync(file.path, "utf8") }))
        .filter(file => ["authMethod", "accountKey", "productMode", "auth:", "chatgpt:"]
          .every(value => file.source.includes(value)))
        .map(file => ({ file, result: patchSource(file.source) }))
        .filter(item => item.result.status !== "not-applicable");
      const target = unique(results, "首页导航 Bundle");
      if (target.result.status === "unexpected-shape") throw new Error(target.result.reason);
      console.log(`  [${directory.platform}] ${relPath(target.file.path)}`);
      if (target.result.status === "already-patched") {
        console.log("    [ok] API-key 首页导航记录和公共当前位置保持已启用");
      } else if (check) {
        console.log("    [ok] API-key 首页导航写入与公共恢复分支已核对；dry-run 未写文件");
      } else {
        fs.writeFileSync(target.file.path, target.result.source, "utf8");
        patched++;
        console.log("    [ok] API-key 将保存并恢复首页会话，当前首页会话保持不变");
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
module.exports = {
  HOME_CURRENT_MARKER,
  HOME_RESTORE_MARKER,
  HOME_STATE_MARKER,
  INVALID_TRACKER_MARKER,
  LEGACY_MARKERS,
  MARKER,
  patchSource,
  patchRspackNavigation,
};
