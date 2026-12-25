## ADDED Requirements

### Requirement: 自定义插件更新检查

Host SHALL 从插件自身包根目录定位 Git 仓库，并只使用 `upstream` 远程的稳定版本 tag 判断官方更新；MUST NOT 写入工作树或创建提交。检查结果 SHALL 区分最新官方版本、当前版本、是否已合并、合并预检冲突与阻塞原因（工作树不干净、活动 Worker、分离头、无 upstream、合并进行中）。

#### Scenario: 有更新的稳定版本

- **WHEN** `upstream` fetch 后存在高于当前版本且尚未合并进当前分支的稳定 tag
- **THEN** 快照 SHALL 标记有更新，并给出最新 tag、版本号与预检冲突文件（若存在）

#### Scenario: 已是最新

- **WHEN** 最新稳定 tag 已是当前分支祖先
- **THEN** 快照 SHALL 标记无更新，不显示更新按钮

#### Scenario: 无法安全预检

- **WHEN** 工作树不干净、存在活动 Worker、处于合并或分离头、或缺少 upstream
- **THEN** 快照 SHALL 给出对应阻塞原因，且更新操作 MUST 被拒绝

### Requirement: 一键合并并重建

更新操作 SHALL 在满足前置条件后异步执行：重新 fetch 上游、合并最新稳定 tag、运行 `node scripts/build.mjs` 构建；合并产生冲突时 MUST 中止合并、报告冲突文件并保留原有工作树。构建失败 MUST 保留已完成合并并报告日志尾部。同一时间 MUST 只允许一个更新操作。

#### Scenario: 无冲突更新成功

- **WHEN** 工作树干净、无活动 Worker、最新 tag 可干净合并且构建成功
- **THEN** 当前分支 SHALL 包含上游合并提交，构建 SHALL 完成，快照 SHALL 提示需完全退出并重启 DSH 生效

#### Scenario: 合并冲突

- **WHEN** 最新 tag 与本地自定义提交冲突
- **THEN** Host SHALL 中止合并、返回冲突文件列表，MUST NOT 继续构建，MUST NOT 留下未解决的合并状态

#### Scenario: 构建或推送失败

- **WHEN** 构建失败或可选的 `git push origin <branch>` 失败
- **THEN** Host SHALL 保留本地合并并记录失败阶段；推送失败 MUST NOT 将已完成的本地更新标记为失败

### Requirement: 可选推送与不自动重启

Client SHALL 提供默认开启、可关闭的推送 fork 选项；Host MUST NOT 推送到 `upstream`，MUST NOT 自动重启 DSH 或自动重载插件。更新页 SHALL 展示步骤状态、日志尾部与失败/冲突原因；旧 Host 不支持时应显示提示而不是崩溃。

#### Scenario: 不推送

- **WHEN** 用户关闭推送选项并执行更新
- **THEN** Host 只合并与构建，不执行 git push

#### Scenario: 不支持该功能的 Host

- **WHEN** Client 未获取到对应 Remote
- **THEN** 更新页 SHALL 显示「当前 Host 版本不支持插件更新」，不发起更新
