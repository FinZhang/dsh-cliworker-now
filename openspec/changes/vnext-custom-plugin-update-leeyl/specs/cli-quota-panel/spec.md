## ADDED Requirements

### Requirement: 额度按需查询与数据归属

Client SHALL 仅在可见且展开时挂载额度面板，切换会话不得沿用上一会话的额度，卸载时取消请求和十分钟轮询。无数据不等于未安装。

#### Scenario: 本地缓存与部分窗口

- **WHEN** Claude 官方路由回退到 Desktop 缓存
- **THEN** Host MUST 按当前配置目录核对组织，仅接受相同组织最近 24 小时内、有有效额度且不在未来的样本，展示来源和时间
- **WHEN** Codex 返回同一限额的多个快照
- **THEN** Host SHALL 逐窗口去重并保留补充窗口，非整小时使用分钟显示
- **WHEN** 返回异常卡片或时间
- **THEN** Client SHALL 提示查询失败，仍可再次刷新

#### Scenario: 跨会话刷新与清理尾期

- **WHEN** 上一请求仍在退出、账号探测占用或插件正在更新
- **THEN** Host MUST 给受影响的已启用 CLI 返回忙碌卡片（retryable 为 true），保留其他结果。Client 切换会话时清除旧数据和时间，每次刷新遇忙两秒后自动重试一次，卸载时取消。
- **WHEN** Codex 探测超时、超限、异常退出或协议失败
- **THEN** Host MUST 报查询失败，执行路径探测和协议读取共用 15 秒时限。正常空结果仍显示无额度数据。Claude 退出和管道清理 MUST 受限时保护，退出未确认时隔离。

#### Scenario: 平台缓存与时间窗口

- **WHEN** 回退查询 macOS 或 Linux 的 Claude Desktop 记录
- **THEN** Host SHALL 尝试用户 Library/Application Support/Claude 或 XDG 配置目录下的 Claude（默认 ~/.config/Claude），仍校验组织与时效。Codex 正数分钟按最接近的整数显示，至少一分钟。
