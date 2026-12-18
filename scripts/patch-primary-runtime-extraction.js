#!/usr/bin/env node
const fs = require("node:fs");
const { parse } = require("acorn");
const { applyEdits, literal, nodes, unique } = require("./patch-ast-util");
const { listBuildBundles, locateBuildFeatureBundles, relPath } = require("./patch-util");

const MARKER = "/* CodexRebuildPrimaryRuntimeRealpath */";
const REALPATH_BLOCK = (parent, target) =>
  `if ("win32" === process.platform) { const { realpath } = await import("node:fs/promises"); ` +
  `${parent} = await realpath(${parent}); ${target} = await realpath(${target}); }`;

function identifier(node, name) {
  return node?.type === "Identifier" && (name == null || node.name === name);
}

function memberExpression(node, property) {
  return node?.type === "MemberExpression" && !node.computed && !node.optional &&
    identifier(node.property, property);
}

function processPlatform(node) {
  return memberExpression(node, "platform") &&
    identifier(node.object, "process") ? node.object.name : null;
}

function pathFactory(node) {
  return node?.type === "CallExpression" && identifier(node.callee) &&
    node.arguments.length === 0 ? node.callee.name : null;
}

function pathMethodCall(node, pathName, method, argumentCount) {
  return node?.type === "CallExpression" && node.arguments.length === argumentCount &&
    memberExpression(node.callee, method) &&
    (pathName == null || pathFactory(node.callee.object) === pathName);
}

function windowsPlatformComparison(node, operator) {
  if (node?.type !== "BinaryExpression" || node.operator !== operator) return false;
  const platform = processPlatform(node.right);
  return literal(node.left) === "win32" && platform != null;
}

function nonWindowsMask(node) {
  return node?.type === "LogicalExpression" && node.operator === "&&" &&
    windowsPlatformComparison(node.left, "!==") &&
    node.right?.type === "UnaryExpression" && node.right.operator === "void" &&
    literal(node.right.argument) === 0;
}

function errorThrowMatches(statement, resultName) {
  if (statement?.type !== "IfStatement") return false;
  const test = statement.test;
  if (test?.type !== "BinaryExpression" || test.operator !== "!==") return false;
  const testsZero = literal(test.left) === 0 && memberExpression(test.right, "code") &&
    identifier(test.right.object, resultName);
  const testsZeroReversed = literal(test.right) === 0 && memberExpression(test.left, "code") &&
    identifier(test.left.object, resultName);
  if (!testsZero && !testsZeroReversed) return false;
  const thrown = statement.consequent?.type === "BlockStatement"
    ? statement.consequent.body.length === 1 ? statement.consequent.body[0] : null
    : statement.consequent;
  const error = thrown?.type === "ThrowStatement" ? thrown.argument : null;
  if (!["CallExpression", "NewExpression"].includes(error?.type) || !identifier(error.callee, "Error") ||
      error.arguments.length !== 1) return false;
  const template = error.arguments[0];
  return template?.type === "TemplateLiteral" &&
    template.quasis[0]?.value?.cooked === "Failed to extract primary runtime archive: " &&
    template.expressions.length === 1 &&
    memberExpression(template.expressions[0], "stderr") &&
    identifier(template.expressions[0].object, resultName);
}

function realpathIfMatches(statement, parent, target) {
  if (statement?.type !== "IfStatement" || statement.alternate ||
      !windowsPlatformComparison(statement.test, "===") ||
      statement.consequent?.type !== "BlockStatement" ||
      statement.consequent.body.length !== 3) return false;
  const [declaration, assignParent, assignTarget] = statement.consequent.body;
  const imported = declaration?.type === "VariableDeclaration" && declaration.kind === "const" &&
    declaration.declarations.length === 1 ? declaration.declarations[0] : null;
  const pattern = imported?.id;
  if (pattern?.type !== "ObjectPattern" || pattern.properties.length !== 1 ||
      pattern.properties[0].type !== "Property" ||
      !identifier(pattern.properties[0].key, "realpath") ||
      !identifier(pattern.properties[0].value, "realpath")) return false;
  const source = imported.init;
  if (source?.type !== "AwaitExpression" || source.argument?.type !== "ImportExpression" ||
      literal(source.argument.source) !== "node:fs/promises") return false;
  return [assignParent, assignTarget].every((statement, index) => {
    const name = index === 0 ? parent : target;
    const assignment = statement?.type === "ExpressionStatement" ? statement.expression : null;
    const value = assignment?.type === "AssignmentExpression" && assignment.operator === "=" &&
      identifier(assignment.left, name) && assignment.right?.type === "AwaitExpression"
      ? assignment.right.argument : null;
    return value?.type === "CallExpression" && value.arguments.length === 1 &&
      identifier(value.callee, "realpath") && identifier(value.arguments[0], name);
  });
}

function findTarExtractionHelpers(ast) {
  const matches = [];
  for (const node of nodes(ast, (candidate) => candidate.type === "FunctionDeclaration" &&
    candidate.async && candidate.params.length === 3 && candidate.params.every((param) => identifier(param)))) {
    const statements = node.body.body;
    let first, error, patched;
    if (statements.length === 2 && statements[0].type === "VariableDeclaration" &&
        statements[0].kind === "let" && statements[0].declarations.length === 3) {
      [first, error] = statements;
      patched = false;
    } else if (statements.length === 4 && statements[0].type === "VariableDeclaration" &&
        statements[0].kind === "let" && statements[0].declarations.length === 2 &&
        statements[1].type === "IfStatement" && statements[2].type === "VariableDeclaration" &&
        statements[2].kind === "let" && statements[2].declarations.length === 1) {
      [first, , , error] = statements;
      patched = true;
    } else continue;

    const declarations = patched
      ? [...first.declarations, ...statements[2].declarations]
      : first.declarations;
    const [parent, target, result] = declarations;
    if (![parent, target, result].every((item) => identifier(item?.id)) ||
        new Set([parent.id.name, target.id.name, result.id.name]).size !== 3) continue;
    const [flagParam, archiveParam, targetParam] = node.params.map((param) => param.name);
    const pathName = pathMethodCall(parent.init, null, "dirname", 1)
      ? pathFactory(parent.init.callee.object) : null;
    if (!pathName ||
        !pathMethodCall(target.init, pathName, "resolve", 1) ||
        !identifier(target.init.arguments[0], targetParam)) continue;
    const resolveArg = parent.init.arguments[0];
    if (!pathMethodCall(resolveArg, pathName, "resolve", 1) ||
        !identifier(resolveArg.arguments[0], archiveParam)) continue;

    const awaited = result.init;
    const spawnCall = awaited?.type === "AwaitExpression" ? awaited.argument : null;
    if (spawnCall?.type !== "CallExpression" || !identifier(spawnCall.callee) ||
        spawnCall.arguments.length !== 3 || spawnCall.arguments[0]?.type !== "ArrayExpression") continue;
    const args = spawnCall.arguments[0].elements;
    if (args.length !== 5 || args[0]?.type !== "CallExpression" ||
        !identifier(args[0].callee) || args[0].arguments.length !== 0 ||
        !identifier(args[1], flagParam) ||
        !pathMethodCall(args[2], pathName, "basename", 1) ||
        !identifier(args[2].arguments[0], archiveParam) ||
        literal(args[3]) !== "-C" || args[4]?.type !== "ConditionalExpression" ||
        !windowsPlatformComparison(args[4].test, "===") ||
        !pathMethodCall(args[4].consequent, pathName, "relative", 2) ||
        !identifier(args[4].consequent.arguments[0], parent.id.name) ||
        !identifier(args[4].consequent.arguments[1], target.id.name) ||
        !identifier(args[4].alternate, target.id.name) ||
        !identifier(spawnCall.arguments[1], parent.id.name) ||
        !nonWindowsMask(spawnCall.arguments[2]) ||
        !errorThrowMatches(error, result.id.name)) continue;
    if (patched && !realpathIfMatches(statements[1], parent.id.name, target.id.name)) continue;

    matches.push({
      node,
      patched,
      declarations,
      parent: parent.id.name,
      target: target.id.name,
    });
  }
  return matches;
}

function markerCount(source) {
  return source.split(MARKER).length - 1;
}

function patchSource(source) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "script" });
  const markers = markerCount(source);
  if (markers > 1) throw new Error(`Primary Runtime 解压 realpath 补丁标记重复（${markers}）`);
  const helper = unique(findTarExtractionHelpers(ast), "Primary Runtime tar 解压 helper");
  if (markers === 1) {
    if (!helper.patched) throw new Error("Primary Runtime 解压 realpath 补丁标记位置不一致");
    const [first, , spawn] = helper.node.body.body;
    const expected = `${MARKER}${REALPATH_BLOCK(helper.parent, helper.target)}`;
    if (source.slice(first.end, spawn.start) !== expected) {
      throw new Error("Primary Runtime 解压 realpath 补丁标记内容不一致");
    }
    return source;
  }
  if (helper.patched) throw new Error("Primary Runtime 解压已存在 realpath 分支但缺少补丁标记");

  const target = helper.declarations[1];
  const spawn = helper.declarations[2];
  if (!/^\s*,\s*$/.test(source.slice(target.end, spawn.start))) {
    throw new Error("Primary Runtime tar 解压声明结构已变化");
  }
  const replacement = `;${MARKER}${REALPATH_BLOCK(helper.parent, helper.target)}let `;
  return applyEdits(source, [{ start: target.end, end: spawn.start, text: replacement }]);
}

function main(args) {
  const platform = args.find((arg) => ["win", "mac-arm64", "mac-x64"].includes(arg));
  if (platform && platform !== "win") {
    console.log(`  [skip] ${platform}: not applicable (Windows Primary Runtime tar extraction)`);
    return;
  }
  if (listBuildBundles("win").length === 0) {
    if (platform === "win") throw new Error("Primary Runtime tar 解压: win: no build bundles found");
    console.log("  [skip] Windows Primary Runtime tar 解压补丁不适用");
    return;
  }
  const bundles = locateBuildFeatureBundles({
    platform: "win",
    label: "Primary Runtime tar 解压",
    match: (source) => source.includes("Failed to extract primary runtime archive"),
  });
  for (const bundle of bundles) {
    const source = fs.readFileSync(bundle.path, "utf8");
    const result = patchSource(source);
    const label = relPath(bundle.path);
    if (result === source) {
      console.log(`  [ok] ${label}: Primary Runtime tar realpath 已修补`);
    } else if (args.includes("--check")) {
      console.log(`  [?] ${label}: 将解析 Windows Primary Runtime tar 解压路径`);
    } else {
      fs.writeFileSync(bundle.path, result, "utf8");
      console.log(`  [ok] ${label}: 已解析 Windows Primary Runtime tar 解压路径`);
    }
  }
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`[x] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { MARKER, findTarExtractionHelpers, patchSource };
