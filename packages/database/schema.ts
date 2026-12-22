import { pgSchema, uuid, text, integer, timestamp, jsonb } from 'drizzle-orm/pg-core';
import type { Kind, State, Page } from '../contracts/index';
import type { QueueName } from '../config/index';
const pilot = pgSchema('pilot');
export const tasks = pilot.table('task', {
  id: uuid().primaryKey(),
  type: text().$type<Kind>().notNull(),
  queue: text().$type<QueueName>().notNull(),
  user_id: uuid().notNull(),
  tenant_id: uuid().notNull(),
  course_id: uuid().notNull(),
  resource_id: uuid().notNull(),
  resource_version: integer().notNull(),
  input_hash: text().notNull(),
  idempotency_key: text().notNull(),
  execution_version: integer().notNull(),
  token: uuid(),
  priority: integer().notNull(),
  status: text().$type<State>().notNull(),
  progress: integer().notNull(),
  attempts: integer().notNull(),
  error_code: text(),
  result: jsonb(),
  created_at: timestamp({ withTimezone: true }).notNull(),
  started_at: timestamp({ withTimezone: true }),
  finished_at: timestamp({ withTimezone: true }),
  lease_until: timestamp({ withTimezone: true }),
  checked_at: timestamp({ withTimezone: true }).notNull(),
});
export type Task = typeof tasks.$inferSelect;
export const pages = pilot.table('page', {
  id: uuid().primaryKey(),
  draft_id: uuid().notNull(),
  n: integer().notNull(),
  revision: integer().notNull(),
  spec: jsonb(),
  content: jsonb().$type<Page>(),
  audio_id: uuid(),
  video_id: uuid(),
  captions: jsonb(),
});
