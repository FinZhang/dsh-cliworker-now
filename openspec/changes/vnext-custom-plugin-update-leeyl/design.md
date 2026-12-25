# Design

## 仓库定位

Host 从插件模块自身路径向上查找 `package.json`（`name === "dsh-cliworker-now"`），拿到源码/安装包根目录并 `realpath`。如果根目录不是 Git 仓库或没有 `upstream` 远程，只向界面报告不可用原因，不尝试指定路径或执行命令。这样本地链接安装和复制安装都不依赖工作区 cwd。

## 远程约定

- `upstream`：官方仓库（`https://github.com/SuperWheel/dsh-cliworker-now.git`），只读 fetch，不推送。
- `origin`：用户 fork（`https://github.com/FinZhang/dsh-cliworker-now.git`），可推送当前分支。
- 当前分支名从 `git symbolic-ref --short -q HEAD` 获取，不写死 `custom`；分离头时禁止更新。
- 最新版本从本地已 fetch 的稳定 tag（`vX.Y.Z`，无 prerelease）中按 semver 选最大者。不安装任意分支/tag，也不让 Client 传入 tag 或命令。

## 检查（只读）

1. 校验仓库、远程、分支与工作树状态。
2. `git fetch --tags upstream`。
3. 选择最新稳定 tag；用 `git merge-base --is-ancestor` 判断是否已经合并。
4. 若未合并，用 `git merge-tree --write-tree HEAD <tag>` 预检冲突，仅写入 Git 对象库、不触碰工作树；输出冲突文件列表。
5. 返回快照，包含阻塞原因（工作树脏、活动 Worker、合并进行中、分离头、无 upstream、更新时间进行中）。

## 更新流程

1. `startCustomUpdate` 先同步校验前置条件；不满足直接抛错。
2. 记下操作状态并立即返回，后台任务继续执行；Client 轮询快照读取进度。
3. 重新 fetch、重算最新 tag；已是最新时以成功状态结束。
4. 用 `git merge --no-edit <tag>` 合并。非零退出时读取 `git diff --name-only --diff-filter=U` 收集冲突文件，执行 `git merge --abort`，状态置为 `conflict` 并结束。
5. 合并成功后运行 `node scripts/build.mjs`（10 分钟超时）。构建失败保留已完成的合并供用户处理，状态置为 `failed` 并带日志尾部。
6. 若用户勾选推送，在构建成功后运行 `git push origin <当前分支>`；推送失败只记 `pushError`，不把已完成的本地更新记为失败。
7. 成功状态提示「完全退出并重新启动 DSH 后生效」；Host/Client 都不自动重启或重载插件。

## 进程与安全

- 复用 `executeCliOperation`（`src/host/cli-management/executor.ts`）的进程范围与超时/终止管理，参数全部为数组，不经过 shell。
- 子进程环境为 Host 完整环境加 `GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=Never`，避免 host 内等待终端输入。
- 日志通过 `outputTail` 风格的截断保留最近内容，最多约 16 KB，不持久化、不写入仓库。
- 更新时必须无活动 CLI Worker 任务（`host.runtime.hasActiveCliWork()`），并保留“同目录写任务”原有机制不受影响。
- Host 生命周期结束时通过 AbortSignal 终止进行中的进程并等待其退出。

## Client 交互

设置对话框左栏新增「插件更新」入口，页面内展示当前版本、最新官方版本、更新状态与日志。检查与启动按钮在请求/运行中禁用，防止重复点击；旧 Host 缺少 Remote 时显示「当前 Host 版本不支持插件更新」。
