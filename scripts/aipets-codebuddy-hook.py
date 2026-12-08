#!/usr/bin/env python3
"""CodeBuddy Hook: 把会话/工具事件上报到噼里啪啦本机桥。

脚本只做状态上报：从 stdin 读取 Hook JSON，POST http://127.0.0.1:<port>/notify。
失败时只写 stderr，stdout 始终返回 {"continue": true}，不阻塞 Agent。

安装方式见 docs/codebuddy-hook.md。
"""
import json
import os
import secrets
import sys
import time
import urllib.request

try:
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except AttributeError:
    pass

AIPETS_DIR = os.path.join(os.path.expanduser("~"), ".aipets")
CONFIG_PATH = os.path.join(AIPETS_DIR, "config.json")
STATE_PATH = os.path.join(AIPETS_DIR, "codebuddy_hooks_state.json")
DEFAULT_PORT = 8766
SOURCE = "codebuddy"
LABEL = "CodeBuddy"
HTTP_TIMEOUT = 1.5
MAX_TITLE = 60
STATE_TTL = 7 * 24 * 3600
STATE_LIMIT = 200


def log(message):
    print("[aipets-hook] {}".format(message), file=sys.stderr)


def load_json(path, fallback):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else fallback
    except (OSError, ValueError):
        return fallback


def save_json(path, data):
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False)
        os.replace(tmp, path)
    except OSError as exc:
        log("写入状态文件失败：{}".format(exc))


def read_sessions():
    data = load_json(STATE_PATH, {})
    sessions = data.get("sessions")
    return sessions if isinstance(sessions, dict) else {}


def write_sessions(sessions):
    now = time.time()
    fresh = {
        key: value for key, value in sessions.items()
        if isinstance(value, dict) and now - float(value.get("ts") or 0) < STATE_TTL
    }
    if len(fresh) > STATE_LIMIT:
        ordered = sorted(fresh.items(), key=lambda item: float(item[1].get("ts") or 0), reverse=True)
        fresh = dict(ordered[:STATE_LIMIT])
    save_json(STATE_PATH, {"sessions": fresh})


def clean_text(value, fallback, limit=MAX_TITLE):
    if not isinstance(value, str):
        return fallback
    text = " ".join(value.split())
    return text[:limit] or fallback


def new_task(session_id, title):
    return {
        "taskId": "codebuddy-{}-{}".format(int(time.time()), secrets.token_hex(4)),
        "title": title or "CodeBuddy 任务",
        "ts": int(time.time()),
        "terminal": False,
    }


def tool_failure(response):
    if isinstance(response, dict):
        detail = response.get("error") or response.get("stderr") or ""
        if response.get("is_error") is True or detail:
            return True, clean_text(str(detail), "工具返回错误", 120)
        if response.get("success") is False or response.get("ok") is False:
            return True, "工具返回失败"
        code = response.get("exit_code")
        if isinstance(code, int) and not isinstance(code, bool) and code != 0:
            return True, "退出码 {}".format(code)
    elif isinstance(response, str):
        text = response.strip()
        if text.startswith(("Error:", "Traceback", "失败：", "失败:")):
            return True, clean_text(text, "工具执行失败", 120)
    return False, ""


def decide(event, sessions):
    name = event.get("hook_event_name") or ""
    session_id = str(event.get("session_id") or "unknown")
    entry = sessions.get(session_id)

    if name == "UserPromptSubmit":
        title = clean_text(event.get("prompt"), "CodeBuddy 任务")
        entry = new_task(session_id, title)
        sessions[session_id] = entry
        return entry, "thinking", "开始分析：{}".format(title), False

    if name == "SessionStart":
        entry = new_task(session_id, "会话启动")
        entry["terminal"] = True
        sessions[session_id] = entry
        return entry, "idle", "会话已启动", True

    if name == "SessionEnd":
        entry = new_task(session_id, "CodeBuddy 任务") if not entry else entry
        entry["terminal"] = True
        sessions[session_id] = entry
        return entry, "idle", "会话已结束", True

    if name == "PreCompact":
        return None

    if name == "Stop":
        if not entry:
            return None
        entry["terminal"] = True
        return entry, "success", "任务已完成", True

    if name in ("PreToolUse", "PostToolUse"):
        if not entry or entry.get("terminal"):
            title = clean_text((entry or {}).get("title"), "CodeBuddy 任务")
            entry = new_task(session_id, title)
            sessions[session_id] = entry
        tool = clean_text(event.get("tool_name"), "工具", 40)
        if name == "PreToolUse":
            return entry, "running", "调用工具 {}".format(tool), False
        failed, detail = tool_failure(event.get("tool_response"))
        if failed:
            entry["terminal"] = True
            return entry, "error", "工具 {} 失败：{}".format(tool, detail), True
        return entry, "running", "工具 {} 已完成".format(tool), False

    return None


def report(task_id, state, title, message):
    config = load_json(CONFIG_PATH, {})
    token = os.environ.get("AIPETS_TOKEN") or config.get("token")
    if not token:
        log("未读到 token，跳过上报")
        return
    try:
        port = int(os.environ.get("AIPETS_PORT") or config.get("port") or DEFAULT_PORT)
    except (TypeError, ValueError):
        port = DEFAULT_PORT

    payload = {
        "token": str(token),
        "taskId": task_id,
        "source": SOURCE,
        "state": state,
        "label": LABEL,
        "title": title,
        "message": message,
        "ts": int(time.time()),
    }
    request = urllib.request.Request(
        "http://127.0.0.1:{}/notify".format(port),
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT) as response:
            body = response.read().decode("utf-8", "replace")
        result = json.loads(body) if body else {}
        if not result.get("ok"):
            log("桥返回失败：{}".format(body[:200]))
    except Exception as exc:
        log("上报失败（不影响 Agent）：{}".format(exc))


def main():
    try:
        raw = sys.stdin.buffer.read().decode("utf-8", "replace")
        event = json.loads(raw or "{}")
        if not isinstance(event, dict):
            raise ValueError("Hook 输入不是 JSON 对象")
        sessions = read_sessions()
        result = decide(event, sessions)
        write_sessions(sessions)
        if result:
            entry, state, message, _terminal = result
            report(entry["taskId"], state, entry["title"], message)
    except Exception as exc:
        log("处理 Hook 失败：{}".format(exc))
    print(json.dumps({"continue": True}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
