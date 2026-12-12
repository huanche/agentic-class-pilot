import { createServer } from 'node:http';

export async function fakeModel(t, handle) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    requests.push(payload);
    handle(res, payload, requests.length);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { url: 'http://127.0.0.1:' + server.address().port + '/v1', requests };
}

export function sendModelStream(res, deltas, stop = 'stop') {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  const write = (delta, finish_reason = null) => {
    const frame = { id: 'fake-completion', model: 'fake-model', object: 'chat.completion.chunk',
      created: 1, choices: [{ index: 0, delta, finish_reason }] };
    res.write('data: ' + JSON.stringify(frame) + '\n\n');
  };
  for (const delta of deltas) write(delta);
  write({}, stop);
  res.end('data: [DONE]\n\n');
}

export function toolDelta(name, args, id = 'call_fake') {
  return { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}

export function parseEvents(sse) {
  return sse.trim().split('\n\n').map((frame) => {
    const [event, data] = frame.split('\n');
    return { event: event.slice(7), data: JSON.parse(data.slice(6)) };
  });
}

export function point(id, requirements = ['A'], status = 'unseen') {
  return { id, title: id, type: 'memory', details: { requiredElements: requirements }, status,
    requirements: requirements.map((text, index) => ({ id: 'r' + (index + 1), text, status: 'unconfirmed' })),
    evidence: '', assessment_history: [], known_parts: [], gaps: [] };
}

export function turn(dialogue = {}, overrides = {}) {
  return {
    sessionId: 'session', commandId: 'command', kind: 'start_discussion', phase: 'video',
    dialogue: { dialogue_version: 1, flow_version: 4, cards_version: 1, mastery_version: 1, stage: 'recall',
      points: [point('p')], ...dialogue },
    messages: [], ...overrides,
  };
}
