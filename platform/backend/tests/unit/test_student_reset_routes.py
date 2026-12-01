from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from app.api.routes import student_learning


@pytest.mark.parametrize(("entry", "reset_status", "reset_code", "status"), [
    ("commands", 200, None, 200),
    ("reset", 410, "LEGACY_ENDPOINT_DISABLED", 200),
    ("commands", 410, "LEGACY_ENDPOINT_DISABLED", 200),
    ("reset", 410, "SESSION_RESET", 410),
])
def test_reset_routes_preserve_identity_and_only_fall_back_for_retired_route(
    monkeypatch, entry, reset_status, reset_code, status,
):
    app = FastAPI()
    app.include_router(student_learning.router)
    user = object()
    app.dependency_overrides[student_learning.browser_student] = lambda: user
    identity = {"commandId": "same-id", "expectedStateVersion": 3, "contentGeneration": 1}
    legacy = dict(identity, type="reset_lesson", payload={})
    receipt = {"commandId": "same-id", "status": "completed"}
    calls = []

    async def request(method, path, actor, course_id=None, body=None, **options):
        assert actor is user and options["request_id"]
        calls.append((method, path, body))
        if method == "GET":
            return 200, {"courseId": "course"}
        assert options["command"] and course_id == "course"
        if path.endswith("/reset") and reset_code:
            return reset_status, {"detail": {"code": reset_code, "detail": "Reset unavailable"}}
        return 200, receipt

    def course_access(actor, course_id):
        assert actor is user and course_id == "course"

    monkeypatch.setattr(student_learning.gateway, "student_request", request)
    monkeypatch.setattr(student_learning.gateway, "course_access", course_access)
    path = "/api/session/session"
    with TestClient(app) as client:
        response = client.post(f"{path}/{entry}", json=legacy if entry == "commands" else identity)

    assert response.status_code == status
    assert calls[:2] == [
        ("GET", "/api/internal/platform/sessions/session/scope", None),
        ("POST", f"{path}/reset", identity),
    ]
    assert calls[2:] == ([("POST", f"{path}/commands", legacy)] if reset_code == "LEGACY_ENDPOINT_DISABLED" else [])
    if status == 200:
        assert response.json()["commandId"] == identity["commandId"]
