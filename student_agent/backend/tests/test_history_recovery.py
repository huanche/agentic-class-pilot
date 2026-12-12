"""Account-scoped history must survive a new browser and a server restart."""
from conftest import without_trace
from copy import deepcopy
from pathlib import Path
import sys
from threading import Lock

import pytest
from fastapi import BackgroundTasks
from conftest import business_client

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from backend import main
from backend.session import service as learning_session
from backend.infrastructure import platform_access
from backend.teaching import service as teaching
from backend.contracts import SessionError


def context(lesson_id=None, user_id="student-a"):
    return {
        "userId": user_id, "courseId": "course", "courseTitle": "课程",
        "publication": {"id": "publication", "version": 1},
        "selectedLessonId": lesson_id,
        "lessonCatalog": [{"id": "lesson", "title": "课时"}],
        "lessons": [] if not lesson_id else [{
            "id": lesson_id, "title": "课时", "classroom": {
                "id": "room", "playerUrl": "http://example.test/player", "scenes": []},
        }],
    }


def saved_session(phase="discussion"):
    return {
        "id": "saved", "context": context("lesson"),
        "courses": learning_session.catalog(context("lesson")),
        "phase": phase, "lessonId": "lesson", "classroomId": "room",
        "messages": [{"role": "student", "phase": "recall", "text": "我的历史发言"},
                     {"role": "assistant", "phase": "recall", "text": "历史导师回复"}],
        "dialogue": teaching.new_dialogue([{"id": "point", "title": "概念", "content": "解释"}]),
        "preparation": "ready", "feedback": {"schemaVersion": 3, "summary": "历史反馈"},
        "postclassStage": "open", "lock": Lock(),
    }


@pytest.fixture
def history(monkeypatch):
    monkeypatch.setenv("STUDENT_FRESH_SESSION_MODE", "1")
    monkeypatch.setenv("STUDENT_SERVICE_KEY", "offline-history-test-key")
    monkeypatch.setattr(learning_session, "sessions", {})
    monkeypatch.setattr(learning_session, "preparing", set())
    monkeypatch.setattr(platform_access, "platform_context", lambda token, lesson_id=None, refresh_session=False: context(lesson_id))
    saved = saved_session()
    calls = []
    def lookup(*args):
        calls.append(args)
        return "saved"
    def restore(sid):
        assert sid == "saved"
        return {**deepcopy({k: v for k, v in saved.items() if k != "lock"}), "lock": Lock()}
    monkeypatch.setattr(learning_session.persistence, "latest_session_key", lookup)
    monkeypatch.setattr(learning_session.persistence, "restore", restore)
    monkeypatch.setattr(learning_session.persistence, "save", lambda *_: pytest.fail("recovery must not write records"))
    return business_client(main), saved, calls


def resume(client, token="new-platform-token"):
    return client.post("/api/session/resume", json={"launch_token": token, "lesson_id": "lesson"})


def test_new_device_without_browser_cache_restores_account_history(history):
    client, saved, calls = history
    response = resume(client)
    assert response.status_code == 200
    assert without_trace(response.json()["messages"]) == without_trace(saved["messages"])
    assert response.json()["sessionId"] == "saved"
    assert calls == [("student-a", "course", "publication", 1, "lesson", "room")]
    assert learning_session.sessions["saved"]["launchToken"] == "new-platform-token"


@pytest.mark.parametrize("phase", ["video", "discussion", "done", "postclass"])
def test_new_login_begin_resumes_instead_of_starting_again(history, phase):
    client, saved, _ = history
    saved["phase"] = phase
    started = main.start(main.StartRequest(launch_token="new-platform-token"))
    result = main.begin(started["sessionId"], "lesson", BackgroundTasks())
    assert result["sessionId"] == "saved"
    assert result["phase"] == ("done" if phase == "postclass" else phase)
    assert without_trace(result["messages"]) == without_trace(saved["messages"])
    assert without_trace(result["feedback"]) == without_trace(saved["feedback"])
    assert started["sessionId"] not in learning_session.sessions


def test_database_history_overrides_stale_server_memory(history):
    client, saved, _ = history
    stale = saved_session()
    stale["messages"] = []
    learning_session.sessions["saved"] = stale
    response = resume(client)
    assert response.status_code == 200
    assert without_trace(response.json()["messages"]) == without_trace(saved["messages"])
    assert learning_session.sessions["saved"] is stale


def test_missing_history_is_404_without_creating_a_session(history, monkeypatch):
    client, _, _ = history
    monkeypatch.setattr(learning_session.persistence, "latest_session_key", lambda *_: None)
    assert resume(client).status_code == 404
    assert not learning_session.sessions


def test_database_failure_is_not_treated_as_empty_history(history, monkeypatch):
    client, _, _ = history
    def unavailable(*_):
        raise RuntimeError("offline database failure")
    monkeypatch.setattr(learning_session.persistence, "restore", unavailable)
    assert resume(client).status_code == 503
    assert not learning_session.sessions


def test_resume_requires_current_platform_authorization(history, monkeypatch):
    client, _, calls = history
    assert resume(client, token="").status_code == 401
    def denied(*_):
        raise SessionError(403, "not enrolled")
    monkeypatch.setattr(platform_access, "platform_context", denied)
    assert resume(client).status_code == 403
    assert calls == []


@pytest.mark.parametrize("field,value", [("userId", "other-student"), ("courseId", "other-course")])
def test_restored_record_must_match_authorized_user_and_course(history, field, value):
    client, saved, _ = history
    saved["context"][field] = value
    response = resume(client)
    assert response.status_code == 409
    assert not learning_session.sessions


def test_browser_snapshot_is_only_a_hint_and_cannot_roll_back_history(history):
    client, saved, _ = history
    stale = saved_session()
    stale["messages"] = []
    snapshot = learning_session._browser_snapshot(stale)
    response = client.post("/api/session/browser-restore", json={
        "snapshot": snapshot, "launch_token": "new-platform-token"})
    assert response.status_code == 200
    assert without_trace(response.json()["messages"]) == without_trace(saved["messages"])


def test_signed_snapshot_does_not_authorize_a_different_account(history, monkeypatch):
    client, _, calls = history
    snapshot = learning_session._browser_snapshot(saved_session())
    monkeypatch.setattr(platform_access, "platform_context", lambda token, lesson_id=None, refresh_session=False: context(lesson_id, "student-b"))
    response = client.post("/api/session/browser-restore", json={
        "snapshot": snapshot, "launch_token": "student-b-token"})
    assert response.status_code == 403
    assert calls == []
    assert not learning_session.sessions


def test_platform_snapshot_without_token_cannot_restore(history):
    client, _, calls = history
    response = client.post("/api/session/browser-restore", json={
        "snapshot": learning_session._browser_snapshot(saved_session())})
    assert response.status_code == 401
    assert calls == []


def test_postclass_messages_and_feedback_survive_relogin(history):
    client, saved, _ = history
    saved["phase"] = "done"
    saved["messages"] += [{"role": "student", "text": "课后问题", "phase": "postclass-open"},
                          {"role": "assistant", "text": "课后回复", "phase": "postclass-open"}]
    response = resume(client)
    assert response.status_code == 200
    assert without_trace(response.json()["postclassMessages"]) == without_trace(saved["messages"][-2:])
    assert response.json()["postclassStage"] == "open"
    assert without_trace(response.json()["feedback"]) == without_trace(saved["feedback"])


def test_streamed_message_can_be_restored_after_server_memory_is_cleared(history, monkeypatch):
    from backend.session import command_runtime

    client, saved, _ = history
    saved["dialogue"] = teaching.new_dialogue([{"id": "point", "title": "概念", "type": "memory",
        "details": {"statement": "定义", "requiredElements": ["定义"]}}], continuous=True)
    monkeypatch.setattr(command_runtime, "authorize", lambda *_: {})
    runtime = main.pi_runtime_client.runtime_client
    monkeypatch.setattr(runtime, "ensure", lambda: None)

    def claim(_sid, command, _context, validate):
        validate(saved, command["type"], command["payload"])
        return {**command, "base": saved, "version": 1, "token": "lease"}

    async def complete_turn(payload, _headers):
        assert payload["messages"] == saved["messages"]
        yield "turn_result", {"changes": {"messages": [
            *saved["messages"],
            {"role": "student", "text": payload["payload"]["text"], "phase": "recall"},
            {"role": "assistant", "text": "已保存的本轮 AI 回复", "phase": "recall"},
        ]}}

    def persist(_sid, _command, _token, changes):
        saved.update(deepcopy(changes))
        return {"stateVersion": 2}

    monkeypatch.setattr(main.commands, "accept_and_claim", claim)
    monkeypatch.setattr(main.commands, "complete", persist)
    monkeypatch.setattr(runtime, "events", complete_turn)
    monkeypatch.setattr(command_runtime, "result", lambda *_: {"sessionView": learning_session.state(saved)})
    response = client.post("/api/session/saved/commands/stream", json={
        "commandId": "history", "expectedStateVersion": 0, "contentGeneration": 0,
        "type": "submit_answer", "payload": {"text": "本轮学生发言"},
    })
    assert response.status_code == 200
    assert "event: completed" in response.text, response.text
    learning_session.sessions.clear()
    restored = resume(client)
    assert restored.status_code == 200
    assert [message["text"] for message in restored.json()["messages"]][-2:] == [
        "本轮学生发言", "已保存的本轮 AI 回复",
    ]


def test_missing_snapshot_after_history_lookup_is_an_error_not_a_new_session(history, monkeypatch):
    client, _, _ = history
    monkeypatch.setattr(learning_session.persistence, "restore", lambda *_: None)
    assert resume(client).status_code == 503
    assert not learning_session.sessions


@pytest.mark.parametrize("mismatch", ["publication", "classroomId", "lessonId"])
def test_wrong_lesson_or_publication_is_not_restored(history, mismatch):
    client, saved, _ = history
    if mismatch == "publication":
        saved["context"][mismatch] = {"id": "publication", "version": 2}
    else:
        saved[mismatch] = "other"
    assert resume(client).status_code == 409
    assert not learning_session.sessions
