const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  analyzeArchivedListProviders,
  patchArchivedListProviders,
} = require("./patch-archive-delete");

test("归档分页会返回其他 Provider 的历史会话", async () => {
  const source = "async function list(client,cursor){return client.sendRequest(`thread/list`,{archived:!0,cursor,limit:100,modelProviders:null,sourceKinds:[`vscode`],useStateDbOnly:!0})}";
  const threads = [
    { id: "old", provider: "local" },
    { id: "new", provider: "custom" },
  ];
  const calls = [];
  const client = {
    async sendRequest(method, options) {
      calls.push({ method, options });
      const providers = options.modelProviders ?? ["custom"];
      return {
        data: threads.filter(
          (thread) => providers.length === 0 || providers.includes(thread.provider),
        ),
      };
    },
  };

  const original = new Function(`${source};return list`)();
  assert.deepEqual(
    (await original(client, "next")).data.map((thread) => thread.id),
    ["new"],
  );

  const patchedSource = patchArchivedListProviders(source);
  const patched = new Function(`${patchedSource};return list`)();
  assert.deepEqual(
    (await patched(client, "next")).data.map((thread) => thread.id),
    ["old", "new"],
  );
  assert.deepEqual(calls[1], {
    method: "thread/list",
    options: {
      archived: true,
      cursor: "next",
      limit: 100,
      modelProviders: [],
      sourceKinds: ["vscode"],
      useStateDbOnly: true,
    },
  });
  assert.equal(patchArchivedListProviders(patchedSource), patchedSource);
});

test("归档 Provider 修复不改变活动列表、显式过滤和其他调用", () => {
  const unchanged = [
    'client.sendRequest("thread/list",{archived:false,modelProviders:null});',
    'client.sendRequest("thread/list",{modelProviders:null});',
    'client.sendRequest("thread/list",{archived:true,modelProviders:["custom"]});',
    'client.sendRequest("thread/delete",{archived:true,modelProviders:null});',
    'client.unrelated({archived:true,modelProviders:null});',
    'const text="modelProviders:null,archived:!0";',
  ].join("");
  const queries = [
    "client.listAllThreads({modelProviders:null,archived:!0});",
    'client["sendRequest"]("thread/list",{"archived":true,"modelProviders":null});',
  ].join("");
  const expected = unchanged + [
    "client.listAllThreads({modelProviders:[],archived:!0});",
    'client["sendRequest"]("thread/list",{"archived":true,"modelProviders":[]});',
  ].join("");

  const result = analyzeArchivedListProviders(unchanged + queries);
  assert.equal(result.code, expected);
  assert.equal(result.edits, 2);
  assert.equal(result.alreadyAllProviders, 0);

  const repeated = analyzeArchivedListProviders(result.code);
  assert.equal(repeated.code, expected);
  assert.equal(repeated.edits, 0);
  assert.equal(repeated.alreadyAllProviders, 2);
});

test("Rspack 管理器与列表方法拆分后沿用原生删除并应用跨 Provider 查询", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-archive-"));
  const directories = ["win", "_asar", "webview", "assets"].map((_, i, parts) =>
    path.join(root, ...parts.slice(0, i + 1)));
  const assets = directories.at(-1);
  const file = path.join(assets, "fixture.js");
  const source = [
    'export const __rspack_esm_ids=[1];export const __webpack_modules__={',
    'controls(e,t,n){function Screen(manager){const [pending,setPending]=useState(null);',
    'const run=target=>target.kind==="all"?manager.deleteAllArchivedConversations():manager.deleteArchivedConversation(target.thread.id);',
    'const config={mutationFn:run};const mutation=useMutation(config);',
    'const confirm=()=>{if(pending){setPending(null);mutation.mutate(pending)}};',
    'return ui(Dialog,{onConfirm:confirm,children:ui(Group,{onDelete:thread=>setPending({kind:"single",thread})})})}',
    'function Group({onDelete:remove}){return ui(Row,{showDeleteButton:!0,onDelete:()=>remove(thread)})}',
    'function Row({showDeleteButton:show,onDelete:remove}){return show?button({onClick:()=>remove()}):null}',
    'function list(manager){return manager.listAllThreads({archived:!0,modelProviders:null})}},',
    'manager(e,t,n){class Manager{deleteArchivedConversation(id){return remove({runtime:this.runtime},id)}',
    'deleteAllArchivedConversations(){return remove({runtime:this.runtime})}}',
    'function remove(context,id){return context.runtime.deleteArchivedThreads("local",id)}',
    'function send(client,id){return client.sendAppServerRequest("thread/delete",{threadId:id})}',
    'function notify(event,manager){if(event.method==="thread/deleted")manager.handleThreadDeletion([event.params.threadId])}},',
    'runtime(e,t,n){const bridge={deleteArchivedThreads(hostId,threadId){return threadId==null?',
    'api.deleteAllArchivedThreads({hostId}):api.deleteArchivedThread({hostId,threadId})}}}};',
  ].join("");
  function run(...args) {
    return spawnSync(process.execPath, [path.join(__dirname, "patch-archive-delete.js"), "win", ...args], {
      encoding: "utf8", env: { ...process.env, CODEX_PATCH_SOURCE_DIR: root },
    });
  }

  try {
    for (const directory of directories) fs.mkdirSync(directory);
    fs.writeFileSync(file, source);
    const check = run("--check");
    assert.equal(check.status, 0, check.stderr);
    assert.equal(fs.readFileSync(file, "utf8"), source);
    const apply = run();
    assert.equal(apply.status, 0, apply.stderr);
    assert.match(apply.stdout, /native: 1, routes: 0, buttons: 0/);
    const patched = source.replace("modelProviders:null", "modelProviders:[]");
    assert.equal(fs.readFileSync(file, "utf8"), patched);
    const repeat = run();
    assert.equal(repeat.status, 0, repeat.stderr);
    assert.equal(fs.readFileSync(file, "utf8"), patched);

    const disconnected = source.replace("context.runtime.deleteArchivedThreads", "context.other.deleteArchivedThreads");
    fs.writeFileSync(file, disconnected);
    const rejected = run();
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /manager=0/);
    assert.equal(fs.readFileSync(file, "utf8"), disconnected);
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    for (const directory of [...directories.reverse(), root]) {
      if (fs.existsSync(directory)) fs.rmdirSync(directory);
    }
  }
});

test("新版主进程拆包后单条和批量归档删除均须连接协议", () => {
  const acorn = require("acorn");
  const { hasSplitMainDeleteChain } = require("./patch-archive-delete");
  const main = [
    'async function remove(server,id){return server.sendAppServerRequest("thread/delete",{threadId:id})}',
    'async function batch(server,ids){for(const id of ids)await guard(()=>remove(server,id))}',
    'async function one(server,id){return batch(server,[id])}',
    'async function all(server){return batch(server,await server.listThreads())}',
    'const exported={a:()=>one,b:()=>all};',
  ].join("");
  const service = 'class Archive{async deleteArchivedThread(x){return module.a(x)}async deleteAllArchivedThreads(x){return module.b(x)}}';
  const parse = source => acorn.parse(source, { ecmaVersion: "latest" });
  assert.equal(hasSplitMainDeleteChain(parse(main), parse(service)), true);
  assert.equal(hasSplitMainDeleteChain(parse(main.replace('"thread/delete"', '"thread/archive"')), parse(service)), false);
  assert.equal(hasSplitMainDeleteChain(parse(main), parse(service.replace('module.b(x)', 'module.a(x)'))), false);
  assert.equal(hasSplitMainDeleteChain(parse(main.replace('batch(server,await server.listThreads())', 'noop()')), parse(service)), false);
});


test("新版批量按钮和单条行共用待确认状态", () => {
  const acorn = require("acorn");
  const { inspectRowMutationLink } = require("./patch-archive-delete");
  const source = [
    'function Screen(){const [pending,setPending]=useState(null);',
    'const confirm=()=>{if(pending){setPending(null);mutation.mutate(pending)}};',
    'return ui(Dialog,{onConfirm:confirm,children:[ui(Button,{onClick:()=>setPending({kind:"all"})}),',
    'ui(Group,{onDelete:thread=>setPending({kind:"single",thread})})]})}',
    'function Group(input){const {onDelete:openDelete}=input;return ui(Row,{showDeleteButton:true,onDelete:()=>openDelete(thread)})}',
    'function Row(input){const {showDeleteButton:show,onDelete:remove}=input;if(show)remove()}',
  ].join("");
  function check(text) {
    const ast = acorn.parse(text, { ecmaVersion: "latest" });
    const [screen, , row] = ast.body;
    let props;
    function walk(node) {
      if (!node || typeof node !== "object") return;
      if (node.type === "ObjectExpression" && node.properties.some(p => p.key?.name === "showDeleteButton")) props = node;
      for (const value of Object.values(node)) if (Array.isArray(value)) value.forEach(walk); else if (value?.type) walk(value);
    }
    walk(ast);
    return inspectRowMutationLink(ast, screen, [row], [props], true).length;
  }
  assert.equal(check(source), 1);
  assert.equal(check(source.replace('setPending({kind:"all"})', 'noop({kind:"all"})')), 0);
});

test("当前归档行通过同一函数对象的别名连接到单条确认状态", () => {
  const acorn = require("acorn");
  const {
    inspectArchiveRowFunctions,
    inspectCurrentArchiveRowLink,
  } = require("./patch-archive-delete");
  const source = [
    'function Screen(){const [pending,setPending]=useState(null);',
    'const mutation={mutate(){}};',
    'const confirm=()=>{if(pending!=null){setPending(null);',
    'mutation.mutate({kind:"single",thread:pending.thread})}};',
    'useDialog({onConfirm:confirm});',
    'const F=e=>setPending({kind:"single",thread:e});const ts=F;',
    'return ui(Group,{onDelete:ts});}',
    'function Group(input){const {onDelete:remove}=input;',
    'return ui(Row,{archivedThread:thread,isDeleteDisabled:false,onDelete:remove});}',
    'function Row(input){const {archivedThread:thread,isDeleteDisabled,onDelete:remove}=input;',
    'return ui("button",{onClick:()=>remove()});}',
  ].join("");
  const ast = acorn.parse(source, { ecmaVersion: "latest" });
  const [screen] = ast.body;
  const rows = inspectArchiveRowFunctions(ast, source, true);
  assert.deepEqual(rows.map((row) => row.id.name), ["Row"]);
  assert.deepEqual(
    inspectCurrentArchiveRowLink(ast, screen, rows).map((row) => row.id.name),
    ["Row"],
  );

  const renamedWithoutAlias = source.replace("const ts=F;", "const ts=other;");
  const missing = acorn.parse(renamedWithoutAlias, { ecmaVersion: "latest" });
  assert.equal(inspectCurrentArchiveRowLink(missing, missing.body[0], rows).length, 0);
});

test("内联批处理使用服务按 host 取得的连接和原 selection", () => {
  const acorn = require("acorn");
  const { nodes } = require("./patch-ast-util");
  const { inlineArchiveBatchLinked } = require("./patch-archive-delete");
  const source = `class Archive {
    async deleteArchivedThreads({hostId:host,selection:selected}) {
      let connection=this.appServerConnectionRegistry.getConnection(host);
      return await async function({appServer,selection}) {
        return {appServer,selection};
      }({appServer:connection,selection:selected});
    }
  }`;
  const check = text => {
    const ast = acorn.parse(text, { ecmaVersion: "latest" });
    const method = nodes(ast, n => n.type === "MethodDefinition")[0];
    const batch = nodes(method, n => n.type === "CallExpression" &&
      n.callee.type === "FunctionExpression")[0].callee;
    return inlineArchiveBatchLinked(method, batch);
  };
  assert.equal(check(source), true);
  assert.equal(check(source.replace("selection:selected});", "selection:other});")), false);
  assert.equal(check(source.replace("appServer:connection", "appServer:other")), false);
  assert.equal(check(source.replace("getConnection(host)", "getConnection(otherHost)")), false);
  assert.equal(check(source.replace("this.appServerConnectionRegistry", "this.otherRegistry")), false);
});

test("selection 管理器跨模块绑定真实导出并只清理后端确认删除的 ID", async () => {
  const { rspackModules } = require("./rspack-util");
  const { inspectSelectionManagerDeleteChain } = require("./patch-archive-delete");
  const managerSource = `var helper=n("archive-helper");
    class Manager {
      deleteArchivedConversations(selection) {
        return helper.u({hostId:this.hostId,runtime:this.runtime,handleThreadDeletion:this.handleThreadDeletion.bind(this)},selection);
      }
    }`;
  const helperSource = `n.d(t,{u:()=>remove});
    async function remove(context,selection) {
      const result=await context.runtime.deleteArchivedThreads(context.hostId,selection);
      return context.handleThreadDeletion(result.deletedThreadIds),result;
    }`;
  const modules = (manager = managerSource, helper = helperSource) => rspackModules(
    'export const __webpack_modules__={manager:function(e,t,n){' + manager +
    '},"archive-helper":function(e,t,n){' + helper + '}};');
  const check = (manager, helper) => {
    const graph = modules(manager, helper);
    return inspectSelectionManagerDeleteChain(graph[0], graph);
  };
  assert.equal(check(managerSource, helperSource), true);
  for (const [from, to] of [
    ['n("archive-helper")', 'other("archive-helper")'],
    ['n("archive-helper")', 'n("missing-helper")'],
    ['helper.u(', 'helper.other('],
    ['hostId:this.hostId', 'hostId:this.otherHostId'],
    ['runtime:this.runtime', 'runtime:this.otherRuntime'],
    ['.bind(this)', '.bind(other)'],
    ['},selection)', '},otherSelection)'],
  ]) assert.equal(check(managerSource.replace(from, to), helperSource), false, from);
  for (const [from, to] of [
    ['n.d(t,', 'other.d(t,'],
    ['{u:()=>remove}', '{u:()=>unrelated}'],
    ['context.runtime.', 'context.other.'],
    ['context.hostId,selection', 'otherHost,selection'],
    ['context.hostId,selection', 'context.hostId,otherSelection'],
    ['await context.runtime', 'context.runtime'],
    ['result.deletedThreadIds', 'selection'],
    ['result.deletedThreadIds', 'other.deletedThreadIds'],
    ['context.handleThreadDeletion', 'other.handleThreadDeletion'],
    [',result;', ',otherResult;'],
    ['return context.handleThreadDeletion(result.deletedThreadIds),result;', 'return result;'],
  ]) assert.equal(check(managerSource, helperSource.replace(from, to)), false, from);
  const graph = modules();
  assert.equal(inspectSelectionManagerDeleteChain(graph[0], [graph[0]]), false);
  assert.equal(inspectSelectionManagerDeleteChain(graph[0], [...graph, graph[1]]), false);

  const exported = {};
  new Function("e", "t", "n", helperSource)({}, exported, {
    d(target, definitions) {
      for (const [name, getter] of Object.entries(definitions)) Object.defineProperty(target, name, { get: getter });
    },
  });
  const Manager = new Function("n", managerSource + ";return Manager")(() => exported);
  const instance = new Manager();
  const selection = ["removed", "failed"];
  const result = { deletedThreadIds: ["removed"], failures: [{ threadId: "failed" }] };
  let finish;
  const cleaned = [];
  instance.hostId = "local";
  instance.runtime = { deleteArchivedThreads(host, selected) {
    assert.equal(host, "local");
    assert.equal(selected, selection);
    return new Promise(resolve => { finish = () => resolve(result); });
  } };
  instance.handleThreadDeletion = function(ids) { assert.equal(this, instance); cleaned.push(ids); };
  const pending = instance.deleteArchivedConversations(selection);
  assert.deepEqual(cleaned, []);
  finish();
  assert.equal(await pending, result);
  assert.deepEqual(cleaned, [["removed"]]);
  instance.runtime.deleteArchivedThreads = async () => { throw new Error("backend failed"); };
  await assert.rejects(instance.deleteArchivedConversations(selection), /backend failed/);
  assert.deepEqual(cleaned, [["removed"]]);
});
