from __future__ import annotations
import asyncio, json, os, secrets, subprocess, threading, time
from dataclasses import dataclass
from pathlib import Path
import httpx
from backend.contracts import SessionError

@dataclass
class RuntimeStatus:
    url: str|None = None
    healthy: bool = False
    starting: bool = False

class PiRuntimeClient:
    def __init__(self, command=None):
        self.token = os.getenv('STUDENT_PI_RUNTIME_TOKEN') or secrets.token_hex(16)
        self.status = RuntimeStatus(url=os.getenv('STUDENT_PI_RUNTIME_URL'))
        self.process = None
        self._stop = threading.Event()
        self._thread = None
        self._restarts = 0
        self.command = command
        self._default_script = Path(__file__).resolve().parents[2] / "pi_runtime" / "dist" / "server.js"
        self.active_lifespan = False

    def start(self):
        self.active_lifespan = True
        self.token = os.getenv('STUDENT_PI_RUNTIME_TOKEN') or self.token
        configured = os.getenv('STUDENT_PI_RUNTIME_URL')
        if configured or self.status.url:
            self.status.url = configured or self.status.url
            self.status.healthy = True
            self.status.starting = False
            return
        script = Path(self.command[1]) if self.command and len(self.command)>1 else self._default_script
        if not script.exists() and not self.status.url:
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._supervise, daemon=True)
        self._thread.start()

    def _supervise(self):
        delay = .1
        while not self._stop.is_set():
            env = os.environ.copy(); env.update(PI_RUNTIME_HOST='127.0.0.1', PI_RUNTIME_PORT='0', PI_RUNTIME_TOKEN=self.token)
            try:
                self.status.starting = True
                cmd = self.command or ['node', str(self._default_script)]
                self.process = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=env)
                line = self.process.stdout.readline() if self.process.stdout else ''
                data = json.loads(line)
                if data.get('event') != 'pi_runtime_ready': raise ValueError('invalid handshake')
                self.status.url = f"http://{data['host']}:{int(data['port'])}"
                self.status.healthy = True; self.status.starting = False; delay = .1
                def drain():
                    if self.process and self.process.stdout:
                        for _ in self.process.stdout: pass
                reader = threading.Thread(target=drain, daemon=True); reader.start()
                self.process.wait(); reader.join(timeout=1)
            except Exception:
                self.status.healthy = False; self.status.starting = False
            finally:
                if self.process and self.process.poll() is None: self.process.kill()
                self.process = None
            if not self._stop.wait(delay): delay = min(delay * 2, 5)

    def stop(self):
        self._stop.set()
        self.active_lifespan = False
        self.status.healthy = False
        self.status.starting = False
        if not os.getenv("STUDENT_PI_RUNTIME_URL"): self.status.url = None
        if self.process and self.process.poll() is None: self.process.terminate()
        if self._thread: self._thread.join(timeout=2)

    def ensure(self):
        if not self.status.url or not self.status.healthy:
            raise SessionError(503, 'model runtime unavailable', code='MODEL_UNAVAILABLE')

    def is_healthy(self):
        return bool(self.status.url and self.status.healthy)

    async def stream(self, payload, headers):
        self.ensure()
        h = {'X-Pi-Runtime-Token': self.token, **{k:v for k,v in headers.items() if k in ('X-Request-Id','X-Session-Id','X-Command-Id')}}
        try:
            async with httpx.AsyncClient(timeout=None) as client:
                async with client.stream('POST', self.status.url + '/v1/turns/stream', json=payload, headers=h) as response:
                    if response.status_code != 200:
                        raise SessionError(503, "model runtime unavailable", code="MODEL_UNAVAILABLE")
                    async for line in response.aiter_lines():
                        yield line
        except SessionError: raise
        except Exception as exc:
            self.status.healthy = False
            raise SessionError(503, str(exc), code='MODEL_UNAVAILABLE') from exc

    async def events(self, payload, headers):
        event = None
        async for line in self.stream(payload, headers):
            if not line:
                event = None
            elif line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:"):
                data = json.loads(line[5:].strip())
                yield event or data.pop("event", None) or data.pop("type", None), data

    async def abort(self, command_id: str, headers: dict | None = None) -> dict:
        """Best-effort cancellation of a turn in the Pi runtime."""
        if not self.status.url:
            return {"status": "unavailable"}
        request_headers = {'X-Pi-Runtime-Token': self.token}
        if headers:
            request_headers.update({k: v for k, v in headers.items() if k.startswith('X-')})
        try:
            async with httpx.AsyncClient(timeout=5) as client:
                response = await client.post(self.status.url + f'/v1/turns/{command_id}/abort', headers=request_headers)
                response.raise_for_status()
                return response.json()
        except Exception:
            return {"status": "unavailable"}

runtime_client = PiRuntimeClient()
