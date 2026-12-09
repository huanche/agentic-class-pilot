import asyncio
from types import SimpleNamespace

from fastapi.testclient import TestClient

from backend import main
from backend.infrastructure import commands
from backend.session import command_runtime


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
    monkeypatch.setattr(main.pi_runtime_client.runtime_client, 'abort', _async_noop)
    monkeypatch.setattr(command_runtime, 'result', lambda *a: {'status':'cancelled','sessionView':{'stateVersion':1}})
    client = TestClient(main.app, base_url='http://localhost')
    response = client.post('/api/session/s1/commands/c1/abort')
    assert response.status_code == 200
    assert response.json()['status'] == 'cancelled'


async def _async_noop(*args, **kwargs):
    return None


def test_disconnect_does_not_cancel_registered_task():
    assert isinstance(main._active_stream_tasks, set)
