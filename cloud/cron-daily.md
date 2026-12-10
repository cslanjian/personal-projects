# 定时任务提示词（每日执行）

> 配置到公司云端大模型平台的定时任务里，建议每日 1 次（具体时间不限）。
> 前提：`agent-skill.md`（v2.1）已放入平台 Workspace/Skills，神兵知识库「个人任务管理/」下已有 `ops.json`、`task-store.json`、`task-archive.json` 三个文档（md 格式）。

---

请立即执行「个人任务管理 · 每日同步与邮件分析」技能（workspace 中的 agent-skill.md），严格按其步骤 1→8 完整执行一遍：

1. **读取与校验**：下载 task-store.json / task-archive.json / ops.json，任一非法 → 按 ABORT 处理并记录 run-log；
2. **备份**：task-store.json → task-store.bak.json（覆盖旧的）；
3. **幂等消费指令**：按 op.id 消费未消费指令（create / followup / patch / delete，主库找不到 taskId 时到归档库找，同样应用）；消费完成后**裁剪 ops.json 至最近 200 条**；
4. **归档迁移**：主库中已完成任务移入 task-archive.json（按 id 去重；邮件处理完成后、写回前**再执行一次**，保证当轮完成当轮归档）；
5. **邮件预筛（零 token）**：拉取最近 48 小时邮件，按指纹去重后，用五类匹配键比对（只看主题 + 正文前 300 字）：K1 任务名归一化全文 / K2 任务名前 8 字符 / K3 任务的 subjectPatterns 关键词（长度≥2）/ K4 任务名相邻**汉字**二元组命中 ≥2 个（ASCII 与数字不参与，避免日期型号撞车）/ K5 邮件发件人归一化 == 提出方邮箱；筛出候选集，其余邮件指纹计入 processedEmails；
6. **深度分析（仅候选集，分批）**：每次 LLM 调用最多 5 封，每封只带对应任务摘要（名称/进度/子任务/期限/提出方）与正文截断 1500 字；输出 summary / progressTo / subtaskDone / dueDateChange / priorityChange / **confidence**；**confidence < 0.6 不应用**，记入 unmatched-emails.json（reason=low-confidence）；未匹配邮件记 unmatched（reason=no-match），**禁止自行创建任务**；会议纪要类邮件只提取与现有任务相关的待办/进展；
7. **应用与写回**：按合并规则应用（进度变化必须伴随 followup 记录 progressFrom→progressTo；**禁止修改 name / category / detail / executor / proposer / proposerEmail / startDate**）；写回 task-store.json 并**回读校验**（失败用 bak 恢复并记 ROLLBACK）；
8. **run-log**：按技能给定格式追加摘要，必须含**漏斗统计**：全量 X 封 → 预筛候选 Y 封 → 深度分析 Z 封 → 应用 W 项 / 低置信跳过 K 项 / 未匹配 U 封，以及 LLM 调用次数。

执行完成后，用不超过 5 行向我汇报：指令消费数 / 漏斗数字（X→Y→Z→W）/ 任务进度变化 / 归档迁移数 / 是否发生回滚。

# 手动触发的短提示词（可选，临时补跑用）

> 仅需补跑当日同步时使用：

执行「个人任务管理 · 每日同步与邮件分析」技能一遍，步骤与红线以 agent-skill.md 为准，完成后用 5 行内摘要汇报。
