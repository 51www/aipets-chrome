#!/usr/bin/env python3
"""CodeBuddy Hook: 把会话/工具事件上报到噼里啪啦本机桥。

脚本只做状态上报：从 stdin 读取 Hook JSON，POST http://127.0.0.1:<port>/notify。
失败时只写 stderr，stdout 始终返回 {"continue": true}，不阻塞 Agent。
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
NOTIFICATION_RAW_PATH = os.path.join(AIPETS_DIR, "codebuddy_notification_raw.json")
HOOK_LOG_PATH = os.path.join(AIPETS_DIR, "codebuddy_hook.log")
HOOK_LOG_LIMIT = 256 * 1024
WAITING_NOTIFICATIONS = {"permission_prompt", "idle_prompt", "elicitation_dialog"}
INTERACTIVE_TOOLS = {"AskUserQuestion", "ask_followup_question", "ExitPlanMode"}
# 交互工具常常「秒回」：问题卡片刚交给界面就触发 PostToolUse，
# 若此时立刻回落 running，等待状态存在不到 1 秒，肉眼根本看不见。
# 因此 2 秒内返回的 PostToolUse 视为界面仍在等用户操作，继续报 waiting。
STICKY_WAITING_SECONDS = 2.0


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


def append_hook_log(event_name, tool_name, state, message):
    """每次上报留一行痕迹，方便排查「宠物没变」；设置 AIPETS_HOOK_LOG=0 可关闭。"""
    if os.environ.get("AIPETS_HOOK_LOG") == "0":
        return
    line = "{} event={} tool={} state={} msg={}\n".format(
        time.strftime("%Y-%m-%d %H:%M:%S"),
        event_name or "-",
        tool_name or "-",
        state,
        message,
    )
    try:
        os.makedirs(AIPETS_DIR, exist_ok=True)
        if os.path.exists(HOOK_LOG_PATH) and os.path.getsize(HOOK_LOG_PATH) > HOOK_LOG_LIMIT:
            with open(HOOK_LOG_PATH, "r", encoding="utf-8", errors="replace") as handle:
                tail = handle.read()[-(HOOK_LOG_LIMIT // 2):]
            with open(HOOK_LOG_PATH, "w", encoding="utf-8") as handle:
                handle.write(tail)
        with open(HOOK_LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(line)
    except OSError:
        pass


def mark_waiting(entry, message):
    entry["waiting_since"] = time.time()
    entry["waiting_message"] = message
    return entry


def new_task(session_id, title):
    return {
        "taskId": "codebuddy-{}-{}".format(int(time.time()), secrets.token_hex(4)),
        "title": title or "CodeBuddy 任务",
        "ts": int(time.time()),
        "terminal": False,
    }


def ensure_entry(session_id, sessions, fallback_title):
    entry = sessions.get(session_id)
    if not entry or entry.get("terminal"):
        title = clean_text((entry or {}).get("title"), fallback_title)
        entry = new_task(session_id, title)
        sessions[session_id] = entry
    return entry


def is_interactive_tool(name):
    lowered = name.strip().lower()
    return name in INTERACTIVE_TOOLS or lowered in {item.lower() for item in INTERACTIVE_TOOLS}


def dump_notification(event):
    # 首次捕获真实 Notification 字段；需要重新捕获时设置 AIPETS_HOOK_DEBUG=1
    if os.path.exists(NOTIFICATION_RAW_PATH) and os.environ.get("AIPETS_HOOK_DEBUG") != "1":
        return
    safe = dict(event)
    if isinstance(safe.get("session"), dict):
        safe["session"] = "<omitted>"
    save_json(NOTIFICATION_RAW_PATH, safe)
    log("Notification 原始字段已写入 {}".format(NOTIFICATION_RAW_PATH))


def interaction_declined(response):
    try:
        text = response if isinstance(response, str) else json.dumps(response, ensure_ascii=False)
    except (TypeError, ValueError):
        text = str(response)
    lowered = text.lower()
    return (
        "declined to answer" in lowered
        or "user declined" in lowered
        or "user rejected" in lowered
        or "rejected the plan" in lowered
    )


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

    if name == "Notification":
        dump_notification(event)
        notification_type = clean_text(event.get("notification_type"), "permission_prompt", 40)
        message = clean_text(event.get("message"), "需要你确认或输入", 160)
        log("Notification type={} message={}".format(notification_type, message[:80]))
        if notification_type not in WAITING_NOTIFICATIONS:
            return None
        entry = ensure_entry(session_id, sessions, message)
        mark_waiting(entry, message)
        return entry, "waiting", message, False

    if name == "Stop":
        if not entry or entry.get("terminal"):
            return None
        entry["terminal"] = True
        return entry, "success", "任务已完成", True

    if name in ("PreToolUse", "PostToolUse"):
        entry = ensure_entry(session_id, sessions, "CodeBuddy 任务")
        tool = clean_text(event.get("tool_name"), "工具", 40)
        interactive = is_interactive_tool(tool)
        if name == "PreToolUse":
            if interactive:
                message = "等待你确认：{}".format(tool)
                mark_waiting(entry, message)
                return entry, "waiting", message, False
            entry.pop("waiting_since", None)
            return entry, "running", "调用工具 {}".format(tool), False
        failed, detail = tool_failure(event.get("tool_response"))
        if failed:
            entry.pop("waiting_since", None)
            entry["terminal"] = True
            return entry, "error", "工具 {} 失败：{}".format(tool, detail), True
        if interactive and interaction_declined(event.get("tool_response")):
            entry.pop("waiting_since", None)
            entry["terminal"] = True
            return entry, "idle", "已取消：{}".format(tool), True
        if interactive:
            # 刚弹出的问题卡片还在等用户点击，工具就已经返回了：继续显示待确认
            since = entry.get("waiting_since")
            elapsed = time.time() - float(since) if since else STICKY_WAITING_SECONDS
            if elapsed < STICKY_WAITING_SECONDS:
                message = entry.get("waiting_message") or "等待你确认：{}".format(tool)
                return entry, "waiting", message, False
            entry.pop("waiting_since", None)
            return entry, "running", "已收到确认，继续执行", False
        entry.pop("waiting_since", None)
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
            append_hook_log(
                event.get("hook_event_name"),
                event.get("tool_name"),
                state,
                message,
            )
            report(entry["taskId"], state, entry["title"], message)
    except Exception as exc:
        log("处理 Hook 失败：{}".format(exc))
    print(json.dumps({"continue": True}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
