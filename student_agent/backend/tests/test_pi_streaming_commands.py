import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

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
    monkeypatch.setattr(commands, 'claim', lambda *a, **k: {'status':'processing','claim_token':'live','version':1})
    result = commands.accept_and_claim('s', {'commandId':'c'}, {}, lambda *a: None)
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

