"""Durable execution of existing teaching actions, outside database transactions."""
from __future__ import annotations

import asyncio
import logging
import secrets
from threading import Event, Lock, Thread

from backend.infrastructure import commands
from backend.infrastructure import persistence, pi_runtime_client
from backend.infrastructure import published_knowledge
from backend.content.knowledge import CURRICULUM_VERSION
from backend.infrastructure.persistence import RecordConflict
from backend.infrastructure import platform_access
from backend.teaching import service as teaching
from backend.contracts import SessionError
from backend.infrastructure.platform_identity import current_identity

logger = logging.getLogger(__name__)
_stop = Event()
_worker_thread = None
_worker_lock = Lock()


def conflict(error: RecordConflict) -> SessionError:
    status = {"ACCESS_DENIED": 403, "SESSION_RESET": 410, "HISTORY_NOT_FOUND": 404,
              "COMMANDS_DRAINING": 503}.get(error.code, 409)
    return SessionError(status, str(error), code=error.code)


def command_failure(error):
    if isinstance(error, RecordConflict):
        error = conflict(error)
    if isinstance(error, SessionError):
        return {"code": error.code or "MODEL_UNAVAILABLE", "detail": error.detail,
                "retryable": error.status_code >= 500}
    return {"code": "STORAGE_UNAVAILABLE", "detail": "保存学习记录失败，请稍后重试", "retryable": True}


def runtime_failure(data):
    details = {
        "MODEL_TIMEOUT": "课堂导师响应超时，请重试",
        "INVALID_ACTION": "当前阶段不允许此操作，请刷新学习状态",
        "INVALID_PAYLOAD": "教学操作参数无效，请刷新学习状态",
        "MODEL_UNAVAILABLE": "教学运行时暂不可用，请重试",
    }
    code = data.get("code")
    if not isinstance(code, str) or code not in details:
        code = "MODEL_UNAVAILABLE"
    return {"code": code, "detail": details[code], "retryable": data.get("retryable", True) is True}


def authorize(sid, launch_token):
    actor = current_identity.get()
    if actor:
        record = commands.scope(sid)
        context = {"userId": actor.user_id, "courseId": actor.course_id,
                   "publication": {"id": str(record["publication_id"]), "version": record["publication_version"]},
                   "selectedLessonId": record["lesson_id"],
                   "lessons": [{"classroom": {"id": record["classroom_id"]}}], "source": "platform_session"}
        commands.check_access(record, context)
        return context
    if not launch_token:
        raise SessionError(401, "请从平台重新进入课程", code="ACCESS_EXPIRED")
    record = commands.scope(sid)
    context = platform_access.authorize_student(launch_token)
    commands.check_access(record, context)
    return context


def validate(base, kind, payload):
    phase = base.get("phase")
    if kind == "start_discussion":
        valid = phase == "discussion" or (phase == "video" and base.get("dialogue")
                                          and base.get("preparation") in {"ready", "partial"})
    elif kind in {"submit_answer", "postclass_answer"}:
        if phase == "done":
            valid = (kind == "postclass_answer" or teaching.is_continuous(base)) and (
                base.get("postclassStage") in {"remediation", "open"})
        else:
            valid = kind == "submit_answer" and phase == "discussion" and (
                teaching.describe(base.get("dialogue"))["agentStage"] != "wrapup"
                or teaching.is_continuous(base)
                or (teaching.is_typed(base) and bool(base["dialogue"].get("review_point_id"))))
    elif kind in {"next_point", "previous_point"}:
        valid = teaching.is_typed(base) and (phase == "discussion" or
                (phase == "done" and (base.get("postclassStage") == "remediation"
                 or (teaching.is_continuous(base) and base.get("postclassStage") == "open"))))
    elif kind in {"finish", "continue_after_class"}:
        valid = phase in ({"discussion", "done"} if kind == "finish" else {"done"})
        if kind == "finish" and phase == "video" and teaching.is_continuous(base):
            valid = base.get("preparation") in {"ready", "partial"}
    else:
        valid = False
    if not valid:
        raise SessionError(409, "当前阶段不允许此操作，请刷新学习状态", code="INVALID_ACTION")
    if kind in {"submit_answer", "postclass_answer"}:
        if "cardId" in payload and teaching.is_typed(base):
            if set(payload) - {"text", "taskId", "cardId", "answers"} or not isinstance(payload.get("answers"), dict):
                raise SessionError(422, "题卡参数无效", code="INVALID_PAYLOAD")
            if payload.get("taskId") != base.get("currentTaskId"):
                raise SessionError(409, "当前任务已变化", code="TASK_CHANGED")
            from backend.teaching.question_cards import grade
            group = next((g for g in base["dialogue"].get("question_groups", []) if g["id"] == payload["cardId"]), None)
            try:
                if not group:
                    raise ValueError("题卡不存在")
                grade(group, payload["answers"])
            except ValueError as error:
                raise SessionError(422, str(error), code="INVALID_PAYLOAD") from error
            return
        text = payload.get("text")
        if not isinstance(text, str) or not 1 <= len(text) <= 2000:
            raise SessionError(422, "回答长度必须在 1–2000 字符之间", code="INVALID_PAYLOAD")
        if set(payload) - {"text", "taskId"}:
            raise SessionError(422, "回答参数无效", code="INVALID_PAYLOAD")
        if payload.get("taskId") is not None and payload["taskId"] != base.get("currentTaskId"):
            raise SessionError(409, "当前学习任务已变化，请刷新后重试", code="TASK_CHANGED")
    elif kind in {"next_point", "previous_point"}:
        if not payload and teaching.is_continuous(base):
            return
        if set(payload) != {"taskId"} or payload["taskId"] != base.get("currentTaskId"):
            raise SessionError(409, "当前任务已变化", code="TASK_CHANGED")
    elif payload:
        raise SessionError(422, "操作不接受额外参数", code="INVALID_PAYLOAD")


def validate_stream(base, kind, payload):
    teaching.require_compatible_snapshot(base)
    if not teaching.is_continuous(base):
        raise SessionError(409, "此历史会话已结束，可查看反馈和回看", code="INVALID_ACTION")
    validate(base, kind, payload)


STREAM_COMMANDS = {"start_discussion", "submit_answer", "postclass_answer", "continue_after_class",
                   "next_point", "previous_point"}


def prepare_turn(sid, command_id, claimed, *, debug=False):
    base = claimed["base"]
    prepared = {}
    if (base["phase"] != "done" and not base.get("contentRef")
            and claimed["type"] in {"start_discussion", "submit_answer"}
            and (base.get("dialogue") or {}).get("curriculum_version") != CURRICULUM_VERSION):
        result = published_knowledge.read(str(base["context"]["courseId"]), str(base["lessonId"]), base["videoRevision"])
        if not result or result["status"] != "ready":
            raise SessionError(409, "本课知识点正在整理，请稍后重试", code="CONTENT_NOT_READY")
        prepared = {"dialogue": teaching.new_dialogue(result["points"], continuous=True), "preparation": "ready",
                    "preparationCoverage": result["coverage"]}
    payload = {"commandId": command_id, "sessionId": sid, "kind": claimed["type"],
               "phase": base["phase"], "postclassStage": base.get("postclassStage"),
               "dialogue": prepared.get("dialogue", base.get("dialogue")), "messages": base["messages"],
               "studentMessageId": claimed.get("studentMessageId"), "payload": claimed["payload"], "debugTrace": debug}
    return payload, prepared


async def _recover_turn(sid, command_id, claimed):
    validate_stream(claimed["base"], claimed["type"], claimed["payload"])
    payload, prepared = prepare_turn(sid, command_id, claimed)
    headers = {"X-Session-Id": sid, "X-Command-Id": command_id}
    async for event, data in pi_runtime_client.runtime_client.events(payload, headers):
        if event == "turn_result":
            return dict(prepared, **data["changes"])
        if event == "turn_error":
            failure = runtime_failure(data)
            raise SessionError(503 if failure["retryable"] else 409, failure["detail"], code=failure["code"])
        if event == "turn_aborted":
            raise SessionError(409, "该提交已取消", code="COMMAND_CANCELLED")
    raise SessionError(503, "教学运行时未返回结果", code="MODEL_UNAVAILABLE")


def _complete_reset(sid, command_id, claimed):
    base = claimed["base"]
    fresh = {"id": secrets.token_urlsafe(24), "context": base["context"], "courses": base["courses"],
             "phase": "idle", "lessonId": None, "messages": [], "dialogue": None}
    commands.complete_reset(sid, command_id, claimed["token"], fresh)


def _complete_learning(sid, command_id, claimed):
    if claimed["type"] in STREAM_COMMANDS:
        changed = asyncio.run(_recover_turn(sid, command_id, claimed))
    elif claimed["type"] == "finish":
        changed = teaching.finish(claimed["base"])
    else:
        raise SessionError(409, "该学习操作已停用，请刷新课堂", code="INVALID_ACTION")
    commands.complete(sid, command_id, claimed["token"], changed)


_completion_handlers = {"reset_lesson": _complete_reset}


def process(sid, command_id):
    claimed = commands.claim(sid, command_id)
    if not claimed:
        return
    token = claimed["token"]
    stop = Event()
    def heartbeat():
        while not stop.wait(30):
            try:
                if not commands.renew(sid, command_id, token):
                    return
            except Exception:
                logger.exception("Command lease renewal failed: %s", command_id)
                return
    thread = Thread(target=heartbeat, name="student-command-lease", daemon=True)
    thread.start()
    try:
        complete = _completion_handlers.get(claimed["type"], _complete_learning)
        complete(sid, command_id, claimed)
    except Exception as error:
        logger.exception("Student command failed: %s", command_id)
        # A lost commit acknowledgement must never turn a completed command into a failed one.
        try:
            commands.fail(sid, command_id, token, command_failure(error))
        except Exception:
            logger.exception("Command failure receipt unavailable; lease recovery will retry")
    finally:
        stop.set()
        thread.join(timeout=1)


def result(sid, command_id, launch_token=""):
    from backend.session import service as learning_session
    receipt = commands.read(sid, command_id)
    if not receipt:
        raise SessionError(404, "找不到此命令", code="COMMAND_NOT_FOUND")
    snapshot = receipt["result"] if receipt["status"] == "completed" else persistence.restore(sid)
    if not snapshot:
        raise SessionError(410, "本课学习记录已重置", code="SESSION_RESET")
    # Cache publication is secondary to the database commit and cannot roll a newer view back.
    if receipt["status"] == "completed":
        current = persistence.restore(snapshot["id"])
        if current:
            snapshot = current
            with learning_session.session_lock:
                cached = learning_session.sessions.get(current["id"])
                if cached is None or cached.get("stateVersion", 0) <= current["stateVersion"]:
                    current["launchToken"] = launch_token or (cached or {}).get("launchToken")
                    learning_session.sessions[current["id"]] = current
    return {"commandId": command_id, "status": receipt["status"],
            "appliedStateVersion": (receipt["result"] or {}).get("stateVersion"),
            "sessionView": learning_session.state(snapshot), "failure": receipt["failure"]}


def _validate_reset(base, _kind, _payload):
    if base.get("phase") != "done" and not teaching.requires_lesson_reset(base):
        raise SessionError(409, "请先结束本节课", code="INVALID_ACTION")


def execute_reset(sid, identity, launch_token):
    command = dict(identity, type="reset_lesson", payload={})
    return _execute(sid, command, launch_token, _validate_reset)


def execute(sid, command, launch_token):
    if command["type"] in STREAM_COMMANDS:
        raise SessionError(409, "请通过流式学习命令继续对话", code="INVALID_ACTION")
    return _execute(sid, command, launch_token, validate)


def _execute(sid, command, launch_token, validator):
    try:
        context = authorize(sid, launch_token)
        receipt = commands.accept(sid, command, context, validator)
        if receipt["status"] in {"pending", "processing"}:
            process(sid, command["commandId"])
        return result(sid, command["commandId"], launch_token)
    except RecordConflict as error:
        raise conflict(error) from error
    except SessionError:
        raise
    except Exception as error:
        logger.exception("Command persistence unavailable")
        raise SessionError(503, "学习记录暂不可用，请稍后重试", code="STORAGE_UNAVAILABLE") from error


def status(sid, command_id, launch_token):
    try:
        authorize(sid, launch_token)
        return result(sid, command_id, launch_token)
    except RecordConflict as error:
        raise conflict(error) from error
    except SessionError:
        raise
    except Exception as error:
        raise SessionError(503, "学习记录暂不可用，请稍后重试", code="STORAGE_UNAVAILABLE") from error


def read_records(sid, launch_token):
    try:
        authorize(sid, launch_token)
        session = persistence.restore(sid)
        if not session:
            raise SessionError(410, "本课学习记录已重置", code="SESSION_RESET")
        from backend.evidence import records as learning_records
        return {"sessionId": sid, "stateVersion": session["stateVersion"], "contentRef": session.get("contentRef"),
                **session["learningRecords"], "currentTaskPublic": learning_records.public_view(session)["currentTaskPublic"],
                "contentLimitations": (session.get("lessonContent") or {}).get("coverageGaps", [])}
    except RecordConflict as error:
        raise conflict(error) from error

    except SessionError:
        raise
    except Exception as error:
        raise SessionError(503, "学习记录暂不可用，请稍后重试", code="STORAGE_UNAVAILABLE") from error


def sync_once():
    try:
        claimed = commands.claim_sync()
        if not claimed:
            return False
        row, token = claimed
        event_id, sid, user, course, classroom, event = row
        session = {"id": sid, "context": {"userId": user, "courseId": course}, "classroomId": classroom}
        success = False
        try:
            success = bool(platform_access.report_learning_progress(session, event))
        finally:
            commands.finish_sync(event_id, token, success)
        return True
    except Exception:
        logger.exception("Progress sync deferred; durable intent retained")
        return False


def _worker():
    while not _stop.is_set():
        try:
            pending = commands.next_pending()
            if pending:
                process(*pending)
            sync_once()
        except Exception:
            logger.exception("Student command recovery worker failed")
        _stop.wait(2)


def start_worker():
    global _worker_thread
    with _worker_lock:
        if _worker_thread and _worker_thread.is_alive():
            return
        _stop.clear()
        _worker_thread = Thread(target=_worker, name="student-commands", daemon=True)
        _worker_thread.start()


def stop_worker():
    _stop.set()
    if _worker_thread:
        _worker_thread.join(timeout=2)
