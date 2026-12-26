const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { parse } = require("acorn");
const { patchUsageMenuSource, MENU_MARKER, COMPONENT, ACCOUNT_COMPONENT, RENDER } = require("./patch-sidebar-usage");

const SOURCE = `req.d(exports,{AmbientUsageSidebarMenu:()=>UsageMenu});
function UsageMenu(input){
 let face,button,trigger;
 face=(0,ui.jsx)(NativeFace,{source:input.source,remaining:null,reserveRemaining:null,creditBalance:null,interactive:true});
 button=(0,ui.jsx)(NativeButton,{"aria-label":"Usage","aria-description":"Remaining",children:face});
 trigger=(0,ui.jsx)(NativeTooltip,{content:"old tooltip",disabled:!!input.open,requiresFocus:true,side:"top",children:button});
 return (0,ui.jsx)(NativeMenu,{open:false,onOpenChange:input.onOpenChange,triggerButton:trigger,children:"native menu"});
}`;
const context = { authHook: "useAuth", readHook: "read", intlHook: "useIntl", usageAtom: "usageAtom", stateHook: "useState" };

test("独立额度执行生成的原生菜单：替换图形、保留按钮和点击，API 模式不订阅", async () => {
  const patched = patchUsageMenuSource(SOURCE, context);
  assert.equal(patched.status, "patched", patched.reason);
  const { renderSidebarUsage } = await import("./runtime/sidebar-usage.mjs");
  const state = { auth: { authMethod: "chatgpt", accountId: "account", userId: "user" }, reads: 0, now: undefined };
  const usageAtom = {};
  // Slot/asChild 在组件执行前 cloneElement，事件和 ref 必须穿过自定义组件。
  const slot = {
    ref: { current: null }, "aria-expanded": false, "data-state": "closed", disabled: false,
    ...Object.fromEntries(["onClick", "onKeyDown", "onPointerDown", "onPointerEnter", "onPointerLeave"]
      .map(name => [name, () => { state[name] = true; }])),
  };
  const ui = { jsx: (type, props) => typeof type === "function" && type.name !== COMPONENT
    ? type(props) : { type, props } };
  ui.jsxs = ui.jsx;
  const sandbox = {
    ui, usageAtom, [RENDER]: renderSidebarUsage,
    useState: initial => [state.now ??= initial(), value => { state.now = value; }],
    useAuth: () => state.auth,
    read: atom => {
      assert.equal(atom, usageAtom); state.reads++;
      return { data: { account_id: "account", user_id: "user",
        rate_limit: { primary_window: { used_percent: 27, limit_window_seconds: 604800, reset_at: 1793000000 } } } };
    },
    useIntl: () => ({ locale: "en-US", formatNumber: value => String(value),
      formatMessage: ({ defaultMessage }, values = {}) =>
        defaultMessage.replace(/\{(\w+)\}/g, (_, name) => values[name]) }),
    NativeFace: () => ({ type: "native-face", props: {} }),
    NativeButton: props => ({ type: "native-button", props }),
    NativeMenu: props => ({ type: "native-menu", props: { ...props,
      triggerButton: props.triggerButton.type({ ...props.triggerButton.props, ...slot }) } }),
    NativeTooltip: props => ({ type: "native-tooltip", props }),
  };
  vm.createContext(sandbox);
  const ast = parse(patched.source, { ecmaVersion: "latest", sourceType: "module" });
  for (const name of ["UsageMenu", COMPONENT, ACCOUNT_COMPONENT]) {
    const fn = ast.body.find(node => node.type === "FunctionDeclaration" && node.id.name === name);
    vm.runInContext(patched.source.slice(fn.start, fn.end), sandbox);
  }
  const all = node => !node || typeof node !== "object" ? [] : [node,
    ...[node.props?.children].flat(Infinity).flatMap(all)];
  for (const footer of [true, false]) {
    let opened = false;
    const menu = sandbox.UsageMenu({ footer, onOpenChange: value => { opened = value; } });
    assert.equal(menu.type, "native-menu");
    assert.equal(menu.props.children, "native menu");
    const tooltip = menu.props.triggerButton;
    assert.equal(tooltip.type, "native-tooltip");
    assert.equal(tooltip.props.openDelay, 100);
    assert.equal(tooltip.props.requiresFocus, false);
    assert.equal(tooltip.props.side, "top");
    for (const [name, value] of Object.entries(slot)) assert.equal(tooltip.props[name], value,
      `Slot 的 ${name} 必须传回原生 Tooltip`);
    for (const name of ["onClick", "onKeyDown", "onPointerDown", "onPointerEnter", "onPointerLeave"]) {
      tooltip.props[name]();
      assert.equal(state[name], true);
    }
    assert.equal(tooltip.props.fallback, undefined);
    assert.equal(tooltip.props.compact, undefined);
    assert.match(tooltip.props.content.props.children, /Weekly: 73%/);
    const button = tooltip.props.children;
    assert.equal(button.type, "native-button");
    assert.equal(button.props["aria-label"], "Usage");
    assert.equal(all(button).find(node => node.props?.["data-codex-sidebar-usage-value"]).props.children, "73");
    assert.equal(all(button).filter(node => node.type === "native-face").length, 0);
    assert.equal(all(button).filter(node => node.type === "button").length, 0, "不能嵌套额外按钮");
    assert.equal(all(button).some(node => node.props?.title), false, "不能叠加浏览器 title");
    assert.equal(sandbox.UsageMenu({ footer, open: true }).props.triggerButton.props.disabled, true);
    menu.props.onOpenChange(true);
    assert.equal(opened, true);
  }
  const originalNow = Date.now;
  try {
    for (const [secondsLeft, expected] of [[5700, "1h 35m"], [121, "3m"]]) {
      Date.now = () => (1793000000 - secondsLeft) * 1000;
      const tooltip = sandbox.UsageMenu({}).props.triggerButton;
      const reads = state.reads;
      tooltip.props.onOpenChange(true);
      assert.equal(state.reads, reads, "打开提示只更新时间，不发起额度读取");
      assert.match(sandbox.UsageMenu({}).props.triggerButton.props.content.props.children,
        new RegExp(`Resets in ${expected}`));
    }
  } finally {
    Date.now = originalNow;
  }
  state.auth = { authMethod: "apikey" }; state.reads = 0;
  const fallback = sandbox.UsageMenu({ footer: true, onOpenChange: () => {} });
  assert.equal(fallback.props.triggerButton.props.content, "old tooltip");
  assert.equal(fallback.props.triggerButton.props.children.props.children.type, "native-face");
  assert.equal(fallback.props.triggerButton.props.requiresFocus, true);
  for (const [name, value] of Object.entries(slot)) assert.equal(fallback.props.triggerButton.props[name], value,
    `API 原生分支也必须保留 Slot 的 ${name}`);
  assert.equal(state.reads, 0);
});

test("OWL 只替换额度按钮内部图形，保留原生点击和菜单，卸载时解绑 portal", () => {
  const { patchOwlUsage } = require("./patch-sidebar-usage");
  const sample = [
    'function portal(child){const [el,ref]=(0,React.useState)(null);return {attach:ref,content:(0,DOM.createPortal)(child,el)}}',
    'function label(item){return (0,jsx.jsx)(tips.Native,{content:item.tooltip,disabled:false,openDelay:250,side:"bottom",maxWidth:512})}',
    'function host(input){const meta={sidebarInvite:true,source:"profile_menu",user:input.auth.userId,account_id:1,user_id:2,isCurrent:true,ambient:true};',
    'const model={environment:{profile:input,intl:input.intl}};return (0,jsx.jsx)(View,{getInput:()=>({...model,collapsed:false})})}',
    'function menu(e,t,n){const title="codex.ambientUsage.usageMenu.manageUsage",path="/settings/usage";',
    'refs.bind(t,h,n),(t.cleanups??=[]).push(()=>slot&&refs.clear(slot.b,slot.a))}',
    'let view=function({model,env},scope){const value=model.ambient_usage;render(scope,0,parent,value,button,null,end,value?[a,b,env]:void 0)};',
    'function button(e,scope,args){let {2:env}=args,{description:d,label:l,reserveRemaining:r}=e;',
    'if(!scope.el){const el=scope.el={"aria-expanded":false,"aria-describedby":d};events.on(el,"$oclick",event=>e.click(event.currentTarget));el.title=d??l}else{scope.el.title=d??l}',
    'render(scope,1,scope.el,d,desc,null,a,args);render(scope,2,scope.el,r,ring,null,b,args);',
    'render(scope,3,scope.el,r,icon,other,c,args);render(scope,4,parent,true,menu,null,end,args)}',
  ].join("\n");
  const { source } = patchOwlUsage(sample);
  assert.equal(patchOwlUsage(source).status, "already-patched");
  const displayed = [];
  let current, clicked;
  const ui = (type, props) => ({ type, props });
  const sandbox = {
    jsx: { jsx: ui, jsxs: ui }, View: "sidebar",
    React: { useState: () => [current, el => { current = el; }] },
    DOM: { createPortal: (child, el) => ({ child, el }) },
    refs: { bind: (_, ref, el) => ref(el), clear: ref => ref(null) },
    events: { on: (el, key, fn) => { el[key] = fn; } },
    a: 1, b: 2, c: 3, desc: "description", ring: "ring", icon: "icon", other: "fallback", parent: {}, end: {},
    render: (_, index, el, condition, yes, no) => { displayed[index] = condition ? yes : no; },
  };
  vm.runInNewContext(source.slice(source.indexOf("\n")), sandbox);
  const profile = { authMethod: "chatgpt", auth: { userId: "user" } };
  const input = () => sandbox.host(profile).props.children[0].props.getInput();
  const scope = {}, event = { label: "usage", reserveRemaining: true, description: "usage", click: el => { clicked = el; } };
  const draw = () => sandbox.button(event, scope, [null, null, input().environment]);
  draw();
  draw();
  assert.equal(current, scope.el);
  assert.equal(scope.el.title, undefined);
  assert.equal(displayed[1], "description");
  assert.equal(displayed[2], null);
  assert.equal(displayed[3], null);
  assert.equal(displayed[4], sandbox.menu);
  scope.el.$oclick({ currentTarget: scope.el });
  assert.equal(clicked, scope.el);
  assert.equal(sandbox.host(profile).props.children[1].el, scope.el);
  assert.equal(scope.cleanups.length, 1);
  scope.cleanups[0]();
  assert.equal(current, null);
  for (const broken of [sample.replace("a,b,env", "a,b,model"), sample.replace("true,menu", "true,other"),
    source.replace("__usagePortal.content", "null"), source.replace(MENU_MARKER, "")]) {
    assert.throws(() => patchOwlUsage(broken));
  }
});

test("双入口成品验收拒绝只打 OWL 或只打 React 的侧栏", () => {
  const { verifyUsageEntrypoints } = require("./frontend-rspack-smoke");
  const check = (react, owl) => {
    const modules = [
      { source: react + SOURCE },
      { source: owl + "function shell(){return {desktopShell:true,sidebarInvite:false,reserveRemaining:0}}" },
    ];
    verifyUsageEntrypoints({ copies: token => modules.filter(item => item.source.includes(token)) }, true);
  };
  assert.throws(() => check("", MENU_MARKER), /React 额度菜单未应用补丁/);
  assert.throws(() => check(MENU_MARKER, ""), /OWL 侧栏未应用补丁/);
  check(MENU_MARKER, MENU_MARKER);
});

test("独立额度补丁幂等，缺少原生触发关系或标记时拒绝应用", () => {
  const patched = patchUsageMenuSource(SOURCE, context);
  assert.equal(patchUsageMenuSource(patched.source).status, "already-patched");
  assert.equal(patchUsageMenuSource(patched.source).source, patched.source);
  for (const source of [
    SOURCE.replace("children:face", "children:other"),
    SOURCE.replace("triggerButton:trigger", "triggerButton:other"),
    SOURCE.replace("requiresFocus:true,", ""),
    SOURCE + SOURCE,
    patched.source.replace(MENU_MARKER, ""),
    patched.source.replace("compact:true", "compact:false"),
    patched.source.replace("tooltip:NativeTooltip", "removed:NativeTooltip"),
  ]) {
    const result = patchUsageMenuSource(source, context);
    assert.equal(result.status, "unexpected-shape");
    assert.equal(result.source, source, "验证失败时不能写入半成品");
  }
});
