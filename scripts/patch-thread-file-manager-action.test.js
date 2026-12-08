const test = require("node:test");
const assert = require("node:assert/strict");
const acorn = require("acorn");
const vm = require("node:vm");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { nodes } = require("./patch-ast-util");

const {
  AGGREGATOR_MARKER,
  DIRECT_ACTION_ID,
  LEGACY_MARKER,
  MARKER,
  SIDEBAR_MARKER,
  hasSidebarMenuSignatures,
  hasNativeDirectAction,
  inspectRspackOpenWorkspaceShape,
  patchRspackMenuAggregatorSource,
  patchRspackModuleSource,
  patchSidebarSource,
  patchSource,
  selectRspackMenuAggregatorTargets,
  selectTargets,
} = require("./patch-thread-file-manager-action");

test("26.1016 真实 Bundle：普通目录入口、远程排除和工作区原生打开链路", {
  skip: !process.env.CODEX_PATCH_REAL_BUNDLE && !process.env.CODEX_PATCH_REAL_ASAR,
}, async () => {
  let original;
  if (process.env.CODEX_PATCH_REAL_BUNDLE) {
    original = fs.readFileSync(process.env.CODEX_PATCH_REAL_BUNDLE, "utf8");
  } else {
    const asar = require("@electron/asar");
    const archive = process.env.CODEX_PATCH_REAL_ASAR;
    const entries = asar.listPackage(archive).filter(name => /app-(initial|primary)-[^/\\]+\.js$/.test(name));
    const sources = entries.map(name => asar.extractFile(archive, name.replace(/^[/\\]/, "")).toString());
    const matches = sources.filter(source => source.includes(LEGACY_MARKER));
    assert.equal(matches.length, 1, "当前成品应唯一包含待替换的旧入口");
    [original] = matches;
  }
  const menu = patchSource(original);
  assert.equal(menu.status, "patched");
  const copy = require("./patch-thread-copy-markdown").patchSource(menu.source);
  assert.equal(copy.status, "patched", "同一真实 Bundle 还须能够组合应用 Markdown 复制修复");
  const result = patchSidebarSource(copy.source);
  assert.ok(["patched", "already-patched"].includes(result.status));
  assert.equal(patchSource(result.source).source, result.source);
  assert.equal(patchSidebarSource(result.source).source, result.source);
  const ast = acorn.parse(result.source, { ecmaVersion: "latest", sourceType: "module" });
  const selectors = nodes(ast, node => node.type === "AssignmentExpression" &&
    node.left?.name === "VUc");
  assert.equal(selectors.length, 1);
  const selector = selectors[0].right.arguments[1];
  const select = vm.runInNewContext(`(${result.source.slice(selector.start, selector.end)})`, { ah: "remote" });
  for (const connections of [[], [{ hostId: "local" }], [{ hostId: "other" }]]) {
    assert.equal(select({ conversationId: "thread", hostId: "local" }, {
      get: atom => { assert.equal(atom, "remote"); return connections; },
    }), !connections.some(item => item.hostId === "local"));
  }
  const callers = nodes(ast, node => node.type === "LogicalExpression" &&
    node.right?.type === "CallExpression" && node.right.callee?.property?.name === "push" &&
    result.source.slice(node.start, node.end).includes("...LUc("));
  assert.equal(callers.length, 1);
  const expression = result.source.slice(callers[0].start, callers[0].end);
  for (const cwd of [null, "C:\\plain-folder"]) {
    const context = { v: cwd, e: { get: () => true }, VUc: {}, g: "thread", _: "local",
      L: [], is: value => value, LUc: () => [{ id: DIRECT_ACTION_ID }] };
    vm.runInNewContext(expression, context);
    assert.equal(context.L.length, cwd == null ? 0 : 1);
  }
  const builder = ast.body.find(node => node.type === "FunctionDeclaration" && node.id.name === "LUc");
  assert.ok(builder);
  const builderSource = result.source.slice(builder.start, builder.end);
  assert.doesNotMatch(builderSource, /onSelect:\(\)=>Bq\(/);
  let opened, preferredWrites = 0, errors = 0, failure = false;
  const context = { navigator: { platform: "Win32" }, Iq: {}, DJt: {}, ay: {},
    GE: {}, QZn: {}, KE: {}, i$a: {}, nl: {}, y_: {},
    GZn: async () => { context.latestWorkspace = "C:/最新工作树"; },
    RUc: input => [{ id: "open-workspace-in", icon: "icon", onOpenInTarget: input.onOpenInTarget }] };
  const scope = { get: atom => {
      if (atom === context.GE) return true;
      if (atom === context.QZn) return { data: { latestWorktree: { workspaceRoot: context.latestWorkspace } } };
      if (atom === context.i$a) return { mutateAsync: async params => { opened = params; return { success: !failure }; } };
      if (atom === context.nl) return { danger: () => errors++ };
      if (atom === context.y_) return { formatMessage: message => message.defaultMessage };
      return null;
    },
    getOwnValue() { throw new Error("Missing scope instance"); },
    query: { getData: () => ({ targets: [{ target: "fileManager", available: true, resolvedIcon: "folder-icon" }] }),
      getOptions: () => ({ queryKey: [] }), fetch: async () => ({}), setData: () => preferredWrites++ },
    queryClient: { getQueryState: () => ({ status: "success" }) } };
  context.scope = scope;
  vm.runInNewContext(`${builderSource};items=LUc({scope,conversationId:'thread',cwd:'C:/plain-folder',hostId:'local'})`, context);
  assert.equal(context.items[0].id, DIRECT_ACTION_ID);
  assert.equal(context.items[0].message.id, "sidebarElectron.openWorkspaceRootInExplorer");
  context.items[0].onSelect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened.target, "fileManager");
  assert.equal(opened.cwd, "C:/最新工作树");
  assert.equal(opened.hostId, "local");
  assert.equal(opened.persistPreferredTargetPath, undefined);
  assert.equal(preferredWrites, 0);
  context.items[1].onOpenInTarget("vscode", "C:/Code.exe");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened.target, "vscode");
  assert.equal(opened.persistPreferredTargetPath, "C:/最新工作树");
  assert.equal(preferredWrites, 1);
  failure = true;
  context.items[0].onSelect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors, 1, "真实系统打开失败仍走原生提示");
});

test("26.1021 app-primary 通过真实 ESM atom 链保留同 host 排除", {
  skip: !process.env.CODEX_PATCH_1021_PRIMARY_BUNDLE || !process.env.CODEX_PATCH_1021_INITIAL_BUNDLE,
}, async () => {
  const primaryPath = process.env.CODEX_PATCH_1021_PRIMARY_BUNDLE;
  const initialPath = process.env.CODEX_PATCH_1021_INITIAL_BUNDLE;
  assert.equal(path.basename(primaryPath), "app-primary-844e405f2b90.js");
  assert.equal(path.basename(initialPath), "app-initial-438d1df57f70.js");
  const primary = fs.readFileSync(primaryPath, "utf8");
  const initial = fs.readFileSync(initialPath, "utf8");
  const openMenu = patchSource(primary);
  assert.equal(openMenu.status, "patched");
  const result = patchSidebarSource(openMenu.source, [{ path: initialPath, source: initial }]);
  assert.equal(result.status, "patched", `${result.status} (${result.count})`);

  const ast = acorn.parse(result.source, { ecmaVersion: "latest", sourceType: "module" });
  const selector = nodes(ast, node => node.type === "ArrowFunctionExpression" &&
    result.source.slice(node.start, node.end).includes(SIDEBAR_MARKER) &&
    node.params[1]?.type === "ObjectPattern" &&
    node.params[1].properties.some(property => property.key?.name === "get"));
  assert.equal(selector.length, 1);
  const [gate] = selector;
  const getName = gate.params[1].properties.find(property => property.key.name === "get").value.name;
  const remoteAtom = nodes(gate, node => node.type === "CallExpression" && node.callee.name === getName &&
    node.arguments[0]?.type === "Identifier")[0].arguments[0].name;
  const select = vm.runInNewContext(`(${result.source.slice(gate.start, gate.end)})`, { [remoteAtom]: "remote-control" });
  for (const [connections, expected] of [[[], true], [[{ hostId: "local" }], false], [[{ hostId: "other" }], true]]) {
    assert.equal(select({ conversationId: "thread", hostId: "local" }, {
      get: atom => atom === "remote-control" ? connections : true,
    }), expected);
  }

  const caller = nodes(ast, node => node.type === "LogicalExpression" &&
    node.right?.type === "CallExpression" && node.right.callee?.property?.name === "push" &&
    result.source.slice(node.start, node.end).includes("...JYn("));
  assert.equal(caller.length, 1);
  const expression = result.source.slice(caller[0].start, caller[0].end);
  for (const cwd of [null, "C:/plain-folder"]) {
    const context = { y: cwd, e: { get: () => true }, QYn: {}, _: "thread", v: "local", R: [],
      uu: value => value, JYn: () => [{ id: "latest-worktree-entry" }] };
    vm.runInNewContext(expression, context);
    assert.equal(context.R.length, cwd == null ? 0 : 1);
    if (cwd != null) assert.equal(context.R[0].id, "latest-worktree-entry");
  }
  const currentRootLookup = nodes(ast, node => node.type === "FunctionDeclaration" && node.id.name === "JYn");
  assert.equal(currentRootLookup.length, 1);
  const context = {
    navigator: { userAgentData: { platform: "Windows" } },
    Ewe: {}, om: {}, rAe: {}, d9e: {}, ka: {}, ES: {}, FRe: {}, pw: {}, oce: {},
    latestWorkspace: "C:/最新工作树", opened: null,
    YYn: input => [{ id: "open-workspace-in", onOpenInTarget: input.onOpenInTarget }],
    epe: async () => {},
  };
  context.scope = {
    get: atom => atom === context.Ewe ? true : atom === context.rAe
      ? { data: { latestWorktree: { workspaceRoot: context.latestWorkspace } } }
      : atom === context.FRe ? context.pw : atom === context.oce
        ? { mutateAsync: async input => { context.opened = input; return { success: true }; } }
        : null,
    query: {
      getData: atom => atom === context.d9e
        ? { targets: [{ target: "fileManager", available: true }], availableTargets: ["fileManager"] }
        : undefined,
      fetch: async () => ({}),
      setData: () => {},
      getOptions: () => ({ queryKey: [] }),
    },
    queryClient: { getQueryState: () => ({ status: "success" }) },
  };
  const builderSource = result.source.slice(currentRootLookup[0].start, currentRootLookup[0].end);
  vm.runInNewContext(`${builderSource};items=JYn({scope,conversationId:'thread',cwd:'C:/plain-folder',hostId:'local'})`, context);
  context.items[1].onOpenInTarget("vscode", "C:/Code.exe");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(context.opened.cwd, "C:/最新工作树");
  assert.equal(context.opened.target, "vscode");
  assert.equal(context.opened.hostId, "local");
});

function createGroupedMenuBundle(options = {}) {
  const openHelper = options.includeOpenHelper === false
    ? ""
    : [
        "function openItem(input){",
        "let{scope,appPath,openInSidePanel,cwd,hostId,path,",
        "persistPreferredTargetPath,target,openMode}=input;",
        "if(target!=null||openMode===`workspace`||persistPreferredTargetPath!=null){",
        "scope.open({path,cwd,hostId,target,appPath});return}",
        "if(openInSidePanel)scope.open({path,cwd,hostId,target:`fileManager`})",
        "}",
      ].join("");
  const menuBuilder = [
    "function buildOpenItems({scope:s,cwd:c,hostId:h}){",
    "let request={cwd:c,hostId:h,path:void 0};",
    "let data=s.query.getData(targets,request);",
    "s.query.fetch(targets,request).catch(()=>{});",
    "let report=()=>`localConversation.openTarget.error`;",
    "return makeOpenMenu({",
    "targets:data?.targets.map(item=>item),",
    "message:`localConversationPage.openPrimaryTarget`,",
    "onOpenInTarget:(target,appPath)=>{",
    "s.get(openMutation).mutate({path:c,cwd:c,hostId:h,target,appPath,",
    "openMode:`workspace`,persistPreferredTargetPath:c},{onError:report})",
    "}",
    "})",
    "}",
    ...(options.includeCopySignature === false
      ? []
      : ["const copyMessage=`threadHeader.copyActions`;"]),
  ].join("");
  return openHelper + menuBuilder;
}

function evaluatePatchedMenu(source, platform, options = {}) {
  const context = {
    navigator: { userAgentData: { platform } },
    targets: {},
    openMutation: {},
    store: {},
    derive: (_store, selector) => selector,
    opened: null,
    makeOpenMenu: input => [{ id: "open-workspace-in", icon: "open-icon", onOpenInTarget: input.onOpenInTarget }],
  };
  context.scope = {
    get: () => ({
      mutate(params) { context.opened = params; },
      async mutateAsync(params) {
        if (options.reject) throw new Error("测试打开失败");
        context.opened = params;
        return { success: options.success !== false };
      },
    }),
    getOwnValue() { throw new Error("Missing scope instance"); },
    open() { throw new Error("不能从全局侧栏调用文件预览函数"); },
    query: {
      fetch: () => Promise.resolve(),
      setData() { context.preferredTargetChanged = true; },
      getData: () => ({
        targets: [{ target: "fileManager", resolvedIcon: "folder-icon" }],
      }),
    },
  };
  context.ensureWorkspace = async () => { context.resolvedWorkspace = "C:\\最新工作树"; };
  context.resolveWorkspace = fallback => context.resolvedWorkspace ?? fallback;
  context.reportError = () => { context.reportedErrors = (context.reportedErrors ?? 0) + 1; };
  vm.runInNewContext(
    `${source};result=buildOpenItems({scope,cwd:\`C:\\\\repo\`,hostId:\`local\`})`,
    context,
  );
  return context;
}

function createSidebarMenuBundle() {
  return [
    "function buildThreadMenu({scope:s,target:t}){",
    "let{conversationId:id,hostId:h,cwd:c}=t,items=[];",
    "let primary=[{id:`rename-thread`},{id:`archive-thread`}];",
    "return c!=null&&!getState(s.get,`remote_control_connections`)",
    "?.some(item=>item.hostId===h)&&s.get(gitBacked,id)",
    "&&items.push(...buildOpenItems({scope:s,cwd:normalize(c),hostId:h})),",
    "items.push({id:`open-in-new-window`}),",
    "[...primary,...items]",
    "}",
  ].join("");
}

function createSelectorSidebarMenuBundle() {
  return [
    "let sidebarGate=derive(store,({conversationId:id,hostId:h},{get:g})=>",
    "id!=null&&g(gitBacked,id)&&!getState(g,`remote_control_connections`)",
    "?.some(item=>item.hostId===h));",
    "function buildThreadMenu({scope:s,target:t}){",
    "let{conversationId:id,hostId:h,cwd:c}=t,items=[];",
    "let primary=[{id:`rename-thread`},{id:`archive-thread`}];",
    "return c!=null&&s.get(sidebarGate,{conversationId:id,hostId:h})",
    "&&items.push(...buildOpenItems({scope:s,cwd:normalize(c),hostId:h})),",
    "items.push({id:`open-in-new-window`}),",
    "[...primary,...items]",
    "}",
  ].join("");
}

function evaluatePatchedSidebar(source, options = {}) {
  const context = {
    gitBacked: {},
    getState: () => options.remoteConnections ?? [],
    derive: (_store, selector) => selector,
    store: {},
    normalize: (cwd) => cwd,
    buildOpenItems: () => [{ id: DIRECT_ACTION_ID }],
    scope: {
      get: (value, argument) =>
        typeof value === "function"
          ? value(argument, { get: () => false })
          : false,
    },
  };
  vm.runInNewContext(
    `${source};result=buildThreadMenu({scope,target:{` +
      `conversationId:\`thread-1\`,hostId:\`local\`,cwd:${
        options.cwd === null ? "null" : "`C:\\\\repo`"
      }}})`,
    context,
  );
  return context.result;
}

test("新版对话菜单增加顶层文件管理器入口并保留打开方式子菜单", () => {
  const result = patchSource(createGroupedMenuBundle());

  assert.equal(result.status, "patched");
  assert.ok(result.source.includes(MARKER));
  assert.ok(result.source.includes(`id:\`${DIRECT_ACTION_ID}\``));
  assert.match(
    result.source,
    /onSelect:\(\)=>__codexOpenWorkspaceInTarget\(`fileManager`\)/,
  );
  assert.match(
    result.source,
    /sidebarElectron\.openWorkspaceRootInExplorer/,
  );
  assert.match(result.source, /navigator\?\.userAgentData\?\.platform/);
  assert.match(result.source, /\.toLowerCase\(\)/);
  assert.match(result.source, /\.startsWith\(`mac`\)/);
  assert.match(result.source, /\.\.\.__codexOpenWorkspaceItems/);
  assert.doesNotThrow(() =>
    acorn.parse(result.source, {
      ecmaVersion: "latest",
      sourceType: "module",
    }),
  );
});

test("候选识别不依赖上游已移除的复制动作签名", () => {
  const source = createGroupedMenuBundle({ includeCopySignature: false });

  assert.equal(source.includes("threadHeader.copyActions"), false);
  assert.equal(patchSource(source).status, "patched");
});

test("侧边栏普通目录会话不再受 Git 仓库门控", () => {
  const original = createSidebarMenuBundle();
  const result = patchSidebarSource(original);

  assert.equal(result.status, "patched");
  assert.ok(result.source.includes(SIDEBAR_MARKER));
  assert.doesNotMatch(result.source, /s\.get\(gitBacked,id\)/);
  assert.equal(
    evaluatePatchedSidebar(result.source).some(
      (item) => item.id === DIRECT_ACTION_ID,
    ),
    true,
  );
  assert.doesNotThrow(() =>
    acorn.parse(result.source, {
      ecmaVersion: "latest",
      sourceType: "module",
    }),
  );
});

test("侧边栏入口仍要求工作目录且排除远程控制连接", () => {
  const { source } = patchSidebarSource(createSidebarMenuBundle());

  assert.equal(
    evaluatePatchedSidebar(source, { cwd: null }).some(
      (item) => item.id === DIRECT_ACTION_ID,
    ),
    false,
  );
  assert.equal(
    evaluatePatchedSidebar(source, {
      remoteConnections: [{ hostId: "local" }],
    }).some((item) => item.id === DIRECT_ACTION_ID),
    false,
  );
});

test("兼容 26.908 将 Git 限制移入派生选择器的结构", () => {
  const result = patchSidebarSource(createSelectorSidebarMenuBundle());

  assert.equal(result.status, "patched");
  assert.ok(result.source.includes(`!0${SIDEBAR_MARKER}`));
  assert.doesNotMatch(result.source, /g\(gitBacked,id\)/);
  assert.equal(
    evaluatePatchedSidebar(result.source).some(
      (item) => item.id === DIRECT_ACTION_ID,
    ),
    true,
  );
  assert.equal(
    evaluatePatchedSidebar(result.source, {
      remoteConnections: [{ hostId: "local" }],
    }).some((item) => item.id === DIRECT_ACTION_ID),
    false,
  );
});

test("兼容 26.911 将侧边栏菜单合并到 app-initial 的结构", () => {
  const original = createGroupedMenuBundle() + createSelectorSidebarMenuBundle();

  assert.equal(hasSidebarMenuSignatures(original), true);
  assert.equal(hasSidebarMenuSignatures(createGroupedMenuBundle()), false);

  const openMenuResult = patchSource(original);
  assert.equal(openMenuResult.status, "patched");

  const sidebarResult = patchSidebarSource(openMenuResult.source);
  assert.equal(sidebarResult.status, "patched");
  assert.ok(sidebarResult.source.includes(MARKER));
  assert.ok(sidebarResult.source.includes(SIDEBAR_MARKER));
  assert.doesNotThrow(() =>
    acorn.parse(sidebarResult.source, {
      ecmaVersion: "latest",
      sourceType: "module",
    }),
  );
});

test("侧边栏补丁重复执行保持幂等", () => {
  const first = patchSidebarSource(createSidebarMenuBundle());
  const second = patchSidebarSource(first.source);

  assert.equal(first.status, "patched");
  assert.equal(second.status, "already-patched");
  assert.equal(second.source, first.source);
});

test("侧边栏结构变化时明确失败而不是静默跳过", () => {
  const result = patchSidebarSource(
    "function changedThreadMenu(){return [{id:`rename-thread`}]}",
  );

  assert.equal(result.status, "unexpected-sidebar-menu-gate-count");
  assert.equal(result.count, 0);
});

test("补丁重复执行保持幂等", () => {
  const first = patchSource(createGroupedMenuBundle());
  const second = patchSource(first.source);

  assert.equal(first.status, "patched");
  assert.equal(second.status, "already-patched");
  assert.equal(second.source, first.source);
});

test("顶层入口按系统显示文案并复用 fileManager 打开链路", () => {
  const { source } = patchSource(createGroupedMenuBundle());
  const cases = [
    ["Windows", "sidebarElectron.openWorkspaceRootInExplorer"],
    ["macOS", "sidebarElectron.openWorkspaceRootInFinder"],
    ["Linux", "sidebarElectron.openWorkspaceRootInFileManager"],
  ];

  for (const [platform, messageId] of cases) {
    const context = evaluatePatchedMenu(source, platform);
    assert.equal(context.result[0].id, DIRECT_ACTION_ID);
    assert.equal(context.result[0].message.id, messageId);
    assert.equal(context.result[0].icon, "folder-icon");
    assert.equal(context.result[1].id, "open-workspace-in");

    context.result[0].onSelect();
    assert.equal(context.opened.target, "fileManager");
    assert.equal(context.opened.cwd, "C:\\repo");
    assert.equal(context.opened.persistPreferredTargetPath, undefined);
    assert.equal(context.preferredTargetChanged, undefined);
  }
});

test("旧版已有顶层 open-thread-folder 时安全跳过", () => {
  const source =
    "const items=[{id:`open-thread-folder`,message:folder,onSelect:openFolder}];";

  assert.equal(hasNativeDirectAction(source), true);
  assert.equal(patchSource(source).status, "native");
});

test("新旧菜单实现共存时优先修补新版动作聚合器", () => {
  const source =
    "const legacy=[{id:`open-thread-folder`,onSelect:openFolder}];" +
    createGroupedMenuBundle();
  const result = patchSource(source);

  assert.equal(result.status, "patched");
  assert.ok(result.source.includes(MARKER));
});

test("工作区菜单不依赖要求 ThreadScope 的文件预览函数", () => {
  const result = patchSource(createGroupedMenuBundle({ includeOpenHelper: false }));
  assert.equal(result.status, "patched");
  const context = evaluatePatchedMenu(result.source, "Windows");
  context.result[0].onSelect();
  assert.equal(context.opened.path, "C:\\repo");
});

test("原生工作区打开回调缺失时保留原文并报错", () => {
  const original = createGroupedMenuBundle().replace("onOpenInTarget:", "changedOpenHandler:");
  const result = patchSource(original);
  assert.equal(result.status, "missing-workspace-open-callback");
  assert.equal(result.source, original);
});

function createCurrentWorkspaceBundle() {
  return createGroupedMenuBundle().replace(
    "onOpenInTarget:(target,appPath)=>{s.get(openMutation).mutate({path:c,cwd:c,hostId:h,target,appPath,openMode:`workspace`,persistPreferredTargetPath:c},{onError:report})}",
    "onOpenInTarget:async(target,appPath)=>{try{await ensureWorkspace();let cwd=resolveWorkspace(c);s.query.setData(targets,request,data=>({...data,preferredTarget:target}));let result=await s.get(openMutation).mutateAsync({path:cwd,cwd,hostId:h,target,appPath,openMode:`workspace`,persistPreferredTargetPath:cwd});if(!result.success)reportError()}catch(error){reportError()}}",
  );
}

test("打开最新工作树且不改变默认编辑器，原生子菜单仍保存偏好", async () => {
  const result = patchSource(createCurrentWorkspaceBundle());
  assert.equal(result.status, "patched");
  const context = evaluatePatchedMenu(result.source, "Windows");
  await context.result[0].onSelect();
  assert.equal(context.opened.path, "C:\\最新工作树");
  assert.equal(context.opened.cwd, "C:\\最新工作树");
  assert.equal(context.opened.target, "fileManager");
  assert.equal(context.opened.persistPreferredTargetPath, undefined);
  assert.equal(context.preferredTargetChanged, undefined);
  await context.result[1].onOpenInTarget("vscode", "C:\\Code.exe");
  assert.equal(context.preferredTargetChanged, true);
  assert.equal(context.opened.persistPreferredTargetPath, "C:\\最新工作树");
  assert.equal(context.opened.target, "vscode");
});

test("系统打开返回失败或异常仍显示原生错误提示", async () => {
  const result = patchSource(createCurrentWorkspaceBundle());
  for (const options of [{ success: false }, { reject: true }]) {
    const context = evaluatePatchedMenu(result.source, "Windows", options);
    await context.result[0].onSelect();
    assert.equal(context.reportedErrors, 1);
  }
});

test("只替换已知旧注入并保持原生菜单，未知旧改动不被删除", () => {
  const source = createGroupedMenuBundle();
  const old = source.replace("return makeOpenMenu({", "let __codexOpenWorkspaceItems=makeOpenMenu({")
    .replace("})}const copyMessage", `});let __codexDesktopPlatform=\`win\`;return[{${LEGACY_MARKER}id:\`${DIRECT_ACTION_ID}\`,onSelect:()=>openItem({scope:s,path:c,cwd:c,hostId:h,target:\`fileManager\`,openMode:\`workspace\`})},...__codexOpenWorkspaceItems]}const copyMessage`);
  const result = patchSource(old);
  assert.equal(result.status, "patched");
  assert.equal(result.source.includes(LEGACY_MARKER), false);
  assert.equal(result.source.split(DIRECT_ACTION_ID).length - 1, 1);
  const context = evaluatePatchedMenu(result.source, "Windows");
  context.result[0].onSelect();
  assert.equal(context.opened.target, "fileManager");
  assert.equal(patchSource(result.source).status, "already-patched");
  const unknown = old.replace(`return[{${LEGACY_MARKER}`, `changed();return[{${LEGACY_MARKER}`);
  assert.equal(patchSource(unknown).status, "unexpected-legacy-menu");
  assert.equal(patchSource(unknown).source, unknown);
});

test("菜单迁移到 app-primary 且无远程配置名时仍定位两类补丁", () => {
  const sidebar = "const remoteConnections=derive(store,({get})=>get(config).remoteControl);" +
    createSelectorSidebarMenuBundle().replace("getState(g,`remote_control_connections`)", "g(remoteConnections)");
  const source = createCurrentWorkspaceBundle() + sidebar;
  assert.equal(source.includes("remote_control_connections"), false);
  const targets = selectTargets([
    { platform: "win", path: "app-initial-new.js", source: "const initial=true;" },
    { platform: "win", path: "app-primary-new.js", source },
  ]);
  assert.deepEqual(targets.map(({ path, patchKind }) => [path, patchKind]), [
    ["app-primary-new.js", "open-menu"], ["app-primary-new.js", "sidebar"],
  ]);
  let patched = source;
  for (const target of targets) {
    const result = (target.patchKind === "sidebar" ? patchSidebarSource : patchSource)(patched);
    assert.equal(result.status, "patched");
    patched = result.source;
  }
  const context = { store: {}, config: {}, gitBacked: {}, derive: (_store, selector) => selector };
  const gate = vm.runInNewContext(`${patched};sidebarGate`, context);
  for (const connections of [[], [{ hostId: "local" }], [{ hostId: "other" }]]) {
    assert.equal(gate({ conversationId: "thread", hostId: "local" }, { get: () => connections }),
      !connections.some(connection => connection.hostId === "local"));
  }
});

test("按平台独立选择实际菜单，支持旧版分离 chunk 与原生入口", () => {
  const targets = selectTargets([
    { platform: "mac-arm64", path: "mac/app-initial.js", source: createGroupedMenuBundle() },
    { platform: "win", path: "win/app-initial.js", source: "const initial=true;" },
    { platform: "mac-arm64", path: "mac/app-primary.js", source: createSidebarMenuBundle() },
    { platform: "win", path: "win/app-primary.js", source: createGroupedMenuBundle() + createSidebarMenuBundle() },
  ]);
  assert.deepEqual(targets.map(({ path, patchKind }) => [path, patchKind]), [
    ["mac/app-initial.js", "open-menu"], ["mac/app-primary.js", "sidebar"],
    ["win/app-primary.js", "open-menu"], ["win/app-primary.js", "sidebar"],
  ]);
  const native = selectTargets([
    { platform: "win", path: "app-initial.js", source: "const initial=true;" },
    { platform: "win", path: "app-primary.js", source: "const items=[{id:`open-thread-folder`}];" },
  ]);
  assert.equal(native.length, 1);
  assert.equal(native[0].path, "app-primary.js");
  assert.equal(patchSource(native[0].source).status, "native");
});

test("菜单未知时仍进入检查并失败，不因 chunk 变化静默跳过", () => {
  const targets = selectTargets([
    { platform: "win", path: "app-initial.js", source: "const changedMenu=true;" },
    { platform: "win", path: "app-primary.js", source: "const primary=true;" },
  ]);
  assert.equal(targets.length, 1);
  assert.equal(patchSource(targets[0].source).status, "unexpected-menu-builder-count");
});

function createRspackWorkspaceMenuBundle() {
  return [
    "function buildOpen({scope:s,cwd:c,hostId:h}){",
    "return function({targets:f,failed:u,worktrees:w,isEverydayWorkMode:m,onOpenInTarget:o}){",
    "return[{id:\"open-workspace-in\",message:zR({id:\"localConversationPage.openPrimaryTarget\"}),",
    "icon:\"open-icon\",onSelect:()=>o(\"editor\",\"C:/Code.exe\",\"C:/worktree\")}]}",
    "}",
    "const invocation={scope:rootScope,cwd:\"C:/repo\",hostId:\"local\",",
    "onOpenInTarget:(target,appPath,worktree)=>{",
    "rootScope.query.setData(key,{preferredTarget:target},value=>value);",
    "return rootScope.get(mut).mutateAsync({target,appPath,",
    "persistPreferredTargetPath:worktree})}};",
  ].join("");
}

test("Rspack 工作区菜单顶层入口不保存偏好，原打开方式仍保存", async () => {
  const result = patchRspackModuleSource({
    source: createRspackWorkspaceMenuBundle(),
    requireName: "n",
  });
  assert.equal(result.status, "patched", result.error?.message);
  assert.match(result.source, /onSelect:\(\)=>o\(`fileManager`,void 0,void 0,!1\)/);
  assert.match(result.source, /__crPersistPreferredTarget&&\(rootScope\.query\.setData/);
  assert.match(result.source, /persistPreferredTargetPath:__crPersistPreferredTarget\?worktree:void 0/);
  assert.equal(patchRspackModuleSource({ source: result.source }).status, "already-patched");

  const ast = acorn.parse(result.source, {
    ecmaVersion: "latest",
    sourceType: "script",
    allowReturnOutsideFunction: true,
  });
  const builderNode = nodes(ast, (node) =>
    node.type === "FunctionExpression" &&
    node.params[0]?.properties?.some((property) => property.key?.name === "targets"))[0];
  const callbackNode = nodes(ast, (node) =>
    node.type === "Property" && node.key?.name === "onOpenInTarget" &&
    node.value?.type === "ArrowFunctionExpression")[0];
  assert.ok(builderNode && callbackNode);
  let writes = 0;
  let opened = null;
  const scope = {
    query: { setData() { writes++; } },
    get: () => ({ async mutateAsync(value) { opened = value; return { success: true }; } }),
  };
  const callback = vm.runInNewContext(
    `(${result.source.slice(callbackNode.value.start, callbackNode.value.end)})`,
    { rootScope: scope, key: "targets", mut: "open" },
  );
  const builder = vm.runInNewContext(
    `(${result.source.slice(builderNode.start, builderNode.end)})`,
    { zR: (value) => value, navigator: { platform: "Win32" } },
  );
  const items = builder({
    targets: [{ target: "fileManager", available: true, resolvedIcon: "folder-icon" }],
    failed: false,
    worktrees: [],
    isEverydayWorkMode: false,
    onOpenInTarget: callback,
  });
  assert.equal(items[0].id, DIRECT_ACTION_ID);
  assert.equal(items[0].message.id, "sidebarElectron.openWorkspaceRootInExplorer");
  await items[0].onSelect();
  assert.equal(opened.target, "fileManager");
  assert.equal(opened.persistPreferredTargetPath, undefined);
  assert.equal(writes, 0);
  await items[1].onSelect();
  assert.equal(opened.target, "editor");
  assert.equal(opened.persistPreferredTargetPath, "C:/worktree");
  assert.equal(writes, 1);
});

function createRspackSingleWorkspaceMenuBundle() {
  return [
    "function buildSingleOpen({scope:s,cwd:c,hostId:h}){",
    "return function({targets:f,failed:u,worktrees:w,isEverydayWorkMode:m,onOpenInTarget:o}){",
    "let available=f?.filter(e=>!e.hidden&&!0===e.available);",
    "function items(e){return available?.map(t=>({id:`open-workspace-in-${t.id}`,",
    "message:t.label,icon:t.icon,onSelect:()=>o(t.target,t.appPath,e)}))}",
    "return{id:\"open-workspace-in\",message:\"Open in\",icon:\"open-icon\",",
    "submenu:items(`C:/repo`)}",
    "}}",
    "const invocation={scope:rootScope,cwd:\"C:/repo\",hostId:\"local\",",
    "onOpenInTarget:(target,appPath,worktree)=>{",
    "rootScope.query.setData(key,{preferredTarget:target},value=>value);",
    "return rootScope.get(mut).mutateAsync({target,appPath,",
    "persistPreferredTargetPath:worktree})}};",
  ].join("");
}

function createRspackMenuAggregatorBundle() {
  return [
    "function aggregateMenu({scope:s,openWorkspaceItem:o}){",
    "let priorItems=[{id:`other-action`}];",
    "let eZ=o;",
    "return{id:\"window\",items:[...priorItems,...null==eZ?[]:[eZ]]}",
    "}",
  ].join("");
}

test("Rspack 单对象工作区菜单经唯一聚合器提升直接入口", async () => {
  const result = patchRspackModuleSource({
    source: createRspackSingleWorkspaceMenuBundle(),
    requireName: "n",
  });
  assert.equal(result.status, "patched", result.error?.message);
  assert.match(result.source, /__codexFileManagerAction:/);
  assert.match(result.source, /persistPreferredTargetPath:__crPersistPreferredTarget\?/);
  assert.equal(patchRspackModuleSource({ source: result.source }).status, "already-patched");

  const ast = acorn.parse(result.source, {
    ecmaVersion: "latest",
    sourceType: "script",
    allowReturnOutsideFunction: true,
  });
  const builderNode = nodes(ast, (node) =>
    node.type === "FunctionExpression" &&
    node.params[0]?.properties?.some((property) => property.key?.name === "targets"))[0];
  const callbackNode = nodes(ast, (node) =>
    node.type === "Property" && node.key?.name === "onOpenInTarget" &&
    node.value?.type === "ArrowFunctionExpression")[0];
  assert.ok(builderNode && callbackNode);
  let opened = null;
  let writes = 0;
  const callback = vm.runInNewContext(
    `(${result.source.slice(callbackNode.value.start, callbackNode.value.end)})`,
    {
      rootScope: {
        query: { setData() { writes++; } },
        get: () => ({ async mutateAsync(value) { opened = value; return { success: true }; } }),
      },
      key: "targets",
      mut: "open",
    },
  );
  const builder = vm.runInNewContext(
    `(${result.source.slice(builderNode.start, builderNode.end)})`,
    { navigator: { platform: "Win32" } },
  );
  const official = builder({
    targets: [{ target: "fileManager", available: true, icon: "folder" }],
    failed: false,
    worktrees: [],
    isEverydayWorkMode: false,
    onOpenInTarget: callback,
  });
  assert.equal(official.id, "open-workspace-in");
  assert.equal(official.__codexFileManagerAction.id, DIRECT_ACTION_ID);
  const withoutFileManager = builder({ targets: [], onOpenInTarget: callback });
  assert.equal(withoutFileManager.__codexFileManagerAction.icon, "open-icon");
  await official.__codexFileManagerAction.onSelect();
  assert.equal(opened.target, "fileManager");
  assert.equal(opened.persistPreferredTargetPath, undefined);
  assert.equal(writes, 0);
  await official.submenu[0].onSelect();
  assert.equal(opened.persistPreferredTargetPath, "C:/repo");
  assert.equal(writes, 1);

  const aggregator = patchRspackMenuAggregatorSource(createRspackMenuAggregatorBundle());
  assert.equal(aggregator.status, "patched");
  assert.ok(aggregator.source.includes(AGGREGATOR_MARKER));
  assert.equal(patchRspackMenuAggregatorSource(aggregator.source).status, "already-patched");
  assert.equal(patchRspackMenuAggregatorSource(aggregator.source.replace(
    "...null==__crFileManagerAction?[]:[__crFileManagerAction],", "",
  )).status, "incomplete-menu-aggregator-marker");
  const expected = {
    id: "open-workspace-in",
    submenu: [{ id: "open-workspace-in-fileManager" }],
    __codexFileManagerAction: { id: DIRECT_ACTION_ID, onSelect() {} },
  };
  const aggregate = vm.runInNewContext(
    `${aggregator.source};result=aggregateMenu({scope:{},openWorkspaceItem:openItem})`,
    { openItem: expected },
  );
  assert.deepEqual(Array.from(aggregate.items, (item) => item.id), [
    "other-action",
    DIRECT_ACTION_ID,
    "open-workspace-in",
  ]);
  assert.equal("__codexFileManagerAction" in aggregate.items[2], false);
});

test("Rspack 菜单聚合结构漂移时 fail-closed", () => {
  const changed = patchRspackMenuAggregatorSource(
    "function aggregateMenu({scope:s,openWorkspaceItem:o}){let eq=[];let eZ=o;" +
    "return{id:\"window\",items:[...eq,eZ]}}",
  );
  assert.equal(changed.status, "unexpected-menu-aggregator-spread-count");
});

test("26.1201 两份共享菜单实现逐份修补对应聚合器", () => {
  const workspaceSources = [
    createRspackSingleWorkspaceMenuBundle(),
    createRspackSingleWorkspaceMenuBundle() + "/* shared frontend copy b */",
  ];
  const aggregatorSources = [
    createRspackMenuAggregatorBundle(),
    createRspackMenuAggregatorBundle() + "/* shared frontend copy b */",
  ];
  const targets = selectRspackMenuAggregatorTargets(
    "win",
    workspaceSources,
    aggregatorSources,
  );
  assert.deepEqual(targets.map(({ patchKind }) => patchKind),
    ["menu-aggregator", "menu-aggregator"]);
  for (const source of workspaceSources) {
    const result = patchRspackModuleSource({ source, requireName: "n" });
    assert.equal(result.status, "patched", result.error?.message);
    assert.ok(result.source.includes("__codexFileManagerAction:"));
    assert.equal(inspectRspackOpenWorkspaceShape(result.source)?.shape, "object");
  }
  for (const source of aggregatorSources) {
    const result = patchRspackMenuAggregatorSource(source);
    assert.equal(result.status, "patched", result.error?.message);
    assert.ok(result.source.includes(AGGREGATOR_MARKER));
  }
});

test("Rspack 聚合器副本数量或身份与共享菜单实现不一致时 fail-closed", () => {
  const workspaceCopies = [{ id: "D" }, { id: "D" }];
  assert.throws(
    () => selectRspackMenuAggregatorTargets("win", workspaceCopies, [{ id: "A" }]),
    /matching 2 workspace implementation\(s\), found 1 module\(s\), 1 id\(s\)/,
  );
  assert.throws(
    () => selectRspackMenuAggregatorTargets("win", workspaceCopies, [
      { id: "A" },
      { id: "B" },
    ]),
    /found 2 module\(s\), 2 id\(s\)/,
  );
});

test("CLI 在实际资源目录执行 check → apply → check，重复目标在写入前被拒绝", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-file-manager-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "win", "_asar", "webview", "assets");
  fs.mkdirSync(assets, { recursive: true });
  const initial = path.join(assets, "app-initial-test.js");
  const primary = path.join(assets, "app-primary-test.js");
  const initialSource = "const remoteConnections=derive(store,({get})=>get(config).remoteControl);" +
    "export {remoteConnections as remoteConnectionsExport};";
  const source = "import {remoteConnectionsExport as remoteConnections} from './app-initial-test.js';" +
    createCurrentWorkspaceBundle() + createSelectorSidebarMenuBundle()
      .replace("getState(g,`remote_control_connections`)", "g(remoteConnections)");
  fs.writeFileSync(initial, initialSource);
  fs.writeFileSync(primary, source);
  const run = check => spawnSync(process.execPath,
    [path.join(__dirname, "patch-thread-file-manager-action.js"), "win", ...(check ? ["--check"] : [])],
    { encoding: "utf8", env: { ...process.env, CODEX_PATCH_SOURCE_DIR: root } });
  const checked = run(true);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.equal(fs.readFileSync(primary, "utf8"), source);
  fs.writeFileSync(initial, "const remoteConnections=true;");
  const missingExport = run(true);
  assert.equal(missingExport.status, 1);
  assert.match(missingExport.stdout + missingExport.stderr, /unexpected-sidebar-menu-gate-count/);
  assert.equal(fs.readFileSync(primary, "utf8"), source);
  fs.writeFileSync(initial, initialSource.replace(".remoteControl", ".otherConfig"));
  const unrelatedAtom = run(true);
  assert.equal(unrelatedAtom.status, 1);
  assert.match(unrelatedAtom.stdout + unrelatedAtom.stderr, /unexpected-sidebar-menu-gate-count/);
  assert.equal(fs.readFileSync(primary, "utf8"), source);
  fs.writeFileSync(initial, initialSource);
  const applied = run(false);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const patched = fs.readFileSync(primary, "utf8");
  assert.ok(patched.includes(MARKER) && patched.includes(SIDEBAR_MARKER));
  assert.equal(run(true).status, 0);
  assert.equal(fs.readFileSync(primary, "utf8"), patched);
  const menu = evaluatePatchedMenu(patched.replace(
    "import {remoteConnectionsExport as remoteConnections} from './app-initial-test.js';",
    "",
  ), "Windows");
  return menu.result[0].onSelect().then(() => {
    assert.equal(menu.opened.target, "fileManager");
    fs.writeFileSync(initial, source);
    fs.writeFileSync(primary, source);
    const ambiguous = run(false);
    assert.equal(ambiguous.status, 1);
    assert.match(ambiguous.stderr, /ambiguous open-menu bundles/);
    assert.equal(fs.readFileSync(initial, "utf8"), source);
    assert.equal(fs.readFileSync(primary, "utf8"), source);
  });
});
