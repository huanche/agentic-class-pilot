"""Student classroom API with lesson-scoped streaming discussion."""
from __future__ import annotations

import asyncio
import json
import os
import re
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Literal

from fastapi import BackgroundTasks, FastAPI, HTTPException, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend.infrastructure import persistence
from backend.infrastructure import published_knowledge
from backend.session import service as learning_session
from backend.session import command_runtime
from backend.contracts import SessionError
from backend.infrastructure.persistence import RecordConflict
from backend.internal_platform import router as internal_platform_router
from backend.infrastructure.platform_identity import authenticate, current_identity, check_scope, session_scope, local_demo
from backend.infrastructure import pi_runtime_client, commands
from backend.infrastructure.structured_logging import (
    RequestLoggingMiddleware, log_state_changed, request_id_var, resolve_request_id, setup_logging,
)

_active_stream_tasks: dict[tuple[str, str], asyncio.Task] = {}

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "frontend" / "out"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    pi_runtime_client.runtime_client.start()
    published_knowledge.start_worker()
    command_runtime.start_worker()
    try:
        yield
    finally:
        published_knowledge.stop_worker()
        command_runtime.stop_worker()
        pi_runtime_client.runtime_client.stop()


app = FastAPI(title="Student Agent", lifespan=lifespan)
app.include_router(internal_platform_router)


@app.middleware("http")
async def platform_session_boundary(request: Request, call_next):
    from starlette.concurrency import run_in_threadpool
    path = request.url.path
    if not path.startswith("/api/session/") or path in {"/api/session/health", "/api/session/ready"}:
        response = await call_next(request)
        if response.headers.get("content-type", "").startswith("text/html"):
            response.headers["Cache-Control"] = "no-cache"
        return response
    if local_demo(request):
        return await call_next(request)
    marker = None
    try:
        actor = authenticate(request.headers)
        marker = current_identity.set(actor)
        remainder = path.removeprefix("/api/session/")
        sid = remainder.split("/")[0]
        if sid not in {"start", "resume", "browser-restore", "platform-entry"}:
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", sid):
                raise SessionError(404, "学习记录不存在", code="LEARNING_RECORD_NOT_FOUND")
            await run_in_threadpool(check_scope, sid, actor)
        if remainder == "browser-restore" or re.search(
                r"/(discussion|message|end|postclass/start|postclass/message)$", remainder):
            raise SessionError(410, "课堂已更新，请刷新页面", code="LEGACY_ENDPOINT_DISABLED")
        response = await call_next(request)
        if not response.headers.get("content-type", "").startswith("text/event-stream"):
            response.headers["Cache-Control"] = "no-store"
        else:
            response.headers["Cache-Control"] = "no-store, no-cache, no-transform"
            response.headers["X-Accel-Buffering"] = "no"
        return response
    except SessionError as error:
        return await session_error(request, error)
    finally:
        if marker is not None:
            current_identity.reset(marker)


@app.get("/api/internal/platform/sessions/{sid}/scope")
def learning_scope(sid: str, request: Request):
    return session_scope(sid, authenticate(request.headers))


@app.get("/api/session/identity")
def preview_identity(request: Request):
    if local_demo(request):
        return {"userId": "", "demoEnabled": True}
    raise SessionError(404, "请通过平台课堂入口访问", code="ACCESS_DENIED")


@app.exception_handler(SessionError)
async def session_error(request: Request, error: SessionError):
    content = {"detail": error.detail}
    if error.code:
        content["code"] = error.code
    if request.url.path.endswith(("/commands/stream", "/abort")):
        content["requestId"] = request_id_var.get() or resolve_request_id(request.headers.get("X-Request-Id"))
    return JSONResponse(status_code=error.status_code, content=content, headers={"Cache-Control": "no-store"})


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, error: RequestValidationError):
    if request.url.path.endswith(("/commands/stream", "/abort")):
        return await session_error(request, SessionError(422, "教学操作参数无效", code="INVALID_PAYLOAD"))
    return await request_validation_exception_handler(request, error)


class StartRequest(BaseModel):
    launch_token: str = ""
    course_id: str = ""


class MessageRequest(BaseModel):
    text: str = Field(min_length=1, max_length=2000)


class BrowserRestoreRequest(BaseModel):
    snapshot: str = Field(min_length=1, max_length=4_000_000)
    launch_token: str = ""


class ResetLessonRequest(BaseModel):
    launch_token: str = ""


class AbortCommandRequest(BaseModel):
    launch_token: str = ""


class ResumeRequest(StartRequest):
    lesson_id: str = Field(min_length=1, max_length=200)


class CommandIdentity(StartRequest):
    commandId: str = Field(min_length=1, max_length=100, pattern=r"^[A-Za-z0-9_-]+$")
    expectedStateVersion: int = Field(ge=0, strict=True)
    contentGeneration: int = Field(ge=0, strict=True)


class CommandRequest(CommandIdentity):
    type: Literal[
        "start_discussion", "submit_answer", "postclass_answer", "continue_after_class",
        "next_point", "previous_point", "finish",
    ]
    payload: dict = Field(default_factory=dict)


class LegacyResetCommand(CommandIdentity):
    type: Literal["reset_lesson"]
    payload: dict = Field(default_factory=dict, max_length=0)


@app.post("/api/session/start")
def start(body: StartRequest) -> dict:
    actor = current_identity.get()
    if actor and (body.launch_token or body.course_id != actor.course_id):
        raise SessionError(422, "课程参数无效", code="INVALID_PAYLOAD")
    return learning_session.start(body.launch_token)


@app.post("/api/session/resume")
def resume(body: ResumeRequest, background_tasks: BackgroundTasks) -> dict:
    actor = current_identity.get()
    if actor and (body.launch_token or body.course_id != actor.course_id):
        raise SessionError(422, "课程参数无效", code="INVALID_PAYLOAD")
    return learning_session.resume(body.launch_token, body.lesson_id, background_tasks)


@app.post("/api/session/browser-restore")
def browser_restore(body: BrowserRestoreRequest, background_tasks: BackgroundTasks) -> dict:
    return learning_session.browser_restore(body.snapshot, body.launch_token, background_tasks)


@app.get("/api/session/health")
def health() -> dict:
    # Health is intentionally import-safe. Deployment readiness performs strict checks.
    if pi_runtime_client.runtime_client.active_lifespan and not pi_runtime_client.runtime_client.is_healthy():
        raise HTTPException(503, "model runtime unavailable")
    if not (os.environ.get("PLATFORM_AUTH_URL") and os.environ.get("STUDENT_SERVICE_KEY") and os.environ.get("PLATFORM_TO_STUDENT_KEY")):
        raise HTTPException(503, "平台连接尚未配置")
    if not (os.environ.get("STUDENT_AGENT_API_KEY") or os.environ.get("LLM_API_KEY") or os.environ.get("AGENT_LLM_API_KEY")):
        raise HTTPException(503, "课堂导师模型尚未配置")
    if not (os.environ.get("STUDENT_DATABASE_URL") or os.environ.get("DATABASE_URL")):
        raise HTTPException(503, "学习数据库尚未配置")
    return {"ok": True}


@app.get("/api/session/ready")
def ready() -> dict:
    from backend.infrastructure.release_check import check, ReleaseCheckError
    if pi_runtime_client.runtime_client.active_lifespan and not pi_runtime_client.runtime_client.is_healthy():
        raise HTTPException(503, "model_runtime_unavailable")
    try:
        return check()
    except ReleaseCheckError as error:
        raise HTTPException(503, str(error)) from None


@app.get("/api/session/platform-entry")
def platform_entry() -> dict:
    return {
        "platformUrl": os.environ.get("FRONTEND_HOST", "http://localhost:8088").rstrip("/"),
        "demoEnabled": bool(os.environ.get("STUDENT_NEW_DEMO_PLAYER_URL")),
        "freshSessionMode": persistence.fresh_session_mode(),
    }


@app.get("/demo-player")
def demo_player():
    if not os.environ.get("STUDENT_NEW_DEMO_PLAYER_URL"):
        raise HTTPException(404)
    return HTMLResponse("""<!doctype html><html lang='zh-CN'><meta charset='utf-8'>
<body style='margin:0;display:grid;place-items:center;height:100vh;background:#18243b;color:white;font:20px sans-serif'>
<button style='padding:16px 24px;font:inherit' onclick="parent.postMessage({type:'PLAYBACK_ENDED'},location.origin)">模拟视频播放完成</button>
</body></html>""")


@app.get("/api/session/{sid}")
def read(sid: str, background_tasks: BackgroundTasks) -> dict:
    return learning_session.read(sid, background_tasks)


@app.post("/api/session/{sid}/begin/{lesson_id}")
def begin(sid: str, lesson_id: str, background_tasks: BackgroundTasks) -> dict:
    return learning_session.begin(sid, lesson_id, background_tasks)


@app.post("/api/session/{sid}/commands")
def execute_command(sid: str, body: CommandRequest | LegacyResetCommand):
    if isinstance(body, LegacyResetCommand):
        return reset_command_response(sid, body)
    result = command_runtime.execute(sid, body.model_dump(exclude={"launch_token", "course_id"}), body.launch_token)
    return command_response(result)


@app.post("/api/session/{sid}/commands/stream")
async def stream_command(sid: str, body: CommandRequest, request: Request):
    if body.type not in command_runtime.STREAM_COMMANDS:
        raise SessionError(422, "invalid streaming command", code="INVALID_PAYLOAD")
    try:
        context = await asyncio.to_thread(command_runtime.authorize, sid, body.launch_token)
        await asyncio.to_thread(pi_runtime_client.runtime_client.ensure)
        # This performs validation before headers are committed and reserves the lease.
        claimed = await asyncio.to_thread(
            commands.accept_and_claim, sid, body.model_dump(exclude={"launch_token", "course_id"}),
            context, command_runtime.validate_stream,
        )
    except RecordConflict as error:
        raise command_runtime.conflict(error) from error
    except SessionError:
        raise
    except Exception as error:
        raise SessionError(503, "student session unavailable", code="STORAGE_UNAVAILABLE") from error
    command_id = body.commandId
    version = claimed["version"]
    debug = os.getenv("ENVIRONMENT", "development") != "production" and os.getenv("STUDENT_AGENT_DEBUG_TRACE", "").lower() in {"1", "true"}
    headers = {"X-Session-Id": sid, "X-Command-Id": command_id,
               "X-Request-Id": request_id_var.get() or resolve_request_id(request.headers.get("X-Request-Id"))}
    queue: asyncio.Queue[str | None] = asyncio.Queue()
    token = claimed["token"]

    def emit(event, **data):
        data["commandId"] = command_id
        queue.put_nowait(f"event: {event}\ndata: " + json.dumps(data, ensure_ascii=False) + "\n\n")

    async def read_result():
        return await asyncio.to_thread(command_runtime.result, sid, command_id, body.launch_token)

    def log_failure(step, error):
        log_state_changed(level="error", outcome="failure", error_type=type(error).__name__, session_key=sid,
                          detail={"job": "streamed_command", "step": step, "command_id": command_id})

    def emit_terminal(receipt):
        if receipt.get("status") == "cancelled":
            emit("aborted", status="cancelled", sessionView=receipt["sessionView"])
        elif receipt.get("status") == "completed":
            emit("completed", appliedStateVersion=receipt["appliedStateVersion"], sessionView=receipt["sessionView"])
        else:
            return False
        return True

    async def fail(failure):
        view = {}
        try:
            await asyncio.to_thread(commands.fail, sid, command_id, token, failure)
        except Exception as error:
            log_failure("write_failure", error)
        try:
            receipt = await read_result()
            if emit_terminal(receipt):
                return
            view["sessionView"] = receipt["sessionView"]
        except Exception as error:
            log_failure("read_receipt", error)
        emit("error", **failure, stateVersion=version, **view)

    async def heartbeat():
        try:
            interval = float(os.getenv("STUDENT_COMMAND_LEASE_HEARTBEAT_SECONDS", "30"))
            while True:
                await asyncio.sleep(interval)
                if not await asyncio.to_thread(commands.renew, sid, command_id, token):
                    return
        except Exception as error:
            log_failure("renew_lease", error)

    async def pump():
        heartbeat_task = asyncio.create_task(heartbeat())
        try:
            runtime_payload, prepared = await asyncio.to_thread(
                command_runtime.prepare_turn, sid, command_id, claimed, debug=debug,
            )
            async for event, data in pi_runtime_client.runtime_client.events(runtime_payload, headers):
                if event == "turn_result":
                    result = await asyncio.to_thread(
                        commands.complete, sid, command_id, token, dict(prepared, **data["changes"]),
                    )
                    view = (await read_result())["sessionView"]
                    emit("completed", appliedStateVersion=result["stateVersion"], sessionView=view)
                    return
                if event == "turn_error":
                    await fail(command_runtime.runtime_failure(data))
                    return
                if event == "turn_aborted":
                    if emit_terminal(await read_result()):
                        return
                    raise SessionError(503, "教学运行时已中断，请重试", code="MODEL_UNAVAILABLE")
                if event in {"text_delta", "tool_card"} or (event == "debug_trace" and debug):
                    emit(event, **data)
            raise SessionError(503, "教学运行时未返回结果", code="MODEL_UNAVAILABLE")
        except asyncio.CancelledError:
            try:
                receipt = await read_result()
            except Exception as error:
                log_failure("read_cancel_receipt", error)
                emit("error", **command_runtime.command_failure(error), stateVersion=version)
                return
            if not emit_terminal(receipt):
                raise
        except Exception as error:
            if not isinstance(error, (SessionError, RecordConflict)):
                log_failure("execute", error)
            await fail(command_runtime.command_failure(error))
        finally:
            heartbeat_task.cancel()
            queue.put_nowait(None)
            with suppress(asyncio.CancelledError):
                await heartbeat_task

    emit("accepted", stateVersion=version, debugEnabled=debug)
    key = (sid, command_id)
    task = asyncio.create_task(pump())
    _active_stream_tasks[key] = task

    def forget(finished):
        if _active_stream_tasks.get(key) is finished:
            _active_stream_tasks.pop(key)
        if not finished.cancelled() and finished.exception() is not None:
            log_failure("stream_task", finished.exception())

    task.add_done_callback(forget)

    async def events():
        while True:
            item = await queue.get()
            if item is None:
                break
            yield item
    return StreamingResponse(events(), media_type="text/event-stream", headers={
        "Cache-Control": "no-store, no-cache, no-transform", "X-Accel-Buffering": "no",
        "X-Session-Id": sid, "X-Command-Id": command_id,
    })


def command_response(result):
    status = 503 if result["status"] == "failed" else 202 if result["status"] in {"pending", "processing"} else 200
    return JSONResponse(status_code=status, content=result)


@app.post("/api/session/{sid}/commands/{command_id}/status")
def command_status(sid: str, command_id: str, body: StartRequest):
    return command_runtime.status(sid, command_id, body.launch_token)


@app.post("/api/session/{sid}/commands/{command_id}/abort")
async def abort_command(sid: str, command_id: str, request: Request, body: AbortCommandRequest | None = None):
    launch_token = body.launch_token if body else ""
    try:
        await asyncio.to_thread(command_runtime.authorize, sid, launch_token)
        outcome = await asyncio.to_thread(commands.cancel, sid, command_id)
        if outcome is None:
            raise SessionError(404, "command not found", code="COMMAND_NOT_FOUND")
        if outcome["status"] == "cancelled":
            headers = {"X-Session-Id": sid, "X-Command-Id": command_id,
                       "X-Request-Id": request_id_var.get() or resolve_request_id(request.headers.get("X-Request-Id"))}
            try:
                await pi_runtime_client.runtime_client.abort(command_id, headers)
            finally:
                task = _active_stream_tasks.pop((sid, command_id), None)
                if task:
                    task.cancel()
        return await asyncio.to_thread(command_runtime.result, sid, command_id, launch_token)
    except RecordConflict as error:
        raise command_runtime.conflict(error) from error
    except SessionError:
        raise
    except Exception as error:
        log_state_changed(level="error", outcome="failure", error_type=type(error).__name__, session_key=sid,
                          detail={"job": "streamed_command", "step": "cancel", "command_id": command_id})
        raise SessionError(503, "学习记录暂不可用，请稍后重试", code="STORAGE_UNAVAILABLE") from error


@app.post("/api/session/{sid}/learning-records")
def learning_records(sid: str, body: StartRequest):
    return command_runtime.read_records(sid, body.launch_token)


@app.post("/api/session/{sid}/playback")
def replay_playback(sid: str, body: StartRequest) -> dict:
    """Resolve playback without changing the saved feedback or learning phase."""
    return learning_session.replay_playback(sid, body.launch_token)


@app.post("/api/session/{sid}/prepare")
def retry_preparation(sid: str, background_tasks: BackgroundTasks) -> dict:
    return learning_session.retry_preparation(sid, background_tasks)


@app.post("/api/session/{sid}/discussion")
def discussion(sid: str, background_tasks: BackgroundTasks) -> dict:
    return learning_session.discussion(sid, background_tasks)


@app.post("/api/session/{sid}/message")
def message(sid: str, body: MessageRequest) -> dict:
    return learning_session.message(sid, body.text)


@app.post("/api/session/{sid}/end")
def end(sid: str, background_tasks: BackgroundTasks) -> dict:
    return learning_session.end(sid, background_tasks)


@app.post("/api/session/{sid}/reset")
def reset_lesson(sid: str, body: CommandIdentity | ResetLessonRequest, background_tasks: BackgroundTasks):
    if isinstance(body, CommandIdentity):
        return reset_command_response(sid, body)
    if current_identity.get():
        raise SessionError(422, "重置请求缺少命令编号或版本", code="INVALID_PAYLOAD")
    return learning_session.reset_lesson(sid, body.launch_token, background_tasks)


def reset_command_response(sid: str, body: CommandIdentity):
    identity = body.model_dump(include={"commandId", "expectedStateVersion", "contentGeneration"})
    return command_response(command_runtime.execute_reset(sid, identity, body.launch_token))


@app.get("/api/session/{sid}/feedback")
def feedback(sid: str) -> dict:
    return learning_session.feedback(sid)


@app.post("/api/session/{sid}/postclass/start")
def start_postclass(sid: str) -> dict:
    return learning_session.start_postclass(sid)


@app.post("/api/session/{sid}/postclass/message")
def postclass_message(sid: str, body: MessageRequest) -> dict:
    return learning_session.postclass_message(sid, body.text)


if OUT.is_dir():
    app.mount("/app", StaticFiles(directory=OUT, html=True), name="student-frontend")


@app.get("/")
def index():
    if not OUT.is_dir():
        raise HTTPException(503, "请先构建前端：npm run build")
    return FileResponse(OUT / "index.html")


# Structured request logging wraps the session boundary.
setup_logging()
app.add_middleware(RequestLoggingMiddleware)
