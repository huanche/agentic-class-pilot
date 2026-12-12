import anyio
import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes import student_learning
from app.services import student_learning_gateway as gateway


def app_for(user):
    app = FastAPI()
    app.include_router(student_learning.router)
    app.dependency_overrides[student_learning.browser_student] = lambda: user
    return app


@pytest.mark.parametrize("status", [409, 422, 503])
def test_stream_upstream_error_is_json(monkeypatch, status):
    app = app_for(object())

    async def req(method, *_, **_kwargs):
        if method == "GET":
            return 200, {"courseId": "course"}
        return status, {"detail": {"code": "UPSTREAM", "detail": "failed"}}

    monkeypatch.setattr(gateway, "student_request", req)
    monkeypatch.setattr(gateway, "course_access", lambda *_: None)

    async def stream(*_, **_kwargs):
        return httpx.Response(
            status, content=b'{"detail":{"code":"UPSTREAM","detail":"failed"}}'
        )

    monkeypatch.setattr(gateway, "student_stream", stream)
    with TestClient(app) as c:
        r = c.post(
            "/api/session/s1/commands/stream",
            json={"commandId": "c1", "type": "start_discussion", "payload": {}},
            headers={"x-csrf-token": "x"},
        )
    assert r.status_code == status and r.json()["code"] == "UPSTREAM"


def test_stream_forwards_sse(monkeypatch):
    app = app_for(object())

    async def req(method, *_, **_kwargs):
        if method == "GET":
            return 200, {"courseId": "course"}
        return 200, {}

    async def stream(*_, **_kwargs):
        return httpx.Response(
            200, content=b'event: text_delta\ndata: {"delta":"hi"}\n\n'
        )

    monkeypatch.setattr(gateway, "student_request", req)
    monkeypatch.setattr(gateway, "course_access", lambda *_: None)
    monkeypatch.setattr(gateway, "student_stream", stream)
    with TestClient(app) as c:
        r = c.post(
            "/api/session/s1/commands/stream",
            json={"commandId": "c1", "type": "start_discussion", "payload": {}},
            headers={"x-csrf-token": "x"},
        )
    assert r.status_code == 200
    assert r.headers["content-type"] == "text/event-stream; charset=utf-8"
    assert (
        "text_delta" in r.text
        and r.headers["cache-control"] == "no-store, no-cache, no-transform"
    )


def test_abort_forwards(monkeypatch):
    app = app_for(object())
    calls = []

    async def req(method, path, _actor, _course_id="", body=None, **_kwargs):
        calls.append((method, path, body))
        if method == "GET":
            return 200, {"courseId": "course"}
        return 200, {"commandId": "c1", "status": "cancelled"}

    monkeypatch.setattr(gateway, "student_request", req)
    monkeypatch.setattr(gateway, "course_access", lambda *_: None)
    with TestClient(app) as c:
        r = c.post(
            "/api/session/s1/commands/c1/abort", json={}, headers={"x-csrf-token": "x"}
        )
    assert r.status_code == 200 and r.json()["status"] == "cancelled"
    assert calls[-1][1].endswith("/commands/c1/abort")


@pytest.mark.parametrize(
    ("field", "status"), [("userId", 422), ("role", 422), ("launch_token", 426)]
)
def test_stream_rejects_identity_fields(field, status):
    app = app_for(object())
    with TestClient(app) as c:
        response = c.post("/api/session/s1/commands/stream", json={field: "forged"})
    assert response.status_code == status


@pytest.mark.parametrize(
    "path",
    ["/api/session/bad.sid/commands/stream", "/api/session/s1/commands/bad.id/abort"],
)
def test_invalid_identifiers_are_rejected(path):
    app = app_for(object())
    with TestClient(app) as c:
        response = c.post(path, json={})
    assert response.status_code == 404


def test_unauthenticated_is_rejected():
    app = FastAPI()
    app.include_router(student_learning.router)
    with TestClient(app) as c:
        response = c.post("/api/session/s1/commands/stream", json={})
    assert response.status_code == 401


def test_missing_csrf_is_rejected():
    app = FastAPI()
    app.include_router(student_learning.router)
    app.dependency_overrides[student_learning.browser_student] = lambda: (
        _ for _ in ()
    ).throw(student_learning.reject(403, "CSRF_REJECTED", "csrf"))
    with TestClient(app) as c:
        response = c.post("/api/session/s1/commands/stream", json={})
    assert response.status_code == 403


@pytest.mark.parametrize("state", ["cancelled", "completed"])
def test_abort_preserves_idempotent_status(monkeypatch, state):
    app = app_for(object())

    async def req(method, *_, **_kwargs):
        if method == "GET":
            return 200, {"courseId": "course"}
        return 200, {"commandId": "c1", "status": state}

    monkeypatch.setattr(gateway, "student_request", req)
    monkeypatch.setattr(gateway, "course_access", lambda *_: None)
    with TestClient(app) as c:
        response = c.post("/api/session/s1/commands/c1/abort")
    assert response.status_code == 200 and response.json()["status"] == state


def test_disconnect_closes_upstream_without_buffering_first_chunk():
    async def scenario():
        first_chunk = anyio.Event()
        received = []

        class UpstreamBody(httpx.AsyncByteStream):
            closed = False

            async def __aiter__(self):
                yield b"event: accepted\ndata: {}\n\n"
                await anyio.sleep_forever()

            async def aclose(self):
                await anyio.sleep(0)
                self.closed = True

        async def receive():
            await first_chunk.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            if message["type"] == "http.response.body":
                received.append(message["body"])
                first_chunk.set()

        body = UpstreamBody()
        response = student_learning.StudentEventStream(
            httpx.Response(200, stream=body), "request"
        )
        with anyio.fail_after(1):
            await response(
                {"type": "http", "asgi": {"spec_version": "2.0"}}, receive, send
            )
        assert received == [b"event: accepted\ndata: {}\n\n"]
        assert body.closed

    anyio.run(scenario)
