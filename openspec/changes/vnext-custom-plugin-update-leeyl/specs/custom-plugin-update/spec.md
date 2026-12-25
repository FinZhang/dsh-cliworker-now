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

更新操作 SHALL 在满足前置条件后异步执行：重新 fetch 上游、合并最新稳定 tag、以 Host 的 Node 运行时执行 scripts/build.mjs 构建；合并产生冲突时 MUST 中止合并、报告冲突文件并保留原有工作树。构建失败 MUST 报告日志尾部，仅在仍为本次合并结果、工作树干净、无活动任务且进程退出已确认时尝试安全回退。同一时间 MUST 只允许一个更新操作。

#### Scenario: 无冲突更新成功

- **WHEN** 工作树干净、无活动 Worker、最新 tag 可干净合并且构建成功
- **THEN** 当前分支 SHALL 包含上游合并提交，构建 SHALL 完成，快照 SHALL 提示需完全退出并重启 DSH 生效

#### Scenario: 合并冲突

- **WHEN** 最新 tag 与本地自定义提交冲突
- **THEN** Host SHALL 中止合并、返回冲突文件列表，MUST NOT 继续构建，MUST NOT 留下未解决的合并状态

#### Scenario: 构建或推送失败

- **WHEN** 构建失败或可选的 `git push origin <branch>` 失败
- **THEN** Host SHALL 记录失败阶段及回退结果；推送失败 MUST 保留本地合并和构建成功状态

### Requirement: 可选推送与不自动重启

Client SHALL 提供默认关闭、可开启的推送 fork 选项；Host MUST NOT 推送到 `upstream`，MUST NOT 自动重启 DSH 或自动重载插件。更新页 SHALL 展示步骤状态、日志尾部与失败/冲突原因；旧 Host 不支持时应显示提示而不是崩溃。

#### Scenario: 不推送

- **WHEN** 用户关闭推送选项并执行更新
- **THEN** Host 只合并与构建，不执行 git push

#### Scenario: 不支持该功能的 Host

- **WHEN** Client 未获取到对应 Remote
- **THEN** 更新页 SHALL 显示「当前 Host 版本不支持插件更新」，不发起更新

#### Scenario: 不可信的远程或本地同名标签

- **WHEN** 检查或启动更新
- **THEN** Host MUST 核对官方 upstream 地址，只使用该远程公布的稳定标签对象，MUST NOT 根据本地同名标签或分支选择提交

#### Scenario: 推送地址异常

- **WHEN** 用户开启推送但 origin 推送地址有多个或不指向指定 fork
- **THEN** Host MUST 跳过推送并告知原因，保留本地成功状态

#### Scenario: 仓库状态发生变化

- **WHEN** 拉取期间分支、提交、工作树或活动任务发生变化
- **THEN** Host MUST 在合并前重新核验并拒绝不安全操作，更新期间 MUST 阻止新的 Worker 启动

#### Scenario: 权限与运行中操作

- **WHEN** 会话处于规划或只读模式，或者账号终端、探测、隔离副本操作或 CLI 更新正在运行
- **THEN** Host MUST 拒绝启动插件更新。插件更新期间 MUST 拒绝新的冲突操作，保留缓存查询和清理隔离能力

#### Scenario: Git 查询存在诊断和特殊路径

- **WHEN** Git 同时返回警告和机器数据
- **THEN** Host MUST 分离两个通道，保留机器输出原文与 NUL 分隔路径，仅对日志执行脱敏与尾部截断

#### Scenario: 构建目录恢复

- **WHEN** 更新前已有 lib 目录
- **THEN** Host MUST 在构建前备份该目录，成功后清理备份，失败且构建进程已退出时恢复原目录。若进程退出无法确认，MUST 保留备份与更新锁，并提示人工核查

#### Scenario: 合并预检结果失效

- **WHEN** 检查被取消、预检失败，或预检前后分支、HEAD、Git 目录发生变化
- **THEN** Host MUST 清除未完成的检查结果，不能将其作为已检查的可更新快照返回

#### Scenario: 首次构建与进程清理

- **WHEN** 原来没有 lib 且构建返回零退出码
- **THEN** Host MUST 验证 lib 为真实目录且存在普通文件 build-complete.patch.yml，否则判为失败，进程退出确认后移走残缺产物，禁止推送

- **WHEN** 元数据或额度进程退出未确认
- **THEN** 插件更新 MUST 等待解除隔离。更新进程退出未确认时 Host MUST 继续阻止冲突操作，快照报告不可用，Client 不应无限轮询。

#### Scenario: 连接探测与更新双向互斥

- **WHEN** 已有账号、模型目录或可执行路径探测持有维护读租约
- **THEN** Host MUST 拒绝开始更新，即使没有安装维护写锁
- **WHEN** 更新正在准入或执行
- **THEN** Host MUST 拒绝新探测、选型和派遣。读取连接状态仅返回缓存，不触发后台刷新。等待父会话后获取租约前须再次检查。

#### Scenario: 读取冲突路径时退出未确认

- **WHEN** 获取冲突路径的 Git 进程退出未确认
- **THEN** Host MUST 保留更新锁并停止执行仓库命令，包括中止合并。只有进程清理确认后才允许正常中止。

#### Scenario: 运行中与冲突状态

- **WHEN** 页面正在检查或更新
- **THEN** Client SHALL 保留按钮互斥但隐藏本次操作自身的忙碌错误。合并冲突后尚无新检查结果时显示「合并冲突」。运行环境不可用时保留专门诊断。
