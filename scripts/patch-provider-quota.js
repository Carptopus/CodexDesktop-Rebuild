#!/usr/bin/env node
/**
 * 来源：DevSplash da84a96c，按真实端点隔离额度发送门槛。
 * Scope the desktop composer's OpenAI quota gates to the effective provider.
 * requires_openai_auth selects credentials, not the provider receiving requests.
 * Keep account quota state intact; only explicit custom endpoints ignore it.
 */
const fs = require("fs");
const path = require("path");
const { parse } = require("acorn");
const { SRC_DIR, relPath } = require("./patch-util");
const { isRspackFrontend, findFrontendModules, moduleImports, moduleExports,
  replaceFrontendModule } = require("./rspack-util");

const MARKER = "/* Codex custom provider quota patch */";
const CUSTOM = "__codexUsesCustomProvider";
const PROVIDER = "__codexQuotaProvider";
const THREAD_PROVIDER = "__codexQuotaThreadProvider";
const PROVIDER_CONFIG = "__codexQuotaProviderConfig";
const RSPACK_PROVIDER_IMPORT = "__codexQuotaProviderModule";
const SCOPED_QUOTA_REASONS = "__codexScopeProviderQuotaReasons";
const PLATFORMS = ["mac-arm64", "mac-x64", "win", "unix"];

function walk(node, visit, root = node, ownScope = false) {
  if (!node || typeof node !== "object" || !node.type) return;
  if (ownScope && node !== root && /Function/.test(node.type)) return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) walk(child, visit, root, ownScope);
    } else if (value?.type) {
      walk(value, visit, root, ownScope);
    }
  }
}

function nodes(root, predicate, ownScope = false) {
  const found = [];
  walk(root, node => { if (predicate(node)) found.push(node); }, root, ownScope);
  return found;
}

function unwrap(node) {
  return node?.type === "ChainExpression" ? node.expression : node;
}

function value(node) {
  if (node?.type === "Literal") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

function property(node) {
  const member = unwrap(node);
  if (member?.type !== "MemberExpression" && member?.type !== "Property") return null;
  const key = member.property ?? member.key;
  return !member.computed && key.type === "Identifier" ? key.name : value(key);
}

function parseModule(source) {
  return parse(source, { ecmaVersion: "latest", sourceType: "module" });
}

function binding(node) {
  if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
    return { name: node.id.name, init: node.init, node };
  }
  if (node.type === "AssignmentExpression" && node.left.type === "Identifier") {
    return { name: node.left.name, init: node.right, node };
  }
  return null;
}

function importFor(ast, localName) {
  for (const declaration of ast.body) {
    if (declaration.type !== "ImportDeclaration") continue;
    const specifier = declaration.specifiers.find(s => s.local.name === localName);
    if (specifier?.type === "ImportSpecifier") {
      return { source: declaration.source.value, name: specifier.imported.name };
    }
  }
  return null;
}

function providerReads(ast) {
  return nodes(ast, node => node.type === "LogicalExpression" &&
    node.operator === "??" && node.left.type === "CallExpression" &&
    node.left.arguments.length === 2 && node.left.arguments[0]?.type === "Identifier" &&
    property(node.right) === "model_provider");
}

function getProviderMetadata(source, { resolveModule } = {}) {
  const ast = parseModule(source);
  const providerAtoms = [...new Set(providerReads(ast).map(node => node.left.arguments[0].name))];
  if (providerAtoms.length === 0 && resolveModule) {
    // 26.1021 将 Composer 拆成独立模块。只从它真实导入的 initial 模块
    // 追踪会话 Provider atom，核对 summary.modelProvider 定义及导出初始化器。
    const imports = ast.body.filter(node => node.type === "ImportDeclaration" &&
      /^\.\/app-initial-[^/]+\.js$/.test(node.source.value));
    const dependencyName = unique([...new Set(imports.map(node => node.source.value))], "Composer initial dependency");
    const dependency = { source: { value: dependencyName }, specifiers: imports.flatMap(node => node.specifiers) };
    const dependencySource = resolveModule(dependency.source.value);
    const dependencyAst = parseModule(dependencySource);
    const name = unique([...new Set(providerReads(dependencyAst)
      .map(node => node.left.arguments[0].name))], "Effective thread-provider dependency");
    const initializer = unique(dependencyAst.body.filter(node => node.type === "FunctionDeclaration" &&
      nodes(node, child => child.type === "AssignmentExpression" && child.left?.name === name &&
        nodes(child.right, term => property(term) === "modelProvider").length === 1).length === 1),
    "Thread-provider initializer");
    const definition = unique(nodes(initializer, node => node.type === "AssignmentExpression" &&
      node.left?.name === name), "Thread-provider definition");
    if (!/\(\{summary:/.test(dependencySource.slice(definition.start, definition.end)) ||
        !/\.modelProvider\|\|null/.test(dependencySource.slice(definition.start, definition.end))) {
      throw new Error("Thread-provider summary definition changed");
    }
    const exports = dependencyAst.body.filter(node => node.type === "ExportNamedDeclaration")
      .flatMap(node => node.specifiers);
    const atomExport = unique(exports.filter(item => item.local.name === name), "Thread-provider export").exported.name;
    const initExport = unique(exports.filter(item => item.local.name === initializer.id.name),
      "Thread-provider initializer export").exported.name;
    // 官方压缩导入名可能被 Composer 参数解构遮蔽（26.1023 的 Ie）。
    // 使用专用导入名；重复应用时只复用本补丁自己的同名导入。
    const aliases = [[atomExport, "__codexQuotaThreadProviderAtom"], [initExport, "__codexQuotaThreadProviderInit"]]
      .map(([exported, local]) => {
        const imported = dependency.specifiers.filter(item => item.local.name === local);
        const occurrences = nodes(ast, node => node.type === "Identifier" && node.name === local);
        if (imported.length > 1 || imported.length && imported[0].imported?.name !== exported ||
            !imported.length && occurrences.length) {
          throw new Error("Thread-provider import binding is ambiguous/already occupied");
        }
        return local;
      });
    const [atomAlias, initAlias] = aliases;
    const missing = [[atomExport, atomAlias], [initExport, initAlias]]
      .filter(([exported, local]) => !dependency.specifiers.some(item =>
        item.imported?.name === exported && item.local.name === local));
    return { threadProviderAtom: atomAlias,
      threadProviderImport: { source: dependency.source.value, name: atomExport },
      initialize: `${initAlias}(),`,
      importText: missing.length ? `import{${missing.map(([exported, local]) => `${exported} as ${local}`).join(",")}}from${JSON.stringify(dependency.source.value)};` : "" };
  }
  if (providerAtoms.length !== 1) {
    throw new Error("Effective thread-provider lookup is ambiguous/missing");
  }
  const threadProviderImport = importFor(ast, providerAtoms[0]);
  if (!threadProviderImport) {
    throw new Error("Effective thread-provider import not found");
  }
  return { threadProviderAtom: providerAtoms[0], threadProviderImport };
}

function unique(items, label) {
  if (items.length !== 1) throw new Error(`${label} is ambiguous/missing (${items.length})`);
  return items[0];
}

function rspackProviderMetadata(directory) {
  const candidates = findFrontendModules(directory, { all: ["modelProvider", "summary"],
    test: source => /modelProvider\|\|null/.test(source) });
  const definitions = candidates.flatMap(module => {
    const ast = parseModule(module.source);
    return nodes(ast, node => node.type === "VariableDeclarator" && node.id.type === "Identifier"
      && node.init?.type === "CallExpression" && node.init.arguments.some(argument =>
        argument.type === "ArrowFunctionExpression" && argument.params[0]?.type === "ObjectPattern"
        && argument.params[0].properties.some(prop => property(prop) === "summary")
        && argument.body.type === "LogicalExpression" && argument.body.operator === "||"
        && property(argument.body.left) === "modelProvider"
        && argument.body.right.type === "Literal" && argument.body.right.value === null))
      .map(node => ({ module, exported: unique(moduleExports(module).filter(item =>
        item.value === node.id.name), "Rspack thread-provider export").exported }));
  });
  const ids = [...new Set(definitions.map(item => `${item.module.id}:${item.exported}`))];
  unique(ids, "Rspack thread-provider definition");
  return definitions[0];
}

function rspackQuotaSelectorMetadata(directory) {
  const candidates = findFrontendModules(directory, {
    all: ["reserve-limit", "usage-limit", "filter(Boolean).join"],
  });
  if (!candidates.length) return null;
  const selectors = candidates.flatMap(module => {
    const ast = parseModule(module.source);
    return nodes(ast, node => node.type === "VariableDeclarator" && node.id.type === "Identifier"
      && node.init?.type === "CallExpression"
      && nodes(node.init, child => child.type === "ArrayExpression"
        && child.elements.some(element => nodes(element, term => value(term) === "reserve-limit").length === 1)
        && child.elements.some(element => nodes(element, term => value(term) === "usage-limit").length === 1)).length === 1)
      .map(node => ({ module, declarator: node,
        exported: unique(moduleExports(module).filter(item => item.value === node.id.name),
          "Rspack quota selector export").exported }));
  });
  const ids = [...new Set(selectors.map(item => `${item.module.id}:${item.exported}`))];
  unique(ids, "Rspack quota selector module");
  return selectors[0];
}

function patchRspackComposer(source, { providerModule, providerExport, imports }) {
  const ast = parseModule(source);
  const composer = unique(ast.body.filter(node => node.type === "FunctionDeclaration"
    && ["reserve-limit", "usage-limit", "submitDisabledReasons", "resolvedConfig"]
      .every(text => source.slice(node.start, node.end).includes(text))), "Rspack quota composer");
  const own = nodes(composer, () => true, true);
  const declarations = own.filter(node => node.type === "VariableDeclarator");
  const reasons = ["reserve-limit", "usage-limit"].map(reason => unique(declarations.filter(node =>
    node.init?.type === "LogicalExpression" && node.init.operator === "&&"
    && value(node.init.right) === reason), `Rspack ${reason} gate`));
  const providerDependency = unique(imports.filter(item => item.id === providerModule), "Rspack saved-provider dependency");
  const configNames = new Set(nodes(composer, node => property(node) === "isConfigDataPending")
    .map(node => unwrap(node).object?.name));
  const config = unique(declarations.filter(node => configNames.has(node.id.name)
    && node.init?.type === "CallExpression"), "Rspack resolved config");
  const contextName = unique(config.init.arguments.filter(node => node.type === "Identifier"), "Rspack config context").name;
  const context = unique(own.filter(node => node.type === "AssignmentExpression" && node.left.name === contextName
    && node.right.type === "ObjectExpression" && ["conversationId", "hostId"].every(name =>
      node.right.properties.some(prop => property(prop) === name))), "Rspack config context definition").right;
  const conversation = unique(context.properties.filter(prop => property(prop) === "conversationId"), "Rspack conversation").value;
  const host = unique(context.properties.filter(prop => property(prop) === "hostId"), "Rspack host").value;
  if (conversation.type !== "Identifier" || host.type !== "Identifier") throw new Error("Rspack quota context identifiers changed");
  const flags = reasons.map(reason => {
    const left = reason.init.left;
    const flag = left.type === "Identifier" ? left
      : left.type === "LogicalExpression" && left.operator === "&&"
        && left.left.type === "UnaryExpression" && left.left.operator === "!"
        && left.left.argument.name === CUSTOM ? left.right : null;
    if (flag?.type !== "Identifier") throw new Error("Rspack quota reason condition changed");
    return flag;
  });
  const usageFlag = flags[1];
  const usageRead = unique(declarations.filter(node => node.id.name === usageFlag.name), "Rspack account usage hook");
  const call = usageRead.init;
  const localGate = call?.arguments[0];
  if (call?.type !== "CallExpression" || call.callee.type !== "SequenceExpression"
    || call.arguments.length !== 1 || localGate?.type !== "LogicalExpression" || localGate.operator !== "&&"
    || localGate.left.type !== "BinaryExpression" || localGate.left.operator !== "==="
    || !([localGate.left.left, localGate.left.right].some(node => node.type === "Identifier" && node.name === host.name)
      && [localGate.left.left, localGate.left.right].some(node => value(node) === "local"))
    || localGate.right.type !== "MemberExpression") {
    throw new Error("Rspack account usage read changed");
  }
  const reserveRead = unique(declarations.filter(node => node.id.name === flags[0].name), "Rspack reserve usage hook");
  if (reserveRead.init?.type !== "CallExpression" || reserveRead.init.arguments.length !== 2
    || reserveRead.init.arguments[0].type !== "MemberExpression" || reserveRead.init.arguments[1]?.name !== host.name) {
    throw new Error("Rspack reserve-limit read changed");
  }
  const hookNamespace = call.callee.expressions.at(-1)?.object?.name;
  const threadRead = unique(declarations.filter(node => node.id.name !== THREAD_PROVIDER && node.init?.type === "CallExpression"
    && node.init.callee.type === "SequenceExpression"
    && node.init.callee.expressions.at(-1)?.object?.name === hookNamespace
    && node.init.arguments.length === 2 && node.init.arguments[1]?.name === conversation.name
    && node.init.arguments[0]?.type === "MemberExpression"
    && node.init.arguments[0].object.name === providerDependency.local), "Rspack thread atom hook");
  const scope = unique([...new Set(own.filter(node => property(node) === "kind"
    && property(unwrap(node).object) === "value").map(node => unwrap(unwrap(node).object).object.name))], "Rspack composer scope");
  const statement = unique(composer.body.body.filter(node => node.type === "VariableDeclaration"
    && node.declarations.includes(reasons[0]) && node.declarations.includes(reasons[1])), "Rspack quota reasons declaration");
  if (source.includes(MARKER)) {
    const guard = unique(composer.body.body.filter(node => node.type === "VariableDeclaration"
      && node.declarations.some(declaration => declaration.id.name === CUSTOM)), "Rspack existing provider guard");
    if (guard.end > statement.start || !reasons.every(reason => source.slice(reason.init.start, reason.init.end).startsWith(`!${CUSTOM}&&`))) {
      throw new Error("Rspack quota guard marker is incomplete");
    }
    return source;
  }
  if (config.end > statement.start || [CUSTOM, PROVIDER, THREAD_PROVIDER, PROVIDER_CONFIG].some(name => source.includes(name))) {
    throw new Error("Rspack quota guard binding or order changed");
  }
  const read = source.slice(threadRead.init.callee.start, threadRead.init.callee.end);
  const guard = `${MARKER}const ${THREAD_PROVIDER}=(${read})(${providerDependency.local}.${providerExport},${conversation.name}),`
    + `${PROVIDER}=${THREAD_PROVIDER}??(${config.id.name}.isConfigDataPending?null:${config.id.name}.resolvedConfig?.model_provider),`
    + `${PROVIDER_CONFIG}=${config.id.name}.isConfigDataPending?null:${config.id.name}.resolvedConfig?.model_providers?.[${PROVIDER}],`
    + `${CUSTOM}=(${scope}.value.kind==="local"||${scope}.value.kind==="new"&&!${scope}.value.cloudThreadPrototype)`
    + `&&typeof ${PROVIDER}==="string"&&${PROVIDER}.trim().length>0&&${PROVIDER}!=="openai"`
    + `&&(${hasExternalBaseUrl.toString()})(${PROVIDER_CONFIG});`;
  const edits = [{ start: statement.start, end: statement.start, text: guard },
    ...reasons.map(reason => ({ start: reason.init.start, end: reason.init.start, text: `!${CUSTOM}&&` }))];
  let result = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  parseModule(result);
  return result;
}

function rspackQuotaSelectorReads(source, selectorLocal, selectorExport, ast = parseModule(source)) {
  return nodes(ast, node => node.type === "CallExpression"
    && node.arguments.length === 2 && node.arguments[0]?.type === "MemberExpression"
    && node.arguments[0].object.name === selectorLocal
    && property(node.arguments[0]) === selectorExport
    && node.arguments[1]?.type === "Identifier");
}

function patchRspackQuotaCaller(source, { providerModule, providerExport,
  selectorModule, selectorExport, imports, requireName }) {
  const ast = parseModule(source);
  const composer = unique(ast.body.filter(node => node.type === "FunctionDeclaration"
    && source.slice(node.start, node.end).includes("submitDisabledReasons")), "Rspack quota caller");
  const own = nodes(composer, () => true, true);
  const declarations = own.filter(node => node.type === "VariableDeclarator");
  const selectorDependency = unique(imports.filter(item => item.id === selectorModule),
    "Rspack quota selector dependency");
  const providerImports = imports.filter(item => item.id === providerModule);
  if (providerImports.length > 1) {
    throw new Error(`Rspack saved-provider dependency is ambiguous/missing (${providerImports.length})`);
  }
  let providerDependency = providerImports[0] ?? null;
  let providerImport = "";
  if (!providerDependency) {
    if (source.includes(MARKER)) throw new Error("Rspack saved-provider dependency missing from marked source");
    if (typeof requireName !== "string" || !requireName) {
      throw new Error("Rspack module factory require binding is missing");
    }
    if (nodes(ast, node => node.type === "Identifier" && node.name === RSPACK_PROVIDER_IMPORT).length) {
      throw new Error("Rspack saved-provider import binding is already occupied");
    }
    providerDependency = { local: RSPACK_PROVIDER_IMPORT, id: providerModule };
    providerImport = `var ${RSPACK_PROVIDER_IMPORT}=${requireName}(${JSON.stringify(providerModule)});`;
  }
  const selectorRead = unique(rspackQuotaSelectorReads(source,
    selectorDependency.local, selectorExport, ast), "Rspack quota selector read");
  const quota = unique(declarations.filter(node => node.init
    && nodes(node.init, child => child === selectorRead).length === 1),
    "Rspack scoped quota reasons");
  if (quota.id.type !== "Identifier") throw new Error("Rspack quota reason binding changed");
  const quotaName = quota.id.name;
  const submit = unique(nodes(composer, node => node.type === "Property"
    && property(node) === "submitDisabledReasons"), "Rspack submit reasons property");
  if (submit.value.type !== "Identifier") throw new Error("Rspack submit reasons binding changed");
  const joined = unique(declarations.filter(node => node.id.type === "Identifier"
    && node.id.name === submit.value.name && node.init?.type === "CallExpression"
    && node.init.callee.type === "MemberExpression" && property(node.init.callee) === "join"),
  "Rspack submit reasons join");
  const filteredName = joined.init.callee.object;
  if (filteredName.type !== "Identifier") throw new Error("Rspack submit reasons source changed");
  const filtered = unique(own.filter(node => node.type === "AssignmentExpression"
    && node.left.type === "Identifier" && node.left.name === filteredName.name
    && node.right.type === "CallExpression" && node.right.callee.type === "MemberExpression"
    && property(node.right.callee) === "filter"),
  "Rspack submit reasons filter");
  const array = filtered.right.callee.object;
  if (array?.type !== "ArrayExpression"
    || array.elements.filter(element => element?.type === "Identifier" && element.name === quotaName).length !== 1) {
    throw new Error("Rspack submit reasons array changed");
  }
  const host = selectorRead.arguments[1];
  const hostRead = unique(declarations.filter(node => node.id.type === "Identifier"
    && node.id.name === host.name && node.init?.type === "CallExpression"
    && nodes(node.init, child => child.type === "CallExpression" && child.arguments.length === 2
      && child.arguments[1]?.type === "Identifier").length === 1), "Rspack quota host read");
  const hostIdentity = unique(nodes(hostRead.init, node => node.type === "CallExpression"
    && node.arguments.length === 2 && node.arguments[1]?.type === "Identifier"),
  "Rspack quota host identity");
  const conversation = hostIdentity.arguments[1];
  const configNames = unique([...new Set(nodes(composer, node => property(node) === "isConfigDataPending")
    .map(node => unwrap(node).object?.name).filter(Boolean))], "Rspack quota config");
  const configDeclaration = unique(own.filter(node => node.type === "VariableDeclaration"
    && node.declarations.some(declaration => declaration.id.type === "ObjectPattern"
      && declaration.id.properties.some(prop => property(prop) === "configData"
        && prop.value?.type === "Identifier" && prop.value.name === configNames))),
  "Rspack quota config declaration");
  const scope = unique([...new Set(own.filter(node => property(node) === "kind"
    && property(unwrap(node).object) === "value").map(node => unwrap(unwrap(node).object).object.name))],
  "Rspack quota controller");
  if (configDeclaration.start < quota.start || configDeclaration.end > array.start) {
    throw new Error("Rspack quota config ordering changed");
  }
  const hook = source.slice(selectorRead.callee.start, selectorRead.callee.end);
  const providerRead = `(${hook})(${providerDependency.local}.${providerExport},${conversation.name})`;
  // 新版先由 RqCy.WT 构造 atom，再由 PGrW.L7 读取其值；旧版可能直接由
  // selector hook 读取。只替换 quota 初始化中的 selector 调用，保留包住它的
  // 全部真实 hook，不根据模块名或调用层级另造读取链。
  const threadRead = source.slice(quota.init.start, selectorRead.start)
    + providerRead + source.slice(selectorRead.end, quota.init.end);
  const scoped = `${quotaName}=${SCOPED_QUOTA_REASONS}(${quotaName},`
    + `${threadRead},${configNames},${scope});`;
  const helper = `${MARKER}\n${hasExternalBaseUrl.toString()}\n${__codexScopeProviderQuotaReasons.toString()}\n`;
  if (source.includes(MARKER)) {
    if (source.split(MARKER).length !== 2 || !source.includes(helper)
      || source.split(scoped).length !== 2) {
      throw new Error("Rspack quota caller marker is incomplete");
    }
    return source;
  }
  if ([CUSTOM, PROVIDER, THREAD_PROVIDER, PROVIDER_CONFIG, SCOPED_QUOTA_REASONS, hasExternalBaseUrl.name]
    .some(name => source.includes(name))) {
    throw new Error("Rspack quota caller binding already exists without its marker");
  }
  let result = source;
  for (const edit of [
    { start: 0, end: 0, text: providerImport ? `${helper}\n${providerImport}` : helper },
    { start: configDeclaration.end, end: configDeclaration.end, text: scoped },
  ].sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  parseModule(result);
  return result;
}

function patchRspack(directory, check) {
  const metadata = rspackProviderMetadata(directory);
  const legacyTargets = findFrontendModules(directory,
    { all: ["submitDisabledReasons", "reserve-limit", "usage-limit", "isConfigDataPending"] });
  const selector = rspackQuotaSelectorMetadata(directory);
  const modernTargets = selector ? findFrontendModules(directory, {
    all: ["submitDisabledReasons"],
    test: (source, target) => {
      const selectorImport = moduleImports(target).filter(item => item.id === selector.module.id);
      return selectorImport.length === 1
        && rspackQuotaSelectorReads(source, selectorImport[0].local,
          selector.exported).length === 1;
    },
  }) : [];
  // 新版的资格选择器消费端在打补丁后会包含 helper 中的两项额度字面量，
  // 因而也会命中 legacy 搜索。选择器存在时只走精确的 modern 路径，避免把
  // 同一模块当作新旧两种结构重复应用。
  const targets = selector ? modernTargets : legacyTargets;
  if (!targets.length) throw new Error("Rspack quota composer module is ambiguous/missing (0)");
  unique([...new Set(targets.map(target => target.id))], "Rspack quota composer module");
  for (const target of targets) {
    const imports = moduleImports(target);
    const modern = modernTargets.includes(target);
    const source = modern
      ? patchRspackQuotaCaller(target.source, { providerModule: metadata.module.id,
        providerExport: metadata.exported, selectorModule: selector.module.id,
        selectorExport: selector.exported, imports, requireName: target.requireName })
      : patchRspackComposer(target.source, { providerModule: metadata.module.id,
        providerExport: metadata.exported, imports });
    const result = replaceFrontendModule(target, source);
    if (!check && result !== target.chunkSource) fs.writeFileSync(target.file, result);
  }
  console.log(`[ok] Rspack Provider-aware quota reasons verified in ${targets.length} chunk(s)`);
}

// This function is embedded into the frontend and must remain self-contained.
// A custom provider ID does not imply a custom endpoint: without base_url,
// ChatGPT authentication still defaults to chatgpt.com/backend-api/codex.
function hasExternalBaseUrl(provider) {
  if (typeof provider?.base_url !== "string" || !provider.base_url.trim()) return false;
  try {
    const endpoint = new URL(provider.base_url);
    if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") return false;
    const host = endpoint.hostname.toLowerCase().replace(/\.$/, "");
    if (!host) return false;
    return !["chatgpt.com", "chat.openai.com"].some(domain =>
      host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function __codexScopeProviderQuotaReasons(reasons, threadProvider, config, controller) {
  const scope = controller?.value;
  if (!((scope?.kind === "local") || (scope?.kind === "new" && !scope.cloudThreadPrototype))) {
    return reasons;
  }
  const provider = threadProvider ??
    (config?.isConfigDataPending ? null : config?.resolvedConfig?.model_provider);
  const providerConfig = config?.isConfigDataPending
    ? null : config?.resolvedConfig?.model_providers?.[provider];
  if (typeof provider !== "string" || !provider.trim() || provider === "openai"
      || !hasExternalBaseUrl(providerConfig)) {
    return reasons;
  }
  return reasons.split(",")
    .filter(reason => reason !== "reserve-limit" && reason !== "usage-limit")
    .join(",");
}

function patchSource(source, options) {
  try {
    const updating = source.includes(MARKER);
    const ast = parseModule(source);
    const metadata = getProviderMetadata(source, options);
    const { threadProviderAtom } = metadata;
    if (!updating && [CUSTOM, PROVIDER, THREAD_PROVIDER, PROVIDER_CONFIG]
      .some(name => source.includes(name))) {
      throw new Error("Custom-provider patch binding already exists without its marker");
    }
    const composer = unique(ast.body.filter(node => node.type === "FunctionDeclaration" &&
      nodes(node, child => property(child) === "submitDisabled", true).length > 0 &&
      nodes(node, child => property(child) === "resolvedConfig").length > 0),
    "Provider-aware composer");
    const ownNodes = nodes(composer, () => true, true);
    const memberReads = nodes(composer, node => unwrap(node)?.type === "MemberExpression");
    const declarations = ownNodes.filter(node => node.type === "VariableDeclarator");
    const submit = unique(ownNodes.filter(node => node.type === "Property" &&
      property(node) === "submitDisabled" && node.value.type === "Identifier" &&
      declarations.some(decl => decl.id.name === node.value.name && decl.init)),
    "Submit-disabled property");
    const disabled = unique(declarations.filter(node => node.id.name === submit.value.name && node.init),
      "Submit-disabled expression");
    const referenced = new Set(nodes(disabled.init, node => node.type === "Identifier").map(node => node.name));
    const configNames = new Set(memberReads.filter(node => property(node) === "resolvedConfig")
      .map(node => unwrap(node).object.name));
    const pendingNames = new Set(memberReads.filter(node => property(node) === "isConfigDataPending")
      .map(node => unwrap(node).object.name));
    const config = unique(declarations.filter(node => configNames.has(node.id.name) &&
      pendingNames.has(node.id.name) && node.init?.type === "CallExpression"), "Resolved composer config");
    const contextGates = [];
    for (const gate of declarations.filter(node => referenced.has(node.id.name) &&
      node.init?.type === "CallExpression")) {
      for (const argument of gate.init.arguments.filter(arg => arg.type === "Identifier")) {
        const assignments = ownNodes.map(binding).filter(item => item?.name === argument.name && item.init);
        for (const assignment of assignments) {
          const contexts = nodes(assignment.init, node => node.type === "ObjectExpression" &&
            ["conversationId", "hostId"].every(name =>
              node.properties.some(prop => property(prop) === name)));
          for (const context of contexts) {
            contextGates.push({ gate, context, contextName: argument.name });
          }
        }
      }
    }
    const contextGate = unique(contextGates, "Composer conversation/host quota gate");
    const targetObject = contextGate.context;
    const conversation = targetObject.properties.find(prop => property(prop) === "conversationId")?.value;
    const host = targetObject.properties.find(prop => property(prop) === "hostId")?.value;
    if (conversation?.type !== "Identifier" || host?.type !== "Identifier") {
      throw new Error("Composer config target lacks conversation/host identifiers");
    }
    const baseBlock = contextGate.gate;
    const hardBlock = unique(declarations.filter(node => {
      if (!referenced.has(node.id.name) || node.init == null) return false;
      const terms = nodes(node.init, child => child.type === "BinaryExpression" &&
        ["===", "=="].includes(child.operator) && child.left?.type === "Identifier" &&
        child.left.name === host.name && value(child.right) === "local");
      // 26.1007 使用 read(hardBlockAtom) && host === "local"；后续版本
      // 改成 value(host === "local" && hardBlockAtom)。两者都必须同时包含
      // 唯一的本地主机门槛和真实读取调用，避免按变量名猜测。
      return terms.length === 1 && nodes(node.init,
        child => child.type === "CallExpression").length === 1;
    }), "Host quota gate");
    const scopes = [...new Set(ownNodes.filter(node => property(node) === "kind" &&
      property(unwrap(node).object) === "value")
      .map(node => unwrap(unwrap(node).object).object.name))];
    const scope = unique(scopes, "Composer scope");
    const statement = unique(composer.body.body.filter(node => node.type === "VariableDeclaration" &&
      node.declarations.includes(disabled)), "Submit-disabled declaration");
    if (config.end > statement.start) throw new Error("Composer config is resolved after submission gating");
    const providerRead = `${source.slice(baseBlock.init.callee.start, baseBlock.init.callee.end)}(${threadProviderAtom},${conversation.name})`;
    const guard = `${MARKER}\nconst ${THREAD_PROVIDER}=${metadata.initialize ? `(${metadata.initialize}${providerRead})` : providerRead},` +
      `${PROVIDER}=${THREAD_PROVIDER}??(${config.id.name}.isConfigDataPending?null:${config.id.name}.resolvedConfig?.model_provider),` +
      `${PROVIDER_CONFIG}=${config.id.name}.isConfigDataPending?null:${config.id.name}.resolvedConfig?.model_providers?.[${PROVIDER}],` +
      `${CUSTOM}=(${scope}.value.kind===\`local\`||${scope}.value.kind===\`new\`&&!${scope}.value.cloudThreadPrototype)` +
      `&&typeof ${PROVIDER}===\`string\`&&${PROVIDER}.trim().length>0&&${PROVIDER}!==\`openai\`` +
      `&&(${hasExternalBaseUrl.toString()})(${PROVIDER_CONFIG});`;
    const edits = [];
    if (metadata.importText) edits.push({ start: 0, end: 0, text: metadata.importText });
    if (updating) {
      // Upgrade the previous provider-ID-only guard as well as fresh sources.
      // Keep the existing hook and quota-gate reads in their original positions.
      const oldGuard = unique(composer.body.body.filter(node => node.type === "VariableDeclaration" &&
        node.declarations.some(decl => decl.id.name === CUSTOM)), "Existing provider guard");
      const oldNames = oldGuard.declarations.map(decl => decl.id.name).join(",");
      if (oldGuard.kind !== "const" || ![
        [THREAD_PROVIDER, PROVIDER, CUSTOM].join(","),
        [THREAD_PROVIDER, PROVIDER, PROVIDER_CONFIG, CUSTOM].join(","),
      ].includes(oldNames) || oldGuard.end > statement.start ||
        source.slice(oldGuard.end, statement.start).trim()) {
        throw new Error("Existing provider guard structure changed");
      }
      const markerStart = source.lastIndexOf(MARKER, oldGuard.start);
      if (markerStart < 0 || source.slice(markerStart + MARKER.length, oldGuard.start).trim()) {
        throw new Error("Existing provider guard marker is misplaced");
      }
      edits.push({ start: markerStart, end: oldGuard.end, text: guard });
    } else {
      edits.push({ start: statement.start, end: statement.start, text: guard });
    }
    for (const gate of [hardBlock, baseBlock]) {
      const read = unique(nodes(disabled.init, node => node.type === "Identifier" &&
        node.name === gate.id.name), `Submit read of ${gate.id.name}`);
      if (updating) {
        unique(nodes(disabled.init, node => node.type === "LogicalExpression" &&
          node.operator === "&&" && node.left.type === "UnaryExpression" &&
          node.left.operator === "!" && node.left.argument.name === CUSTOM &&
          node.right === read), `Existing guard for ${gate.id.name}`);
      } else {
        edits.push({ start: read.start, end: read.end, text: `(!${CUSTOM}&&${gate.id.name})` });
      }
    }
    let code = source;
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      code = code.slice(0, edit.start) + edit.text + code.slice(edit.end);
    }
    parseModule(code);
    if (code === source) return { status: "already", code: source };
    return { status: "patched", code, changes: [
      "resolve the effective provider from the saved thread, then the current host/workspace config",
      "ignore OpenAI submission quota gates only for explicit non-ChatGPT custom endpoints",
    ] };
  } catch (error) {
    return { status: "error", code: source, reason: error.message };
  }
}

function main() {
  const args = process.argv.slice(2);
  const platform = args.find(arg => PLATFORMS.includes(arg));
  const check = args.includes("--check");
  const directories = (platform ? [platform] : PLATFORMS)
    .map(plat => ({ platform: plat, path: path.join(SRC_DIR, plat, "_asar", "webview", "assets") }))
    .filter(dir => fs.existsSync(dir.path));
  const legacy = path.join(SRC_DIR, "webview", "assets");
  if (!directories.length && fs.existsSync(legacy)) directories.push({ platform: "legacy", path: legacy });
  let patched = 0;
  let failed = 0;
  for (const directory of directories) {
    try {
      if (isRspackFrontend(directory.path)) { patchRspack(directory.path, check); continue; }
      const files = fs.readdirSync(directory.path).filter(name => name.endsWith(".js"))
        .map(name => ({ name, source: fs.readFileSync(path.join(directory.path, name), "utf8") }));
      const candidates = [];
      const diagnostics = [];
      for (const file of files.filter(file => file.source.includes("submitDisabled") &&
        file.source.includes("resolvedConfig") &&
        file.source.includes("isConfigDataPending"))) {
        try {
          const result = patchSource(file.source, { resolveModule: name =>
            fs.readFileSync(path.join(directory.path, name), "utf8") });
          if (result.status === "error") throw new Error(result.reason);
          candidates.push({ file, result });
        }
        catch (error) { diagnostics.push(`${file.name}: ${error.message}`); }
      }
      if (!candidates.length) throw new Error(`Provider-aware composer not found; ${diagnostics.join("; ")}`);
      const { file: primary, result } = unique(candidates, "Provider-aware composer bundle");
      const filePath = path.join(directory.path, primary.name);
      console.log(`  [${directory.platform}] ${relPath(filePath)}`);
      if (result.status === "already") {
        console.log("    [ok] Custom-provider quota patch already applied");
      } else {
        for (const change of result.changes) console.log(`    * ${change}`);
        if (!check) { fs.writeFileSync(filePath, result.code, "utf8"); patched++; }
        else console.log("    [?] dry-run; no file written");
      }
    } catch (error) {
      console.error(`  [x] ${directory.platform}: ${error.message}`);
      failed++;
    }
  }
  if (!directories.length) { console.error("  [x] 缺少目标平台界面资源"); process.exitCode = 1; }
  else if (failed) console.error(`  [x] ${failed} platform(s) failed`);
  else console.log(`  [ok] ${patched} bundle(s) patched`);
  if (failed) process.exitCode = 1;
}

if (require.main === module) main();
module.exports = { MARKER, getProviderMetadata, patchSource, rspackProviderMetadata,
  rspackQuotaSelectorMetadata, patchRspack, patchRspackComposer, patchRspackQuotaCaller };
