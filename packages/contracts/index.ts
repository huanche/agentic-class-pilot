import { z } from 'zod';
export const stages = ['学习', '复述', '巩固', '讨论', '总结', '课后', '完成'] as const;
export const modes = ['高保真', 'AI 课件', '高保真（测试）', 'AI 课件（测试）'] as const;
export const levels = ['掌握', '熟悉', '了解'] as const;
export const status = [
  'pending_dispatch',
  'queued',
  'running',
  'retry_wait',
  'waiting_approval',
  'cancel_requested',
  'cancelled',
  'succeeded',
  'failed',
] as const;
export type State = (typeof status)[number];
export const kinds = ['outline', 'page', 'tts', 'video', 'thumbnail', 'teacher', 'student'] as const;
export type Kind = (typeof kinds)[number];
export const id = z.string().uuid(),
  key = z.string().trim().min(8).max(160),
  title = z.string().trim().min(1).max(200);
export const field = z.string().trim().min(1).max(16000);
export const line = z.object({
  title,
  level: z.enum(levels),
  quiz: z.boolean(),
  page: z.number().int().positive(),
  goal: z.string().max(1000).optional(),
});
export const request = z
  .object({
    courseId: id,
    materialId: id,
    title,
    mode: z.enum(modes),
    overview: field,
    model: z.enum(['default', 'deepseek', 'qwen', 'compatible']).default('default'),
  })
  .strict();
export const examination = z
  .object({
    question: title,
    options: z.array(title).min(2).max(6),
    answer: z.number().int().min(0),
    explanation: field,
  })
  .refine((q) => q.answer < q.options.length && new Set(q.options).size === q.options.length);
export type Outline = z.infer<typeof line>;
export type Draft = z.infer<typeof request>;
export type Person = { id: string; role: 'admin' | 'teacher' | 'student'; tenant: string };
export type Click = { id: string; description: string; durationMs: number };
export type Source = { page: number; title: string; text: string; notes: string; clicks: Click[] };
export type Segment = { id: string; text: string; label: string; delay: number };
export type Page = {
  title: string;
  segments: Segment[];
  quiz?: z.infer<typeof examination>;
  native: boolean;
  page: number;
};
export class Failure extends Error {
  constructor(
    public code: string,
    public retryable = false,
    public http = 409,
  ) {
    super(code);
  }
}
export function requireThat(value: unknown, code = 'FORBIDDEN', http = 403): asserts value {
  if (!value) throw new Failure(code, false, http);
}
