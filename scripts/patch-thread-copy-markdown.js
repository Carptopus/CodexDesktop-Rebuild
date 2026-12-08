#!/usr/bin/env node
/** 修复未打开会话时“复制为 Markdown”取不到完整历史的问题。 */
const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("acorn");
const { SRC_DIR, relPath } = require("./patch-util");
const {
  findFrontendModules,
  isRspackFrontend,
  replaceFrontendModule,
  rspackModules,
  moduleExports,
  moduleImports,
} = require("./rspack-util");

const MARKER = "/* CodexRebuild: copy complete conversation Markdown */";
const ERROR_ID = "threadActions.copyConversationMarkdown.copyConversationMarkdownError";
const PLATFORMS = ["mac-arm64", "mac-x64", "win"];

function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  if (node.type) visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach((child) => walk(child, visit));
    else if (value?.type) walk(value, visit);
  }
}

function collect(node, predicate) {
  const matches = [];
  walk(node, (candidate) => {
    if (predicate(candidate)) matches.push(candidate);
  });
  return matches;
}

function name(node) { return node?.name ?? node?.value ?? null; }

function operands(node) {
  return node?.type === "LogicalExpression" && node.operator === "&&"
    ? [...operands(node.left), ...operands(node.right)]
    : [node];
}

function objectPatternBindings(pattern) {
  const bindings = new Map();
  if (pattern?.type !== "ObjectPattern") return bindings;
  for (const property of pattern.properties) {
    if (property.type !== "Property") continue;
    const key = name(property.key);
    const value = property.value?.type === "Identifier"
      ? property.value
      : property.value?.type === "AssignmentPattern" &&
          property.value.left?.type === "Identifier"
        ? property.value.left
        : null;
    if (key != null && value != null) bindings.set(key, value.name);
  }
  return bindings;
}

function objectProperties(node) {
  const properties = new Map();
  if (node?.type !== "ObjectExpression") return properties;
  for (const property of node.properties) {
    if (property.type === "Property") properties.set(name(property.key), property.value);
  }
  return properties;
}

function isTrue(node) {
  return node?.type === "Literal" && node.value === true ||
    node?.type === "UnaryExpression" && node.operator === "!" &&
      node.argument?.type === "Literal" && node.argument.value === 0;
}

function inspectNativeCopyAction(source) {
  if (!source.includes(ERROR_ID)) return null;
  let ast;
  try {
    ast = parse(source, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
    });
  } catch {
    return null;
  }
  const actions = collect(ast, (node) =>
    ["FunctionExpression", "ArrowFunctionExpression"].includes(node.type) &&
    node.params[0]?.type === "ObjectPattern" &&
    source.slice(node.start, node.end).includes(ERROR_ID));
  if (actions.length !== 1) return null;
  const [action] = actions;
  const bindings = objectPatternBindings(action.params[0]);
  const required = [
    "scope",
    "conversationId",
    "hostId",
    "threadAccess",
    "parentConversationId",
    "getMarkdown",
    "intl",
  ];
  if (!required.every((key) => bindings.has(key))) return null;

  const controllers = collect(action, (node) =>
    node.type === "VariableDeclarator" &&
    node.id?.type === "Identifier" &&
    node.init?.type === "NewExpression" &&
    name(node.init.callee) === "AbortController");
  if (controllers.length !== 1) return null;
  const [controller] = controllers;
  const signals = collect(action, (node) =>
    node.type === "VariableDeclarator" &&
    node.id?.type === "ObjectPattern" &&
    node.init?.type === "Identifier" &&
    node.init.name === controller.id.name &&
    objectPatternBindings(node.id).has("signal"));
  if (signals.length !== 1) return null;
  const signal = objectPatternBindings(signals[0].id).get("signal");

  const historyLoads = collect(action, (node) =>
    node.type === "CallExpression" &&
    name(node.callee?.property) === "ensureConversationHistoryLoaded");
  const forceLoads = historyLoads.filter((call) => {
    const options = objectProperties(call.arguments[2]);
    return isTrue(options.get("force")) &&
      options.get("threadAccess")?.type === "Identifier" &&
      options.get("threadAccess").name === bindings.get("threadAccess");
  });
  const primaryLoads = forceLoads.filter((call) =>
    call.arguments[0]?.type === "Identifier" &&
    call.arguments[0].name === bindings.get("conversationId"));
  if (primaryLoads.length !== 1 || forceLoads.length !== 2) return null;

  const ancestryCalls = collect(action, (node) =>
    node.type === "CallExpression" &&
    name(node.callee?.property) === "getConversationAncestry" &&
    node.arguments.length === 1 &&
    node.arguments[0]?.type === "Identifier" &&
    node.arguments[0].name === bindings.get("conversationId"));
  const parentReads = collect(action, (node) =>
    node.type === "MemberExpression" &&
    name(node.property) === "parentThreadId");
  if (ancestryCalls.length !== 1 || parentReads.length !== 1) return null;

  const parentLoads = forceLoads.filter((call) =>
    call !== primaryLoads[0] &&
    call.arguments[0]?.type === "Identifier" &&
    call.arguments[0].name !== bindings.get("conversationId"));
  if (parentLoads.length !== 1) return null;

  const renderCalls = collect(action, (node) =>
    node.type === "CallExpression" &&
    node.callee?.type === "Identifier" &&
    node.callee.name === bindings.get("getMarkdown") &&
    node.arguments.length >= 2);
  if (renderCalls.length !== 1) return null;
  const renderCall = renderCalls[0];
  if (
    renderCall.arguments[0]?.type !== "Identifier" ||
    renderCall.arguments[0].name !== signal ||
    renderCall.arguments[1]?.type !== "Identifier" ||
    renderCall.arguments[1].name !== parentLoads[0].arguments[0].name ||
    primaryLoads[0].start >= ancestryCalls[0].start ||
    ancestryCalls[0].start >= parentLoads[0].start ||
    parentLoads[0].start >= renderCall.start
  ) {
    return null;
  }
  return {
    action: action.id?.name ?? "<anonymous>",
    signal,
    parent: parentLoads[0].arguments[0].name,
  };
}

function inspectNativeCopyReader(modules) {
  const readers = [];
  for (const module of modules) {
    let exports;
    try {
      exports = moduleExports(module);
    } catch {
      continue;
    }
    for (const entry of exports) {
      const value = entry.value;
      const legacyHistoryReady =
        value.includes("isBackgroundSubagentsEnabled:!0");
      const statefulHistoryReady = [
        "Conversation history is unavailable",
        "throwIfAborted",
        ".watch(",
        ".promise",
        ".reject(",
        ".resolve(",
        "threadId",
      ].every((signature) => value.includes(signature));
      if (
        value.includes("parentConversationId") &&
        value.includes("\"unloaded\"") &&
        value.includes("\"missing\"") &&
        value.includes("\"unavailable\"") &&
        value.includes("\"error\"") &&
        value.includes("\"ready\"") &&
        value.includes("throwIfAborted") &&
        (legacyHistoryReady || statefulHistoryReady)
      ) {
        readers.push({ module, ...entry });
      }
    }
  }
  return readers.length === 1 ? readers[0] : null;
}

function inspectNativeCopyWiring(modules, reader) {
  let matched = null;
  for (const module of modules) {
    if (!module.source.includes("getMarkdown")) continue;
    const imports = new Map(moduleImports(module)
      .filter((entry) => entry.id === reader.module.id)
      .map((entry) => [entry.local, entry]));
    if (imports.size === 0) continue;
    let ast;
    try {
      ast = parse(module.source, {
        ecmaVersion: "latest",
        sourceType: "script",
        allowReturnOutsideFunction: true,
      });
    } catch {
      continue;
    }
    walk(ast, (node) => {
      if (matched || node.type !== "Property" || name(node.key) !== "getMarkdown") {
        return;
      }
      const calls = collect(node.value, (candidate) => {
        if (candidate.type !== "CallExpression" || candidate.arguments.length < 3) {
          return false;
        }
        const callee = candidate.callee?.type === "SequenceExpression"
          ? candidate.callee.expressions.at(-1)
          : candidate.callee;
        return name(callee?.property) === reader.exported &&
          callee.object?.type === "Identifier" &&
          imports.has(callee.object.name);
      });
      if (calls.length === 1) {
        const callee = calls[0].callee?.type === "SequenceExpression"
          ? calls[0].callee.expressions.at(-1)
          : calls[0].callee;
        matched = { module, import: imports.get(callee.object.name), call: calls[0] };
      }
    });
  }
  return matched;
}

function inspectNativeRspackCopyPath(module) {
  const action = inspectNativeCopyAction(module.source);
  if (action == null) return null;
  let modules;
  try {
    modules = rspackModules(module.chunkSource);
  } catch {
    return null;
  }
  const reader = inspectNativeCopyReader(modules);
  if (reader == null) return null;
  const wiringModules = new Map(modules.map((entry) => [
    `${entry.file}:${entry.id}`,
    entry,
  ]));
  for (const related of module.relatedModules ?? []) {
    wiringModules.set(`${related.file}:${related.id}`, related);
  }
  const wiring = inspectNativeCopyWiring([...wiringModules.values()], reader);
  if (wiring == null) return null;
  return {
    action,
    readerModule: reader.module.id,
    readerExport: reader.exported,
    wiringModule: wiring.module.id,
  };
}

function findHelpers(ast, source) {
  const found = { complete: [], render: [], visible: [], excluded: [] };
  walk(ast, (node) => {
    if (node.type !== "FunctionDeclaration" || !node.id) return;
    const body = source.slice(node.start, node.end);
    const keys = node.params[0]?.type === "ObjectPattern"
      ? node.params[0].properties.map((property) => name(property.key)) : [];
    if (["visibleTurnEntries", "title", "cwd"].every((key) => keys.includes(key)) &&
        body.includes("renderConversationMarkdown")) found.render.push(node.id.name);
    if (["conversationRequests", "conversationTurns", "hasConversation", "parentConversationTurns", "subagentParentThreadId"]
      .every((key) => keys.includes(key))) found.visible.push(node.id.name);
    if (body.includes("Conversation must be resumed before loading history")) {
      walk(node.body, (child) => {
        if (child.type !== "VariableDeclarator") return;
        const call = child.init;
        if (call?.type === "CallExpression" && call.callee.type === "Identifier" &&
            call.arguments.length === 1 && name(call.arguments[0]?.callee?.property) === "getConversation") {
          found.complete.push(call.callee.name);
        }
      });
    }
    const options = node.params[1];
    const optionKeys = options?.type === "ObjectPattern"
      ? options.properties.map((property) => name(property.key)) : [];
    if (["conversationId", "isBackgroundSubagentsEnabled", "markdownLimit"].every((key) => optionKeys.includes(key)) &&
        body.includes("visibleTurnEntries")) {
      const first = node.body.body[0];
      if (first?.type === "IfStatement" && first.test.type === "CallExpression" &&
          first.test.callee.type === "Identifier" && first.consequent.type === "ReturnStatement" &&
          first.consequent.argument?.type === "Literal" && first.consequent.argument.value === null) {
        found.excluded.push(first.test.callee.name);
      }
    }
  });
  if (Object.values(found).some((matches) => matches.length !== 1)) return null;
  return Object.fromEntries(Object.entries(found).map(([key, matches]) => [key, matches[0]]));
}

function validatePatched(source) {
  if (source.split(MARKER).length !== 2) throw new Error("补丁标记数量异常");
  const ast = parse(source, {
    ecmaVersion: "latest",
    sourceType: "module",
    allowReturnOutsideFunction: true,
  });
  const marked = collect(ast, (node) =>
    ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type) &&
    node.body?.type === "BlockStatement" &&
    source.slice(node.body.start + 1).startsWith(MARKER));
  if (marked.length !== 1) throw new Error("补丁标记未唯一位于复制动作中");
  const body = source.slice(marked[0].start, marked[0].end);
  if (!body.includes("force:!0") ||
      !body.includes("getConversation(") ||
      !body.includes("会话历史不完整") ||
      !body.includes("无法写入剪贴板")) {
    throw new Error("补丁完整历史或失败保护结构异常");
  }
}

function validateRspackPatched(source) {
  if (source.split(MARKER).length !== 2) throw new Error("补丁标记数量异常");
  const ast = parse(source, {
    ecmaVersion: "latest",
    sourceType: "script",
    allowReturnOutsideFunction: true,
  });
  const marked = collect(ast, (node) =>
    ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type) &&
    node.body?.type === "BlockStatement" &&
    source.slice(node.body.start + 1).startsWith(MARKER));
  if (marked.length !== 1) throw new Error("补丁标记未唯一位于复制动作中");
  const [action] = marked;
  const body = source.slice(action.start, action.end);
  const ensureCalls = collect(action, (node) =>
    node.type === "CallExpression" &&
    name(node.callee?.property) === "ensureConversationHistoryLoaded");
  const rendered = collect(action, (node) =>
    node.type === "VariableDeclarator" && node.init?.type === "AwaitExpression" &&
    node.init.argument?.type === "CallExpression" &&
    node.init.argument.callee?.type === "MemberExpression" &&
    node.init.argument.callee.object?.type === "Identifier" &&
    node.init.argument.callee.object.name === "__crMarkdown");
  if (ensureCalls.length !== 1 || ensureCalls[0].start > rendered[0]?.init?.start ||
      rendered.length !== 1 ||
      !source.slice(ensureCalls[0].arguments[2]?.start, ensureCalls[0].arguments[2]?.end)
        .includes("force:!0") ||
      !body.includes("无法写入剪贴板") ||
      !body.includes("会话没有可复制的内容")) {
    throw new Error("Rspack 完整历史复制或失败保护结构异常");
  }
}

function patchSource(source) {
  if (source.includes(MARKER)) {
    try { validatePatched(source); return { status: "already-patched", source }; }
    catch (error) { return { status: "unexpected-shape", source, reason: error.message }; }
  }
  if (!source.includes(ERROR_ID)) return { status: "signature-missing", source };
  let ast;
  try { ast = parse(source, { ecmaVersion: "latest", sourceType: "module" }); }
  catch (error) { return { status: "parse-error", source, reason: error.message }; }

  const candidates = [];
  walk(ast, (node) => {
    if (node.type !== "FunctionDeclaration" || node.params.length !== 1 || node.params[0].type !== "ObjectPattern") return;
    const bindings = new Map(node.params[0].properties.map((property) => [name(property.key), name(property.value)]));
    if (["scope", "conversationId", "parentConversationId", "getMarkdown", "intl"]
      .every((key) => bindings.has(key)) && source.slice(node.start, node.end).includes(ERROR_ID)) {
      candidates.push({ node, bindings });
    }
  });
  if (candidates.length !== 1) return { status: "ambiguous-copy-action", source, count: candidates.length };

  const { node, bindings } = candidates[0];
  const statements = node.body.body;
  const chain = statements[0]?.expression;
  const iife = chain?.callee?.object?.callee;
  const body = iife?.body?.body;
  const ensure = body?.[0]?.expression?.argument;
  const markdown = body?.[1]?.declarations?.[0];
  const parts = operands(body?.[2]?.expression);
  const copy = parts[2];
  const success = parts[3];
  const text = (item) => item ? source.slice(item.start, item.end) : "";
  if (statements.length !== 1 || statements[0].type !== "ExpressionStatement" ||
      name(chain?.callee?.property) !== "catch" || chain.arguments.length !== 1 ||
      iife?.type !== "ArrowFunctionExpression" || !iife.async || body?.length !== 3 ||
      body[0].expression?.type !== "AwaitExpression" || ensure?.type !== "CallExpression" ||
      name(ensure.callee?.property) !== "ensureConversationHistoryLoaded" || ensure.arguments.length !== 2 ||
      name(ensure.arguments[0]) !== bindings.get("conversationId") || body[1].declarations?.length !== 1 ||
      markdown?.id?.type !== "Identifier" || markdown.init?.type !== "AwaitExpression" ||
      name(markdown.init.argument?.callee) !== bindings.get("getMarkdown") ||
      body[2].type !== "ExpressionStatement" || parts.length !== 4 ||
      copy?.type !== "AwaitExpression" || copy.argument?.type !== "CallExpression" ||
      copy.argument.arguments.length !== 1 || name(copy.argument.arguments[0]) !== markdown.id.name ||
      success?.type !== "CallExpression" || name(success.callee?.property) !== "success" ||
      !text(success).includes("copyConversationMarkdownSuccess")) {
    return { status: "unsupported-copy-structure", source };
  }
  const helpers = findHelpers(ast, source);
  if (!helpers) return { status: "unsupported-history-renderer", source };
  const nonempty = `${text(parts[0])}&&${text(parts[1])}`;
  const id = bindings.get("conversationId");
  const parent = bindings.get("parentConversationId");
  const value = markdown.id.name;
  const fallback = `if(!(${nonempty})){` +
    `const __crClient=${text(ensure.callee.object)};` +
    `const __crConversation=await __crClient.getConversation(${id});` +
    `const __crParent=${parent}==null?null:await __crClient.getConversation(${parent});` +
    `if(__crConversation==null||(${parent}!=null&&__crParent==null)||${helpers.excluded}(__crConversation.threadSource))throw new Error("会话不可导出");` +
    `const __crTurns=${helpers.complete}(__crConversation);` +
    `const __crParentTurns=${parent}==null?[]:${helpers.complete}(__crParent);` +
    `if(__crTurns==null||__crParentTurns==null)throw new Error("会话历史不完整");` +
    `const {visibleTurnEntries:__crEntries}=${helpers.visible}({conversationRequests:__crConversation.requests,conversationTurns:__crTurns,hasConversation:!0,isBackgroundSubagentsEnabled:!0,parentConversationTurns:__crParentTurns,subagentParentThreadId:${parent}});` +
    `${value}=await ${helpers.render}({cwd:__crConversation.cwd,title:__crConversation.title,projectlessOutputDirectory:__crConversation.projectlessOutputDirectory,isBackgroundSubagentsEnabled:!0,visibleTurnEntries:__crEntries});}`;
  const guards = `if(!(${nonempty}))throw new Error("会话没有可复制的内容");` +
    `if(!(${text(copy)}))throw new Error("无法写入剪贴板");${text(success)};`;
  const edits = [
    { start: ensure.end - 1, replacement: ",{force:!0}" },
    { start: body[2].start, end: body[2].end, replacement: fallback + guards },
    { start: node.body.start + 1, replacement: `${MARKER}return ` },
  ].sort((a, b) => b.start - a.start);
  let result = source;
  for (const edit of edits) result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end ?? edit.start);
  try { validatePatched(result); }
  catch (error) { return { status: "invalid-patch-result", source, reason: error.message }; }
  return { status: "patched", source: result };
}

function patchRspackModuleSource(module) {
  const source = module.source;
  if (source.includes(MARKER)) {
    try {
      validateRspackPatched(source);
      return { status: "already-patched", source };
    } catch (error) {
      return { status: "unexpected-shape", source, reason: error.message };
    }
  }
  const native = inspectNativeRspackCopyPath(module);
  if (native != null) {
    return { status: "native", source, native };
  }
  if (!source.includes(ERROR_ID)) return { status: "signature-missing", source };

  let ast;
  try {
    ast = parse(source, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
    });
  } catch (error) {
    return { status: "parse-error", source, reason: error.message };
  }

  const candidates = collect(ast, (node) =>
    ["FunctionExpression", "ArrowFunctionExpression"].includes(node.type) &&
    node.params[0]?.type === "ObjectPattern" &&
    source.slice(node.start, node.end).includes(ERROR_ID));
  if (candidates.length !== 1) {
    return { status: "ambiguous-copy-action", source, count: candidates.length };
  }

  const action = candidates[0];
  const bindings = new Map(action.params[0].properties
    .filter((property) => property.type === "Property")
    .map((property) => [name(property.key), name(property.value)]));
  const requiredBindings = ["scope", "conversationId", "parentConversationId", "getMarkdown", "intl"];
  if (!requiredBindings.every((key) => bindings.has(key))) {
    return { status: "unsupported-copy-structure", source };
  }

  const ensureCalls = collect(action, (node) => node.type === "CallExpression" &&
    name(node.callee?.property) === "ensureConversationHistoryLoaded");
  const markdownDeclarations = collect(action, (node) => node.type === "VariableDeclarator" &&
    node.id?.type === "Identifier" && node.init?.type === "AwaitExpression" &&
    name(node.init.argument?.callee) === bindings.get("getMarkdown"));
  const statements = collect(action, (node) => node.type === "ExpressionStatement" &&
    node.expression?.type === "LogicalExpression" &&
    source.slice(node.start, node.end).includes("copyConversationMarkdownSuccess"));
  if (ensureCalls.length !== 1 || markdownDeclarations.length !== 1 || statements.length !== 1 ||
      ensureCalls[0].arguments.length !== 2 ||
      name(ensureCalls[0].arguments[0]) !== bindings.get("conversationId")) {
    return { status: "unsupported-copy-structure", source };
  }

  const statement = statements[0];
  const copies = collect(statement, (node) => node.type === "AwaitExpression" &&
    node.argument?.type === "CallExpression" && node.argument.arguments.length === 1 &&
    name(node.argument.arguments[0]) === markdownDeclarations[0].id.name);
  const successes = collect(statement, (node) => node.type === "CallExpression" &&
    name(node.callee?.property) === "success" &&
    source.slice(node.start, node.end).includes("copyConversationMarkdownSuccess"));
  if (copies.length !== 1 || successes.length !== 1) {
    return { status: "unsupported-copy-structure", source };
  }
  const copy = copies[0];
  const success = successes[0];

  const renderExports = rspackModules(module.chunkSource).flatMap((dependency) => {
    if (!dependency.source.includes("renderConversationMarkdown")) return [];
    return moduleExports(dependency)
      .filter(({ value }) => value.includes("conversationId") &&
        value.includes("visibleTurnEntries") && value.includes(".get("))
      .map((entry) => ({ ...entry, dependency }));
  });
  if (renderExports.length !== 1) {
    return { status: "unsupported-history-renderer", source };
  }
  const [{ dependency: renderModule, exported: renderExport }] = renderExports;

  const ensure = ensureCalls[0];
  const markdown = markdownDeclarations[0];
  const value = markdown.id.name;
  const scope = bindings.get("scope");
  const conversationId = bindings.get("conversationId");
  const renderedMarkdown =
    `await __crMarkdown.${renderExport}(${scope},` +
    `{conversationId:${conversationId},isBackgroundSubagentsEnabled:!0})`;
  const guards =
    `if(${value}==null||0===${value}.trim().length)throw new Error("会话没有可复制的内容");` +
    `if(!(${source.slice(copy.start, copy.end)}))throw new Error("无法写入剪贴板");` +
    `${source.slice(success.start, success.end)};`;
  const edits = [
    { start: markdown.init.start, end: markdown.init.end, replacement: renderedMarkdown },
    { start: ensure.end - 1, replacement: ",{force:!0}" },
    { start: statement.start, end: statement.end, replacement: guards },
    {
      start: action.body.start + 1,
      replacement: `${MARKER}var __crMarkdown=${module.requireName}(${JSON.stringify(renderModule.id)});`,
    },
  ].sort((left, right) => right.start - left.start);
  let result = source;
  for (const edit of edits) {
    result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end ?? edit.start);
  }
  try {
    validateRspackPatched(result);
  } catch (error) {
    return { status: "invalid-patch-result", source, reason: error.message };
  }
  return { status: "patched", source: result };
}

function findTargets(platform) {
  const requested = platform ? [platform] : PLATFORMS;
  const targets = [];
  const errors = [];
  for (const current of requested) {
    const assets = path.join(SRC_DIR, current, "_asar", "webview", "assets");
    if (!fs.existsSync(assets)) continue;
    if (isRspackFrontend(assets)) {
      const candidates = findFrontendModules(assets, {
        any: [ERROR_ID, MARKER],
        test: (source) => source.includes(ERROR_ID) || source.includes(MARKER),
      });
      if (candidates.length !== 1) {
        errors.push(`${current}: Rspack 复制动作模块数量异常（${candidates.length}）`);
        continue;
      }
      const relatedModules = findFrontendModules(assets, {
        all: ["getMarkdown", "parentConversationId"],
      }).filter((candidate) =>
        candidate.file !== candidates[0].file || candidate.id !== candidates[0].id);
      targets.push({
        platform: current,
        rspack: true,
        relatedModules,
        ...candidates[0],
      });
      continue;
    }
    const files = fs.readdirSync(assets).filter((file) => /^app-(?:initial|primary)-.*\.js$/.test(file));
    const candidates = files.map((name) => {
      const file = path.join(assets, name);
      return { path: file, source: fs.readFileSync(file, "utf8") };
    }).filter(({ source }) => source.includes(ERROR_ID) || source.includes(MARKER));
    if (candidates.length !== 1) {
      errors.push(`${current}: 复制动作源码签名 ${ERROR_ID} 数量异常（${candidates.length}）`);
      continue;
    }
    targets.push({ platform: current, ...candidates[0] });
  }
  return { targets, errors };
}

function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--check" && !PLATFORMS.includes(arg));
  if (unknown.length) throw new Error(`未知参数：${unknown.join(", ")}`);
  const platforms = args.filter((arg) => PLATFORMS.includes(arg));
  if (platforms.length > 1) throw new Error("只能指定一个平台");
  const check = args.includes("--check");
  const { targets, errors } = findTargets(platforms[0]);
  for (const error of errors) { console.error(`  [x] ${error}`); process.exitCode = 1; }
  if (!targets.length && !errors.length) { console.error("  [x] 缺少目标平台界面资源"); process.exitCode = 1; }
  for (const target of targets) {
    const label = relPath(target.rspack ? target.file : target.path);
    const result = target.rspack ? patchRspackModuleSource(target) : patchSource(target.source);
    if (result.status === "native") {
      console.log(
        `  [ok] ${label}: native full-history copy verified ` +
        `(${result.native.action.action} -> ${result.native.readerModule}.` +
        `${result.native.readerExport})`,
      );
    }
    else if (result.status === "already-patched") console.log(`  [ok] ${label}: already patched`);
    else if (result.status === "patched") {
      if (!check) {
        fs.writeFileSync(target.rspack ? target.file : target.path,
          target.rspack ? replaceFrontendModule(target, result.source) : result.source,
          "utf8");
      }
      console.log(`  [ok] ${label}: ${check ? "check only; no write" : "patched"}`);
    } else {
      console.error(`  [x] ${target.platform}: ${result.status}${result.reason ? `: ${result.reason}` : ""}`);
      process.exitCode = 1;
    }
  }
}

if (require.main === module) {
  try { main(); }
  catch (error) { console.error(`  [x] ${error.message}`); process.exitCode = 1; }
}

module.exports = {
  ERROR_ID,
  MARKER,
  patchSource,
  patchRspackModuleSource,
  findTargets,
  validatePatched,
  validateRspackPatched,
  inspectNativeCopyAction,
  inspectNativeCopyReader,
  inspectNativeCopyWiring,
  inspectNativeRspackCopyPath,
};
