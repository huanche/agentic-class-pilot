import { writeFile } from 'node:fs/promises';
const path = process.env.ONLYOFFICE_PLAYER_CONFIG!,
  secret = process.env.DOCUMENT_JWT;
if (!secret || secret.length < 32 || !path) throw Error('Set DOCUMENT_JWT and ONLYOFFICE_PLAYER_CONFIG');
await writeFile(
  path,
  JSON.stringify({ publicOrigin: 'http://native-gateway', jwtSecret: secret, nativeEnabled: true }),
  { mode: 0o600 },
);
await import('../../teacher_agent/services/onlyoffice/server.mjs');
