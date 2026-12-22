import { z } from 'zod';
import { hash } from '../database/index';
import type { Task } from '../database/schema';
import { Failure } from '../contracts/index';
import { receipt } from './index';
/** Optional, explicitly configured OpenAI-compatible retrieval adapter. */
export async function embed(t: Task, input: string[], signal: AbortSignal) {
  const model = process.env.EMBEDDING_MODEL,
    base = process.env.EMBEDDING_BASE_URL,
    key = process.env.EMBEDDING_API_KEY;
  if (!model || !base || !key) throw new Failure('EMBEDDING_NOT_CONFIGURED');
  const texts = z.array(z.string().min(1).max(4096)).min(1).max(32).parse(input);
  return receipt(t, 'embed-' + hash(texts), 'embedding', model, async (receiptKey) => {
    const res = await fetch(base.replace(/\/$/, '') + '/embeddings', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + key,
        'Idempotency-Key': receiptKey,
      },
      body: JSON.stringify({ model, input: texts }),
      signal,
    });
    if (res.status === 429) throw new Failure('RATE_LIMIT', true);
    if (res.status === 401 || res.status === 403) throw new Failure('BAD_MODEL_KEY');
    if (!res.ok) throw new Failure('EMBEDDING_ERROR');
    const out = z
      .object({
        data: z
          .array(
            z.object({
              index: z.number().int(),
              embedding: z.array(z.number().finite()).min(1).max(16384),
            }),
          )
          .length(texts.length),
        usage: z.object({ total_tokens: z.number().int().nonnegative() }).optional(),
      })
      .parse(await res.json());
    out.data.sort((a, b) => a.index - b.index);
    if (out.data.some((v, i) => v.index !== i || v.embedding.length !== out.data[0].embedding.length))
      throw new Failure('INVALID_EMBEDDINGS');
    return { value: out.data.map((d) => d.embedding), tokens: out.usage?.total_tokens || 0 };
  });
}
