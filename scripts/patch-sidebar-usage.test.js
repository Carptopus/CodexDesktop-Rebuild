const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { parse } = require("acorn");
const { patchUsageMenuSource, MENU_MARKER, COMPONENT, ACCOUNT_COMPONENT, RENDER } = require("./patch-sidebar-usage");

const SOURCE = `req.d(exports,{AmbientUsageRailMenu:()=>UsageMenu});
function UsageMenu(input){
 let face,button,trigger;
 face=(0,ui.jsx)(NativeFace,{source:input.source,remaining:null,reserveRemaining:null,creditBalance:null,interactive:true});
 button=(0,ui.jsx)(NativeButton,{"aria-label":"Usage","aria-description":"Remaining",pill:input.footer,children:face});
 trigger=(0,ui.jsx)(NativeTooltip,{content:"old tooltip",disabled:false,requiresFocus:true,side:"top",children:button});
 return (0,ui.jsx)(NativeMenu,{open:false,onOpenChange:input.onOpenChange,triggerButton:trigger,children:"native menu"});
}`;
const context = { authHook: "useAuth", readHook: "read", intlHook: "useIntl", usageAtom: "usageAtom" };

test("独立额度执行生成的原生菜单：替换图形、保留按钮和点击，API 模式不订阅", async () => {
  const patched = patchUsageMenuSource(SOURCE, context);
  assert.equal(patched.status, "patched", patched.reason);
  const { renderSidebarUsage } = await import("./runtime/sidebar-usage.mjs");
  const state = { auth: { authMethod: "chatgpt", accountId: "account", userId: "user" }, reads: 0 };
  const usageAtom = {};
  const ui = { jsx: (type, props) => typeof type === "function" ? type(props) : { type, props } };
  ui.jsxs = ui.jsx;
  const sandbox = {
    ui, usageAtom, [RENDER]: renderSidebarUsage,
    useAuth: () => state.auth,
    read: atom => {
      assert.equal(atom, usageAtom); state.reads++;
      return { data: { account_id: "account", user_id: "user",
        rate_limit: { primary_window: { used_percent: 27, limit_window_seconds: 604800 } } } };
    },
    useIntl: () => ({ locale: "en-US", formatNumber: value => String(value),
      formatMessage: ({ defaultMessage }) => defaultMessage }),
    NativeFace: () => ({ type: "native-face", props: {} }),
    NativeButton: props => ({ type: "native-button", props }),
    NativeMenu: props => ({ type: "native-menu", props }),
    NativeTooltip: () => { throw new Error("不应再叠加原生 tooltip"); },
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
    const button = menu.props.triggerButton;
    assert.equal(button.type, "native-button");
    assert.equal(button.props.pill, footer);
    assert.equal(all(button).find(node => node.props?.["data-codex-sidebar-usage-value"]).props.children, "73");
    assert.equal(all(button).filter(node => node.type === "native-face").length, 0);
    assert.equal(all(button).filter(node => node.type === "button").length, 0, "不能嵌套额外按钮");
    menu.props.onOpenChange(true);
    assert.equal(opened, true);
  }
  state.auth = { authMethod: "apikey" }; state.reads = 0;
  const fallback = sandbox.UsageMenu({ footer: true, onOpenChange: () => {} });
  assert.equal(fallback.props.triggerButton.props.children.type, "native-face");
  assert.equal(state.reads, 0);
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
  ]) {
    const result = patchUsageMenuSource(source, context);
    assert.equal(result.status, "unexpected-shape");
    assert.equal(result.source, source, "验证失败时不能写入半成品");
  }
});
