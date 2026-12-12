import asyncio
import json
import sys
from time import monotonic, sleep

import pytest
import httpx
from fastapi.testclient import TestClient

from conftest import business_client
from backend import main
from backend.contracts import SessionError
from backend.infrastructure import commands
from backend.infrastructure.pi_runtime_client import PiRuntimeClient


def test_stream_rejects_non_streaming_command_before_sse(monkeypatch):
    monkeypatch.setenv('STUDENT_NEW_DEMO_PLAYER_URL', '1')
    monkeypatch.setenv('STUDENT_DEMO_MODE', '1')
    body = {"commandId":"c1","expectedStateVersion":0,"contentGeneration":0,
            "launch_token":"","course_id":"","type":"finish","payload":{}}
    client = TestClient(main.app, base_url='http://localhost')
    response = client.post('/api/session/s1/commands/stream', json=body)
    assert response.status_code == 422
    assert response.json()['code'] == 'INVALID_PAYLOAD'
    assert response.json()['requestId']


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


@pytest.mark.parametrize("error_source", ["ipc_event", "timeout", "storage"])
def test_stream_failure_preserves_accepted_version_and_returns_public_view(monkeypatch, error_source):
    public_view = {"stateVersion": 4, "messages": []}
    writes = []
    runtime = main.pi_runtime_client.runtime_client
    monkeypatch.setattr(runtime, "ensure", lambda: None)
    monkeypatch.setattr(main.command_runtime, "authorize", lambda *_: {})
    monkeypatch.setattr(commands, "accept_and_claim", lambda *_: {"version": 4, "token": "lease"})
    monkeypatch.setattr(main.command_runtime, "prepare_turn", lambda *args, **kwargs: ({}, {}))
    monkeypatch.setattr(commands, "fail", lambda *args: writes.append(args))
    monkeypatch.setattr(main.command_runtime, "result", lambda *_: {"status": "failed", "sessionView": public_view})

    async def events(*_):
        if error_source == "timeout":
            raise SessionError(503, "课堂导师响应超时", code="MODEL_TIMEOUT")
        if error_source == "storage":
            raise RuntimeError("private-connection-string")
        yield "turn_error", {"code": "MODEL_UNAVAILABLE", "detail": "private-connection-string", "retryable": True}

    monkeypatch.setattr(runtime, "events", events)
    response = business_client(main).post("/api/session/s1/commands/stream", json={
        "commandId": "c1", "expectedStateVersion": 3, "contentGeneration": 0, "type": "start_discussion",
    })
    assert response.status_code == 200
    assert response.headers["content-type"] == "text/event-stream; charset=utf-8"
    assert response.headers["cache-control"] == "no-store, no-cache, no-transform"
    assert response.headers["x-accel-buffering"] == "no"
    assert "private-connection-string" not in response.text
    accepted, failed = [json.loads(frame.splitlines()[1][6:]) for frame in response.text.strip().split("\n\n")]
    assert accepted["stateVersion"] == 4
    assert failed == {"commandId": "c1", **writes[0][-1], "stateVersion": 4, "sessionView": public_view}
    assert failed["code"] == {"ipc_event": "MODEL_UNAVAILABLE", "timeout": "MODEL_TIMEOUT",
                              "storage": "STORAGE_UNAVAILABLE"}[error_source]


def wait_for(predicate):
    deadline = monotonic() + 10
    while monotonic() < deadline:
        if predicate():
            return
        sleep(0.05)
    pytest.fail("Pi runtime did not become healthy")


def test_supervisor_restarts_a_killed_runtime_with_a_new_port(monkeypatch):
    monkeypatch.delenv("STUDENT_PI_RUNTIME_URL", raising=False)
    fake_runtime = """
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from os import environ
from time import sleep

class Health(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200 if self.headers.get("X-Pi-Runtime-Token") == environ["PI_RUNTIME_TOKEN"] else 403)
        self.end_headers()
        self.wfile.write(b'{"ok": true}')
    def log_message(self, *args):
        pass

server = HTTPServer((environ["PI_RUNTIME_HOST"], int(environ["PI_RUNTIME_PORT"])), Health)
sleep(0.5)
print(json.dumps(dict(event="pi_runtime_ready", host="127.0.0.1", port=server.server_port)), flush=True)
server.serve_forever()
"""
    runtime = PiRuntimeClient([sys.executable, "-c", fake_runtime])
    runtime.start()
    try:
        wait_for(runtime.is_healthy)
        old_process = runtime.process
        old_url = runtime.status.url
        old_process.kill()
        old_process.wait(timeout=5)
        assert not runtime.is_healthy()
        with pytest.raises(SessionError) as unavailable:
            runtime.ensure()
        assert unavailable.value.code == "MODEL_UNAVAILABLE"
        wait_for(runtime.is_healthy)
        assert runtime.process is not old_process
        assert runtime.status.url != old_url
        restarted = runtime.process
    finally:
        runtime.stop()
    assert restarted.poll() is not None


def test_external_runtime_reuses_connection_after_a_transient_stream_timeout(monkeypatch):
    monkeypatch.setenv("STUDENT_PI_RUNTIME_URL", "http://127.0.0.1:9999")
    monkeypatch.setenv("STUDENT_PI_RUNTIME_TOKEN", "development-secret")
    runtime = PiRuntimeClient()
    runtime.start()
    attempts = []

    def respond(request):
        attempts.append(request)
        assert request.headers["X-Pi-Runtime-Token"] == "development-secret"
        if len(attempts) == 1:
            raise httpx.ReadTimeout("private-provider-url", request=request)
        return httpx.Response(200, text='event: text_delta\ndata: {"delta":"ok"}\n\n')

    async_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: async_client(transport=httpx.MockTransport(respond), **kwargs))
    monkeypatch.setattr(httpx, "get", lambda *args, **kwargs: httpx.Response(200, json={"ok": True}))

    async def exercise():
        with pytest.raises(SessionError) as timeout:
            async for _ in runtime.events({}, {}):
                pytest.fail("the timed out runtime should not emit an event")
        assert timeout.value.code == "MODEL_TIMEOUT"
        assert "private-provider-url" not in timeout.value.detail
        assert runtime.is_healthy()
        assert [message async for message in runtime.events({}, {})] == [("text_delta", {"delta": "ok"})]

    try:
        asyncio.run(exercise())
    finally:
        runtime.stop()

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
        yield "tool_card", {"card": {"id": "question:g1", "kind": "question_card",
                                      "group": {"id": "g1", "results": {"q1": {"correct": True}}}}}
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
    assert '"group": {"id": "g1", "results": {"q1": {"correct": true}}}' in response.text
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


def test_recovery_never_treats_a_retired_command_as_finish(monkeypatch):
    failures = []
    monkeypatch.setattr(commands, "claim", lambda *_: {"type": "request_help", "token": "lease"})
    monkeypatch.setattr(commands, "fail", lambda *args: failures.append(args))
    main.command_runtime.process("s1", "retired")
    assert failures[0][:3] == ("s1", "retired", "lease")
    assert failures[0][3]["code"] == "INVALID_ACTION"
    assert failures[0][3]["retryable"] is False
