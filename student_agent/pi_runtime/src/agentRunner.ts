import { Agent, type AgentTool } from '@earendil-works/pi-agent-core';
import type { Model } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/compat';

export type Emit = (event: string, data: object) => void;
export type ModelCallLogger = (fields: { model: string; durationMs: number; outcome: 'success' | 'failure' | 'cancelled' }) => void;
type ErrorCode = 'MODEL_TIMEOUT' | 'MODEL_UNAVAILABLE' | 'INVALID_ACTION' | 'INVALID_PAYLOAD';

export class TurnError extends Error {
  constructor(readonly code: ErrorCode, detail: string) {
    super(detail);
  }
}

export function budget(configured: string | undefined, maximum: number) {
  const value = Number(configured);
  return Number.isInteger(value) && value > 0 ? Math.min(value, maximum) : maximum;
}

export async function generateReply(
  systemPrompt: string,
  context: object,
  tools: AgentTool[],
  emit: Emit,
  debug: boolean,
  signal?: AbortSignal,
  logModelCall?: ModelCallLogger,
) {
  const env = process.env;
  const thinking = env.STUDENT_AGENT_ENABLE_THINKING === '1' || env.STUDENT_AGENT_ENABLE_THINKING === 'true';
  const id = env.STUDENT_AGENT_MODEL || env.LLM_MODEL || env.AGENT_LLM_MODEL || 'deepseek-v4-flash';
  const model: Model<'openai-completions'> = {
    id, name: id, api: 'openai-completions', provider: 'openai',
    baseUrl: env.STUDENT_AGENT_BASE_URL || env.LLM_BASE_URL || env.AGENT_LLM_BASE_URL || 'https://api.deepseek.com/v1',
    input: ['text'], reasoning: thinking, contextWindow: 128000, maxTokens: 8192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { maxTokensField: 'max_tokens' },
  };
  const apiKey = env.STUDENT_AGENT_API_KEY || env.LLM_API_KEY || env.AGENT_LLM_API_KEY;
  let calls = 0;
  let requestTimeout: AbortSignal | undefined;
  let guardFailure: TurnError | undefined;
  const agent = new Agent({
    initialState: { model, systemPrompt, tools },
    getApiKey: () => apiKey,
    toolExecution: 'sequential',
    streamFn: async (selectedModel, requestContext, options) => {
      if (++calls > 6) {
        guardFailure = new TurnError('MODEL_UNAVAILABLE', '教学模型调用次数超过上限');
        throw guardFailure;
      }
      requestTimeout = AbortSignal.timeout(budget(env.PI_RUNTIME_MODEL_TIMEOUT_MS, 35000));
      const signals = [requestTimeout, ...(options?.signal ? [options.signal] : []), ...(signal ? [signal] : [])];
      const start = performance.now();
      const stream = await streamSimple(selectedModel, requestContext, {
        ...options, signal: AbortSignal.any(signals), maxRetries: 0,
      });
      if (logModelCall) {
        void stream.result().then((result) => {
          const outcome = signal?.aborted && signal.reason?.name === 'AbortError' ? 'cancelled' :
            result.stopReason === 'error' || result.stopReason === 'aborted' ? 'failure' : 'success';
          logModelCall({ model: id, durationMs: Math.round(performance.now() - start), outcome });
        });
      }
      return stream;
    },
    onPayload: (payload) => ({
      ...(payload as Record<string, unknown>),
      parallel_tool_calls: false,
      thinking: { type: thinking ? 'enabled' : 'disabled' },
    }),
  });

  let currentTextLength = 0;
  const abort = () => agent.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', abort, { once: true });
  const unsubscribe = agent.subscribe((event) => {
    if (event.type === 'message_start' && event.message.role === 'assistant') {
      currentTextLength = 0;
    }
    if (event.type !== 'message_update' || signal?.aborted) return;
    const update = event.assistantMessageEvent;
    if (update.type === 'text_delta') {
      currentTextLength += update.delta.length;
      if (currentTextLength > 6000) {
        guardFailure = new TurnError('INVALID_PAYLOAD', '教学回复超出长度限制');
        agent.abort();
        return;
      }
      emit('text_delta', { delta: update.delta });
    } else if (debug && update.type === 'thinking_delta') {
      emit('debug_trace', { kind: 'thinking', payload: update.delta });
    }
  });
  try {
    await agent.prompt(JSON.stringify(context));
  } finally {
    unsubscribe();
    signal?.removeEventListener('abort', abort);
  }

  signal?.throwIfAborted();
  if (guardFailure) throw guardFailure;
  if (requestTimeout?.aborted) throw new TurnError('MODEL_TIMEOUT', '教学模型请求超时');
  const final = agent.state.messages.at(-1);
  if (final?.role !== 'assistant' || final.stopReason === 'error' || final.stopReason === 'aborted') {
    throw new TurnError('MODEL_UNAVAILABLE', '教学模型暂不可用');
  }
  const reply = final.content.map((part) => part.type === 'text' ? part.text : '').join('').trim();
  if (final.stopReason !== 'stop' || !reply || reply.length > 6000) {
    throw new TurnError('INVALID_PAYLOAD', '教学回复不完整、为空或超出长度限制');
  }
  return reply;
}
