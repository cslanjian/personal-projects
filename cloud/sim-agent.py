#!/usr/bin/env python3
"""
模拟云端 Agent（测试用）—— 模拟公司云端平台上的任务同步与邮件分析 Agent。

目录约定（--drive 参数指向模拟网盘根目录）：
  <drive>/个人任务管理/ops.json            本地推送的指令包（读+裁剪写回）
  <drive>/个人任务管理/task-store.json     活跃任务主库（Agent 独占写）
  <drive>/个人任务管理/task-archive.json   已完成任务归档（Agent 独占写）
  <drive>/个人任务管理/run-log.md          运行摘要（追加）
  <drive>/个人任务管理/unmatched-emails.json 未匹配邮件
  <drive>/emails/*.json                    模拟邮件批次（Agent 每次全部读取，按 id 幂等处理）

每个邮件 JSON：{"id","from","subject","date","body","analysis":{"summary","progressTo","subtaskDone":[标题...],"dueDateChange"}}
analysis 字段即"LLM 分析结果"（模拟产物的固定输出）。

行为与设计文档（agent-skill.md）一致：
  ① 幂等消费 ops（create/followup/patch/delete，含跨库应用）
  ② 已完成任务移入归档库
  ③ ops 裁剪至最近 200 条
  ④ 邮件按指纹幂等处理；主题/正文包含任务名（或前8字符归一化）即匹配
  ⑤ 未匹配邮件写入 unmatched-emails.json（含"任务已归档"场景）
  ⑥ 写回前备份 task-store.bak.json，回读校验失败自动回滚
  ⑦ run-log.md 追加摘要
"""
import json, os, sys, hashlib, datetime

NOW = "2026-12-04T18:00:00.000Z"

def norm(s):
    return "".join(ch for ch in str(s or "").lower() if ch.isalnum())

def bigrams(name):
    n = norm(name)
    return {n[i:i+2] for i in range(len(n) - 1)} if len(n) >= 2 else {n}

def match_task(em, store):
    hay = norm(em.get("subject", "")) + " " + norm(em.get("body", ""))[:300]
    frm = norm(em.get("from", ""))
    best = None
    for t in store["tasks"]:
        keys1 = {norm(t["name"]), norm(t["name"])[:8]}
        keys3 = {norm(x) for x in t.get("subjectPatterns", []) if len(norm(x)) >= 2}
        keys4 = bigrams(t["name"])
        hit = bool(keys1 & {hay}) or hay in norm(t["name"])
        if not hit and (keys3 & set(h.split()) or any(k in hay for k in keys3 if len(k) >= 2)):
            hit = True
        if not hit and len(keys4 & {hay[i:i+2] for i in range(len(hay)-1)}) >= 2:
            hit = True
        if not hit and t.get("proposerEmail") and norm(t["proposerEmail"]) and norm(t["proposerEmail"]) in norm(em.get("from", "")):
            hit = True
        if hit:
            best = t
            break
    return best

def load(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default

def save(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)

def main(drive):
    doc_dir = os.path.join(drive, "个人任务管理")
    email_dir = os.path.join(drive, "emails")
    os.makedirs(doc_dir, exist_ok=True)
    os.makedirs(email_dir, exist_ok=True)

    store_p = os.path.join(doc_dir, "task-store.json")
    archive_p = os.path.join(doc_dir, "task-archive.json")
    ops_p = os.path.join(doc_dir, "ops.json")
    log_p = os.path.join(doc_dir, "run-log.md")
    unmatched_p = os.path.join(doc_dir, "unmatched-emails.json")

    store = load(store_p, {"version": 1, "updatedAt": "", "consumedOps": [], "processedEmails": [], "tasks": []})
    archive = load(archive_p, {"version": 1, "updatedAt": "", "tasks": []})
    ops_doc = load(ops_p, {"version": 1, "from": "local", "ops": []})
    unmatched = load(unmatched_p, [])

    # 备份
    if os.path.exists(store_p):
        with open(store_p, encoding="utf-8") as f: bak = f.read()
        save(os.path.join(doc_dir, "task-store.bak.json"), json.loads(bak) if bak.strip() else {"tasks": []})

    consumed = set(store.get("consumedOps", []))
    applied = 0
    # ① 消费指令（create/followup/patch/delete，跨主库与归档库）
    byid = {t["id"]: t for t in store["tasks"]}
    for op in ops_doc.get("ops", []):
        if op["id"] in consumed:
            continue
        consumed.add(op["id"]); applied += 1
        p = op.get("payload", {})
        if op["type"] == "delete":
            byid.pop(p.get("taskId"), None)
            archive["tasks"] = [t for t in archive["tasks"] if t["id"] != p.get("taskId")]
            continue
        if op["type"] == "create":
            tid = p.get("id") or ("t-" + hashlib.md5(op["id"].encode()).hexdigest()[:10])
            byid[tid] = {
                "id": tid, "name": p.get("name", ""), "category": p.get("category", ""),
                "detail": p.get("detail", ""), "startDate": p.get("startDate", ""),
                "dueDate": p.get("dueDate", ""), "executor": p.get("executor", ""),
                "proposer": p.get("proposer", ""), "proposerEmail": p.get("proposerEmail", ""),
                "priority": p.get("priority", "中"), "term": p.get("term", "短期"),
                "status": p.get("status", "进行中"), "progress": p.get("progress", 0),
                "subtasks": p.get("subtasks", []), "followups": [],
                "createdAt": op.get("ts", NOW),
            }
            continue
        t = byid.get(p.get("taskId")) or next(
            (x for x in archive["tasks"] if x["id"] == p.get("taskId")), None)
        if not t:
            continue
        if op["type"] == "followup":
            to = p.get("progressTo")
            frm = t["progress"]
            if to is not None:
                t["progress"] = to
                if to == 100: t["status"] = "已完成"
            t.setdefault("followups", []).insert(0, {
                "id": "f-" + hashlib.md5(op["id"].encode()).hexdigest()[:8],
                "ts": op.get("ts", NOW), "source": op.get("source", {"kind": "local"}),
                "summary": p.get("summary", ""), "progressFrom": frm,
                "progressTo": to if to is not None else frm,
            })
            for sid in p.get("subtaskDone", []):
                for s in t.get("subtasks", []):
                    if s["id"] == sid: s["done"] = True
        elif op["type"] == "patch":
            for k in ("name", "category", "detail", "startDate", "dueDate", "executor",
                      "proposer", "proposerEmail", "priority", "term", "status"):
                if k in p: t[k] = p[k]
            if "progress" in p: t["progress"] = p["progress"]
            if p.get("subtask"):
                for s in t.get("subtasks", []):
                    if s["id"] == p["subtask"]["id"]:
                        for k in ("title", "eta", "done"):
                            if k in p["subtask"]: s[k] = p["subtask"][k]
            if p.get("newSubtask"):
                t.setdefault("subtasks", []).append({"id": "s-cloud", "title": p["newSubtask"].get("title", ""), "eta": "", "done": False})
            if p.get("removeSubtaskId"):
                t["subtasks"] = [s for s in t.get("subtasks", []) if s["id"] != p["removeSubtaskId"]]

    store["tasks"] = list(byid.values())
    store["consumedOps"] = sorted(consumed)

    # ② 归档已完成任务
    moved = 0
    for tid in list(byid):
        if byid[tid].get("status") == "已完成":
            t = byid.pop(tid)
            t["completedAt"] = NOW
            existing = next((x for x in archive["tasks"] if x["id"] == tid), None)
            if existing:
                archive["tasks"].remove(existing)
            archive["tasks"].insert(0, t)
            moved += 1
    store["tasks"] = list(byid.values())

    # ③ 指令裁剪至最近 200 条
    all_ops = ops_doc.get("ops", [])
    trimmed = all_ops[-200:]
    save(ops_p, {"version": 1, "from": "local", "ops": trimmed})

    # ④ 邮件处理
    processed = set(store.get("processedEmails", []))
    matched_tasks, unmatched_now = 0, 0
    updates = []
    for fn in sorted(os.listdir(email_dir)):
        if not fn.endswith(".json"):
            continue
        batch = load(os.path.join(email_dir, fn), [])
        for em in batch:
            fp = em.get("id") or hashlib.md5((em.get("subject", "") + em.get("date", "")).encode()).hexdigest()[:12]
            if fp in processed:
                continue
            processed.add(fp)
            t = match_task(em, store)
            if not t:
                # 归档任务不再应用更新，但单独标注原因（与真实 skill 行为一致）
                archived = next((x for x in archive["tasks"] if norm(x["name"]) in hay), None)
                unmatched.append({"fingerprint": fp, "date": em.get("date", ""), "from": em.get("from", ""),
                                  "subject": em.get("subject", ""),
                                  "reason": "task-archived" if archived else "no-match",
                                  "task": archived["name"][:30] if archived else ""})
                unmatched_now += 1
                continue
            a = em.get("analysis", {})
            frm = t["progress"]
            to = a.get("progressTo")
            if to is not None:
                t["progress"] = to
                if to == 100: t["status"] = "已完成"
            t.setdefault("followups", []).insert(0, {
                "id": "f-" + fp[:10], "ts": em.get("date", "") + "T09:00:00.000Z",
                "source": {"kind": "agent", "from": em.get("from", ""), "subject": em.get("subject", "")},
                "summary": a.get("summary", ""), "progressFrom": frm,
                "progressTo": to if to is not None else frm,
            })
            for title in a.get("subtaskDone", []):
                for s in t.get("subtasks", []):
                    if norm(title) in norm(s["title"]) or norm(s["title"]) in norm(title):
                        s["done"] = True
            if a.get("dueDateChange"):
                t["dueDate"] = a["dueDateChange"]
            matched_tasks += 1
            updates.append(f"{t['name'][:20]} {frm}%→{t['progress']}%")

    store["processedEmails"] = sorted(processed)[-500:]
    store["updatedAt"] = NOW
    archive["updatedAt"] = NOW

    # ④b 邮件处理后再次归档迁移（当轮完成的任务当轮归档）
    for tid in list(byid):
        if byid[tid].get("status") == "已完成":
            t = byid.pop(tid)
            t["completedAt"] = NOW
            existing = next((x for x in archive["tasks"] if x["id"] == tid), None)
            if existing:
                archive["tasks"].remove(existing)
            archive["tasks"].insert(0, t)
            moved += 1
    store["tasks"] = list(byid.values())

    # ⑤ 写回 + 回读校验
    save(store_p, store)
    check = load(store_p, None)
    if not check or not isinstance(check.get("tasks"), list):
        # 回滚
        bak = load(os.path.join(doc_dir, "task-store.bak.json"), {"tasks": []})
        save(store_p, bak)
        print("ROLLBACK: 主库校验失败，已从备份恢复")
        return
    save(archive_p, archive)
    save(unmatched_p, unmatched)

    # ⑥ run-log
    entry = (f"\n## {NOW[:16].replace('T', ' ')}\n"
             f"- 指令消费：{applied} 条\n"
             f"- 邮件处理：匹配 {matched_tasks} 封 / 未匹配 {unmatched_now} 封\n"
             f"- 任务变化：{'；'.join(updates) if updates else '无'}\n"
             f"- 归档迁移：{moved} 个\n"
             f"- 主库规模：{len(store['tasks'])} 个活跃任务（归档 {len(archive['tasks'])} 个）\n")
    log = load(log_p, "") if os.path.exists(log_p) else "# 运行日志\n"
    with open(log_p, "w", encoding="utf-8") as f:
        f.write(log + entry)
    print(f"云端Agent完成：指令 {applied} | 邮件匹配 {matched_tasks}/未匹配 {unmatched_now} | 归档 {moved} | 活跃 {len(store['tasks'])}")

if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("用法: python3 sim-agent.py <drive目录>"); sys.exit(1)
    main(sys.argv[1])
