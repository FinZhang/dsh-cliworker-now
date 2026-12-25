## ADDED Requirements

### Requirement: 完全并行与合并互斥

Host SHALL 默认关闭完全并行。开启后可让新任务直接共享主目录，优先于自动创建隔离副本，仍保留会话互斥、已绑定副本、并发上限和合并锁。

#### Scenario: 旧 Host 和合并期间的新任务

- **WHEN** Host 未提供完全并行字段
- **THEN** Client MUST 禁用该开关，不发送附带的并发上限修改
- **WHEN** 同目录副本正在合并且完全并行已打开
- **THEN** 新主目录任务 MUST 等待合并结束，完成后重新调度

#### Scenario: 完全并行的设置补丁

- **WHEN** 当前并发上限已经达到或超过 4
- **THEN** 开启完全并行时 Client MUST 只提交开关，避免以先前读取的上限覆盖其他窗口修改。
