# Tasks

## 1. 协议与 Host 更新管理 〔后端｜3h〕

- [x] 1.1 新增 `src/shared/custom-update.ts` 定义快照、操作与阻塞原因类型。
  - 共享类型含状态、阻塞原因、操作开始/结果、冲突文件与日志快照；`pnpm typecheck` 通过。
- [x] 1.2 新增 `src/host/custom-updates.ts`：定位仓库、检查上游稳定 tag、合并预检、合并/中止冲突、运行隔离构建命令、可选推送与日志截断。
  - `tests/custom-updates.test.ts` 覆盖最新版本选择、已合并、冲突中止、阻塞原因、推送开关与日志截断；相关 vitest 共 9 个文件、717 项通过（2026-12-25）。
- [x] 1.3 新增 `src/host/service-custom-updates.ts` 并接入 `src/host/index.ts`、`src/host/service-context.ts`、`src/host/service-lifecycle.ts` 的初始化与清理。
  - Remote 接口 `customUpdateSnapshot`、`checkCustomUpdate`、`startCustomUpdate` 注册完成；`pnpm typecheck` 通过。

## 2. Client 插件更新页 〔前端｜2h｜前置 1〕

- [x] 2.1 `src/client/workers.ts` 增加 `customUpdateSnapshot`、`checkCustomUpdate`、`startCustomUpdate` 类型。
  - API 类型与 Host Remote 对齐，`pnpm typecheck` 通过。
- [x] 2.2 新增 `src/client/custom-update-page.tsx`、`src/client/custom-update-styles.ts`、`src/client/custom-update-data.ts`，实现检查/更新/推送开关/轮询日志/阻塞提示，不自动重启。
  - `tests/custom-update-page.test.tsx` 覆盖检查、更新、推送开关、日志轮询与阻塞提示并随相关套件通过。
- [x] 2.3 在 `src/client/settings-dialog.tsx` 导航与页面切换接入「插件更新」，并补充 `src/client/i18n-messages.ts` 英文文案。
  - `tests/settings-dialog.test.tsx` 与 `tests/general-settings.test.ts` 覆盖导航与设置页回归并通过。

## 3. 测试与文档 〔测试｜2h｜前置 1,2〕

- [x] 3.1 补充 Host 更新管理器测试（最新版本选择、已合并、冲突中止、阻塞原因、推送开关、日志截断）与 Client 页面/API 测试。
  - `tests/custom-updates.test.ts`、`tests/custom-update-page.test.tsx`；2026-12-25 相关 9 个 vitest 文件共 717 项通过。
- [x] 3.2 更新 README 中文/英文与 `doc/settings-ui-design.md`。
  - 已补充功能表、安装与更新流程说明及设置页设计规范，Prettier 格式检查通过。
- [x] 3.3 运行最小验收：相关 vitest、typecheck、lint、format；仅使用 `pnpm build:preview`，不构建进已安装 `lib/`、不重启插件。
  - `pnpm typecheck` 通过；`pnpm lint` 0 error、337 warning（均为存量）；`pnpm format:check` 通过；`pnpm build:preview` 通过并输出隔离包 `.cache/preview-package`；未构建进已安装 `lib/`、未重启插件。
