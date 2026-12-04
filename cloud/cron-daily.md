# 定时任务提示词（每日执行）

> 配置到公司云端大模型平台的定时任务里，建议每日 1 次（具体时间不限）。
> 前提：`agent-skill.md` 已放入平台 Workspace/Skills，网盘目录「个人任务管理/」下已有 `ops.json` 与 `task-store.json`。

---

请立即执行「个人任务管理 · 每日同步与邮件分析」技能（workspace 中的 agent-skill.md），按其中步骤完整执行一遍（含 2.5 归档迁移、2.6 指令包裁剪——保持主库轻量）：

1. 读取并校验网盘「个人任务管理/」下的 task-store.json 与 ops.json（任一非法则按技能要求中止并记录 run-log）；
2. 写前备份 task-store.bak.json；
3. 幂等消费 ops.json 中未消费的本地指令（create / followup / patch）；
4. 拉取最近 48 小时全部邮件，按指纹去重后与主库中状态≠已完成的任务匹配；
5. 匹配邮件做跟进分析（summary / progressTo / subtaskDone / priorityChange / dueDateChange），未匹配邮件记录到 unmatched-emails.json，禁止自行创建任务；
6. 严格按合并规则应用：只追加跟进时间线、更新进度与子任务完成态；禁止修改 name / category / detail / executor / proposer / proposerEmail / startDate；进度变化必须伴随 followup 记录；
7. 写回 task-store.json 并回读校验（失败则用 bak 恢复并记录 ROLLBACK）；
8. 在 run-log.md 顶部追加本次执行摘要。

执行完成后，用不超过 5 行向我汇报：指令消费数 / 邮件匹配情况 / 任务进度变化 / 是否发生回滚。

# 手动触发的短提示词（可选，临时补跑用）

> 仅需补跑当日同步时使用：

执行「个人任务管理 · 每日同步与邮件分析」技能一遍，步骤与红线以 agent-skill.md 为准，完成后用 5 行内摘要汇报。
