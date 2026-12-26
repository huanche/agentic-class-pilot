import { Controller, Get, Put, Req, Delete } from '@nestjs/common';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  env,
  current,
  service,
  uuid,
  check,
  z,
  db,
  browser,
  same,
  sql,
  one,
  identity,
  type Request,
} from './core';

const names = ['llm', 'tts', 'image', 'asr'] as const;
const section = z
  .object({
    provider: z.string().trim().max(100).optional(),
    apiKey: z.string().trim().max(8192).optional(),
    baseUrl: z.string().trim().max(500).optional(),
    model: z.string().trim().max(180).optional(),
    voice: z.string().trim().max(120).optional(),
    useInPilot: z.boolean().optional(),
  })
  .strict();
const configuration = z
  .object({
    llm: section.optional(),
    tts: section.optional(),
    asr: section.optional(),
    image: section.optional(),
  })
  .strict();
function key() {
  check(env.CONFIG_ENCRYPTION_KEY, 503, '个人模型密钥存储未启用');
  return createHash('sha256').update(env.CONFIG_ENCRYPTION_KEY).digest();
}
// New credentials use a versioned AEAD envelope. The authenticated reader below
// only handles existing records written by platform/app/core/credential_crypto.
function seal(value: string) {
  const iv = randomBytes(12),
    c = createCipheriv('aes-256-gcm', key(), iv);
  return (
    'v2.' + Buffer.concat([iv, c.update(value, 'utf8'), c.final(), c.getAuthTag()]).toString('base64url')
  );
}
function open(value: string) {
  const secret = key();
  if (value.startsWith('v2.')) {
    const buf = Buffer.from(value.slice(3), 'base64url'),
      d = createDecipheriv('aes-256-gcm', secret, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(-16));
    return Buffer.concat([d.update(buf.subarray(12, -16)), d.final()]).toString('utf8');
  }
  const buf = Buffer.from(value, 'base64url');
  check(
    buf.length > 44 &&
      timingSafeEqual(
        createHmac('sha256', secret).update(buf.subarray(0, -32)).digest(),
        buf.subarray(-32),
      ),
    503,
    '个人模型凭据无法读取',
  );
  const data = Buffer.from(buf.subarray(12, -32));
  for (let pos = 0; pos < data.length; pos += 32) {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(pos / 32);
    const block = createHmac('sha256', secret).update(buf.subarray(0, 12)).update(counter).digest();
    for (let j = 0; j < 32 && pos + j < data.length; j++) data[pos + j] ^= block[j];
  }
  return data.toString('utf8');
}
function checkedEndpoint(s: string) {
  const v = z.string().url().parse(s);
  const url = new URL(v);
  const allowed = new Set([
    'api.deepseek.com',
    'dashscope.aliyuncs.com',
    'api.openai.com',
    ...(env.ALLOWED_PROVIDER_HOSTS || '').split(',').filter(Boolean),
  ]);
  check(
    url.protocol === 'https:' &&
      allowed.has(url.host) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
    422,
    '请选用已配置的服务地址',
  );
  return v.replace(/\/+$/, '');
}
function view(raw: Record<string, any>, internal = false) {
  const out: Record<string, any> = {};
  for (const n of names) {
    const v = raw[n];
    if (!v) continue;
    const { provider, baseUrl, model, voice, useInPilot } = v;
    out[n] = { provider, baseUrl, model, voice, useInPilot, apiKeySet: !!v.apiKey };
    if (internal && v.apiKey) out[n].apiKey = open(v.apiKey);
  }
  return out;
}
async function load(id: string) {
  return (await one(sql`select config from public.user_model_config where user_id=${id}`))?.config || {};
}
@Controller('api/v1')
export class Models {
  @Get('users/me/model-config') async show(@Req() r: Request) {
    return view(await load((await current(r)).id));
  }
  @Put('users/me/model-config') async save(@Req() r: Request) {
    browser(r, true);
    const u = await current(r),
      input = configuration.parse(r.body);
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${u.id}))`);
      const raw =
        (
          await one(
            sql`select config from public.user_model_config where user_id=${u.id} for update`,
            tx,
          )
        )?.config || {};
      for (const n of names) {
        const patch = input[n];
        if (!patch || !Object.keys(patch).length) continue;
        const old = raw[n] || {};
        const value = { ...old, ...patch, apiKey: patch.apiKey ? seal(patch.apiKey) : old.apiKey };
        if (value.baseUrl) value.baseUrl = checkedEndpoint(value.baseUrl);
        if (!patch.apiKey && old.apiKey)
          check(
            (value.baseUrl || '') === (old.baseUrl || '').replace(/\/+$/, '') &&
              value.provider === old.provider,
            422,
            '修改服务地址或供应商需要重新填写密钥',
          );
        check(
          value.apiKey &&
            (n !== 'llm' || (value.baseUrl && value.model)) &&
            (n !== 'tts' || value.provider),
          422,
          '请补全个人模型配置',
        );
        raw[n] = value;
      }
      await tx.execute(
        sql`insert into public.user_model_config(user_id,config,updated_at)values(${u.id},${JSON.stringify(raw)}::jsonb,now()) on conflict(user_id) do update set config=excluded.config,updated_at=now()`,
      );
      return view(raw);
    });
  }
  @Delete('users/me/model-config') async clear(@Req() r: Request) {
    browser(r, true);
    const u = await current(r);
    await db.execute(sql`delete from public.user_model_config where user_id=${u.id}`);
    return { cleared: true };
  }
  @Get('internal/user/:id/model-config') async read(@Req() r: Request) {
    service(r);
    const user = await identity(undefined, uuid.parse(r.params.id));
    return view(await load(user.id), true);
  }
  @Get('internal/worker/:id/model-config') async worker(@Req() r: Request) {
    check(env.PILOT_MODEL_SERVICE_KEY && same(r.headers['x-pilot-key'], env.PILOT_MODEL_SERVICE_KEY));
    const u = await identity(undefined, uuid.parse(r.params.id));
    const { llm } = await load(u.id);
    if (!llm?.useInPilot) return {};
    return { model: llm.model, baseUrl: checkedEndpoint(llm.baseUrl), apiKey: open(llm.apiKey) };
  }
}
