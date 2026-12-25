# Proposal

## Why

用户以本地源码（fork + `custom` 分支）维护 `dsh-cliworker-now` 的三项自定义功能，并以本地目录链接方式安装到 Desktop Profile。官方仓库发布新版本后，DSH 原生插件面板只支持注册表包或有 `file:` 来源的更新，不会把上游官方更新合并进用户的本地 `custom` 分支，也无法在合并后重新构建插件。用户希望这套「拉取官方更新 → 合并 → 构建 → 推送 fork」的流程内置到插件自己的设置页，避免每次手工执行命令。

用户明确要求实施期间不要重启插件，因为其他会话正在运行。

## What Changes

- Host 新增只读快照、检查更新与启动更新三个 Remote：定位当前插件源码仓库，读取 `origin`（fork）与 `upstream`（官方）远程，拉取上游稳定 tag，判断最新版本是否已合并及是否能干净合并到当前分支。
- Host 新增自定义更新管理器：在无活动 CLI Worker、工作树干净、存在 `upstream` 且不处于合并/分离头的条件下，异步执行「重新 fetch → 合并最新稳定 tag → 失败时中止合并并列出冲突文件 → 运行 `node scripts/build.mjs` 构建 → 可选 `git push origin <branch>`」。核对官方源与指定 fork，按对象 ID 合并，推送默认关闭。启动时核验执行权限，构建前备份已有 lib，失败时确认进程退出后恢复备份，仅在仓库仍安全时回退源码。同一时间只允许一个更新操作，操作输出保留尾部日志。
- Client 在设置对话框新增「插件更新」页：显示当前分支/版本、最新官方版本、检查按钮、与本地分支的可合并性、更新按钮、可选推送 fork 开关、执行步骤与日志、冲突/失败原因，并提示更新完成后需要完全退出并重启 DSH 才生效；不提供自动重启或自动重载。
- 不修改 DSH 插件管理器，不改变插件安装方式，不自动修改上游/其他远程，也不自动创建或改写自定义功能提交。

## Capabilities

### New Capabilities

- `custom-plugin-update`：本地自定义插件版本的上游合并与重建流程。

- `cli-quota-panel`：当前分支额度面板的按需查询、缓存归属与更新互斥。

### Modified Capabilities

- `isolated-workspace`：完全并行模式仍遵守合并锁。
- `worker-dispatch`：主对话直选的部分输入、变体和子 Agent 边界。

## Impact

- 协议：新增 `src/shared/custom-update.ts`（快照与操作类型）。
- Host：新增 `src/host/custom-updates.ts`、`src/host/service-custom-updates.ts`，接入 `src/host/service-context.ts`、`src/host/service-lifecycle.ts` 与 `src/host/index.ts`。
- Client：新增 `src/client/custom-update-page.tsx`、`src/client/custom-update-styles.ts`、`src/client/custom-update-data.ts`，接入 `src/client/settings-dialog.tsx`、`src/client/workers.ts` 与 `src/client/i18n-messages.ts`。
- 测试：新增 Host 管理器测试与 Client 设置页/API 测试。
- 文档：README 中文/英文及 `doc/settings-ui-design.md` 补充插件更新页。
- 本变更不执行重启插件或构建进已安装 `lib/` 的操作，验收仅使用隔离构建 `pnpm build:preview`。
