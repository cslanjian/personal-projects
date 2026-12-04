#!/usr/bin/env python3
"""
云端 Agent 模拟器（测试用）—— 模拟云端 Agent 消费指令并产出主库/归档，
用于在未接入真实云端平台前，本地验证 push → 消费 → pull 的完整闭环。

用法（folders 模式）：
  1. 平台 ⚙️ 设置：传输方式=本地目录模拟，outDir/inDir 指向两个目录
  2. 平台点「⇅ 同步」（push 指令包到 outDir）
  3. 运行:  python3 sim-cloud.py <outDir> <inDir>
  4. 平台再点「⇅ 同步」（从 inDir 拉取主库+归档）

行为与真实云端 Agent 一致：
  - 按 op.id 幂等消费指令（create/followup/patch）
  - 已完成任务（progressTo=100）从主库移入 task-archive.json
  - ops.json 裁剪保留最近 200 条
"""
import json, os, sys, hashlib

def main(out_dir, in_dir):
    ops_file = os.path.join(out_dir, "ops.json")
    if not os.path.exists(ops_file):
        print("未找到", ops_file); return
    ops = json.load(open(ops_file, encoding="utf-8")).get("ops", [])

    active = {"version": 1, "updatedAt": "", "consumedOps": [], "processedEmails": [], "tasks": []}
    archive = {"version": 1, "updatedAt": "", "tasks": []}
    in_active = os.path.join(in_dir, "task-store.json")
    in_archive = os.path.join(in_dir, "task-archive.json")
    if os.path.exists(in_active):
        active = json.load(open(in_active, encoding="utf-8"))
    if os.path.exists(in_archive):
        archive = json.load(open(in_archive, encoding="utf-8"))

    consumed = set(active.get("consumedOps", []))
    byid = {t["id"]: t for t in active["tasks"]}
    applied = 0
    for op in ops:
        if op["id"] in consumed:
            continue
        consumed.add(op["id"]); applied += 1
        p = op.get("payload", {})
        if op["type"] == "delete":
            byid.pop(p.get("taskId"), None)
            archive["tasks"] = [t for t in archive["tasks"] if t["id"] != p.get("taskId")]
            continue
        if op["type"] == "create":
            byid[p["id"]] = {
                "id": p["id"], "name": p.get("name", ""), "category": p.get("category", ""),
                "detail": p.get("detail", ""), "startDate": p.get("startDate", ""),
                "dueDate": p.get("dueDate", ""), "executor": p.get("executor", "我"),
                "proposer": p.get("proposer", ""), "proposerEmail": p.get("proposerEmail", ""),
                "priority": p.get("priority", "中"), "term": p.get("term", "短期"),
                "status": p.get("status", "进行中"), "progress": p.get("progress", 0),
                "subtasks": p.get("subtasks", []), "followups": [],
                "createdAt": op.get("ts", ""),
            }
        else:
            t = byid.get(p.get("taskId"))
            if not t:
                t = next((x for x in archive["tasks"] if x["id"] == p.get("taskId")), None)
            if not t:
                print(f"  ⚠️ 指令 {op['id']} 引用的任务不存在: {p.get('taskId')}")
                continue
            if op["type"] == "followup":
                to = p.get("progressTo")
                frm = t["progress"]
                if to is not None:
                    t["progress"] = to
                    if to == 100: t["status"] = "已完成"
                t.setdefault("followups", []).insert(0, {
                    "id": "f-" + hashlib.md5(op["id"].encode()).hexdigest()[:8],
                    "ts": op.get("ts", ""), "source": op.get("source", {"kind": "local"}),
                    "summary": p.get("summary", ""), "progressFrom": frm, "progressTo": to if to is not None else frm,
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

    # 归档已完成
    for tid in list(byid):
        if byid[tid].get("status") == "已完成":
            archive["tasks"].append(byid.pop(tid))
    active["tasks"] = list(byid.values())
    active["consumedOps"] = sorted(consumed)

    os.makedirs(in_dir, exist_ok=True)
    active["updatedAt"] = archive["updatedAt"] = "2026-12-04T00:00:00.000Z"
    json.dump(active, open(in_active, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    json.dump(archive, open(in_archive, "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    # ops 裁剪至最近 200 条
    trimmed = ops[-200:]
    json.dump({"version": 1, "from": "local", "ops": trimmed}, open(ops_file, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(f"云端模拟完成：消费 {applied} 条 | 活跃 {len(active['tasks'])} / 归档 {len(archive['tasks'])}")

if __name__ == "__main__":
    if len(sys.argv) != 3:
        print("用法: python3 sim-cloud.py <outDir> <inDir>"); sys.exit(1)
    main(sys.argv[1], sys.argv[2])
