import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { budget, TurnError } from './agentRunner.js';
import { runTurn, type TurnInput } from './continuousDialogue.js';

const host = process.env.PI_RUNTIME_HOST || '127.0.0.1';
const port = Number(process.env.PI_RUNTIME_PORT || 0);
const token = process.env.PI_RUNTIME_TOKEN;
const active = new Map<string, AbortController>();

function key(sessionId: string, commandId: string) {
  return JSON.stringify([sessionId, commandId]);
}

function json(response: ServerResponse, status: number, body: object) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function read(request: IncomingMessage): Promise<TurnInput> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as TurnInput;
  if (!input || typeof input.commandId !== 'string' || !input.commandId ||
      typeof input.sessionId !== 'string' || !input.sessionId ||
      !Array.isArray(input.messages) || !Array.isArray(input.dialogue?.points)) {
    throw new Error('Invalid turn payload');
  }
  return input;
}

const server = createServer(async (request, response) => {
  const incomingId = request.headers['x-request-id'];
  const requestId = typeof incomingId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(incomingId) ? incomingId : randomUUID();
  response.setHeader('X-Request-Id', requestId);
  const method = request.method;
  const path = request.url?.split('?')[0];
  const abortPath = path?.match(/^\/v1\/turns\/([^/]+)\/abort$/);
  const route = abortPath ? '/v1/turns/{commandId}/abort' :
    path === '/health' || path === '/v1/turns/stream' ? path : undefined;
  const start = performance.now();
  let sessionId = request.headers['x-session-id'];
  let commandId = request.headers['x-command-id'];
  let outcome: 'success' | 'failure' | 'cancelled' = 'success';
  function log(event: string, level: string, fields: object) {
    process.stdout.write(JSON.stringify({
      ts: new Date().toISOString(), level, service: 'student-agent', event,
      request_id: requestId, session_key: sessionId, detail: { command_id: commandId }, ...fields,
    }) + '\n');
  }
  response.once('finish', () => {
    const status = response.statusCode;
    log('http.request.completed', outcome === 'failure' || status >= 500 ? 'error' : 'info', {
      method, path: route, route, status_code: status, duration_ms: Math.round(performance.now() - start),
      outcome: status >= 500 ? 'failure' : outcome,
    });
  });
  if (!token || request.headers['x-pi-runtime-token'] !== token) {
    return json(response, 403, { detail: 'Forbidden' });
  }
  if (request.method === 'GET' && request.url === '/health') {
    return json(response, 200, { ok: true });
  }
  if (request.method === 'POST' && abortPath) {
    let commandId: string;
    try {
      commandId = decodeURIComponent(abortPath[1]);
    } catch {
      return json(response, 400, { detail: 'Invalid command ID' });
    }
    const controller = typeof sessionId === 'string' ? active.get(key(sessionId, commandId)) : undefined;
    controller?.abort();
    return json(response, 200, { ok: true, aborted: Boolean(controller) });
  }
  if (request.method !== 'POST' || request.url !== '/v1/turns/stream') {
    return json(response, 404, { detail: 'Unknown runtime endpoint' });
  }

  let input: TurnInput;
  try {
    input = await read(request);
  } catch {
    return json(response, 400, { detail: 'Invalid turn payload' });
  }
  sessionId = input.sessionId;
  commandId = input.commandId;
  const activeKey = key(input.sessionId, input.commandId);
  if (active.has(activeKey)) {
    return json(response, 409, { detail: 'Turn already running' });
  }

  const controller = new AbortController();
  const timeout = AbortSignal.timeout(budget(process.env.PI_RUNTIME_TURN_TIMEOUT_MS, 90000));
  const signal = AbortSignal.any([controller.signal, timeout]);
  active.set(activeKey, controller);
  response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
  response.flushHeaders();
  const emit = (event: string, data: object) => {
    if (!response.destroyed && !response.writableEnded) {
      response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };
  try {
    const changes = await runTurn(input, emit, signal, (call) => {
      log('llm.call.completed', call.outcome === 'failure' ? 'error' : 'info', {
        duration_ms: call.durationMs, outcome: call.outcome, detail: { command_id: commandId, model: call.model },
      });
    });
    signal.throwIfAborted();
    emit('turn_result', { changes });
  } catch (error) {
    if (controller.signal.aborted && signal.reason === controller.signal.reason) {
      outcome = 'cancelled';
      emit('turn_aborted', { reason: 'aborted' });
    } else {
      const failure = timeout.aborted ? new TurnError('MODEL_TIMEOUT', '教学回合超时') :
        error instanceof TurnError ? error : new TurnError('MODEL_UNAVAILABLE', '教学运行时暂不可用');
      outcome = 'failure';
      emit('turn_error', { code: failure.code, detail: failure.message, retryable: true });
    }
  } finally {
    active.delete(activeKey);
    response.end();
  }
});

server.listen(port, host, () => {
  const address = server.address();
  process.stdout.write(JSON.stringify({
    event: 'pi_runtime_ready', host, port: typeof address === 'object' && address ? address.port : port,
  }) + '\n');
});
