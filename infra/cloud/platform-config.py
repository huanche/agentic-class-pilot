"""Copy only the platform database and mail settings, locally on the deployment host."""
from pathlib import Path
import json
import subprocess
import secrets
import os

os.umask(0o077)
root = Path('/srv/pilot-cloud')
source = Path('/opt/agentic-class-pilot/platform/.env')
needed = {'DATABASE_URL','SECRET_KEY','TEACHER_SERVICE_KEY','CONFIG_ENCRYPTION_KEY',
          'SMTP_HOST','SMTP_PORT','SMTP_SSL','SMTP_TLS','SMTP_USER','SMTP_PASSWORD','EMAILS_FROM_EMAIL'}
settings = {}
for line in source.read_text().splitlines():
    name,_,val=line.partition('=')
    if name not in needed:
        continue
    if val and val[0] in "'\"" and val[-1] == val[0]:
        val=val[1:-1]
    settings['PLATFORM_DATABASE_URL' if name=='DATABASE_URL' else name]=val
teacher = json.loads(subprocess.check_output(['docker','inspect','agentic-teacher-prod']))[0]
env = dict(item.split('=',1) for item in teacher['Config']['Env'])
assert env['PLATFORM_SERVICE_KEY']==settings['TEACHER_SERVICE_KEY']
assert len(settings['CONFIG_ENCRYPTION_KEY'])>0 and settings['PLATFORM_DATABASE_URL']
assert env['PLATFORM_AUTH_URL']=='http://172.19.0.1:18080'
def provision(name,values):
    path=root/name
    assert all('\n' not in v and '\r' not in v for v in values.values())
    text=''.join(k+'='+v+'\n' for k,v in values.items())
    if path.exists():
        assert path.read_text()==text and path.stat().st_mode & 0o077==0, 'Existing configuration requires review'
    else:
        with path.open('x') as out:
            out.write(text)
provision('platform.env',settings)
if not (root/'model.env').exists():
    provision('model.env',{'PILOT_MODEL_SERVICE_KEY':secrets.token_hex(32),
                           'PLATFORM_MODEL_ORIGIN':env['PLATFORM_AUTH_URL']})
assert (root/'model.env').stat().st_mode & 0o077==0
print('Platform runtime configuration ready')
