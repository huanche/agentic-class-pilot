"""Production internal identity boundary over the real PostgreSQL command ledger."""
from fastapi.testclient import TestClient
import pytest

from backend import main
from backend.infrastructure import persistence
from backend.infrastructure import published_knowledge
from backend.session import service
from test_reliable_commands import active as active
from test_reliable_commands import command


@pytest.fixture
def protected(active, monkeypatch):
    monkeypatch.setenv("PLATFORM_TO_STUDENT_KEY", "test-forward-channel")
    return TestClient(main.app, headers={
        "X-Platform-Learning-Key": "test-forward-channel", "X-Platform-Protocol": "platform-cookie-v1",
        "X-Platform-User-Id": "student", "X-Platform-Course-Id": "course"}), active


def install_stream(monkeypatch):
    runtime = main.pi_runtime_client.runtime_client
    calls = []
    monkeypatch.setattr(runtime, "ensure", lambda: None)

    async def events(payload, _headers):
        calls.append(payload)
        messages = list(payload["messages"])
        if payload["kind"] == "submit_answer":
            messages.append({"role": "student", "text": payload["payload"]["text"], "phase": "recall",
                             "messageId": payload["studentMessageId"]})
        messages.append({"role": "assistant", "text": "导师回复", "phase": "recall"})
        yield "turn_result", {"changes": {"phase": "discussion", "messages": messages}}

    monkeypatch.setattr(runtime, "events", events)
    return calls


def test_same_command_is_saved_once_through_production_middleware(protected, monkeypatch):
    from backend.teaching import service as teaching

    client, active = protected
    saved = {"id": "continuous-session", "context": active[2], "courses": service.catalog(active[2]),
             "phase": "discussion", "lessonId": "lesson", "classroomId": "room",
             "messages": [], "preparation": "ready", "videoRevision": "continuous-revision"}
    saved["dialogue"] = teaching.new_dialogue([{"id": "p", "title": "概念", "type": "memory",
        "details": {"statement": "原文依据", "requiredElements": ["定义"]}}], continuous=True)
    persistence.save(saved, 0)
    calls = install_stream(monkeypatch)
    body = command(saved)
    first = client.post("/api/session/continuous-session/commands/stream", json=body)
    assert first.status_code == 200, first.text
    assert "event: completed" in first.text, first.text
    version = persistence.restore("continuous-session")["stateVersion"]
    receipt = client.post(f"/api/session/continuous-session/commands/{body['commandId']}/status", json={})
    assert receipt.json()["status"] == "completed"
    repeated = client.post("/api/session/continuous-session/commands/stream", json=body)
    assert repeated.status_code == 409
    assert persistence.restore("continuous-session")["stateVersion"] == version
    assert len(calls) == 1


def test_restart_and_foreign_account_cannot_override_database(protected):
    client, _ = protected
    service.sessions.clear()
    response = client.get("/api/session/session")
    assert response.status_code == 200
    assert response.json()["userId"] == "student"
    denied = client.get("/api/session/session", headers={"X-Platform-User-Id": "other"})
    assert denied.status_code == 404


@pytest.mark.parametrize("entry", ["commands", "reset"])
def test_reset_receipt_survives_tombstone_and_lost_response(protected, entry):
    client, active = protected
    saved = persistence.restore("session")
    saved["phase"] = "done"
    persistence.save(saved, len(saved["messages"]))
    body = command(saved, kind="reset_lesson")
    rejected = client.post("/api/session/session/commands", json=dict(body, payload={"unexpected": True}))
    assert rejected.status_code == 422, rejected.text
    assert persistence.restore("session")["stateVersion"] == body["expectedStateVersion"]
    reset = {key: body[key] for key in ("commandId", "expectedStateVersion", "contentGeneration")}
    requests = {"commands": body, "reset": reset}
    first = client.post(f"/api/session/session/{entry}", json=requests[entry])
    assert first.status_code == 200, first.text
    service.sessions.clear()
    receipt = client.post(f"/api/session/session/commands/{body['commandId']}/status", json={})
    assert receipt.status_code == 200, receipt.text
    assert receipt.json()["sessionView"]["sessionId"] == first.json()["sessionView"]["sessionId"]
    for route, request in requests.items():
        assert client.post(f"/api/session/session/{route}", json=request).json() == first.json()


def test_ready_after_video_poll_binds_content_in_command_without_version_conflict(protected, monkeypatch):
    client, active = protected
    pending = {"id": "pending", "context": active[2], "courses": service.catalog(active[2]),
               "phase": "video", "lessonId": "lesson", "classroomId": "room", "messages": [],
               "dialogue": None, "preparation": "pending", "videoRevision": "revision"}
    persistence.save(pending, 0)
    version = pending["stateVersion"]
    monkeypatch.setattr(published_knowledge, "read", lambda *a: {"status": "ready", "points": [
        {"id": "p", "title": "概念", "type": "memory", "details": {
            "statement": "本课内容", "requiredElements": ["定义"]}}], "coverage": {}})
    view = client.get("/api/session/pending")
    assert view.status_code == 200, view.text
    assert view.json()["preparation"] == "ready"
    assert persistence.restore("pending")["stateVersion"] == version
    assert persistence.restore("pending")["dialogue"] is None
    body = command(pending, kind="start_discussion")
    install_stream(monkeypatch)
    entered = client.post("/api/session/pending/commands/stream", json=body)
    assert entered.status_code == 200, entered.text
    assert "event: completed" in entered.text, entered.text
    saved = persistence.restore("pending")
    assert saved["contentRef"] and saved["phase"] == "discussion"
