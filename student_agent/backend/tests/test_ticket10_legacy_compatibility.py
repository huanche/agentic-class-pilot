import pytest
from fastapi.testclient import TestClient

from backend import main
from backend.contracts import SessionError
from backend.infrastructure import persistence
from backend.teaching import progression, service
from test_reliable_commands import active as active, command


def test_initial_state_lives_in_pure_progression_module():
    state = progression.initial_state([{"id": "p1", "title": "Point", "type": "memory",
                                        "details": {"requiredElements": ["fact"]}}])
    assert state["points"][0]["id"] == "p1"


def test_ancient_unfinished_snapshot_requires_reset():
    session = {
        "id": "old", "phase": "discussion", "dialogue": {"dialogue_version": 0},
        "messages": [],
    }
    with pytest.raises(SessionError) as exc:
        service.start_discussion(session)
    assert exc.value.status_code == 409
    assert exc.value.code == "INVALID_ACTION"
    assert "重置" in str(exc.value)


def test_completed_legacy_snapshot_remains_readable():
    session = {"id": "done", "phase": "done", "dialogue": {"dialogue_version": 0}, "messages": [], "feedback": {"schemaVersion": 3}}
    assert service.start_discussion(session) == {}


@pytest.mark.parametrize("phase", ["discussion", "done"])
def test_persisted_legacy_snapshot_recovers_history_or_prompts_for_reset(active, monkeypatch, phase):
    _, modern, context, _ = active
    monkeypatch.setenv("PLATFORM_TO_STUDENT_KEY", "compatibility-key")
    client = TestClient(main.app, headers={
        "X-Platform-Learning-Key": "compatibility-key", "X-Platform-Protocol": "platform-cookie-v1",
        "X-Platform-User-Id": "student", "X-Platform-Course-Id": "course",
    })
    old = {"id": "legacy", "phase": phase, "lessonId": "lesson", "classroomId": "room", "context": context,
           "videoRevision": modern["videoRevision"], "courses": modern["courses"], "preparation": "ready",
           "dialogue": service.new_dialogue([{"id": "old", "title": "旧课", "content": "原课内容"}]),
           "messages": [{"role": "assistant", "text": "历史聊天", "phase": "recall"}]}
    if phase == "done":
        old["feedback"] = {"schemaVersion": 3, "summary": "已归档反馈", "points": []}
    persistence.save(old, 0)
    response = client.get("/api/session/legacy")
    assert response.status_code == 200, response.text
    view = response.json()
    assert view["messages"][0]["text"] == "历史聊天"
    assert "https://example.test/player" in str(view["courses"])
    assert view["historicalReadOnly"] is (phase == "done")
    assert view["requiresLessonReset"] is (phase == "discussion")
    if phase == "done":
        assert view["feedback"]["summary"] == "已归档反馈"
    else:
        rejected = client.post("/api/session/legacy/commands/stream", json=command(view))
        assert rejected.status_code == 409 and "重置" in rejected.json()["detail"]
        reset = client.post("/api/session/legacy/commands", json=command(view, "reset_lesson"))
        assert reset.status_code == 200 and reset.json()["sessionView"]["phase"] == "idle"
        assert persistence.restore("legacy") is None
