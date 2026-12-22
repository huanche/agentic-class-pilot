import 'dotenv/config';
import { z } from 'zod';
import { resolve } from 'node:path';
const env = process.env;
function required(name: string) {
  const value = env[name];
  if (!value) throw new Error('Missing ' + name);
  return value;
}
const number = (key: string, fallback: number, max = 600000) =>
  z.coerce
    .number()
    .int()
    .min(1)
    .max(max)
    .parse(env[key] || fallback);
export const queues = ['teacher-agent', 'student-agent', 'courseware', 'tts', 'video-render'] as const;
export type QueueName = (typeof queues)[number];
export const profile = z.enum(['dev', 'test', 'production']).parse(env.PILOT_ENV || 'dev');
export const prefix = 'pilot-' + profile;
export const config = {
  url: required('DATABASE_URL'),
  redis: new URL(required('REDIS_URL')),
  port: number('API_PORT', 3411, 65535),
  root: resolve(env.STORAGE_ROOT || '.runtime/files'),
  lease: number('LEASE_MS', 30000),
  timeout: number('TASK_TIMEOUT_MS', 180000, 3600000),
  poll: number('RELAY_MS', 500),
  attempts: number('TASK_ATTEMPTS', 3, 10),
  global: number('VIDEO_RENDER_GLOBAL_CONCURRENCY', 2, 2),
  concurrency: {
    'teacher-agent': number('TEACHER_AGENT_CONCURRENCY', 3, 100),
    'student-agent': number('STUDENT_AGENT_CONCURRENCY', 20, 200),
    courseware: number('COURSEWARE_CONCURRENCY', 2, 20),
    tts: number('TTS_CONCURRENCY', 4, 50),
    'video-render': number('VIDEO_RENDER_CONCURRENCY', 2, 2),
  },
  provider: env.MODEL_PROVIDER || 'mock',
  revision: env.PILOT_REVISION || 'local',
};
if (!config.redis.password || !/^rediss?:$/.test(config.redis.protocol))
  throw new Error('Authenticated Redis required');
if (profile === 'production' && config.provider === 'mock')
  throw new Error('Mock disabled in production');
