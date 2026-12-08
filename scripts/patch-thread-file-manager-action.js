#!/usr/bin/env node
/**
 * 将对话右键菜单的系统文件管理器入口提升到顶层。
 *
 * 26.825 起，上游把工作区的所有打开目标统一收进“打开方式”子菜单；
 * 26.901 又把侧边栏会话菜单拆到 app-primary，并仅为 Git 会话调用该菜单；
 * 26.908 将该限制移入派生选择器；26.911 又将菜单构造器移回 app-initial；
 * 26.1021 将两类菜单移回 app-primary，因此按菜单内容而非固定 chunk 定位。
 * 顶层入口复用工作区菜单回调，保留工作树解析和错误提示，避免调用要求
 * ThreadScope 的通用文件预览函数而在全局侧边栏抛 Missing scope instance。
 * 本补丁先复用打开链路增加顶层入口，再按内容定位侧边栏菜单并放宽两种
 * 结构中的 Git 限制，使所有有工作目录的本地会话都能显示入口。旧版若已
 * 提供 open-thread-folder，则安全跳过。
 *
 * Usage:
 *   node scripts/patch-thread-file-manager-action.js [platform]
 *   node scripts/patch-thread-file-manager-action.js --check
 */
const fs = require("fs");
const path = require("path");
const acorn = require("acorn");
const { locateBundles, relPath, SRC_DIR } = require("./patch-util");
const {
  findFrontendModules,
  isRspackFrontend,
  replaceFrontendModule,
} = require("./rspack-util");

const PLATFORMS = ["mac-arm64", "mac-x64", "win"];
const LEGACY_MARKER = "/* Codex：对话菜单直接显示系统文件管理器入口。 */";
const MARKER = "/* Codex：对话菜单通过工作区打开链路显示系统文件管理器入口（v2）。 */";
const SIDEBAR_MARKER =
  "/* Codex：侧边栏会话菜单对普通目录显示打开入口。 */";
const AGGREGATOR_MARKER =
  "/* Codex：Rspack 菜单将工作区直接入口提升到顶层。 */";
const DIRECT_MENU_SPREAD = "...null==__crFileManagerAction?[]:[__crFileManagerAction],";
const DIRECT_ACTION_ID = "open-workspace-file-manager-direct";
const PATCHABLE_SIGNATURES = [
  "localConversation.openTarget.error",
  "localConversationPage.openPrimaryTarget",
  "persistPreferredTargetPath",
];
const SIDEBAR_PATCHABLE_SIGNATURES = [
  "id:`rename-thread`",
  "id:`archive-thread`",
  "id:`open-in-new-window`",
];
function hasSidebarMenuSignatures(source) {
  return SIDEBAR_PATCHABLE_SIGNATURES.every((signature) =>
    source.includes(signature),
  );
}

function walk(node, visitor) {
  if (!node || typeof node !== "object") return;
  if (node.type) visitor(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (Array.isArray(value)) {
      for (const child of value) walk(child, visitor);
    } else if (value && typeof value === "object" && value.type) {
      walk(value, visitor);
    }
  }
}

function walkWithAncestors(node, visitor, ancestors = []) {
  if (!node || typeof node !== "object") return;
  if (node.type) {
    visitor(node, ancestors);
    ancestors.push(node);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (Array.isArray(value)) {
      for (const child of value) walkWithAncestors(child, visitor, ancestors);
    } else if (value && typeof value === "object" && value.type) {
      walkWithAncestors(value, visitor, ancestors);
    }
  }
  if (node.type) ancestors.pop();
}

function propertyName(property) {
  if (property?.key?.type === "Identifier") return property.key.name;
  if (property?.key?.type === "Literal") return property.key.value;
  return null;
}

function objectPatternBindings(pattern) {
  const bindings = new Map();
  if (pattern?.type !== "ObjectPattern") return bindings;

  for (const property of pattern.properties) {
    if (property.type !== "Property") continue;
    const key = propertyName(property);
    const value =
      property.value?.type === "Identifier"
        ? property.value
        : property.value?.type === "AssignmentPattern" &&
            property.value.left?.type === "Identifier"
          ? property.value.left
          : null;
    if (key != null && value != null) bindings.set(key, value.name);
  }
  return bindings;
}

function functionBindings(node) {
  const direct = objectPatternBindings(node.params[0]);
  if (direct.size > 0 || node.params[0]?.type !== "Identifier") return direct;

  const parameter = node.params[0].name;
  for (const statement of node.body.body) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const declaration of statement.declarations) {
      if (
        declaration.id?.type === "ObjectPattern" &&
        declaration.init?.type === "Identifier" &&
        declaration.init.name === parameter
      ) {
        return objectPatternBindings(declaration.id);
      }
    }
  }
  return direct;
}

function bodyObjectBindings(node, sourceBinding) {
  if (sourceBinding == null) return new Map();
  for (const statement of node.body.body) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const declaration of statement.declarations) {
      if (
        declaration.id?.type === "ObjectPattern" &&
        declaration.init?.type === "Identifier" &&
        declaration.init.name === sourceBinding
      ) {
        return objectPatternBindings(declaration.id);
      }
    }
  }
  return new Map();
}

function objectExpressionProperties(node) {
  const properties = new Map();
  if (node?.type !== "ObjectExpression") return properties;
  for (const property of node.properties) {
    if (property.type !== "Property") continue;
    const key = propertyName(property);
    if (key != null) properties.set(key, property.value);
  }
  return properties;
}

function memberName(node) {
  if (node?.type !== "MemberExpression") return null;
  if (!node.computed && node.property?.type === "Identifier") {
    return node.property.name;
  }
  if (node.computed && node.property?.type === "Literal") {
    return node.property.value;
  }
  return null;
}

function hasNativeDirectAction(source) {
  return /id:\s*[`'"](?:open-thread-folder|reveal-thread-folder)[`'"]/.test(
    source,
  );
}

function rspackOpenWorkspaceReturns(node, source) {
  return (node.body?.body ?? []).filter((statement) =>
    statement.type === "ReturnStatement" &&
    statement.argument != null &&
    (
      source.slice(statement.argument.start, statement.argument.end)
        .includes("id:\"open-workspace-in\"") ||
      (
        source.slice(statement.argument.start, statement.argument.end)
          .includes("...__crOpenWorkspaceItems") &&
        source.slice(node.start, node.end).includes(MARKER)
      )
    ),
  );
}

function rspackOpenWorkspaceShape(returnNode) {
  if (returnNode.argument?.type === "ArrayExpression") return "array";
  if (
    returnNode.argument?.type === "ObjectExpression"
  ) {
    const properties = objectExpressionProperties(returnNode.argument);
    if (
      properties.has("submenu") ||
      properties.has("__codexFileManagerAction")
    ) {
      return "object";
    }
  }
  return null;
}

function inspectRspackOpenWorkspaceShape(source) {
  let ast;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
    });
  } catch {
    return null;
  }
  const builders = [];
  walk(ast, (node) => {
    if (
      !["FunctionExpression", "ArrowFunctionExpression"].includes(node.type) ||
      node.params[0]?.type !== "ObjectPattern" ||
      !["targets", "onOpenInTarget"].every((name) =>
        node.params[0].properties.some(
          (property) =>
            property.type === "Property" && propertyName(property) === name,
        ),
      )
    ) {
      return;
    }
    const returns = rspackOpenWorkspaceReturns(node, source);
    if (returns.length === 1) {
      builders.push({
        node,
        returnNode: returns[0],
        shape: rspackOpenWorkspaceShape(returns[0]),
      });
    }
  });
  if (builders.length !== 1 || builders[0].shape == null) return null;
  return builders[0];
}

function parse(source) {
  return acorn.parse(source, {
    ecmaVersion: "latest",
    sourceType: "module",
  });
}

function findPatchContext(ast, source) {
  const menuBuilders = [];

  walk(ast, (node) => {
    if (node.type !== "FunctionDeclaration" || node.id?.type !== "Identifier") {
      return;
    }

    const bindings = functionBindings(node);
    const mayBuildMenu = ["scope", "cwd", "hostId"].every((key) =>
      bindings.has(key),
    );
    if (!mayBuildMenu) return;
    const code = source.slice(node.start, node.end);

    if (
      mayBuildMenu &&
      code.includes("localConversation.openTarget.error") &&
      code.includes("persistPreferredTargetPath") &&
      code.includes("openMode:`workspace`") &&
      code.includes(".query.fetch(")
    ) {
      const scope = bindings.get("scope");
      const returns = node.body.body.filter(
        (statement) =>
          statement.type === "ReturnStatement" &&
          statement.argument?.type === "CallExpression",
      );
      const targetsVariables = [];
      for (const statement of node.body.body) {
        if (statement.type !== "VariableDeclaration") continue;
        for (const declaration of statement.declarations) {
          const callee = declaration.init?.callee;
          if (
            declaration.id?.type === "Identifier" &&
            declaration.init?.type === "CallExpression" &&
            callee?.type === "MemberExpression" &&
            callee.computed === false &&
            callee.property?.name === "getData" &&
            callee.object?.type === "MemberExpression" &&
            callee.object.computed === false &&
            callee.object.object?.type === "Identifier" &&
            callee.object.object.name === scope &&
            callee.object.property?.name === "query"
          ) {
            targetsVariables.push(declaration.id.name);
          }
        }
      }
      menuBuilders.push({ bindings, returns, targetsVariables });
    }

  });

  return { menuBuilders };
}

function workspaceOpenCallback(call, source, scope) {
  const callback = objectExpressionProperties(call.arguments[0]).get("onOpenInTarget");
  if (!callback || !["ArrowFunctionExpression", "FunctionExpression"].includes(callback.type)) {
    return null;
  }
  const edits = [];
  let openMutations = 0;
  walk(callback, (node) => {
    if (node.type === "Property" && propertyName(node) === "persistPreferredTargetPath") {
      // 顶层单次打开不能改写原生子菜单保存的默认编辑器或终端。
      edits.push({ start: node.value.start, end: node.value.end, text: "void 0" });
    }
    if (node.type !== "CallExpression") return;
    const properties = objectExpressionProperties(node.arguments[0]);
    if (["mutate", "mutateAsync"].includes(memberName(node.callee)) &&
        ["path", "cwd", "hostId", "target", "openMode"].every((key) => properties.has(key))) {
      openMutations++;
    }
    const owner = node.callee?.object;
    if (memberName(node.callee) === "setData" && memberName(owner) === "query" &&
        owner.object?.name === scope && source.slice(node.start, node.end).includes("preferredTarget")) {
      edits.push({ start: node.start, end: node.end, text: "void 0" });
    }
  });
  if (openMutations !== 1) return null;
  let code = source.slice(callback.start, callback.end);
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    code = code.slice(0, edit.start - callback.start) + edit.text + code.slice(edit.end - callback.start);
  }
  return code;
}

function restoreLegacyMenu(ast, source) {
  const contexts = [];
  walk(ast, (node) => {
    if (node.type !== "FunctionDeclaration") return;
    const statements = node.body.body;
    const start = statements.findIndex((statement) => statement.type === "VariableDeclaration" &&
      statement.declarations.length === 1 &&
      statement.declarations[0].id?.name === "__codexOpenWorkspaceItems" &&
      statement.declarations[0].init?.type === "CallExpression");
    const end = statements.findIndex((statement) => statement.type === "ReturnStatement" &&
      statement.argument?.type === "ArrayExpression" &&
      source.slice(statement.start, statement.end).includes(LEGACY_MARKER));
    if (start < 0 || end <= start) return;
    // 只剥离旧补丁生成的语句，遇到夹杂的新逻辑不能整段删除。
    if (!statements.slice(start + 1, end).every((statement) =>
      statement.type === "VariableDeclaration" && statement.declarations.length === 1 &&
      ["__codexFileManagerTarget", "__codexDesktopPlatform"].includes(statement.declarations[0].id?.name))) return;
    contexts.push({ declaration: statements[start], returnNode: statements[end] });
  });
  if (contexts.length !== 1) return null;
  const { declaration, returnNode } = contexts[0];
  const original = declaration.declarations[0].init;
  return source.slice(0, declaration.start) + `return ${source.slice(original.start, original.end)};` +
    source.slice(returnNode.end);
}

function findSidebarPatchContexts(ast, source, relatedSources = []) {
  const selectorGitGates = new Map();
  const contexts = [];
  const remoteControlAtoms = new Set();
  const remoteControlExports = new Map();

  // 26.1016 将远程连接读取封装成派生 atom，确认读取 .remoteControl 的真实定义。
  const collectRemoteControlAtoms = (moduleAst) => {
    const atoms = new Set();
    walk(moduleAst, (node) => {
    const name = node.type === "AssignmentExpression" && node.left?.type === "Identifier"
      ? node.left.name : node.type === "VariableDeclarator" && node.id?.type === "Identifier"
        ? node.id.name : null;
    const call = node.type === "AssignmentExpression" ? node.right : node.init;
    if (name == null || call?.type !== "CallExpression") return;
    const selector = call.arguments[1];
    const get = objectPatternBindings(selector?.params?.[0]).get("get");
    const body = selector?.body?.type === "ChainExpression" ? selector.body.expression : selector?.body;
    if (get != null && memberName(body) === "remoteControl" &&
        body.object?.type === "CallExpression" && body.object.callee?.name === get &&
        body.object.arguments.length === 1 && body.object.arguments[0].type === "Identifier") {
      atoms.add(name);
    }
    });
    return atoms;
  };
  for (const atom of collectRemoteControlAtoms(ast)) remoteControlAtoms.add(atom);

  // app-primary 可能从 app-initial 导入 remoteControl 派生 atom；只按实际 ESM 导出/导入链解析。
  for (const related of relatedSources) {
    if (!related?.source || !related.path) continue;
    let relatedAst;
    try { relatedAst = parse(related.source); }
    catch { continue; }
    const atoms = collectRemoteControlAtoms(relatedAst);
    const exported = new Set();
    for (const statement of relatedAst.body) {
      if (statement.type !== "ExportNamedDeclaration" || statement.source != null) continue;
      for (const specifier of statement.specifiers) {
        if (atoms.has(specifier.local?.name)) exported.add(specifier.exported?.name);
      }
    }
    if (exported.size > 0) remoteControlExports.set(path.basename(related.path), exported);
  }
  walk(ast, (node) => {
    if (node.type !== "ImportDeclaration") return;
    const exported = remoteControlExports.get(path.basename(node.source.value));
    if (!exported) return;
    for (const specifier of node.specifiers) {
      if (exported.has(specifier.imported?.name)) remoteControlAtoms.add(specifier.local.name);
    }
  });

  // 26.908 起，Git 仓库限制位于派生选择器中，而不是菜单 push 表达式中。
  walkWithAncestors(ast, (node, ancestors) => {
    if (node.type !== "ArrowFunctionExpression") return;

    const call = ancestors.at(-1);
    const owner = ancestors.at(-2);
    if (call?.type !== "CallExpression" || !call.arguments.includes(node)) return;

    const selectorName =
      owner?.type === "AssignmentExpression" &&
      owner.right === call &&
      owner.left?.type === "Identifier"
        ? owner.left.name
        : owner?.type === "VariableDeclarator" &&
            owner.init === call &&
            owner.id?.type === "Identifier"
          ? owner.id.name
          : null;
    if (selectorName == null) return;

    const targetBindings = objectPatternBindings(node.params[0]);
    const stateBindings = objectPatternBindings(node.params[1]);
    const conversationId = targetBindings.get("conversationId");
    const hostId = targetBindings.get("hostId");
    const get = stateBindings.get("get");
    const code = source.slice(node.start, node.end);
    if (
      conversationId == null ||
      hostId == null ||
      get == null
    ) {
      return;
    }

    let derivedRemoteExclusion = false;
    walk(node.body, (candidate) => {
      if (candidate.type !== "UnaryExpression" || candidate.operator !== "!") return;
      const some = candidate.argument?.type === "ChainExpression"
        ? candidate.argument.expression : candidate.argument;
      const read = some?.callee?.object;
      const predicate = some?.arguments?.[0];
      if (some?.type === "CallExpression" && memberName(some.callee) === "some" &&
          read?.type === "CallExpression" && read.callee?.name === get &&
          read.arguments.length === 1 && remoteControlAtoms.has(read.arguments[0]?.name) &&
          predicate?.type === "ArrowFunctionExpression" && predicate.params[0]?.type === "Identifier" &&
          predicate.body?.type === "BinaryExpression" && predicate.body.operator === "===" &&
          memberName(predicate.body.left) === "hostId" &&
          predicate.body.left.object?.name === predicate.params[0].name &&
          predicate.body.right?.name === hostId) derivedRemoteExclusion = true;
    });
    if (!code.includes("remote_control_connections") && !derivedRemoteExclusion) return;

    const gitGates = [];
    walk(node.body, (candidate) => {
      if (
        candidate.type === "CallExpression" &&
        candidate.callee?.type === "Identifier" &&
        candidate.callee.name === get &&
        candidate.arguments[0]?.type === "Identifier" &&
        candidate.arguments.some(
          (argument) =>
            argument.type === "Identifier" &&
            argument.name === conversationId,
        )
      ) {
        gitGates.push(candidate);
      }
    });

    if (gitGates.length === 1) {
      selectorGitGates.set(selectorName, gitGates[0]);
    }
  });

  walk(ast, (functionNode) => {
    if (
      functionNode.type !== "FunctionDeclaration" ||
      functionNode.id?.type !== "Identifier"
    ) {
      return;
    }

    const code = source.slice(functionNode.start, functionNode.end);
    if (
      !SIDEBAR_PATCHABLE_SIGNATURES.every((signature) =>
        code.includes(signature),
      )
    ) {
      return;
    }

    const bindings = functionBindings(functionNode);
    const scope = bindings.get("scope");
    const target = bindings.get("target");
    const targetBindings = bodyObjectBindings(functionNode, target);
    const conversationId = targetBindings.get("conversationId");
    const hostId = targetBindings.get("hostId");
    if (scope == null || conversationId == null || hostId == null) return;

    walkWithAncestors(functionNode.body, (node, ancestors) => {
      if (node.type !== "CallExpression") return;
      const properties = objectExpressionProperties(node.arguments[0]);
      if (
        properties.get("scope")?.type !== "Identifier" ||
        properties.get("scope").name !== scope ||
        !properties.has("cwd") ||
        properties.get("hostId")?.type !== "Identifier" ||
        properties.get("hostId").name !== hostId
      ) {
        return;
      }

      const spread = ancestors.at(-1);
      const pushCall = ancestors.at(-2);
      const logical = ancestors.at(-3);
      if (
        spread?.type !== "SpreadElement" ||
        spread.argument !== node ||
        pushCall?.type !== "CallExpression" ||
        memberName(pushCall.callee) !== "push" ||
        logical?.type !== "LogicalExpression" ||
        logical.operator !== "&&" ||
        logical.right !== pushCall ||
        logical.left?.type !== "LogicalExpression" ||
        logical.left.operator !== "&&"
      ) {
        return;
      }

      const gitGate = logical.left.right;
      const isScopeGetCall =
        gitGate?.type === "CallExpression" &&
        gitGate.callee?.type === "MemberExpression" &&
        memberName(gitGate.callee) === "get" &&
        gitGate.callee.object?.type === "Identifier" &&
        gitGate.callee.object.name === scope;
      const isInlineGitGate =
        isScopeGetCall &&
        gitGate.arguments.some(
          (argument) =>
            argument.type === "Identifier" && argument.name === conversationId,
        );

      if (isInlineGitGate) {
        contexts.push({
          kind: "inline",
          logical,
          preservedCondition: logical.left.left,
          pushCall,
        });
        return;
      }

      if (
        gitGate?.type !== "CallExpression" ||
        gitGate.callee?.type !== "MemberExpression" ||
        memberName(gitGate.callee) !== "get" ||
        gitGate.callee.object?.type !== "Identifier" ||
        gitGate.callee.object.name !== scope ||
        gitGate.arguments[0]?.type !== "Identifier"
      ) {
        return;
      }

      const selectorGitGate = selectorGitGates.get(gitGate.arguments[0].name);
      const selectorTarget = objectExpressionProperties(gitGate.arguments[1]);
      if (
        selectorGitGate == null ||
        selectorTarget.get("conversationId")?.type !== "Identifier" ||
        selectorTarget.get("conversationId").name !== conversationId ||
        selectorTarget.get("hostId")?.type !== "Identifier" ||
        selectorTarget.get("hostId").name !== hostId
      ) {
        return;
      }

      contexts.push({
        kind: "selector",
        selectorGitGate,
      });
    });
  });

  return contexts;
}

function fileManagerMessageExpression(platformVariable) {
  const finder =
    "{id:`sidebarElectron.openWorkspaceRootInFinder`," +
    "defaultMessage:`Reveal in Finder`," +
    "description:`Menu item to reveal a folder in Finder`}";
  const explorer =
    "{id:`sidebarElectron.openWorkspaceRootInExplorer`," +
    "defaultMessage:`Open in Explorer`," +
    "description:`Menu item to open a folder in File Explorer`}";
  const fileManager =
    "{id:`sidebarElectron.openWorkspaceRootInFileManager`," +
    "defaultMessage:`Open in File Manager`," +
    "description:`Menu item to open a folder in the system file manager`}";

  return (
    `${platformVariable}.startsWith(\`mac\`)?${finder}:` +
    `${platformVariable}.startsWith(\`win\`)?${explorer}:${fileManager}`
  );
}

function patchSource(source) {
  if (source.includes(MARKER)) {
    return { status: "already-patched", source };
  }
  const hasNativeAction = hasNativeDirectAction(source);
  const hasPatchableSignatures = PATCHABLE_SIGNATURES.every((signature) =>
    source.includes(signature),
  );
  if (hasNativeAction && !hasPatchableSignatures) {
    return { status: "native", source };
  }

  let ast;
  try {
    ast = parse(source);
  } catch (error) {
    return { status: "parse-failed", phase: "before", error, source };
  }

  if (source.includes(LEGACY_MARKER)) {
    const restored = restoreLegacyMenu(ast, source);
    if (restored == null) return { status: "unexpected-legacy-menu", source };
    const result = patchSource(restored);
    return result.status === "patched" ? result : { ...result, source };
  }

  const { menuBuilders } = findPatchContext(ast, source);
  if (menuBuilders.length === 0 && hasNativeAction) {
    return { status: "native", source };
  }
  if (menuBuilders.length !== 1) {
    return {
      status: "unexpected-menu-builder-count",
      count: menuBuilders.length,
      source,
    };
  }
  const [{ bindings, returns, targetsVariables }] = menuBuilders;
  if (returns.length !== 1) {
    return {
      status: "unexpected-return-count",
      count: returns.length,
      source,
    };
  }

  const [returnNode] = returns;
  const scope = bindings.get("scope");
  const callback = workspaceOpenCallback(returnNode.argument, source, scope);
  if (callback == null) return { status: "missing-workspace-open-callback", source };
  const originalItems = source.slice(
    returnNode.argument.start,
    returnNode.argument.end,
  );
  const itemsVariable = "__codexOpenWorkspaceItems";
  const targetVariable = "__codexFileManagerTarget";
  const platformVariable = "__codexDesktopPlatform";
  const callbackVariable = "__codexOpenWorkspaceInTarget";
  const replacement = [
    `let ${itemsVariable}=${originalItems};`,
    `let ${callbackVariable}=${callback};`,
    ...(targetsVariables.length === 1
      ? [
          `let ${targetVariable}=${targetsVariables[0]}?.targets.find(` +
            `e=>e.target===\`fileManager\`);`,
        ]
      : []),
    `let ${platformVariable}=(` +
      `globalThis.navigator?.userAgentData?.platform??` +
      `globalThis.navigator?.platform??\`\`).toLowerCase();`,
    "return[",
    `{${MARKER}`,
    `id:\`${DIRECT_ACTION_ID}\`,`,
    `message:${fileManagerMessageExpression(platformVariable)},`,
    `icon:${
      targetsVariables.length === 1
        ? `${targetVariable}?.resolvedIcon??${targetVariable}?.icon??`
        : ""
    }${itemsVariable}[0]?.icon,`,
    `onSelect:()=>${callbackVariable}(\`fileManager\`)},`,
    `...${itemsVariable}]`,
  ].join("");
  const next =
    source.slice(0, returnNode.start) +
    replacement +
    source.slice(returnNode.end);

  try {
    parse(next);
  } catch (error) {
    return { status: "parse-failed", phase: "after", error, source };
  }

  return { status: "patched", source: next };
}

function patchSidebarSource(source, relatedSources = []) {
  if (source.includes(SIDEBAR_MARKER)) {
    return { status: "already-patched", source };
  }
  if (hasNativeDirectAction(source)) {
    return { status: "native", source };
  }

  let ast;
  try {
    ast = parse(source);
  } catch (error) {
    return { status: "parse-failed", phase: "before", error, source };
  }

  const contexts = findSidebarPatchContexts(ast, source, relatedSources);
  if (contexts.length !== 1) {
    return {
      status: "unexpected-sidebar-menu-gate-count",
      count: contexts.length,
      source,
    };
  }

  const [context] = contexts;
  let next;
  if (context.kind === "selector") {
    const { selectorGitGate } = context;
    next =
      source.slice(0, selectorGitGate.start) +
      `!0${SIDEBAR_MARKER}` +
      source.slice(selectorGitGate.end);
  } else {
    const { logical, preservedCondition, pushCall } = context;
    const replacement =
      source.slice(preservedCondition.start, preservedCondition.end) +
      `&&${SIDEBAR_MARKER}` +
      source.slice(pushCall.start, pushCall.end);
    next =
      source.slice(0, logical.start) + replacement + source.slice(logical.end);
  }

  try {
    parse(next);
  } catch (error) {
    return { status: "parse-failed", phase: "after", error, source };
  }

  return { status: "patched", source: next };
}

function patchRspackModuleSource(module) {
  const source = module.source;
  if (source.includes(MARKER)) {
    return { status: "already-patched", source };
  }
  let ast;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
    });
  } catch (error) {
    return { status: "parse-failed", phase: "before", error, source };
  }

  const builders = [];
  walk(ast, (node) => {
    if (!["FunctionExpression", "ArrowFunctionExpression"].includes(node.type) ||
        node.params[0]?.type !== "ObjectPattern" ||
        !["targets", "onOpenInTarget"].every((name) =>
          node.params[0].properties.some((property) =>
            property.type === "Property" && propertyName(property) === name))) {
      return;
    }
    const returns = rspackOpenWorkspaceReturns(node, source);
    if (returns.length > 0) {
      const returnNode = returns.at(-1);
      builders.push({
        node,
        returnNode,
        shape: rspackOpenWorkspaceShape(returnNode),
      });
    }
  });
  if (builders.length !== 1) {
    return { status: "unexpected-menu-builder-count", count: builders.length, source };
  }

  const [{ node: builder, returnNode, shape }] = builders;
  if (shape == null) {
    return { status: "unexpected-menu-builder-shape", source };
  }
  const bindings = objectPatternBindings(builder.params[0]);
  const targets = bindings.get("targets");
  const openTarget = bindings.get("onOpenInTarget");
  if (targets == null || openTarget == null) {
    return { status: "missing-rspack-menu-bindings", source };
  }

  const callbacks = [];
  walk(ast, (node) => {
    if (node.type !== "Property" || propertyName(node) !== "onOpenInTarget" ||
        !["ArrowFunctionExpression", "FunctionExpression"].includes(node.value?.type)) {
      return;
    }
    if (source.slice(node.value.start, node.value.end)
      .includes("persistPreferredTargetPath")) {
      callbacks.push(node.value);
    }
  });
  if (callbacks.length !== 1) {
    return { status: "missing-workspace-open-callback", count: callbacks.length, source };
  }
  const [callback] = callbacks;
  const setDataCalls = [];
  const persistProperties = [];
  walk(callback, (node) => {
    if (node.type === "CallExpression" && memberName(node.callee) === "setData" &&
        source.slice(node.start, node.end).includes("preferredTarget")) {
      setDataCalls.push(node);
    }
    if (node.type === "Property" && propertyName(node) === "persistPreferredTargetPath") {
      persistProperties.push(node);
    }
  });
  if (setDataCalls.length !== 1 || persistProperties.length !== 1) {
    return {
      status: "unexpected-workspace-open-callback",
      count: setDataCalls.length,
      source,
    };
  }

  const persist = "__crPersistPreferredTarget";
  const items = "__crOpenWorkspaceItems";
  const target = "__crFileManagerTarget";
  const platform = "__crDesktopPlatform";
  const setData = setDataCalls[0];
  const persistProperty = persistProperties[0];
  const originalItems = source.slice(returnNode.argument.start, returnNode.argument.end);
  const defaultIcon = shape === "array" ? `${items}[0]?.icon` : `${items}.icon`;
  const directAction = `{${MARKER}id:\`${DIRECT_ACTION_ID}\`,` +
    `message:${fileManagerMessageExpression(platform)},` +
    `icon:${target}?.resolvedIcon??${target}?.icon??${defaultIcon},` +
    `onSelect:()=>${openTarget}(\`fileManager\`,void 0,void 0,!1)}`;
  const replacement = shape === "array" ? [
    `let ${target}=${targets}?.find(e=>e.target===\`fileManager\`);`,
    `let ${items}=${originalItems};`,
    `let ${platform}=(globalThis.navigator?.userAgentData?.platform??` +
      `globalThis.navigator?.platform??\`\`).toLowerCase();`,
    `return[${directAction},...${items}]`,
  ].join("") : [
    `let ${target}=${targets}?.find(e=>e.target===\`fileManager\`);`,
    `let ${items}=${originalItems};`,
    `let ${platform}=(globalThis.navigator?.userAgentData?.platform??` +
      `globalThis.navigator?.platform??\`\`).toLowerCase();`,
    `return{__codexFileManagerAction:${directAction},...${items}}`,
  ].join("");
  const edits = [
    {
      start: callback.params.at(-1).end,
      replacement: `,${persist}=!0`,
    },
    {
      start: setData.start,
      end: setData.end,
      replacement: `${persist}&&(${source.slice(setData.start, setData.end)})`,
    },
    {
      start: persistProperty.value.start,
      end: persistProperty.value.end,
      replacement: `${persist}?${source.slice(
        persistProperty.value.start,
        persistProperty.value.end,
      )}:void 0`,
    },
    {
      start: returnNode.start,
      end: returnNode.end,
      replacement,
    },
  ].sort((left, right) => right.start - left.start);
  let next = source;
  for (const edit of edits) {
    next = next.slice(0, edit.start) + edit.replacement + next.slice(edit.end ?? edit.start);
  }
  try {
    acorn.parse(next, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
    });
  } catch (error) {
    return { status: "parse-failed", phase: "after", error, source };
  }
  return { status: "patched", source: next };
}

function findRspackMenuAggregator(ast) {
  const candidates = [];
  walk(ast, (node) => {
    if (
      !["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]
        .includes(node.type) ||
      node.params[0]?.type !== "ObjectPattern"
    ) {
      return;
    }
    const bindings = objectPatternBindings(node.params[0]);
    const openWorkspaceItem = bindings.get("openWorkspaceItem");
    if (openWorkspaceItem == null) return;
    walk(node.body, (candidate) => {
      if (candidate.type !== "ObjectExpression") return;
      const props = objectExpressionProperties(candidate);
      const id = props.get("id"), items = props.get("items");
      if (id?.type === "Literal" && id.value === "window" && items?.type === "ArrayExpression") {
        candidates.push({ node, openWorkspaceItem, items });
      }
    });
  });
  return candidates;
}

function patchRspackMenuAggregatorSource(source) {
  if (source.includes(AGGREGATOR_MARKER)) {
    if (source.split(AGGREGATOR_MARKER).length !== 2 || source.split(DIRECT_MENU_SPREAD).length !== 2
      || !source.includes("__codexFileManagerAction:__crDirect,...__crRest")) {
      return { status: "incomplete-menu-aggregator-marker", source };
    }
    return { status: "already-patched", source };
  }
  let ast;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
    });
  } catch (error) {
    return { status: "parse-failed", phase: "before", error, source };
  }

  const candidates = findRspackMenuAggregator(ast);
  if (candidates.length !== 1) {
    return {
      status: "unexpected-menu-aggregator-count",
      count: candidates.length,
      source,
    };
  }
  const [{ node, openWorkspaceItem, items }] = candidates;
  const declarations = [];
  walkWithAncestors(node.body, (candidate, ancestors) => {
    if (
      candidate.type === "VariableDeclarator" &&
      candidate.id?.type === "Identifier" &&
      candidate.init?.type === "Identifier" &&
      candidate.init.name === openWorkspaceItem
    ) {
      declarations.push({
        declarator: candidate,
        declaration: ancestors.at(-1),
      });
    }
  });
  if (
    declarations.length !== 1 ||
    declarations[0].declaration?.type !== "VariableDeclaration" ||
    declarations[0].declaration.declarations.length !== 1
  ) {
    return {
      status: "unexpected-menu-aggregator-declaration",
      count: declarations.length,
      source,
    };
  }
  const { declarator, declaration } = declarations[0];
  const menuVariable = declarator.id.name;
  const spreads = items.elements.filter((candidate) => {
    if (candidate?.type !== "SpreadElement") return false;
    const argument = candidate.argument;
    return (
      argument?.type === "ConditionalExpression" &&
      argument.test?.type === "BinaryExpression" &&
      argument.test.operator === "==" &&
      argument.test.left?.type === "Literal" &&
      argument.test.left.value == null &&
      argument.test.right?.type === "Identifier" &&
      argument.test.right.name === menuVariable &&
      argument.consequent?.type === "ArrayExpression" &&
      argument.consequent.elements.length === 0 &&
      argument.alternate?.type === "ArrayExpression" &&
      argument.alternate.elements.length === 1 &&
      argument.alternate.elements[0]?.type === "Identifier" &&
      argument.alternate.elements[0].name === menuVariable
    );
  });
  if (spreads.length !== 1) {
    return {
      status: "unexpected-menu-aggregator-spread-count",
      count: spreads.length,
      source,
    };
  }
  const [spread] = spreads;
  const originalSpread = source.slice(spread.start, spread.end);
  const edits = [
    {
      start: declaration.start,
      end: declaration.end,
      replacement: `let ${menuVariable}=${openWorkspaceItem},` +
        `__crFileManagerAction=null;if(null!=${menuVariable}?.` +
        `__codexFileManagerAction){const{__codexFileManagerAction:` +
        `__crDirect,...__crRest}=${menuVariable};__crFileManagerAction=` +
        `__crDirect;${menuVariable}=__crRest}${AGGREGATOR_MARKER};`,
    },
    {
      start: spread.start,
      end: spread.end,
      replacement: DIRECT_MENU_SPREAD + originalSpread,
    },
  ].sort((left, right) => right.start - left.start);
  let next = source;
  for (const edit of edits) {
    next = next.slice(0, edit.start) + edit.replacement + next.slice(edit.end);
  }
  try {
    acorn.parse(next, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
    });
  } catch (error) {
    return { status: "parse-failed", phase: "after", error, source };
  }
  return { status: "patched", source: next };
}

function selectTargets(bundles) {
  const platforms = [...new Set(bundles.map((bundle) => bundle.platform))];
  return platforms.flatMap((platform) => {
    const candidates = bundles.filter((bundle) => bundle.platform === platform);
    const patchable = candidates.filter(({ source }) =>
      source.includes(MARKER) || source.includes(LEGACY_MARKER) ||
      PATCHABLE_SIGNATURES.every((signature) => source.includes(signature)),
    );
    const native = candidates.filter(({ source }) => hasNativeDirectAction(source));
    // 无法识别时仍进入核心检查，不能把 chunk 迁移误报为无需修补。
    const openMenus = patchable.length > 0 ? patchable
      : native.length > 0 ? native : candidates.slice(0, 1);
    const sidebars = candidates.filter(({ source }) =>
      source.includes(SIDEBAR_MARKER) || hasSidebarMenuSignatures(source),
    );
    return [
      ...openMenus.map((target) => ({ ...target, patchKind: "open-menu" })),
      ...sidebars.map((target) => ({ ...target, patchKind: "sidebar" })),
    ];
  });
}

function selectRspackMenuAggregatorTargets(platform, workspaceCopies, aggregators) {
  const aggregatorIds = new Set(
    aggregators.map((candidate) => candidate.id),
  );
  if (
    aggregators.length !== workspaceCopies.length ||
    aggregatorIds.size !== 1
  ) {
    throw new Error(
      `[${platform}] expected Rspack menu aggregator copies matching ` +
      `${workspaceCopies.length} workspace implementation(s), found ` +
      `${aggregators.length} module(s), ${aggregatorIds.size} id(s)`,
    );
  }
  return aggregators.map((aggregator) => ({
    platform,
    rspack: true,
    patchKind: "menu-aggregator",
    ...aggregator,
  }));
}

function findTargets(platform) {
  const requested = platform ? [platform] : PLATFORMS.filter((item) =>
    fs.existsSync(path.join(SRC_DIR, item, "_asar", "webview", "assets")));
  const rspackTargets = [];
  const legacyPlatforms = [];
  for (const current of requested) {
    const assets = path.join(SRC_DIR, current, "_asar", "webview", "assets");
    if (!isRspackFrontend(assets)) {
      legacyPlatforms.push(current);
      continue;
    }
    const candidates = findFrontendModules(assets, {
      all: [
        "localConversation.openTarget.error",
        "persistPreferredTargetPath",
        "onOpenInTarget",
        "open-workspace-in",
      ],
    });
    const ids = new Set(candidates.map((candidate) => candidate.id));
    if (candidates.length === 0 || ids.size !== 1) {
      throw new Error(
        `[${current}] expected one Rspack workspace menu implementation, found ` +
        `${candidates.length} module(s), ${ids.size} id(s)`,
      );
    }
    const shapesByCandidate = candidates.map((candidate) => {
      const inspected = inspectRspackOpenWorkspaceShape(candidate.source);
      return {
        candidate,
        shape: inspected?.shape ?? "unknown",
      };
    });
    const shapes = new Set(shapesByCandidate.map(({ shape }) => shape));
    if (shapes.size !== 1 || shapes.has("unknown")) {
      throw new Error(
        `[${current}] Rspack workspace menu has inconsistent return ` +
        `shapes: ${shapesByCandidate.map(({ candidate, shape }) =>
          `${path.basename(candidate.file)}#${candidate.id}:${shape}`)
          .join(", ")}`,
      );
    }
    rspackTargets.push(...candidates.map((candidate) => ({
      platform: current,
      rspack: true,
      patchKind: "open-menu",
      ...candidate,
    })));
    if (shapes.has("object")) {
      const aggregators = findFrontendModules(assets, {
        all: ["openWorkspaceItem", '"window"', "items:"],
        test: (source) => findRspackMenuAggregator(parse(source)).length > 0,
      });
      rspackTargets.push(...selectRspackMenuAggregatorTargets(
        current,
        candidates,
        aggregators,
      ));
    }
  }

  const appInitialTargets = legacyPlatforms.length > 0
    ? locateBundles({
        dir: "assets",
        pattern: /^app-initial-.*\.js$/,
      })
        .filter((target) => legacyPlatforms.includes(target.platform))
        .map((target) => ({
          ...target,
          source: fs.readFileSync(target.path, "utf-8"),
        }))
    : [];
  const appPrimaryTargets = legacyPlatforms.length > 0
    ? locateBundles({
        dir: "assets",
        pattern: /^app-primary-.*\.js$/,
      })
        .filter((target) => legacyPlatforms.includes(target.platform))
        .map((target) => ({
          ...target,
          source: fs.readFileSync(target.path, "utf-8"),
        }))
    : [];

  const bundles = [...appInitialTargets, ...appPrimaryTargets];
  const targets = [
    ...rspackTargets,
    ...selectTargets(bundles).map((target) => ({
    ...target,
    relatedSources: bundles.filter((bundle) =>
      bundle.platform === target.platform && bundle.path !== target.path,
    ),
    })),
  ];
  return targets;
}

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const platform = args.find((item) => PLATFORMS.includes(item));
  const targets = findTargets(platform);

  if (targets.length === 0) {
    console.error("  [x] No matching thread action bundle found");
    process.exitCode = 1;
    return;
  }

  for (const current of new Set(targets.map(target => target.platform))) {
    for (const kind of ["open-menu", "sidebar"]) {
      const matches = targets.filter(target => target.platform === current && target.patchKind === kind);
      if (matches.length > 1 && !matches.every(target => target.rspack)) {
        console.error(`  [x] ${current}: ambiguous ${kind} bundles (${matches.length})`);
        process.exitCode = 1;
        return;
      }
    }
  }

  let patched = 0;
  let failed = 0;
  for (const target of targets) {
    const label = relPath(target.rspack ? target.file : target.path);
    // 新版的两个补丁可能落在同一 bundle，必须读取上一阶段写入后的内容。
    const source = fs.readFileSync(target.rspack ? target.file : target.path, "utf-8");
    const result =
      target.patchKind === "menu-aggregator"
        ? patchRspackMenuAggregatorSource(target.source)
        : target.rspack
        ? patchRspackModuleSource(target)
        : target.patchKind === "sidebar"
        ? patchSidebarSource(source, target.relatedSources)
        : patchSource(source);

    if (result.status === "native") {
      console.log(
        `  [ok] ${label}: upstream exposes the thread folder action directly`,
      );
      continue;
    }
    if (result.status === "already-patched") {
      console.log(`  [ok] ${label}: already patched`);
      continue;
    }
    if (result.status === "patched") {
      if (isCheck) {
        console.log(
          `  [?] ${label}: would expose the file manager action (${target.patchKind})`,
        );
      } else {
        fs.writeFileSync(
          target.rspack ? target.file : target.path,
          target.rspack ? replaceFrontendModule(target, result.source) : result.source,
          "utf-8",
        );
        console.log(
          `  [ok] ${label}: file manager action exposed (${target.patchKind})`,
        );
      }
      patched++;
      continue;
    }

    const detail =
      result.count == null
        ? result.error?.message ?? result.status
        : `${result.status} (${result.count})`;
    console.log(`  [x] ${label}: ${detail}`);
    failed++;
  }

  console.log(
    `  [done] ${isCheck ? "would patch" : "patched"} ${patched} file(s)`,
  );
  if (failed > 0) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = {
  AGGREGATOR_MARKER,
  DIRECT_ACTION_ID,
  LEGACY_MARKER,
  MARKER,
  SIDEBAR_MARKER,
  findTargets,
  hasSidebarMenuSignatures,
  hasNativeDirectAction,
  inspectRspackOpenWorkspaceShape,
  patchRspackMenuAggregatorSource,
  patchRspackModuleSource,
  patchSidebarSource,
  patchSource,
  selectRspackMenuAggregatorTargets,
  selectTargets,
};
