import pytest

from backend.contracts import SessionError
from backend.teaching import progression, service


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
