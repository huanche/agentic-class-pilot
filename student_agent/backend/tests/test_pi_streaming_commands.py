import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from conftest import business_client
from backend import main
from backend.infrastructure import commands


def test_stream_rejects_non_streaming_command_before_sse(monkeypatch):
    monkeypatch.setenv('STUDENT_NEW_DEMO_PLAYER_URL', '1')
    monkeypatch.setenv('STUDENT_DEMO_MODE', '1')
    body = {"commandId":"c1","expectedStateVersion":0,"contentGeneration":0,
            "launch_token":"","course_id":"","type":"finish","payload":{}}
    client = TestClient(main.app, base_url='http://localhost')
    response = client.post('/api/session/s1/commands/stream', json=body)
    assert response.status_code == 422
    assert response.json()['code'] == 'INVALID_PAYLOAD'


def test_accept_and_claim_uses_one_transaction(monkeypatch):
    calls = []
    class DB:
        def __enter__(self): calls.append('enter'); return self
        def __exit__(self, *args): pass
        def execute(self, *args, **kwargs): return self
        def fetchone(self): return {'status':'processing','claim_token':'live','version':1}
    monkeypatch.setattr(commands.database, '_db', lambda: DB())
    monkeypatch.setattr(commands, 'accept', lambda *a, **k: None)
    monkeypatch.setattr(commands, 'claim', lambda *a, **k: {'status':'processing','claim_token':'live','version':1,'base':{}})
    result = commands.accept_and_claim('s', {'commandId':'c','type':'submit_answer','payload':{}}, {}, lambda *a: None)
    assert result['status'] == 'processing'
    assert calls.count('enter') == 1


def test_health_is_import_safe(monkeypatch):
    monkeypatch.setenv('STUDENT_NEW_DEMO_PLAYER_URL', '1')
    monkeypatch.setenv('STUDENT_DEMO_MODE', '1')
    monkeypatch.setattr(main.pi_runtime_client.runtime_client, 'active_lifespan', False)
    monkeypatch.setenv('PLATFORM_AUTH_URL','x'); monkeypatch.setenv('STUDENT_SERVICE_KEY','x'); monkeypatch.setenv('PLATFORM_TO_STUDENT_KEY','x')
    monkeypatch.setenv('STUDENT_AGENT_API_KEY','x'); monkeypatch.setenv('STUDENT_DATABASE_URL','x')
    client = TestClient(main.app)
    assert client.get('/api/session/health').status_code == 200


def test_stream_background_task_registry_exists():
    assert hasattr(main, '_active_stream_tasks')




def test_saved_continuous_dialogue_streams_and_persists_without_disclosing_ipc_token(monkeypatch):
    from backend.teaching import service

    runtime = main.pi_runtime_client.runtime_client
    dialogue = service.new_dialogue([{"id": "p", "title": "概念", "type": "memory",
                                    "details": {"requiredElements": ["定义"]}}], continuous=True)
    base = {"phase": "discussion", "dialogue": dialogue, "messages": [], "contentRef": {"contentId": "p"}}
    historical = dict(base, dialogue=dict(dialogue, dialogue_version=0))
    state = {"base": historical}
    monkeypatch.setattr(main.command_runtime, "authorize", lambda *_: {})
    monkeypatch.setattr(runtime, "ensure", lambda: None)

    def accept(sid, command, context, validate):
        validate(state["base"], command["type"], command["payload"])
        return {**command, "version": 1, "base": state["base"], "token": "command-lease", "studentMessageId": "m1"}

    async def stream(payload, headers):
        assert payload["dialogue"] == dialogue
        assert payload["studentMessageId"] == "m1"
        yield "text_delta", {"delta": "继续"}
        yield "turn_result", {"changes": {"messages": [{"role": "assistant", "text": "继续"}]}}

    def complete(sid, command_id, token, changes):
        assert changes["messages"][-1]["text"] == "继续"
        state["completed"] = True
        return {"stateVersion": 2}

    monkeypatch.setattr(commands, "accept_and_claim", accept)
    monkeypatch.setattr(commands, "complete", complete)
    monkeypatch.setattr(runtime, "events", stream)
    monkeypatch.setattr(main.command_runtime, "result", lambda *_: {"sessionView": {"stateVersion": 2}})
    body = {"commandId": "c1", "expectedStateVersion": 0, "contentGeneration": 0,
            "type": "submit_answer", "payload": {"text": "历史会话中的新回答"}}
    client = business_client(main)
    rejected = client.post("/api/session/s1/commands/stream", json=body)
    assert rejected.status_code == 409
    assert "重置" in rejected.json()["detail"]
    main.command_runtime._validate_reset(historical, "reset_lesson", {})

    state["base"] = base
    response = client.post("/api/session/s1/commands/stream", json=body)
    assert response.status_code == 200
    assert "x-pi-runtime-token" not in response.headers
    assert "event: completed" in response.text
    assert state["completed"]


def test_reclaimed_command_runs_again_in_pi_and_commits_the_result(monkeypatch):
    from backend.teaching import service

    runtime = main.pi_runtime_client.runtime_client
    dialogue = service.new_dialogue([{"id": "p", "title": "概念", "type": "memory",
                                    "details": {"statement": "定义", "requiredElements": ["定义"]}}], continuous=True)
    claimed = {"base": {"phase": "discussion", "dialogue": dialogue, "messages": []},
               "type": "submit_answer", "payload": {"text": "回答"}, "studentMessageId": "m1",
               "token": "reclaimed-lease"}
    result = {"messages": [{"role": "assistant", "text": "恢复后的回复"}]}

    async def events(payload, _headers):
        assert payload["studentMessageId"] == "m1"
        assert payload["payload"]["text"] == "回答"
        yield "text_delta", {"delta": "恢复后的回复"}
        yield "turn_result", {"changes": result}

    commits = []
    monkeypatch.setattr(runtime, "events", events)
    monkeypatch.setattr(commands, "complete", lambda *args: commits.append(args))
    main.command_runtime._complete_learning("s1", "c1", claimed)
    assert commits == [("s1", "c1", "reclaimed-lease", result)]
