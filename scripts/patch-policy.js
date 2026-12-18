// Keep functional patches required. Only presentation changes may fall back to
// the upstream files; add optional entries only when that fallback is usable.
const PATCH_POLICY = [
  { script: "patch-i18n.js", feature: "界面语言开关" },
  {
    script: "patch-reasoning-effort-labels.js",
    feature: "推理强度中文名称",
    optional: true,
    rollback: "translations",
  },
  {
    script: "patch-copyright.js",
    feature: "版权署名",
    optional: true,
    rollback: "main-bundles",
  },
  { script: "patch-devtools.js", feature: "开发者工具" },
  { script: "patch-windows-portable-runtime.js", feature: "Windows 便携运行时" },
  { script: "patch-primary-runtime-extraction.js", feature: "Windows Primary Runtime 链接路径解压" },
  { script: "patch-local-app-server-handshake.js", feature: "Windows 本机共享 App Server 握手" },
  { script: "patch-test-isolation.js", feature: "Windows 验收数据隔离" },
  { script: "patch-rebuild-settings.js", feature: "独立文件持久化外观偏好" },
  { script: "patch-provider-quota.js", feature: "真实 Provider 额度发送门槛" },
  { script: "patch-mcp-status-refresh.js", feature: "MCP 启动状态刷新治理" },
  { script: "patch-hide-pet-menu.js", feature: "隐藏 Pet 菜单入口" },
  { script: "patch-hide-invite-menu.js", feature: "隐藏账户菜单邀请入口" },
  { script: "patch-sidebar-usage.js", feature: "侧栏常驻剩余额度圆环" },
  { script: "patch-reading-layout.js", feature: "可配置正文宽度与排版" },
  { script: "patch-thread-copy-markdown.js", feature: "未打开会话的完整 Markdown 复制" },
  { script: "patch-windows-browser-routing.js", feature: "Windows 浏览器任务入口指引" },
  { script: "patch-updater.js", feature: "禁用上游自动更新" },
  { script: "patch-archive-delete.js", feature: "跨 Provider 归档列表与归档删除" },
  { script: "patch-crash-forensics.js", feature: "主进程崩溃诊断" },
  { script: "patch-worker-forensics.js", feature: "Worker 崩溃诊断" },
  { script: "patch-worker-limits.js", feature: "Worker 内存限制" },
  { script: "patch-diff-limits.js", feature: "Diff 输出限制" },
  { script: "patch-git-output-cap.js", feature: "Git 输出限制" },
  { script: "patch-cdp-screenshot.js", feature: "浏览器截图管线" },
];

module.exports = { PATCH_POLICY };
