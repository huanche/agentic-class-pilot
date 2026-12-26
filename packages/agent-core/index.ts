import { Agent, type StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, Type, type AssistantMessage } from '@earendil-works/pi-ai';
import { one, db, sql, all } from '../database/index';
import { userProvider, receipt } from '../model-provider/index';
import type { Task } from '../database/schema';
import { teacherHarness } from '../teacher-harness/index';
import { studentHarness } from '../student-harness/index';
import { Failure } from '../contracts/index';
const simulated: StreamFn = (model, ctx) => {
  const stream = createAssistantMessageEventStream();
  const tool = ctx.tools?.[0];
  const first = !!tool && ctx.messages.at(-1)?.role === 'user';
  const text = '请结合本页示例，用自己的话概括关键步骤，再说明为什么这样做。';
  const msg: AssistantMessage = {
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      totalTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    content: first
      ? [{ type: 'toolCall', id: 'context', name: tool.name, arguments: {} }]
      : [{ type: 'text', text }],
    stopReason: first ? 'toolUse' : 'stop',
  };
  stream.push({ type: 'start', partial: msg });
  if (!first) stream.push({ type: 'text_delta', partial: msg, delta: text, contentIndex: 0 });
  stream.push({ type: 'done', reason: first ? 'toolUse' : 'stop', message: msg });
  stream.end();
  return stream;
};
export async function runAgent(
  t: Task,
  signal: AbortSignal,
  report: (kind: string, data: unknown) => Promise<void>,
) {
  const harness = await (t.type === 'student' ? studentHarness(t) : teacherHarness(t));
  const session = await one(db, sql`select summary from conversation where id=${t.resource_id}`);
  const rows = await all(
    db,
    sql`select * from message where session_id=${t.resource_id} order by seq desc,role asc limit 13`,
  );
  const prompt = rows
    .reverse()
    .map((r) => r.role + ' ' + r.body)
    .join('\n')
    .slice(-9000);
  const grant =
    t.type === 'teacher'
      ? await one(
          db,
          sql`select operation->>'kind' kind from teacher_grant where task_id=${t.id} and consumed_at is null`,
        )
      : null;
  const p = await userProvider(t, process.env[t.type.toUpperCase() + '_PROVIDER'] || 'default');
  return receipt(t, 'dialog', p.name, p.model.id, async (key) => {
    let requested = false;
    const authorized = grant
      ? [
          {
            name: 'prepare_authorized_operation',
            label: '执行教师确认的操作',
            description: '仅准备本次已由教师确认的' + grant.kind + '任务，参数不可修改。',
            parameters: Type.Object({}),
            execute: async () => {
              signal.throwIfAborted();
              requested = true;
              return {
                content: [{ type: 'text' as const, text: '已准备任务，待本轮提交。' }],
                details: {},
              };
            },
          },
        ]
      : [];
    const agent = new Agent({
      initialState: {
        model: p.model,
        thinkingLevel: 'off',
        systemPrompt:
          harness.system +
          (grant
            ? '本轮教师已明确授权 ' + grant.kind + '，请调用 prepare_authorized_operation 工具一次。'
            : '本轮仅提供建议，无权修改课程。') +
          '\n历史摘要 ' +
          session.summary +
          '\n课程上下文 ' +
          JSON.stringify(harness.data).slice(0, 4500),
        tools: [
          ...authorized,
          {
            name: harness.name,
            label: harness.description,
            description: harness.description,
            parameters: Type.Object({}),
            execute: async () => ({
              content: [{ type: 'text', text: JSON.stringify(harness.data).slice(0, 4500) }],
              details: {},
            }),
          },
        ],
      },
      getApiKey: () => p.apiKey || 'mock',
      ...(p.name === 'mock' ? { streamFn: simulated } : {}),
      sessionId: key,
      toolExecution: 'sequential',
    });
    const stop = () => agent.abort();
    signal.addEventListener('abort', stop);
    let text = '',
      buffer = '',
      tokens = 0,
      turns = 0;
    const off = agent.subscribe(async (event) => {
      if (event.type === 'tool_execution_start') await report('tool', { tool: event.toolName });
      if (event.type === 'turn_start' && ++turns > 4) agent.abort();
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        buffer += event.assistantMessageEvent.delta;
        if (buffer.length >= 120) {
          await report('delta', { text: buffer });
          buffer = '';
        }
      }
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        tokens += event.message.usage.totalTokens;
        text = event.message.content.map((x) => (x.type === 'text' ? x.text : '')).join('');
      }
    });
    try {
      signal.throwIfAborted();
      await agent.prompt(prompt);
      signal.throwIfAborted();
      if (!text || agent.state.errorMessage) throw new Failure('MODEL_RESPONSE');
      if (buffer) await report('delta', { text: buffer });
      return {
        value: {
          text,
          requested,
          summary: (session.summary + ' ' + prompt.slice(-600) + ' ' + text.slice(0, 400)).slice(-1800),
        },
        tokens,
      };
    } finally {
      off();
      signal.removeEventListener('abort', stop);
      agent.reset();
    }
  });
}
