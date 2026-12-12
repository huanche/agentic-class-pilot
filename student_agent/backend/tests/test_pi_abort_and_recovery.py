import asyncio
import json

from fastapi import Request
from fastapi.testclient import TestClient
import pytest

from backend import main
from backend.infrastructure import commands
from backend.infrastructure import persistence
from backend.session import command_runtime
from backend.teaching import service as teaching
from test_reliable_commands import active as active, command


def test_abort_unknown_command_maps_to_404(monkeypatch):
    monkeypatch.setenv('STUDENT_NEW_DEMO_PLAYER_URL', '1')
    monkeypatch.setenv('STUDENT_DEMO_MODE', '1')
    monkeypatch.setattr(command_runtime, 'authorize', lambda *a: {})
    monkeypatch.setattr(commands, 'cancel', lambda *a: None)
    client = TestClient(main.app, base_url='http://localhost')
    response = client.post('/api/session/s1/commands/c1/abort', json={})
    assert response.status_code == 404
    assert response.json()['code'] == 'COMMAND_NOT_FOUND'


def test_abort_accepts_empty_body(monkeypatch):
    monkeypatch.setenv('STUDENT_NEW_DEMO_PLAYER_URL', '1')
    monkeypatch.setenv('STUDENT_DEMO_MODE', '1')
    monkeypatch.setattr(command_runtime, 'authorize', lambda *a: {})
    monkeypatch.setattr(commands, 'cancel', lambda *a: {'status':'cancelled'})
    async def ipc_abort(command_id, headers):
        assert command_id == "c1"
        assert headers == {"X-Session-Id": "s1", "X-Command-Id": "c1", "X-Request-Id": "request-123"}
    monkeypatch.setattr(main.pi_runtime_client.runtime_client, 'abort', ipc_abort)
    monkeypatch.setattr(command_runtime, 'result', lambda *a: {'status':'cancelled','sessionView':{'stateVersion':1}})
    client = TestClient(main.app, base_url='http://localhost')
    response = client.post('/api/session/s1/commands/c1/abort', headers={"X-Request-Id": "request-123"})
    assert response.status_code == 200
    assert response.json()['status'] == 'cancelled'


@pytest.mark.parametrize("action", ["abort", "disconnect", "complete_then_abort"])
def test_abort_and_disconnect_have_distinct_authoritative_outcomes(active, monkeypatch, action):
    _, legacy, context, _ = active
    sid = "continuous"
    session = {"id": sid, "context": context, "courses": legacy["courses"],
               "phase": "discussion", "lessonId": "lesson", "classroomId": "room", "messages": [],
               "preparation": "ready", "videoRevision": "continuous-revision",
               "dialogue": teaching.new_dialogue([{"id": "p", "title": "概念", "type": "memory",
                   "details": {"statement": "原文依据", "requiredElements": ["定义"]}}], continuous=True)}
    persistence.save(session, 0)
    runtime = main.pi_runtime_client.runtime_client
    monkeypatch.setattr(runtime, "ensure", lambda: None)
    ipc_aborts = []

    async def abort(command_id, headers):
        ipc_aborts.append((command_id, headers["X-Session-Id"]))

    monkeypatch.setattr(runtime, "abort", abort)

    async def exercise():
        allow_completion = asyncio.Event()

        async def events(payload, headers):
            yield "text_delta", {"delta": "partial"}
            await allow_completion.wait()
            yield "turn_result", {"changes": {"messages": [
                {"role": "student", "text": payload["payload"]["text"], "messageId": payload["studentMessageId"]},
                {"role": "assistant", "text": "full reply"},
            ]}}

        monkeypatch.setattr(runtime, "events", events)
        request = Request({"type": "http", "headers": []})
        body = main.CommandRequest(**command(session), launch_token="ticket")
        response = await main.stream_command(sid, body, request)
        stream = response.body_iterator
        assert (await anext(stream)).startswith("event: accepted\n")
        assert (await anext(stream)).startswith("event: text_delta\n")
        version = session["stateVersion"] + 1
        task = main._active_stream_tasks[(sid, body.commandId)]
        if action == "abort":
            before = commands.read(sid, body.commandId)
            stopped = await main.abort_command(sid, body.commandId, request, main.AbortCommandRequest(launch_token="ticket"))
            assert stopped["status"] == "cancelled" and stopped["appliedStateVersion"] is None
            assert stopped["sessionView"]["stateVersion"] == version
            cancelled_frame = await asyncio.wait_for(anext(stream), timeout=5)
            assert cancelled_frame.startswith("event: aborted\n")
            assert json.loads(cancelled_frame.splitlines()[1][6:])["status"] == "cancelled"
            assert ipc_aborts == [(body.commandId, sid)]
            assert commands.read(sid, body.commandId)["token"] is None
            with pytest.raises(persistence.RecordConflict):
                commands.complete(sid, body.commandId, before["token"], {"messages": []})
            assert persistence.restore(sid)["messages"] == []
            await task
            resend = main.CommandRequest(**command(persistence.restore(sid), text="changed"), launch_token="ticket")
            allow_completion.set()
            again = await main.stream_command(sid, resend, request)
            assert "event: completed" in "".join([frame async for frame in again.body_iterator])
            assert persistence.restore(sid)["messages"][0]["text"] == "changed"
        else:
            if action == "disconnect":
                await stream.aclose()
            allow_completion.set()
            await asyncio.wait_for(asyncio.shield(task), timeout=5)
            completed = command_runtime.result(sid, body.commandId)
            assert completed["status"] == "completed" and completed["appliedStateVersion"] == version + 1
            assert [message["text"] for message in completed["sessionView"]["messages"]] == ["原始回答", "full reply"]
            if action == "complete_then_abort":
                stopped = await main.abort_command(sid, body.commandId, request, main.AbortCommandRequest(launch_token="ticket"))
                assert stopped == completed
            assert ipc_aborts == []
        await stream.aclose()

    asyncio.run(exercise())
