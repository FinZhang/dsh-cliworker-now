# Tasks

## 1. 协议与 Host 更新管理 〔后端｜3h〕

- [x] 1.1 新增 `src/shared/custom-update.ts` 定义快照、操作与阻塞原因类型。
  - 共享类型含状态、阻塞原因、操作开始/结果、冲突文件与日志快照；`pnpm typecheck` 通过。
- [x] 1.2 新增 `src/host/custom-updates.ts`：定位仓库、检查上游稳定 tag、合并预检、合并/中止冲突、运行源码构建命令、可选推送与日志截断。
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
  - `pnpm typecheck` 通过；`pnpm lint` 0 error、337 warning（其中 5 项来自 cli-quotas.ts，已在第 5 节修复）；`pnpm format:check` 通过；`pnpm build:preview` 通过并输出隔离包 `.cache/preview-package`；未构建进已安装 `lib/`、未重启插件。

## 4. custom 分支复核 〔测试｜2h｜前置 3〕

- [x] 4.1 校验仓库根与 GitHub 远端，固定官方标签对象，限制推送范围，检查并发、清理与安全回退。
  - 2026-12-25 模拟命令覆盖远程来源、祖先、快进、锁、活动任务变化、冲突中止、构建回退保护、推送异常、日志上限与关闭等待。按现有测试与设置页约定统一为推送默认关闭，构建失败仅在安全条件下回退源码。
- [x] 4.2 复核页面和额度查询生命周期，补充轮询终止、导航取消、Host 退出与 Windows 模拟探测取消测试。
  - Windows 探测创建前可取消，原测试未等模拟子进程启动。分开验证启动前取消与启动后进程清理。
- [x] 4.3 验证本轮工作树。
  - pnpm exec vitest run（custom-updates、custom-update-page、settings-dialog、general-settings、sibling-dispatch、cli-quotas、claude-native-oauth、isolated-runtime，过滤表达式 ^(?!custom update manager )）8 个文件 422 项通过，7 项跳过。5 项临时 Git 仓库测试含 commit 或 push，依授权限制未执行；另 2 项为 Windows 平台跳过。
  - pnpm typecheck 通过，pnpm lint 0 error、337 warning，pnpm format:check 通过。Windows 下 pnpm spec 脚本的 POSIX 环境变量写法不可用，改用 PowerShell 设置 OPENSPEC_TELEMETRY=0 后通过 pnpm exec pmspec validate vnext-custom-plugin-update-leeyl --strict --no-interactive。
  - 本轮未构建、未更新安装目录、未重启，未访问真实 CLI 账号、官方远端或 fork。真实 Git 快进、分叉、冲突及回退、真实 Desktop 导航与跨平台进程清理仍待验收。

## 5. AGY 审查整改 〔测试｜3h｜前置 4〕

- [x] 5.1 分离 Git 机器数据和脱敏日志，保护合并后校验及 lib 备份、恢复和清理。
  - 模拟真实执行器的 stdout、stderr 和进程回执。覆盖警告、超过 64 KiB 的 NUL 数据、中文及换行文件名、提交复核异常、构建成功与失败、清理未确认时保留目录及锁。
- [x] 5.2 核对启动权限和双向互斥，修复账号查询及额度探测的清理隔离。
  - 模拟只读拒绝、Worker 启动、CLI 维护、隔离副本、账号入口及额度探测。Windows 测试夹具使用符合本机规则的 npm 前缀和入口。账号设置测试使用模拟 PTY 直接回执，另跑 Windows Job 终端模拟套件。
- [x] 5.3 修复预检状态、推送提示、中英文显示、并发上限和派遣短名冲突，按需挂载额度面板。
  - 覆盖忙碌状态、无仓库、动态翻译、推送成功、保留并发数 8、模型短名歧义、完整 ID 及无效角色预校验。
- [x] 5.4 复核工作树证据。
  - 2026-12-25 AGY 整改后复跑受影响 Vitest 共 16 个文件，864 项通过、2 项 Windows 平台条件跳过；其中 5 项临时 Git 仓库 commit/push 集成测试本次实际执行并通过。修复账号禁用期间探测中止被误报为 AbortError 的回归，cli-settings 等 3 个文件 195 项通过。
  - pnpm typecheck、pnpm lint（0 error、332 warning，cli-quotas.ts 的 5 项已消除）、pnpm format:check、pnpm build 均通过；构建写入本地仓库 `lib/`，已安装 profile 通过 Junction 指向该仓库，未修改 profile。
  - 未重启或加载更新后的 Host，未使用真实账号、CLI、远端、签名工具及 Desktop UI。重启后的插件更新页面、额度面板和真实 Git/构建流程仍需实机验收。

## 6. 自定义模块联合复核 〔测试｜2h｜前置 5〕

- [x] 6.1 核对并行写、旧 Host 与派遣选择。
  - 模拟新任务在合并期排队、解锁后共享目录，旧 Host 禁用开关。验证主对话部分参数、变体 ID 与强度冲突、同级派遣忽略覆盖字段、默认入口的调用兼容。
- [x] 6.2 核对额度、账号和进程清理。
  - 使用合成账号目录和模拟响应，覆盖 Claude 组织不明、跨组织、未来时间和无效样本，Codex 部分窗口、非整小时标签，面板异常数据和卸载取消，初始化写入未回调时进程失败，以及清理隔离与插件更新互斥。
- [x] 6.3 核对更新检查与首次构建。
  - 模拟预检期间 HEAD 改变、首次构建缺少完成标记、回退及清理未确认。测试未调用仓库的 Git 写操作。
- [x] 6.4 2026-12-25 在 Windows 仓库工作树运行以下命令。pnpm 不在 PATH，使用本地 node_modules/.bin 与 Node 26.15.1。
  - `vitest.cmd run tests/cli-quotas.test.ts tests/dispatch-flow.test.ts tests/isolated-runtime.test.ts tests/claude-native-oauth.test.ts tests/general-settings.test.ts tests/cli-management-admission.test.ts tests/cli-management-remotes.test.ts tests/settings-dialog.test.tsx tests/custom-update-page.test.tsx tests/account-settings-start.test.ts tests/custom-updates.test.ts tests/panel.test.tsx tests/routing.test.ts tests/qoder-routing.test.ts tests/role-dispatch.test.ts tests/sibling-dispatch.test.ts tests/dispatch-storage.test.ts tests/adapters.test.ts -t '^(?!custom update manager)'`。18 个文件，890 项通过，7 项跳过。排除 5 项在临时 Git 仓库创建提交或推送的集成测试，另 2 项隔离副本用例受 Windows 平台条件限制。
  - `node scripts/build.mjs --typecheck-only` 通过。 `eslint.cmd src scripts` 0 error、332 warning。 `node scripts/format-check.mjs`、`git diff --check`、`pmspec.cmd validate --all --strict --no-interactive` 通过，37 项规格与变更校验通过。
  - 在独立源码副本 `.cache/review-build-20261225/` 中以仓库依赖执行 `node scripts/build-preview.mjs` 通过，输出至该副本的 `.cache/preview-package/`。构建提示动态导入不能拆包及 CommonJS 格式建议。
- [ ] 6.5 真实账号、原生 CLI、Desktop UI、真实上游合并和推送、跨平台测试尚未验收。未修改已安装 profile、未重启插件、未提交或推送。

## 7. AGY 复核后验证 〔测试｜2h｜前置 6〕

- [x] 7.1 独立检查维护锁、冲突处理与账号错误。
  - isHeld 仅检查写锁，原先的 using 读租约本身不会让 unchanged 失败。增加读租约检查与反向准入。模拟父会话等待、缓存返回、禁用后 RemoteError、冲突枚举进程退出不明后保锁且不再运行 Git。验证忙碌和冲突提示、运行环境不可用诊断。
- [x] 7.2 检查选型、额度和并发设置。
  - 模拟同短名多来源、直选与项目默认值隔离、清理尾期切换会话、单次重试、Codex 截止时间与异常退出、Claude 清理超时、macOS/Linux 临时缓存目录和并发上限 2/4/8。均为模拟夹具。
- [x] 7.3 2026-12-25 Windows 本地验证。
  - `vitest.cmd run tests/cli-quotas.test.ts tests/dispatch-flow.test.ts tests/isolated-runtime.test.ts tests/claude-native-oauth.test.ts tests/general-settings.test.ts tests/cli-management-admission.test.ts tests/cli-management-remotes.test.ts tests/settings-dialog.test.tsx tests/custom-update-page.test.tsx tests/account-settings-start.test.ts tests/custom-updates.test.ts tests/panel.test.tsx tests/routing.test.ts tests/qoder-routing.test.ts tests/role-dispatch.test.ts tests/sibling-dispatch.test.ts tests/dispatch-storage.test.ts tests/adapters.test.ts tests/cli-settings.test.ts tests/cli-executable-paths.test.ts tests/busy-account-catalog.test.ts tests/account-busy-queue.test.ts tests/authorized-catalog.test.ts -t '^(?!custom update manager)'`。23 个文件，1168 项通过、9 项跳过。过滤 5 项包含 Git 提交或推送的测试，4 项受 Windows 条件限制（隔离副本和可执行路径各 2 项）。
  - `node scripts/build.mjs --typecheck-only` 通过。 `eslint.cmd src scripts` 0 error、332 warning。 `node scripts/format-check.mjs`、`git diff --check`、`pmspec.cmd validate --all --strict --no-interactive` 通过。
  - 本次未构建或加载插件，未做真实账号、CLI、Desktop UI、macOS/Linux 及真实仓库更新验收。保留第 6.5 项待验收状态。
- [x] 7.4 2026-12-25 提交前最终验证。
  - 不筛选地重跑同一组 23 个 Vitest 文件：1173 项通过、4 项跳过；此前排除的 5 项本地 Git 临时仓库提交/推送集成测试实际执行并通过，4 项仍为 Windows 平台条件跳过。
  - `node scripts/build.mjs` 构建通过（`lib/index.js`、`lib/client.js`）；typecheck、lint（0 error、332 存量 warning）、format、`git diff --check` 与 37 项 pmspec 校验通过。
  - 已提交并推送至用户 fork 的 `origin/custom`；未重启或加载新构建，未做真实账号、原生 CLI 与 Desktop UI 验收，保留第 6.5 项待验收状态。
