from __future__ import annotations

import json
import os
import secrets
import subprocess
import threading
import time
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote
from uuid import uuid4

import httpx

from backend.contracts import SessionError
from backend.infrastructure.structured_logging import log_state_changed


@dataclass
class RuntimeStatus:
    url: str | None = None
    healthy: bool = False
    starting: bool = False


class PiRuntimeClient:
    def __init__(self, command=None):
        self.token = secrets.token_hex(32)
        self.status = RuntimeStatus()
        self.process = None
        self._stop = threading.Event()
        self._thread = None
        self.command = command
        self._default_script = Path(__file__).resolve().parents[2] / "pi_runtime" / "dist" / "server.js"
        self.active_lifespan = False

    def start(self):
        self.active_lifespan = True
        configured = os.getenv('STUDENT_PI_RUNTIME_URL')
        if configured:
            self.token = os.getenv('STUDENT_PI_RUNTIME_TOKEN') or self.token
            self.status = RuntimeStatus(url=configured.rstrip('/'), healthy=True)
            return
        self.token = secrets.token_hex(32)
        self._stop.clear()
        self._thread = threading.Thread(target=self._supervise, daemon=True)
        self._thread.start()

    def _supervise(self):
        delay = .1
        while not self._stop.is_set():
            env = os.environ.copy()
            env.update(PI_RUNTIME_HOST='127.0.0.1', PI_RUNTIME_PORT='0', PI_RUNTIME_TOKEN=self.token)
            try:
                self.status = RuntimeStatus(starting=True)
                cmd = self.command or ['node', str(self._default_script)]
                proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, text=True, encoding="utf-8", env=env)
                self.process = proc
                if self._stop.is_set():
                    break
                # A hung startup must not block the supervisor indefinitely.
                def kill_after_timeout():
                    with suppress(OSError):
                        proc.kill()

                watchdog = threading.Timer(15, kill_after_timeout)
                watchdog.daemon = True
                watchdog.start()
                try:
                    data = json.loads(proc.stdout.readline())
                finally:
                    watchdog.cancel()
                port = data.get("port")
                if (data.get("event") != "pi_runtime_ready" or data.get("host") != "127.0.0.1"
                        or type(port) is not int or not 0 < port <= 65535):
                    raise ValueError("invalid handshake")
                self.status = RuntimeStatus(url=f"http://127.0.0.1:{port}", healthy=True)
                ready_at = time.monotonic()

                def drain(stdout):
                    for line in stdout:
                        try:
                            record = json.loads(line)
                        except ValueError:
                            continue
                        if (isinstance(record, dict) and record.get("service") == "student-agent"
                                and record.get("event") in {"http.request.completed", "llm.call.completed"}):
                            print(line.rstrip("\r\n"), flush=True)

                reader = threading.Thread(target=drain, args=(proc.stdout,), daemon=True)
                reader.start()
                proc.wait()
                self.status = RuntimeStatus()
                reader.join(timeout=1)
                if time.monotonic() - ready_at >= 5:
                    delay = .1
            except (OSError, KeyError, TypeError, ValueError, AttributeError) as error:
                if not self._stop.is_set():
                    log_state_changed(level="warning", outcome="failure", error_type=type(error).__name__,
                                      detail={"job": "pi_runtime_start"})
            finally:
                self.status = RuntimeStatus()
                if self.process is not None:
                    if self.process.poll() is None:
                        with suppress(OSError):
                            self.process.kill()
                    self.process.wait()
                    self.process.stdout.close()
                self.process = None
            if not self._stop.wait(delay):
                delay = min(delay * 2, 5)

    def stop(self):
        self._stop.set()
        self.active_lifespan = False
        proc = self.process
        if proc and proc.poll() is None:
            with suppress(OSError):
                proc.terminate()
            try:
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                with suppress(OSError):
                    proc.kill()
        if self._thread:
            self._thread.join(timeout=2)
        self.status = RuntimeStatus()

    def ensure(self):
        if not self.is_healthy():
            raise SessionError(503, "model runtime unavailable", code="MODEL_UNAVAILABLE")

    def is_healthy(self):
        status = self.status
        proc = self.process
        if not status.url or not status.healthy or (proc and proc.poll() is not None):
            return False
        try:
            response = httpx.get(status.url + "/health", headers=self._headers({}), timeout=2, trust_env=False)
            return response.status_code == 200 and response.json().get("ok") is True and self.status is status
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, AttributeError):
            return False

    def _headers(self, headers):
        allowed = {"X-Request-Id", "X-Session-Id", "X-Command-Id"}
        return {"X-Pi-Runtime-Token": self.token, "X-Request-Id": str(uuid4()),
                **{k: v for k, v in headers.items() if k in allowed}}

    async def stream(self, payload, headers):
        url = self.status.url
        if not url:
            raise SessionError(503, "model runtime unavailable", code="MODEL_UNAVAILABLE")
        h = self._headers(headers)
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(120, connect=5), trust_env=False) as client:
                async with client.stream('POST', url + '/v1/turns/stream', json=payload, headers=h) as response:
                    if response.status_code != 200:
                        raise SessionError(503, "model runtime unavailable", code="MODEL_UNAVAILABLE")
                    async for line in response.aiter_lines():
                        yield line
        except httpx.TimeoutException as exc:
            raise SessionError(503, "model runtime timeout", code="MODEL_TIMEOUT") from exc
        except (httpx.HTTPError, httpx.InvalidURL) as exc:
            raise SessionError(503, "model runtime unavailable", code="MODEL_UNAVAILABLE") from exc

    async def events(self, payload, headers):
        event = None
        async for line in self.stream(payload, headers):
            if not line:
                event = None
            elif line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:"):
                try:
                    data = json.loads(line[5:].strip())
                    if not isinstance(data, dict) or (event == "turn_result" and not isinstance(data.get("changes"), dict)):
                        raise ValueError("invalid runtime event")
                except ValueError as exc:
                    raise SessionError(503, "教学运行时返回了无效响应", code="MODEL_UNAVAILABLE") from exc
                yield event, data

    async def abort(self, command_id: str, headers: dict | None = None) -> dict:
        """Best-effort cancellation of a turn in the Pi runtime."""
        url = self.status.url
        if not url:
            return {"status": "unavailable"}
        request_headers = self._headers(headers or {})
        try:
            async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
                response = await client.post(url + f'/v1/turns/{quote(command_id, safe="")}/abort', headers=request_headers)
                response.raise_for_status()
                return response.json()
        except (httpx.HTTPError, httpx.InvalidURL, ValueError):
            return {"status": "unavailable"}


runtime_client = PiRuntimeClient()
