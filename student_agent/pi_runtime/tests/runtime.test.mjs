import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fakeModel, parseEvents, point, sendModelStream, toolDelta, turn } from "./fake-model.mjs";

const token = "local-test-token";

async function runtime(t, env = {}, args = ["dist/server.js"]) {
  const child = spawn(process.execPath, args, {
    env: { ...process.env, PI_RUNTIME_HOST: "127.0.0.1", PI_RUNTIME_PORT: "0",
      PI_RUNTIME_TOKEN: token, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (part) => { stderr += part; });
  const stdout = createInterface({ input: child.stdout });
  const line = await Promise.race([
    once(stdout, "line").then(([line]) => line),
    exited.then(() => assert.fail(`runtime exited before handshake: ${stderr}`)),
  ]);
  const ready = JSON.parse(line);
  return {
    ready,
    url: `http://${ready.host}:${ready.port}`,
    request(path, options = {}) {
      return fetch(`http://${ready.host}:${ready.port}${path}`, {
        ...options, headers: { "X-Pi-Runtime-Token": token, ...options.headers },
      });
    },
  };
}

test("first stdout line announces the bound dynamic port and health is ready", async (t) => {
  const app = await runtime(t);
  assert.deepEqual(app.ready, { event: "pi_runtime_ready", host: "127.0.0.1", port: app.ready.port });
  assert.ok(Number.isInteger(app.ready.port) && app.ready.port > 0);
  const response = await app.request("/health");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});


function requestContext(request) {
  const content = request.messages.at(-1).content;
  return JSON.parse(typeof content === "string" ? content : content[0].text);
}

function streamTurn(app, input) {
  const response = app.request('/v1/turns/stream', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const events = response.then(async (res) => {
    assert.equal(res.status, 200);
    return parseEvents(await res.text());
  });
  events.response = response;
  return events;
}

test("streams only tutor text and gates raw traces", async (t) => {
  const privateReasoning = 'SECRET_THINKING';
  const privateExplanation = 'SECRET_EXPLANATION';
  const model = await fakeModel(t, (res, _payload, number) => {
    if (number % 2 === 1) {
      sendModelStream(res, [
        { reasoning_content: privateReasoning },
        toolDelta('show_question_card', {
          questions: [{ prompt: 'Choose A.', options: ['A', 'B'], answer: 0, explanation: privateExplanation }],
        }),
      ], 'tool_calls');
      return;
    }
    sendModelStream(res, [{ content: '请选择。' }]);
  });
  const app = await runtime(t, { STUDENT_AGENT_BASE_URL: model.url, STUDENT_AGENT_API_KEY: 'fake-key',
    STUDENT_AGENT_ENABLE_THINKING: 'false' });
  const ordinary = await streamTurn(app, turn());
  assert.deepEqual(ordinary.map(({ event }) => event), ['tool_card', 'text_delta', 'turn_result']);
  assert.deepEqual(ordinary[1].data, { delta: '请选择。' });
  assert.ok(!JSON.stringify(ordinary.slice(0, -1)).includes('SECRET_'));
  const card = ordinary[0].data.card;
  assert.equal(card.kind, 'question_card');
  assert.deepEqual(card.group.results, {});
  assert.ok(!Object.hasOwn(card.group.questions[0], 'answer'));
  const changes = ordinary.at(-1).data.changes;
  assert.equal(changes.dialogue.question_groups[0].questions[0].explanation, privateExplanation);
  assert.equal(changes.messages.at(-1).cardId, card.cardId);
  assert.deepEqual(changes.messages.at(-1).toolCards, [card]);
  const debug = await streamTurn(app, turn({}, { debugTrace: true }));
  const traces = debug.filter(({ event }) => event === 'debug_trace').map(({ data }) => data);
  assert.deepEqual(traces.map(({ kind }) => kind), ['thinking', 'tool_call', 'tool_result']);
  assert.equal(traces[0].payload, privateReasoning);
  assert.equal(traces[1].payload.questions[0].explanation, privateExplanation);
  assert.equal(traces[2].toolName, 'show_question_card');
  assert.equal(typeof traces[2].durationMs, 'number');
  assert.ok(model.requests.every((request) => request.thinking.type === 'disabled' && request.parallel_tool_calls === false));
});

test("grades the original card before generation and accepts only current independent answers as evidence", async (t) => {
  const original = {
    id: 'legacy-card', point_id: 'p', phase: 'discussion',
    questions: [
      { id: 'q1', prompt: 'Previously graded', options: ['A', 'B'], answer: 0, explanation: 'Old explanation' },
      { id: 'q2', prompt: 'Find A', options: ['A', 'B'], answer: 0, explanation: 'New explanation' },
      { id: 'q3', prompt: 'Find B', options: ['A', 'B'], answer: 1, explanation: 'Hidden explanation' },
    ],
    results: { q1: { choice: 0, answer: 0, correct: true, explanation: 'Old explanation' } },
  };
  const assessment = (ids, missing = [], id = 'r1') => ({
    assessments: [{ requirement_id: id, question_ids: ids, justification: 'Evidence scope', unproven_parts: missing }],
  });
  const model = await fakeModel(t, (res, payload, number) => {
    if (number === 1) {
      sendModelStream(res, [toolDelta('assess_card_evidence', assessment(['q1']), 'wrong')], 'tool_calls');
    } else if (number === 2) {
      sendModelStream(res, [toolDelta('assess_card_evidence', assessment(['q2'], ['位置'], 'r2'), 'partial')], 'tool_calls');
    } else if (number === 3) {
      sendModelStream(res, [toolDelta('assess_card_evidence', assessment(['q2']), 'valid')], 'tool_calls');
    } else {
      sendModelStream(res, [{ content: '已看出你理解 A。' }]);
    }
  });
  const app = await runtime(t, { STUDENT_AGENT_BASE_URL: model.url, STUDENT_AGENT_API_KEY: 'fake-key' });
  const input = turn({ points: [point('p', ['A', '操作和位置'])], question_groups: [original] },
    { phase: 'discussion', kind: 'submit_answer', payload: { cardId: original.id, answers: { q2: 0 } } });
  const events = await streamTurn(app, input);
  assert.deepEqual(events.map(({ event }) => event), ['tool_card', 'tool_card', 'text_delta', 'turn_result']);
  const graded = events[0].data.card;
  assert.equal(graded.cardId, original.id);
  assert.equal(graded.group.results.q2.explanation, 'New explanation');
  assert.ok(!Object.hasOwn(graded.group.results, 'q3'));
  assert.ok(!JSON.stringify(graded).includes('Hidden explanation'));
  const request = model.requests[0];
  assert.ok(!JSON.stringify(request).includes('Hidden explanation'));
  assert.ok(!JSON.stringify(request).includes('New explanation'));
  assert.deepEqual(requestContext(request).card_result.eligible_question_ids, ['q2']);
  const changes = events.at(-1).data.changes;
  const evidence = changes.dialogue.points[0].requirements[0];
  assert.deepEqual(evidence.evidenceRefs, [{ cardId: original.id, questionId: 'q2' }]);
  assert.deepEqual(evidence.sources, [{ turn: 1, quote: 'Find A：选择 A' }]);
  assert.equal(changes.dialogue.points[0].requirements[1].status, 'unconfirmed');
  assert.deepEqual(changes.dialogue.points[0].assessment_history, [
    { stage: 'recall', result: 'partial', studentText: 'Find A：选择 A', evidence: 'Find A：选择 A' },
  ]);
  assert.equal(changes.messages.at(-1).cardId, original.id);
  assert.deepEqual(changes.messages.at(-1).toolCards[0], graded);
});

test("records cumulative student provenance, rejects assistant and invented quotes, skips only when requested", async (t) => {
  const record = (sources) => ({
    confirmations: [{ point_id: 'p', requirement_id: 'r1', sources }],
  });
  const model = await fakeModel(t, (res, payload, number) => {
    if (number === 1) {
      sendModelStream(res, [toolDelta('record_evidence', record([
        { message_id: 'assistant', quote: 'Teacher explanation' },
      ]), 'bad-author')], 'tool_calls');
    } else if (number === 2) {
      sendModelStream(res, [toolDelta('move_focus', { point_id: 'q', skip_quote: 'skip' }, 'forged-skip')], 'tool_calls');
    } else if (number === 3) {
      sendModelStream(res, [toolDelta('record_evidence', record([
        { message_id: 'earlier', quote: 'A' }, { message_id: 'latest', quote: 'B' },
      ]), 'combined')], 'tool_calls');
    } else if (number === 5) {
      sendModelStream(res, [toolDelta('move_focus', { point_id: null, skip_quote: '请跳过' }, 'real-skip')], 'tool_calls');
    } else {
      sendModelStream(res, [{ content: '继续。' }]);
    }
  });
  const app = await runtime(t, { STUDENT_AGENT_BASE_URL: model.url, STUDENT_AGENT_API_KEY: 'fake-key' });
  const snapshot = { points: [point('p', ['A and B']), { ...point('q'), skipped: true }, point('r')] };
  const messages = [{ role: 'student', text: 'A was chosen.', pointId: 'p', messageId: 'earlier' },
    { role: 'assistant', text: 'Teacher explanation', pointId: 'p', messageId: 'assistant' }];
  const activeTurn = turn(snapshot, { messages, kind: 'submit_answer', phase: 'discussion',
    studentMessageId: 'latest', payload: { text: 'Either way, B holds.' } });
  const events = await streamTurn(app, activeTurn);
  const cards = events.filter(({ event }) => event === 'tool_card').map(({ data }) => data.card);
  assert.deepEqual(cards.map(({ kind }) => kind), ['mastery_unlocked', 'focus_moved']);
  assert.equal(cards[1].toPointId, 'r');
  const changes = events.at(-1).data.changes;
  assert.deepEqual(changes.dialogue.points[0].requirements[0].evidenceRefs,
    [{ messageId: 'earlier', quote: 'A' }, { messageId: 'latest', quote: 'B' }]);
  assert.equal(changes.dialogue.points[0].requirements[0].studentText, 'A was chosen.\nEither way, B holds.');
  assert.deepEqual(changes.dialogue.points[0].assessment_history,
    [{ stage: 'recall', result: 'mastered', studentText: 'Either way, B holds.', evidence: 'B' }]);
  assert.deepEqual(changes.dialogue.points[2].assessment_history, []);
  const skip = await streamTurn(app, turn(changes.dialogue, {
    kind: 'submit_answer', phase: 'discussion', payload: { text: '请跳过' }, messages: changes.messages,
  }));
  const skipped = skip.at(-1).data.changes;
  assert.equal(skipped.dialogue.focus_id, null);
  assert.equal(skipped.dialogue.stage, 'wrapup');
  assert.equal(skipped.dialogue.points[2].skipped, true);
  assert.equal(skip[0].data.card.skipped, true);
  const next = await streamTurn(app, turn(skipped.dialogue, { kind: 'continue_after_class', phase: 'done',
    postclassStage: 'feedback', messages: skipped.messages }));
  assert.equal(next.at(-1).data.changes.dialogue.focus_id, 'r');
  assert.equal(next.at(-1).data.changes.postclassStage, 'remediation');
  assert.equal(next.at(-1).data.changes.feedback.points[2].skipped, true);
});

test("enforces per-model and total deadlines, length limits and upstream failures", async (t) => {
  const model = await fakeModel(t, (res, request) => {
    const context = requestContext(request);
    if (context.student_message === 'wait') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
    } else if (context.student_message === 'fail') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'provider-private-error' } }));
    } else {
      sendModelStream(res, [{ content: 'X'.repeat(6001) }]);
    }
  });
  const env = { STUDENT_AGENT_BASE_URL: model.url, STUDENT_AGENT_API_KEY: 'fake-key' };
  const app = await runtime(t, { ...env, PI_RUNTIME_MODEL_TIMEOUT_MS: '600' });
  const submit = (text) => turn({}, { kind: 'submit_answer', phase: 'discussion', payload: { text } });
  const requestTimeout = (await streamTurn(app, submit('wait'))).at(-1);
  assert.equal(requestTimeout.event, 'turn_error');
  assert.equal(requestTimeout.data.code, 'MODEL_TIMEOUT');
  assert.match(requestTimeout.data.detail, /模型请求/);
  const long = (await streamTurn(app, submit('long'))).at(-1);
  assert.equal(long.event, 'turn_error');
  assert.equal(long.data.code, 'INVALID_PAYLOAD');
  const upstream = (await streamTurn(app, submit('fail'))).at(-1);
  assert.equal(upstream.event, 'turn_error');
  assert.equal(upstream.data.code, 'MODEL_UNAVAILABLE');
  assert.ok(!JSON.stringify(upstream).includes('provider-private-error'));
  const total = await runtime(t, { ...env, PI_RUNTIME_TURN_TIMEOUT_MS: '600' });
  const turnTimeout = (await streamTurn(total, submit('wait'))).at(-1);
  assert.equal(turnTimeout.data.code, 'MODEL_TIMEOUT');
  assert.match(turnTimeout.data.detail, /回合/);
});

test("aborts commands only inside their owning session and accepts no unauthenticated request", async (t) => {
  const model = await fakeModel(t, (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.flushHeaders();
  });
  const app = await runtime(t, { STUDENT_AGENT_BASE_URL: model.url, STUDENT_AGENT_API_KEY: 'fake-key' });
  assert.equal((await fetch(app.url + '/health')).status, 403);
  assert.equal((await app.request('/v1/turns/stream', { method: 'POST', body: 'not JSON' })).status, 400);
  const id = 'same/command';
  const first = streamTurn(app, turn({}, { sessionId: 'one', commandId: id }));
  const second = streamTurn(app, turn({}, { sessionId: 'two', commandId: id }));
  await Promise.all([first.response, second.response]);
  const stop = async (session) => (await app.request('/v1/turns/' + encodeURIComponent(id) + '/abort', {
    method: 'POST', headers: { 'X-Session-Id': session },
  })).json();
  assert.deepEqual(await stop('wrong'), { ok: true, aborted: false });
  assert.deepEqual(await stop('one'), { ok: true, aborted: true });
  assert.deepEqual(await first, [{ event: 'turn_aborted', data: { reason: 'aborted' } }]);
  assert.deepEqual(await stop('one'), { ok: true, aborted: false });
  assert.deepEqual(await stop('two'), { ok: true, aborted: true });
  assert.deepEqual(await second, [{ event: 'turn_aborted', data: { reason: 'aborted' } }]);
});

test("assistance marks only pending questions and excludes them from future evidence", async (t) => {
  const card = {
    id: 'pending', point_id: 'p', phase: 'discussion',
    questions: [{ id: 'q1', prompt: 'Find A', options: ['A', 'B'], answer: 0, explanation: 'A is right' }],
    results: {},
  };
  const model = await fakeModel(t, (res, _payload, number) => {
    if (number === 1) {
      sendModelStream(res, [toolDelta('show_question_card', {
        questions: [{ prompt: 'Unexpected new card', options: ['A', 'B'], answer: 0, explanation: 'e' }],
      }, 'duplicate-card')], 'tool_calls');
    } else if (number === 2) {
      sendModelStream(res, [toolDelta('mark_card_assisted', { question_ids: ['unknown'] }, 'wrong-id')], 'tool_calls');
    } else if (number === 3) {
      sendModelStream(res, [toolDelta('mark_card_assisted', { question_ids: ['q1'] }, 'correct-id')], 'tool_calls');
    } else if (number === 4) {
      sendModelStream(res, [toolDelta('show_question_card', {}, 'redisplay')], 'tool_calls');
    } else {
      sendModelStream(res, [{ content: '再看题目。' }]);
    }
  });
  const app = await runtime(t, { STUDENT_AGENT_BASE_URL: model.url, STUDENT_AGENT_API_KEY: 'fake-key' });
  const assistance = await streamTurn(app, turn({ question_groups: [card] }, {
    phase: 'discussion', kind: 'submit_answer', payload: { text: '请给我一点提示' },
  }));
  const tools = assistance.filter(({ event }) => event === 'tool_card').map(({ data }) => data.card);
  assert.deepEqual(tools.map(({ kind }) => kind), ['card_assisted', 'question_card']);
  assert.deepEqual(tools[0].questionIds, ['q1']);
  assert.equal(tools[1].cardId, card.id);
  const state = assistance.at(-1).data.changes;
  assert.deepEqual(state.dialogue.question_groups[0].assisted_question_ids, ['q1']);
  assert.equal(state.dialogue.question_groups.length, 1);
  const graded = await streamTurn(app, turn(state.dialogue, {
    phase: 'discussion', kind: 'submit_answer', messages: state.messages,
    payload: { cardId: card.id, answers: { q1: 0 } },
  }));
  assert.equal(graded[0].data.card.group.results.q1.correct, true);
  const request = model.requests.at(-1);
  assert.deepEqual(requestContext(request).card_result.eligible_question_ids, []);
  assert.ok(!request.tools.some((tool) => tool.function.name === 'assess_card_evidence'));
  assert.equal(graded.at(-1).data.changes.dialogue.points[0].requirements[0].status, 'unconfirmed');
});

test("opens after class without resetting a cleared focus and stops after six model calls", async (t) => {
  const model = await fakeModel(t, (res, payload, number) => {
    if (number === 1) {
      sendModelStream(res, [{ content: '课后答疑。' }]);
      return;
    }
    sendModelStream(res, [toolDelta('move_focus', { point_id: null }, 'call_' + number)], 'tool_calls');
  });
  const app = await runtime(t, { STUDENT_AGENT_BASE_URL: model.url, STUDENT_AGENT_API_KEY: 'fake-key',
    STUDENT_AGENT_ENABLE_THINKING: 'true' });
  const before = turn({ focus_id: null, stage: 'wrapup', points: [point('p', ['A'], 'mastered')] }, {
    kind: 'continue_after_class', phase: 'done', postclassStage: 'feedback',
  });
  const open = (await streamTurn(app, before)).at(-1).data.changes;
  assert.equal(open.dialogue.focus_id, null);
  assert.equal(open.messages.at(-1).phase, 'postclass-open');
  assert.equal(open.postclassStage, 'open');
  assert.equal(model.requests[0].thinking.type, 'enabled');
  const events = await streamTurn(app, turn(open.dialogue, {
    phase: 'done', postclassStage: 'open', kind: 'postclass_answer', payload: { text: '我有问题' },
    messages: open.messages,
  }));
  assert.equal(model.requests.length, 7);
  assert.equal(events.at(-1).event, 'turn_error');
  assert.match(events.at(-1).data.detail, /次数/);
});
