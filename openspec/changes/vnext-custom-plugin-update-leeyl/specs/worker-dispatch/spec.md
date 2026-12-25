## ADDED Requirements

### Requirement: 主对话按目录直选

主对话 SHALL 可通过 cliworker_catalog 只读取得模型、变体、强度与角色列表。cliworker_start 可接收 model、reasoning_effort 和 role，未指定的选项按选型流程处理，直接指定模型和强度时省略角色表示不使用预设。子 Agent 的直选字段 MUST NOT 传入同级派遣选型。

#### Scenario: 变体约束与部分输入

- **WHEN** 用户给出变体 ID
- **THEN** 只能使用对应强度，冲突时 MUST 拒绝且不改写设定。单一匹配无需重复询问。
- **WHEN** 用户只给出强度
- **THEN** Host SHALL 仅展示支持该强度的模型，没有匹配时在询问前拒绝

#### Scenario: 一次直选不改写项目默认设定

- **WHEN** 主会话传入模型、强度或角色覆盖值
- **THEN** Host SHALL 只记录本会话选型，MUST NOT 覆写项目级默认模型、强度与角色。强度去除首尾空白后匹配。常规交互选型继续保存项目默认值。
- **WHEN** 多个模型来源具有相同短名
- **THEN** cliworker_catalog MUST 分别列出完整 ID，允许指定来源，歧义短名不得自动选取。
