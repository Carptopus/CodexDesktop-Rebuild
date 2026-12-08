const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const acorn = require("acorn");
const { nodes, key, literal } = require("./patch-ast-util");
const { locateRspackArchiveArtifacts, inspectSelectionArchiveDelete,
  analyzeArchivedListProviders } = require("./patch-archive-delete");

// 官方资源只从显式指定的只读基线读取，不向公开仓库复制压缩模块。
const asar = process.env.CODEX_ARCHIVE_1201_ASAR;
test("26.1201 官方归档确认、跨进程删除及批处理策略", { skip: !asar && "set CODEX_ARCHIVE_1201_ASAR to the official extracted package" }, async t => {
  const artifacts = locateRspackArchiveArtifacts(path.join(asar, "webview", "assets"));
  const [ui] = artifacts.selectionUi, [manager] = artifacts.selectionManager, [runtime] = artifacts.selectionRuntime;
  assert.deepEqual([artifacts.selectionUi.length, artifacts.selectionManager.length,
    artifacts.selectionRuntime.length], [1, 1, 1]);
  const build = path.join(asar, ".vite", "build");
  const mains = fs.readdirSync(build).filter(file => file.endsWith(".js"))
    .map(file => fs.readFileSync(path.join(build, file), "utf8"))
    .filter(source => source.includes("deleteArchivedThreads") || source.includes("missingRolloutRecovery"));
  const inspect = (u = ui, m = manager, r = runtime, main = mains) => inspectSelectionArchiveDelete(u, m, r, main);
  const proof = inspect();
  assert.ok(proof);
  assert.equal(proof.selection, true);

  await t.test("只改归档列表 Provider，原生删除资源字节不变", () => {
    assert.equal(artifacts.providerTargets.length, 1);
    const { module, result } = artifacts.providerTargets[0];
    assert.equal(result.edits, 1);
    assert.equal(result.code, module.source.replace("modelProviders:null", "modelProviders:[]"));
    assert.equal(analyzeArchivedListProviders(result.code).edits, 0);
    assert.equal(analyzeArchivedListProviders(result.code).alreadyAllProviders, 1);
  });

  await t.test("确认入口保留单条、项目、全部和全部删除禁用策略", () => {
    const ast = acorn.parse(ui.source, { ecmaVersion: "latest" });
    const screen = nodes(ast, n => n.type === "FunctionDeclaration" && n.id.name === proof.mutationFunction)[0];
    const prop = nodes(screen, n => n.type === "Property" && key(n.key) === "onConfirm")[0];
    const callback = nodes(screen, (n, p) => n.type === "ArrowFunctionExpression" &&
      p?.type === "AssignmentExpression" && p.left.name === prop.value.name)[0];
    // 执行真实编译后的确认回调；仅注入状态和 mutation 边界。
    const run = (state, enabled = true, disabled = false) => {
      const calls = [], cleared = [];
      const confirm = new Function("te", "tt", "tb", "tD", "tk", "e1",
        `return (${ui.source.slice(callback.start, callback.end)})`)(state, v => cleared.push(v),
        enabled, disabled, { mutate: selection => calls.push(selection) }, thread => thread.id);
      confirm();
      return { calls, cleared };
    };
    assert.deepEqual(run({ kind: "single", thread: { id: "one" } }).calls, [["one"]]);
    assert.deepEqual(run({ kind: "project", threads: [{ id: "one" }, { id: "two" }] }).calls, [["one", "two"]]);
    assert.deepEqual(run({ kind: "all" }).calls, ["all"]);
    assert.deepEqual(run({ kind: "all" }, false).calls, []);
    assert.deepEqual(run({ kind: "all" }, true, true).calls, []);
    assert.deepEqual(run(null), { calls: [], cleared: [] });
    assert.deepEqual(run({ kind: "single", thread: { id: "one" } }).cleared, [null]);
  });

  const source = mains.find(source => source.includes(`${proof.exportName}:()=>${proof.batchFunction}`));
  const ast = acorn.parse(source, { ecmaVersion: "latest" });
  const batch = nodes(ast, n => n.type === "FunctionDeclaration" && n.id.name === proof.batchFunction &&
    source.slice(n.start, n.end).includes("missingRolloutRecovery"))[0];
  assert.ok(batch);
  const errorFn = nodes(ast, n => n.type === "FunctionDeclaration" && n.id.name === "tt" &&
    n.start >= batch.end && n.start < batch.end + 500)[0];
  const missingRolloutPattern = nodes(ast, n => n.type === "VariableDeclarator" && n.id.name === "e7" &&
    n.init?.regex && n.end <= batch.start && n.start > batch.start - 500)[0].init;
  const createBatch = () => new Function("e8", "d", "e5", "e6", "o", "e_", "e9", "e7",
    `${source.slice(errorFn.start, errorFn.end)};return (${source.slice(batch.start, batch.end)})`)(
    { JF: () => false }, { uRe: () => ({ safeParse: () => ({ success: false }) }) },
    // 附件级删除是独立边界：保留真实批处理传入的 archived 标识与回调。
    { QD: async (server, target, remove) => { assert.equal(target.listedAsArchived, true); await remove(target); }, v_: () => false },
    { _: { automations: { deleteAutomationRun: async () => {} } } },
    { $C: () => ({ warning() {} }) }, { Rg: err => err.message === "unsupported" },
    { safeParse: value => ({ success: false }) },
    new RegExp(missingRolloutPattern.regex.pattern, missingRolloutPattern.regex.flags));

  await t.test("真实 manager→runtime→main service→批处理保持 host、selection 和删除通知", async () => {
    const parse = source => acorn.parse(source, { ecmaVersion: "latest" });
    const managerMethod = nodes(parse(manager.source), n => n.type === "MethodDefinition" &&
      key(n.key) === "deleteArchivedConversations" && n.kind === "method")[0].value;
    const runtimeMethod = nodes(parse(runtime.source), n => n.type === "Property" &&
      key(n.key) === "deleteArchivedThreads")[0].value;
    const mainSource = mains.find(s => s.includes("async deleteArchivedThreads({hostId:"));
    const serviceMethod = nodes(parse(mainSource), n => n.type === "MethodDefinition" &&
      key(n.key) === "deleteArchivedThreads")[0].value;
    const compile = (source, fn, bindings) => new Function(...Object.keys(bindings),
      `return (${fn.async ? "async " : ""}function${source.slice(fn.start, fn.end)})`)(...Object.values(bindings));
    const events = [];
    const server = {
      async listThreads() { return { data: [{ id: "one" }], nextCursor: null }; },
      async sendAppServerRequest(method, params) { events.push([method, params.threadId]); },
      notifyAutomationRunsUpdated() { events.push("automation-refresh"); },
    };
    const service = { appServerConnectionRegistry: { getConnection(host) { assert.equal(host, "remote-a"); return server; } } };
    service.deleteArchivedThreads = compile(mainSource, serviceMethod, { tS: { [proof.exportName]: createBatch() } });
    const bridgeRuntime = { deleteArchivedThreads: compile(runtime.source, runtimeMethod, { T: { appServices: { threadArchive: service } } }) };
    const mgr = { hostId: "remote-a", runtime: bridgeRuntime, handleThreadDeletion(ids) { events.push(["cache-remove", ...ids]); } };
    const result = await compile(manager.source, managerMethod, {}).call(mgr, ["one"]);
    assert.deepEqual(result, { deletedThreadIds: ["one"], failures: [] });
    assert.deepEqual(events, [["thread/delete", "one"], "automation-refresh", ["cache-remove", "one"]]);
  });

  await t.test("仅匹配当前归档线程的 missing rollout 错误才启用原生恢复", async () => {
    const calls = [];
    const server = {
      async listThreads() { return { data: [{ id: "one" }, { id: "other" }], nextCursor: null }; },
      async readThread() { return {}; },
      async sendAppServerRequest(method, { threadId }) { throw Error(`no rollout found for thread id ${threadId === "one" ? "one" : "different"}`); },
      async sendAppServerExtensionRequest(method, params) { calls.push({ method, params }); },
    };
    const result = await createBatch()({ appServer: server, selection: "all" });
    assert.deepEqual(calls, [{ method: "thread/delete", params: { threadId: "one", missingRolloutRecovery: true } }]);
    assert.deepEqual(result.deletedThreadIds, ["one"]);
    assert.equal(result.failures[0].threadId, "other");
  });

  await t.test("真实主进程批处理先分页归档、仅删所选、空集和失败计数", async () => {
    const rows = [{ id: "parent", forkedFromId: null }, { id: "child", forkedFromId: "parent" }, { id: "unsupported" }, { id: "referenced" }];
    const run = async selection => {
      const deleted = [], queries = [];
      const server = {
        async listThreads(options) { queries.push(options); return options.cursor
          ? { data: rows.slice(2), nextCursor: null } : { data: rows.slice(0, 2), nextCursor: "page2" }; },
        async readThread() { return {}; },
        async sendAppServerRequest(method, { threadId }) {
          assert.equal(method, "thread/delete");
          if (threadId === "unsupported") throw Error("unsupported");
          if (threadId === "referenced") throw Error("forked history still references");
          deleted.push(threadId);
        },
      };
      return { result: await createBatch()({ appServer: server, selection }), deleted, queries };
    };
    const single = await run(["child", "active-or-missing"]);
    assert.deepEqual(single.deleted, ["child"]);
    assert.equal(single.result.failures[0].reason, "notArchived");
    assert.equal(single.queries.length, 2);
    assert.ok(single.queries.every(query => query.archived === true && query.useStateDbOnly === true));
    const all = await run("all");
    assert.deepEqual(all.deleted, ["child", "parent"]);
    assert.deepEqual(all.result.failures.map(failure => failure.reason), ["unsupported", "referenced"]);
    assert.deepEqual((await run([])).queries, []);
  });

  await t.test("UI、runtime、manager、main 任一断链均拒绝", () => {
    const changed = (module, from, to) => ({ ...module, source: module.source.replace(from, to) });
    assert.equal(inspect(changed(ui, '.deleteArchivedConversations(e)', '.unrelated(e)')), null);
    assert.equal(inspect(ui, changed(manager, 'e.handleThreadDeletion(n.deletedThreadIds)', 'noop(n.deletedThreadIds)')), null);
    assert.equal(inspect(ui, manager, changed(runtime, 'return n.deleteArchivedThreads({hostId:e,selection:t})', 'return n.unrelated({hostId:e,selection:t})')), null);
    assert.equal(inspect(ui, manager, runtime, mains.map(source => source.replace('await (0,tS.pim)({appServer:r,selection:t})', 'await (0,tS.other)({appServer:r,selection:t})'))), null);
  });
});
