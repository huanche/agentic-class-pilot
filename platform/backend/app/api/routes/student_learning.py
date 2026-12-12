"""Explicit Cookie BFF routes. Mounted at /api/session, outside /api/v1."""
import re
import uuid
from typing import Annotated

import httpx
from anyio import CancelScope
from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import text
from starlette.concurrency import run_in_threadpool
from starlette.types import Receive, Scope, Send

from app.api.deps import SessionDep
from app.core.config import settings
from app.services import student_learning_gateway as gateway
from app.services.browser_learning_auth import BrowserStudent, browser_student, reject
from app.services.browser_sessions import COOKIE_NAME, digest

router = APIRouter(prefix="/api/session", tags=["student-learning"])
Identity = Annotated[BrowserStudent, Depends(browser_student)]


class StudentPresence(BaseModel):
    sessionId: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,128}$")


@router.post("/presence", status_code=204)
def presence(body: StudentPresence, request: Request, user: Identity, session: SessionDep):
    # 仅记录学生页面活动，课件归属由学生服务核对会话。
    session.execute(text(
        "UPDATE browser_session SET student_seen_at=now(), student_session_key=:key "
        "WHERE token_hash=:token AND user_id=:user AND expires_at>now()"
    ), {"key": body.sessionId, "token": digest(request.cookies[COOKIE_NAME]), "user": user.user_id})
    session.commit()


def result(status: int, data: dict, request_id: str) -> JSONResponse:
    # Only expose the documented public error fields, never arbitrary service exceptions.
    if status >= 400 and "commandId" not in data:
        detail = data.get("detail", "课堂请求失败")
        if isinstance(detail, dict):
            data = {"detail": detail.get("detail", "课堂请求失败"), "code": detail.get("code")}
        elif isinstance(detail, str):
            data = {"detail": detail, "code": data.get("code")}
        else:
            data = {"detail": "请求参数无效", "code": "INVALID_PAYLOAD"}
    return JSONResponse(data | {"requestId": request_id}, status_code=status,
                        headers={"Cache-Control": "no-store", "X-Request-Id": request_id})


@router.get("/identity")
def identity(user: Identity):
    return result(200, {"userId": str(user.user_id), "expiresAt": user.expires_at.isoformat(),
        "csrfToken": user.csrf, "authProtocol": "platform-cookie-v1",
        "platformUrl": settings.FRONTEND_HOST.rstrip("/"), "demoEnabled": False}, uuid.uuid4().hex)


@router.get("/platform-entry")
def platform_entry():
    return result(200, {"platformUrl": settings.FRONTEND_HOST.rstrip("/"),
                        "demoEnabled": False, "authProtocol": "platform-cookie-v1"}, uuid.uuid4().hex)


async def browser_body(request: Request) -> dict:
    try:
        body = await request.json() if request.method == "POST" and await request.body() else {}
    except (ValueError, UnicodeError) as error:
        raise reject(422, "INVALID_PAYLOAD", "请求参数无效") from error
    if not isinstance(body, dict):
        raise reject(422, "INVALID_PAYLOAD", "请求参数无效")
    if "launch_token" in body:
        raise reject(426, "CLIENT_RELOAD_REQUIRED", "课堂已更新，请刷新页面")
    if any(key in body for key in ("userId", "user_id", "role", "isAdmin")):
        raise reject(422, "INVALID_PAYLOAD", "请求参数无效")
    return body


async def authorized_course(sid: str, user: BrowserStudent, request_id: str) -> str | JSONResponse:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", sid):
        raise reject(404, "LEARNING_RECORD_NOT_FOUND", "学习记录不存在")
    status, scope = await gateway.student_request(
        "GET", f"/api/internal/platform/sessions/{sid}/scope", user, request_id=request_id,
    )
    if status != 200:
        return result(status, scope, request_id)
    course_id = str(scope.get("courseId") or "")
    await run_in_threadpool(gateway.course_access, user, course_id)
    return course_id


async def forward(request: Request, user: BrowserStudent, sid: str | None = None):
    body = await browser_body(request)
    path = request.url.path
    is_abort = path.endswith("/abort")
    if is_abort and body:
        raise reject(422, "INVALID_PAYLOAD", "请求参数无效")
    request_id = uuid.uuid4().hex
    if sid:
        course_id = await authorized_course(sid, user, request_id)
        if isinstance(course_id, JSONResponse):
            return course_id
    else:
        course_id = str(body.get("course_id") or "")
        await run_in_threadpool(gateway.course_access, user, course_id)
    reset_path = f"/api/session/{sid}/reset"
    commands_path = f"/api/session/{sid}/commands"
    if path == commands_path and body.get("type") == "reset_lesson":
        if body.get("payload", {}) != {}:
            raise reject(422, "INVALID_PAYLOAD", "重置课堂不接收操作参数")
        body = {key: value for key, value in body.items() if key not in {"type", "payload"}}
        path = reset_path
    status, data = await gateway.student_request(request.method,
        path, user, course_id, body if request.method == "POST" else None,
        command=is_abort or path.endswith(("/commands", "/reset")), request_id=request_id)
    detail = data.get("detail")
    code = detail.get("code") if isinstance(detail, dict) else data.get("code")
    if path == reset_path and status == 410 and code == "LEGACY_ENDPOINT_DISABLED":
        status, data = await gateway.student_request("POST", commands_path, user, course_id,
            dict(body, type="reset_lesson", payload={}), command=True, request_id=request_id)
    return result(status, data, request_id)


@router.post("/start", name="start")
@router.post("/resume", name="resume")
async def entry(request: Request, user: Identity):
    return await forward(request, user)


@router.post("/browser-restore")
async def retired_restore(_user: Identity):
    raise reject(410, "LEGACY_RESTORE_DISABLED", "请从课时列表恢复学习记录")


@router.get("/{sid}", name="read")
@router.get("/{sid}/feedback", name="feedback")
@router.post("/{sid}/commands", name="execute_command")
@router.post("/{sid}/reset", name="reset_lesson")
@router.post("/{sid}/learning-records", name="learning_records")
@router.post("/{sid}/playback", name="playback")
@router.post("/{sid}/prepare", name="retry_preparation")
async def session_request(sid: str, request: Request, user: Identity):
    # Identifiers are bounded to one path component by FastAPI's route matcher.
    return await forward(request, user, sid)


class StudentEventStream(StreamingResponse):
    def __init__(self, upstream: httpx.Response, request_id: str):
        self.upstream = upstream
        super().__init__(upstream.aiter_bytes(), media_type="text/event-stream", headers={
            "Cache-Control": "no-store, no-cache, no-transform",
            "X-Accel-Buffering": "no",
            "X-Request-Id": request_id,
        })

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            with CancelScope(shield=True):
                await self.upstream.aclose()


@router.post("/{sid}/commands/stream", name="stream_command")
async def stream_command(sid: str, request: Request, user: Identity):
    """Validate the browser request before opening the long-lived SSE upstream."""
    body = await browser_body(request)
    request_id = uuid.uuid4().hex
    course_id = await authorized_course(sid, user, request_id)
    if isinstance(course_id, JSONResponse):
        return course_id
    upstream = await gateway.student_stream(
        "POST", f"/api/session/{sid}/commands/stream", user, course_id, body, request_id=request_id,
    )
    if upstream.status_code == 200:
        return StudentEventStream(upstream, request_id)
    try:
        await upstream.aread()
        data = upstream.json()
    except (httpx.HTTPError, ValueError):
        data = {"detail": "课程服务暂不可用"}
    finally:
        with CancelScope(shield=True):
            await upstream.aclose()
    return result(upstream.status_code, data if isinstance(data, dict) else {}, request_id)


@router.post("/{sid}/commands/{command_id}/abort", name="abort_command")
async def abort_command(sid: str, command_id: str, request: Request, user: Identity):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", command_id):
        raise reject(404, "LEARNING_RECORD_NOT_FOUND", "学习记录不存在")
    return await forward(request, user, sid)


@router.post("/{sid}/begin/{lesson_id}")
async def begin(sid: str, lesson_id: str, request: Request, user: Identity):
    del lesson_id
    return await forward(request, user, sid)


@router.post("/{sid}/commands/{command_id}/status")
async def command_status(sid: str, command_id: str, request: Request, user: Identity):
    del command_id
    return await forward(request, user, sid)


@router.post("/{sid}/discussion", include_in_schema=False)
@router.post("/{sid}/message", include_in_schema=False)
@router.post("/{sid}/end", include_in_schema=False)
@router.post("/{sid}/postclass/start", include_in_schema=False)
@router.post("/{sid}/postclass/message", include_in_schema=False)
async def retired_command(sid: str, _user: Identity):
    del sid
    raise reject(410, "LEGACY_ENDPOINT_DISABLED", "课堂已更新，请刷新页面")
