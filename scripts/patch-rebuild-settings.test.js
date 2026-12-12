const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { patchPreload, PRELOAD_MARKER } = require("./patch-rebuild-settings");
const { CHANNELS } = require("./runtime/rebuild-settings.cjs");

// 26.1209 的实际桥接口：启动快照替代旧主题函数，消息发送仍走带回执的原生通道。
const preload = `(()=>{
  const electron=require("electron");
  const {buildFlavor:flavor,displays:displays,sentryInitOptions:sentry,initialAppearance:appearance}
    =electron.ipcRenderer.sendSync("codex_desktop:get-preload-bootstrap-info",false);
  const ipc=electron.ipcRenderer,bridge={
    sendMessageFromView:ipc.createAcknowledgedSender?.("codex_desktop:message-from-view")??(async message=>{await electron.ipcRenderer.invoke("codex_desktop:message-from-view",message)}),
    buildFlavor:flavor,initialDisplays:displays,sentryInitOptions:sentry,
    initialReducedMotionPreference:appearance.reducedMotionPreference,
    initialOpaqueWindowSurfaceEnabled:appearance.opaqueWindowSurfaceEnabled
  };
  electron.contextBridge.exposeInMainWorld("electronBridge",bridge);
})();`;

test("启动快照 preload：保留原生桥，实际执行外观读写与订阅扩展", async () => {
  const generated = patchPreload(preload);
  assert.equal(patchPreload(generated), generated, "重复应用不改写");
  const start = generated.indexOf("," + PRELOAD_MARKER);
  assert.ok(start > 0 && generated.length > preload.length);
  const end = start + generated.length - preload.length;
  assert.equal(generated.slice(0, start) + generated.slice(end), preload, "只向原生桥追加本项目属性");
  const ipc = new EventEmitter(), calls = [], sentry = {}, displays = [];
  const appearance = { reducedMotionPreference: "reduce", opaqueWindowSurfaceEnabled: false };
  const snapshot = { readingWidthPercent: 80 }, listenerValue = { readingWidthPercent: 85 };
  ipc.sendSync = (channel, flag) => {
    if (channel === "codex_desktop:get-preload-bootstrap-info") {
      assert.equal(flag, false);
      return { buildFlavor: "prod", displays, sentryInitOptions: sentry, initialAppearance: appearance };
    }
    assert.equal(channel, CHANNELS.read);
    return snapshot;
  };
  ipc.invoke = async (channel, value) => { calls.push([channel, value]); return value; };
  let exposed;
  vm.runInNewContext(generated, {
    require(name) {
      assert.equal(name, "electron");
      return { ipcRenderer: ipc, contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, "electronBridge"); exposed = value; } } };
    },
  });
  assert.equal(exposed.initialDisplays, displays);
  assert.equal(exposed.sentryInitOptions, sentry);
  assert.equal(exposed.initialReducedMotionPreference, "reduce");
  assert.equal(exposed.initialOpaqueWindowSurfaceEnabled, false);
  await exposed.sendMessageFromView("official");
  assert.equal(exposed.rebuildSettings.read(), snapshot);
  assert.equal(await exposed.rebuildSettings.write(listenerValue), listenerValue);
  assert.deepEqual(calls, [
    ["codex_desktop:message-from-view", "official"],
    [CHANNELS.write, listenerValue],
  ]);
  let changes = 0;
  const stop = exposed.rebuildSettings.onChange(value => { assert.equal(value, listenerValue); changes++; });
  ipc.emit(CHANNELS.changed, {}, listenerValue);
  stop();
  ipc.emit(CHANNELS.changed, {}, listenerValue);
  assert.equal(changes, 1);
  assert.equal(ipc.listenerCount(CHANNELS.changed), 0);
});

test("启动快照 preload：快照来源或字段绑定漂移时拒绝注入", () => {
  for (const [from, to] of [
    ["codex_desktop:get-preload-bootstrap-info", "unknown-bootstrap"],
    ["initialDisplays:displays", "initialDisplays:unknownDisplays"],
    ["sentryInitOptions:sentry,", "sentryInitOptions:unknownSentry,"],
    ["appearance.reducedMotionPreference", "appearance.unknownPreference"],
    ["appearance.opaqueWindowSurfaceEnabled", "unknownAppearance.opaqueWindowSurfaceEnabled"],
  ]) {
    const drifted = preload.replace(from, to);
    assert.notEqual(drifted, preload);
    assert.throws(() => patchPreload(drifted), /当前必要通信契约/, from);
  }
});
