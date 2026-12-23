"""Create a private, first-install environment entirely on the deployment host."""
import json
import os
from pathlib import Path
import secrets
import subprocess

def env(container):
    raw = subprocess.check_output(['docker', 'inspect', '-f', '{{json .Config.Env}}', container])
    return dict(s.split('=', 1) for s in json.loads(raw) if '=' in s)

def main():
    os.umask(0o077)
    root = Path('/srv/pilot-cloud')
    path = root / 'production.env'
    if path.exists():
        raise SystemExit('Existing environment retained')
    teacher = env('agentic-teacher-prod')
    docs = env('agentic-onlyoffice-docs')
    if not teacher['DEEPSEEK_API_KEY'] or len(docs['JWT_SECRET']) < 32:
        raise SystemExit('Missing provider configuration')
    values = dict(
        PILOT_ENV='production', WEB_ORIGIN='https://agenticclasspilot.com',
        WEB_PORT='3410', PILOT_API_PORT='3411',
        PLATFORM_SESSION_ORIGIN=teacher['PLATFORM_AUTH_URL'],
        MODEL_PROVIDER='deepseek', DEEPSEEK_MODEL=teacher['DEFAULT_MODEL'].split(':')[-1],
        DEEPSEEK_BASE_URL=teacher['DEEPSEEK_BASE_URL'].rstrip('/'),
        DEEPSEEK_API_KEY=teacher['DEEPSEEK_API_KEY'], AVAILABLE_MODELS='deepseek',
        POSTGRES_PASSWORD=secrets.token_hex(32), REDIS_PASSWORD=secrets.token_hex(32),
        NATIVE_SECRET=secrets.token_hex(32), DOCUMENT_JWT=docs['JWT_SECRET'],
        TTS_URL=teacher['TTS_LEMONADE_BASE_URL'].rstrip('/')+'/audio/speech',
        TTS_MODEL='kokoro-v1', TTS_VOICE=teacher['TTS_LEMONADE_VOICE'],
        VIDEO_RENDER_GLOBAL_CONCURRENCY='2', VIDEO_RENDER_CONCURRENCY='2',
        TEACHER_AGENT_CONCURRENCY='3', STUDENT_AGENT_CONCURRENCY='12',
        COURSEWARE_CONCURRENCY='2', TTS_CONCURRENCY='2', TASK_TIMEOUT_MS='420000',
        USER_TOKENS='100000', PROVIDER_RPM='60')
    if any(not x or any(c in x for c in "\r\n'") for x in values.values()):
        raise SystemExit('Invalid environment value')
    with path.open('x') as f:
        for key, value in values.items():
            f.write(f"{key}='{value}'\n")

if __name__=='__main__':
    main()
