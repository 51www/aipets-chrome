#!/usr/bin/env python3
"""推送任务状态到 Chrome 扩展「噼里啪啦」的本机桥。

用法:
  python3 notify.py --state running --title "生成单元测试" --progress 0.4 --task-id-file ~/.aipets/current_task
  python3 notify.py --state success --title "整理发票" --dry-run
"""
import argparse
import json
import os
import random
import string
import sys
import time
import urllib.error
import urllib.request

CONFIG_PATH = os.path.expanduser("~/.aipets/config.json")
VALID_STATES = {"idle", "thinking", "running", "waiting", "success", "error"}
# 可选子状态 activity：说明「具体在干什么」，宠物据此换姿态和道具；不传保持原有表现
VALID_ACTIVITIES = {
    "session", "plan",
    "read", "write", "command", "web", "subagent", "mcp",
    "ask", "permission", "review",
    "compact", "task", "done", "bye",
}
DEFAULT_MESSAGES = {
    "idle": "已回到待机",
    "thinking": "正在思考",
    "running": "正在执行",
    "waiting": "当前任务需要你确认",
    "success": "当前任务已完成",
    "error": "当前任务失败",
}
# 宠物头顶来源标签默认值（3~5 字）：--label 优先，其次按 source 映射
SOURCE_LABELS = {
    "doubao": "豆包",
    "workbuddy": "伙伴",
    "codebuddy": "CodeBuddy",
    "cursor": "Cursor",
    "claude": "Claude",
    "other": "其他",
}


def load_config():
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return {}
    except (OSError, json.JSONDecodeError) as exc:
        print(f"读取 {CONFIG_PATH} 失败: {exc}", file=sys.stderr)
        return {}
    return data if isinstance(data, dict) else {}


def random_suffix(n: int = 8) -> str:
    alphabet = string.ascii_lowercase + string.digits
    return "".join(random.choice(alphabet) for _ in range(n))


def resolve_task_id(args) -> str:
    if args.task_id:
        return args.task_id
    if args.task_id_file:
        path = os.path.expanduser(args.task_id_file)
        try:
            with open(path, "r", encoding="utf-8") as f:
                existing = f.read().strip()
            if existing:
                return existing
        except FileNotFoundError:
            pass
        except OSError as exc:
            print(f"读取 task-id 文件失败: {exc}", file=sys.stderr)
        new_id = f"{args.source}-{int(time.time())}-{random_suffix()}"
        try:
            os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(new_id)
        except OSError as exc:
            print(f"写入 task-id 文件失败: {exc}", file=sys.stderr)
        return new_id
    return f"{args.source}-{int(time.time())}-{random_suffix()}"


def main() -> int:
    parser = argparse.ArgumentParser(description="通知噼里啪啦")
    parser.add_argument(
        "state_pos",
        nargs="?",
        default=None,
        help="可省略 --state：直接写位置参数，如 `notify.py running`",
    )
    parser.add_argument("--state", default=None, help="idle/thinking/running/waiting/success/error")
    parser.add_argument("--title", default="豆包任务", help="任务标题")
    parser.add_argument("--message", default=None, help="提醒正文")
    parser.add_argument("--progress", type=float, default=None, help="进度 0~1，仅 running 有意义")
    parser.add_argument(
        "--activity",
        default=None,
        help="可选子状态：plan/read/write/command/web/subagent/mcp/ask/permission/review/done 等，不传保持默认姿态",
    )
    parser.add_argument("--source", default="doubao", help="doubao / workbuddy / cursor / other")
    parser.add_argument(
        "--label",
        default=None,
        help="宠物头顶的来源标签，3~5 字，如「豆包」「Claude甲」；不传则按 source 自动映射",
    )
    parser.add_argument("--task-id", default=None)
    parser.add_argument("--task-id-file", default=None, help="跨多次调用复用同一 taskId")
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--token", default=None)
    parser.add_argument("--dry-run", action="store_true", help="只打印 JSON，不发请求")
    args = parser.parse_args()

    state = (args.state_pos or args.state or "success").strip().lower()
    if state not in VALID_STATES:
        print(f"state 只能是 {' / '.join(sorted(VALID_STATES))}，收到: {state}", file=sys.stderr)
        return 1

    if args.progress is not None and not 0.0 <= args.progress <= 1.0:
        print(f"progress 必须在 0~1 之间，收到: {args.progress}", file=sys.stderr)
        return 1

    activity = (args.activity or "").strip().lower()
    if activity and activity not in VALID_ACTIVITIES:
        print(f"activity 只能是 {' / '.join(sorted(VALID_ACTIVITIES))}，收到: {activity}", file=sys.stderr)
        return 1

    config = load_config()
    port = args.port or config.get("port") or 8766
    token = args.token or config.get("token")

    if not token and not args.dry_run:
        print(f"没读到 token，请检查 {CONFIG_PATH}（字段 token），或从扩展 popup 复制", file=sys.stderr)
        return 2

    now = int(time.time())
    label = (args.label or "").strip() or SOURCE_LABELS.get(args.source.strip().lower(), "")
    payload = {
        "token": token or "",
        "taskId": resolve_task_id(args),
        "source": args.source,
        "state": state,
        "label": label[:12],
        "title": args.title,
        "message": args.message or DEFAULT_MESSAGES[state],
        "ts": now,
    }
    if args.progress is not None:
        payload["progress"] = round(args.progress, 3)
    if activity:
        payload["activity"] = activity

    if args.dry_run:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    url = f"http://127.0.0.1:{int(port)}/notify"
    req = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            print(f"OK {resp.status} {resp.read().decode('utf-8', 'replace').strip()}")
            return 0
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace").strip()
        print(f"HTTP {exc.code} {detail}", file=sys.stderr)
        return 2 if exc.code == 401 else 1
    except urllib.error.URLError as exc:
        print(f"连不上本机桥 {url}: {exc.reason}（先在 Chrome 启动「噼里啪啦」扩展）", file=sys.stderr)
        return 3
    except OSError as exc:
        print(f"请求失败: {exc}", file=sys.stderr)
        return 3


if __name__ == "__main__":
    sys.exit(main())