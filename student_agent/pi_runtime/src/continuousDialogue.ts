import { randomUUID } from 'node:crypto';
import type { AgentTool, AgentToolParams } from '@earendil-works/pi-agent-core';
import { obj, str, opt, arr, int, nullable } from '@earendil-works/pi-schema';
import { generateReply, TurnError, type Emit, type ModelCallLogger } from './agentRunner.js';
import { current, next_point, previous_point, can_skip_last, feedback } from './typedState.js';
import { apply, type EvidenceSource } from './requirements.js';
import { prepareGroup, publicGroup, type QuestionGroup } from './questionCards.js';
import { pendingCard, addCard, gradeSubmission } from './cardTeaching.js';

export const PROMPT = `你是本课的导师。围绕当前知识点（focus）主动开展教学，结合已有对话和学生的实际表现推进，帮助学生达到这个知识点的掌握要求。
收到题卡提交后，先判断这次作答证明了哪些掌握要求，能确认的先记录，再根据更新后的进度回复。
判定时只看题目要求学生作出的区分和学生实际选的内容。题卡解析和导师之前讲过的事实不算学生的作答。
如果因此进入下一个知识点，先反馈学生刚才证明了什么，再衔接新知识点的教学。
仍有缺口时，针对具体缺口给反馈或请学生解释；只有下一题能评估新的缺口或学生希望继续练习时才发新题。
不要向学生透露尚未提交的题卡的答案或解析。`;

type Requirement = { id: string; text: string; status: string; evidenceRefs?: EvidenceRef[]; studentText?: string; gap?: string };
type Point = {
  id: string; title: string; type: string; details?: unknown; status: string; skipped?: boolean;
  requirements: Requirement[]; assessment_history?: { stage: string; result: string; studentText: string; evidence: string }[];
  known_parts?: string[]; gaps?: string[]; evidence?: string; next_step?: string;
  open_issue?: unknown; since_progress?: unknown;
  recall_done?: boolean; reinforce_done?: boolean; reinforcement_required?: boolean; mastered_in?: string | null;
};
export type Dialogue = {
  points: Point[]; dialogue_version?: number; cards_version?: number; stage: string; focus_id?: string | null;
  review_point_id?: string | null; completion_reason?: string; reply?: string; current_task?: unknown;
  question_groups?: QuestionGroup[];
};
type Message = {
  role: string; text: string; pointId?: string | null; messageId?: string | null; phase?: string;
  cardId?: string; toolCards?: object[];
};
type EvidenceRef = { messageId: string; quote: string } | { cardId: string; questionId: string };
type EvidenceUpdate = {
  requirement_id: string; status: 'demonstrated'; evidence: string;
  evidenceRefs: EvidenceRef[]; sourceText: string; sources: EvidenceSource[];
};
export type TurnInput = {
  sessionId: string; commandId: string;
  kind: 'start_discussion' | 'submit_answer' | 'postclass_answer' | 'next_point' | 'previous_point' | 'continue_after_class';
  phase: 'video' | 'discussion' | 'done'; postclassStage?: string | null; dialogue: Dialogue; messages: Message[];
  studentMessageId?: string | null; payload?: { text?: string; cardId?: string; answers?: Record<string, number> };
  debugTrace?: boolean;
};

function pointContext(point: Point | null) {
  if (!point) return null;
  const { id, title, type, details, status, requirements } = point;
  return { id, title, type, details, status, requirements: requirements.map(({ id, text, status }) => ({ id, text, status })) };
}

function messageContext(messages: Message[]) {
  return messages.map((message) => ({
    message_id: message.messageId, role: message.role, text: message.text, point_id: message.pointId,
  }));
}

function recentHistory(messages: Message[], focus: Point | null, resuming: boolean) {
  const start = Math.max(0, messages.length - 24);
  const recent = new Set(messages.slice(start));
  const byPoint = new Map<string | null | undefined, Message[]>();
  for (const message of messages) {
    const history = byPoint.get(message.pointId) ?? [];
    history.push(message);
    byPoint.set(message.pointId, history);
  }
  if (focus) {
    for (const message of byPoint.get(focus.id)?.slice(-16) ?? []) recent.add(message);
  }
  if (resuming) {
    for (const history of byPoint.values()) {
      for (const message of history.slice(-6)) recent.add(message);
    }
  }
  return messages.filter((message) => recent.has(message));
}

function resumeTopic(dialogue: Dialogue, messages: Message[]) {
  const pending = new Map(dialogue.points.filter((point) => point.status !== 'mastered').map((point) => [point.id, point]));
  let latestChat: { sequence: number; point: Point | null } = { sequence: 0, point: null };
  const cardMentions = new Map<string, number>();
  for (const [index, message] of messages.entries()) {
    const point = message.pointId ? pending.get(message.pointId) : undefined;
    if (point && message.role === 'student') latestChat = { sequence: index + 1, point };
    if (message.cardId) cardMentions.set(message.cardId, index + 1);
  }
  let latestCard: { sequence: number; point: Point | null } = { sequence: -1, point: null };
  for (const card of dialogue.question_groups ?? []) {
    const point = pending.get(card.point_id);
    const results = Object.keys(card.results).length;
    const sequence = card.last_submission_sequence ?? cardMentions.get(card.id) ?? 0;
    if (point && results && (card.questions.length === 1 || results < card.questions.length) && sequence > latestCard.sequence) {
      latestCard = { sequence, point };
    }
  }
  return latestCard.sequence >= latestChat.sequence ? latestCard.point :
    latestChat.point ?? pending.values().next().value ?? null;
}

export async function runTurn(input: TurnInput, emit: Emit, signal?: AbortSignal, logModelCall?: ModelCallLogger) {
  const dialogue = structuredClone(input.dialogue);
  const messages = structuredClone(input.messages);
  const points = new Map(dialogue.points.map((point) => [point.id, point]));
  const after = input.phase === 'done';
  const navigating = input.kind === 'next_point' || input.kind === 'previous_point';
  const resuming = !navigating && after && input.postclassStage !== 'remediation' && input.postclassStage !== 'open';
  const stage = after ? 'postclass' : 'recall';
  const debug = input.debugTrace === true;
  const toolCards: object[] = [];

  delete dialogue.current_task;
  for (const point of dialogue.points) {
    delete point.open_issue;
    delete point.since_progress;
  }
  let focus: Point | null = current(dialogue, { after_class: after });
  function setFocus(target: Point | null) {
    focus = target;
    dialogue.focus_id = target?.id ?? null;
    dialogue.review_point_id = target?.status === 'mastered' ? target.id : null;
    if (!after) {
      dialogue.stage = target ? 'recall' : 'wrapup';
      if (!target && dialogue.points.every((point) => point.status === 'mastered')) {
        dialogue.completion_reason = 'all_mastered';
      }
    }
  }

  function addCardEvent(card: object) {
    const decorated = { id: 'tc_' + randomUUID().replaceAll('-', ''), ...card };
    toolCards.push(decorated);
    emit('tool_card', { card: decorated });
    return decorated;
  }

  function switchFocus(target: Point | null, skipped = false) {
    const from = focus;
    setFocus(target);
    if (from === target) return;
    addCardEvent({
      kind: 'focus_moved', fromPointId: from?.id ?? null, fromPointTitle: from?.title ?? null,
      toPointId: target?.id ?? null, toPointTitle: target?.title ?? null, skipped,
    });
  }

  if (navigating) {
    const options = { after_class: after };
    const forward = input.kind === 'next_point';
    const target = forward ? next_point(dialogue, options) : previous_point(dialogue, options);
    if (!target && (!forward || !can_skip_last(dialogue, options))) {
      throw new TurnError('INVALID_ACTION', '没有可切换的知识点');
    }
    const skipping = forward && focus !== null && focus.status !== 'mastered';
    if (focus && skipping) focus.skipped = true;
    switchFocus(target, skipping);
  } else if (resuming) {
    switchFocus(resumeTopic(dialogue, messages));
  }
  setFocus(focus);
  const phase = () => after ? (focus ? 'postclass-remediation' : 'postclass-open') : dialogue.stage;

  const cardId = input.payload?.cardId;
  const text = input.payload?.text;
  const student: Message | null = !cardId && typeof text === 'string' &&
    (input.kind === 'submit_answer' || input.kind === 'postclass_answer') ? {
      role: 'student', text: text.trim(),
      messageId: input.studentMessageId || randomUUID().replaceAll('-', ''),
      pointId: focus?.id ?? null, phase: phase(),
    } : null;
  if (student) messages.push(student);
  const recent = recentHistory(messages, focus, resuming);
  const visible = new Map(recent.map((message) => [message.messageId, message]));
  const turnNumbers = new Map(messages.map((message, index) => [message, index + 1]));
  const turns = messages.map((message) => message.role === 'student' ? message.text : '');
  const attempted = student && focus && focus.status !== 'mastered' ? focus : null;
  const applied = new Map<Point, EvidenceUpdate[]>();
  let studentText = student?.text ?? '';
  let displayed: QuestionGroup | null = null;
  let displayedId: string | undefined;
  let submittedPoint: Point | null = null;
  const cardQuotes = new Map<string, string>();
  let cardResult: object | null = null;

  if (cardId) {
    const answers = input.payload?.answers;
    if (!focus || !answers) throw new TurnError('INVALID_PAYLOAD', '题卡作答不完整');
    let group: QuestionGroup;
    try {
      group = gradeSubmission(dialogue, focus, cardId, answers);
    } catch {
      throw new TurnError('INVALID_PAYLOAD', '题卡答案无效或题卡已经改变');
    }
    displayed = group;
    displayedId = group.id;
    submittedPoint = focus;
    addCardEvent({ kind: 'question_card', cardId: group.id, group: publicGroup(group) });
    group.last_submission_sequence = messages.length + 1;
    const assisted = new Set(group.assisted_question_ids ?? []);
    const submitted = Object.fromEntries(group.questions.filter((q) => Object.hasOwn(answers, q.id)).map((q) => {
      const result = group.results[q.id];
      const { explanation, ...graded } = result;
      if (result.correct && !group.assisted && !assisted.has(q.id)) {
        cardQuotes.set(q.id, q.prompt + '：选择 ' + q.options[result.choice]);
        return [q.id, graded];
      }
      return [q.id, result];
    }));
    studentText = [...cardQuotes.values()].join('\n');
    cardResult = {
      card_id: cardId, submitted, remaining: group.questions.length - Object.keys(group.results).length,
      eligible_question_ids: [...cardQuotes.keys()],
    };
  }

  function cardContext(group: QuestionGroup) {
    const card = publicGroup(group);
    for (const question of card.questions) {
      const result = card.results[question.id] as (Omit<QuestionGroup["results"][string], "explanation"> & { explanation?: string; choice_text?: string }) | undefined;
      if (!result) continue;
      result.choice_text = question.options[result.choice];
      if (group.id === cardId && cardQuotes.has(question.id)) delete result.explanation;
    }
    return card;
  }

  function cardsContext(currentCard = focus ? pendingCard(dialogue, focus) : null) {
    return {
      card: currentCard ? cardContext(currentCard) : null,
      card_history: (dialogue.question_groups ?? []).filter((group) =>
        focus && group.point_id === focus.id && group !== currentCard).map(cardContext),
    };
  }

  function switchContext(target: Point | null, skipped = false) {
    switchFocus(target, skipped);
    const history = target ? messages.filter((message) => message.pointId === target.id).slice(-16) : [];
    for (const message of history) visible.set(message.messageId, message);
    return { focus: pointContext(target), point_history: messageContext(history), ...cardsContext() };
  }

  function applyPoint(point: Point, updates: EvidenceUpdate[], sourceTurns = turns) {
    const confirmed = new Set(point.requirements.filter((item) => item.status === 'demonstrated').map((item) => item.id));
    const newUpdates = updates.filter((update) => !confirmed.has(update.requirement_id));
    const evidence = [...new Set(newUpdates.map((update) => update.evidence))].join('\n');
    const outcome = apply(point, { updates: newUpdates, evidence }, studentText, sourceTurns);
    const byRequirement = new Map(newUpdates.map((update) => [update.requirement_id, update]));
    for (const requirement of point.requirements) {
      const update = byRequirement.get(requirement.id);
      if (update) {
        requirement.evidenceRefs = update.evidenceRefs;
        requirement.studentText = update.sourceText;
      }
    }
    Object.assign(point, {
      status: outcome.result, evidence: evidence || point.evidence, known_parts: outcome.known_parts, gaps: outcome.gaps,
    });
    if (outcome.result === 'mastered') {
      Object.assign(point, {
        recall_done: true, reinforce_done: true, reinforcement_required: false, mastered_in: point.mastered_in || stage,
      });
    }
    if (newUpdates.length) {
      addCardEvent({
        kind: 'mastery_unlocked', pointId: point.id, pointTitle: point.title,
        requirementIds: newUpdates.map((item) => item.requirement_id),
        summaries: newUpdates.map((item) => point.requirements.find((requirement) => requirement.id === item.requirement_id)?.text),
      });
    }
    applied.set(point, [...(applied.get(point) ?? []), ...newUpdates]);
  }

  function applyEvidence(updates: Map<Point, EvidenceUpdate[]>, sourceTurns = turns) {
    const active = focus && focus.status !== 'mastered' ? focus : null;
    for (const [point, changes] of updates) applyPoint(point, changes, sourceTurns);
    const progress = [...updates.keys()].map(pointContext);
    if (active?.status === 'mastered') {
      const index = dialogue.points.indexOf(active);
      const candidates = after ? dialogue.points : [...dialogue.points.slice(index + 1), ...dialogue.points.slice(0, index)];
      const next = candidates.find((point) => point.status !== 'mastered' && (after || !point.skipped));
      return { progress, ...switchContext(next ?? null) };
    }
    return { progress, focus: pointContext(focus) };
  }

  function tool<S extends object>(
    name: string, description: string, parameters: S, run: (args: AgentToolParams<S>) => object,
  ): AgentTool<S> {
    return {
      name, label: name, description, parameters,
      async execute(_toolCallId, args) {
        signal?.throwIfAborted();
        const start = performance.now();
        if (debug) emit('debug_trace', { kind: 'tool_call', toolName: name, payload: args });
        try {
          const result = run(args);
          if (debug) emit('debug_trace', { kind: 'tool_result', toolName: name, payload: result,
            durationMs: Math.round(performance.now() - start) });
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (debug) emit('debug_trace', { kind: 'tool_result', toolName: name, payload: { error: message },
            durationMs: Math.round(performance.now() - start) });
          throw error;
        }
      },
    };
  }

  const recordEvidence = tool('record_evidence',
    '回复前记录学生原话已经完整证明的要求。逐项检查复合要求，可以组合不同轮次的逐字引用。教师讲解、题卡选项、简单附和均不能算证据。',
    obj({ confirmations: arr(obj({
      point_id: str(), requirement_id: str(),
      sources: arr(obj({ message_id: str(), quote: str({ minLength: 1, maxLength: 2000 }) }), { minItems: 1, maxItems: 8 }),
    })) }), ({ confirmations }) => {
      if (!student) throw new Error('本轮没有学生作答');
      const updates = new Map<Point, EvidenceUpdate[]>();
      for (const confirmation of confirmations) {
        const point = points.get(confirmation.point_id);
        if (!point) throw new Error('掌握确认须对应本课有效要求');
        const changes = updates.get(point) ?? [];
        if (changes.some((item) => item.requirement_id === confirmation.requirement_id) ||
            !point.requirements.some((item) => item.id === confirmation.requirement_id)) {
          throw new Error('掌握确认须对应本课有效要求，每项最多提交一次');
        }
        const excerpts = confirmation.sources.map(({ message_id, quote }) => {
          const message = visible.get(message_id);
          if (!message || message.role !== 'student' || !quote.trim() || !message.text.includes(quote)) {
            throw new Error('证据必须逐字引用已有学生消息');
          }
          return { message, messageId: message_id, quote };
        });
        changes.push({
          requirement_id: confirmation.requirement_id, status: 'demonstrated',
          evidence: excerpts.map(({ quote }) => quote).join('\n'),
          evidenceRefs: excerpts.map(({ messageId, quote }) => ({ messageId, quote })),
          sourceText: [...new Set(excerpts.map(({ message }) => message.text))].join('\n'),
          sources: excerpts.map(({ message, quote }) => ({ turn: turnNumbers.get(message)!, quote })),
        });
        updates.set(point, changes);
      }
      return applyEvidence(updates);
    });

  const assessCard = tool('assess_card_evidence',
    '回复前评估本轮独立答对的题卡。仅引用 card_result.eligible_question_ids。逐项判断题干和实际所选内容证明了什么，题卡解析、猜对与识别选项不能证明解释、论证或设计能力。把每个未证明的子项填入 unproven_parts。',
    obj({ assessments: arr(obj({
      requirement_id: str(), question_ids: arr(str(), { minItems: 1, maxItems: 4 }),
      justification: str({ minLength: 1 }), unproven_parts: arr(str()),
    })) }), ({ assessments }) => {
      if (!submittedPoint || !cardId || !cardQuotes.size) throw new Error('本轮没有独立答对的题目');
      const seen = new Set<string>();
      const updates: EvidenceUpdate[] = [];
      for (const assessment of assessments) {
        const { requirement_id, question_ids, unproven_parts } = assessment;
        if (seen.has(requirement_id) || !submittedPoint.requirements.some((item) => item.id === requirement_id)) {
          throw new Error('掌握确认须对应本轮题卡所在知识点的有效要求，每项最多提交一次');
        }
        seen.add(requirement_id);
        const ids = [...new Set(question_ids)];
        if (!ids.length || ids.some((id) => !cardQuotes.has(id))) {
          throw new Error('只能引用本轮提交中独立答对的题目');
        }
        if (unproven_parts.length) continue;
        const quotes = ids.map((id) => cardQuotes.get(id)!);
        const evidence = quotes.join('\n');
        updates.push({
          requirement_id, status: 'demonstrated', evidence, sourceText: evidence,
          evidenceRefs: ids.map((questionId) => ({ cardId, questionId })),
          sources: quotes.map((quote) => ({ turn: turns.length + 1, quote })),
        });
      }
      return updates.length ? applyEvidence(new Map([[submittedPoint, updates]]), [...turns, studentText]) :
        { focus: pointContext(focus), progress: [] };
    });

  const markAssisted = tool('mark_card_assisted', '给当前待做题卡提供实质性提示前，标记对应的未作答题目。',
    obj({ question_ids: arr(str(), { minItems: 1 }) }), ({ question_ids }) => {
      const group = focus ? pendingCard(dialogue, focus) : null;
      const pending = new Set(group?.questions.filter((q) => !group.results[q.id]).map((q) => q.id));
      if (!group || question_ids.some((id) => !pending.has(id))) {
        throw new Error('只能标记当前待做题卡中未提交的题目');
      }
      const ids = [...new Set(question_ids)];
      group.assisted_question_ids = [...new Set([...(group.assisted_question_ids ?? []), ...ids])].sort();
      addCardEvent({ kind: 'card_assisted', cardId: group.id, questionIds: ids });
      return { card_id: group.id, assisted_question_ids: group.assisted_question_ids };
    });

  const move = tool('move_focus',
    '切换至本课知识点，point_id 为 null 时清空焦点。课堂中将标为 skipped 的知识点留到课后。仅当当前点已掌握、课后回访，或学生本轮明确要求跳过时才能切换。学生明确请求跳过时，用 skip_quote 引用本轮请求原话。',
    obj({ point_id: nullable(str()), skip_quote: opt(str()) }), ({ point_id, skip_quote }) => {
      const target = point_id === null ? null : points.get(point_id);
      if (target === undefined) throw new Error('目标知识点必须属于本课');
      const skipping = focus !== null && focus !== target && focus.status !== 'mastered' && !(resuming && target);
      if (skipping && focus) {
        if (!student || !skip_quote?.trim() || !student.text.includes(skip_quote)) {
          throw new Error('当前点未掌握。跳过须引用学生本轮明确请求的原话');
        }
        focus.skipped = true;
      }
      return switchContext(target, skipping);
    });

  const show = tool('show_question_card',
    '在当前知识点发一道单选或判断题。传一题、2–4 个不同选项、从 0 开始的正确选项下标和解析。选项会重排，题干和解析按文字指代。已有未提交题卡时省略 questions 重显。避免重复题目，不要将答案或解析写入聊天正文。',
    obj({ questions: opt(arr(obj({
      prompt: str(), options: arr(str(), { minItems: 2, maxItems: 4 }), answer: int(), explanation: str(),
    }), { minItems: 1, maxItems: 1 })) }), ({ questions }) => {
      if (!focus || dialogue.cards_version !== 1) throw new Error('题卡需要当前知识点和支持题卡的会话');
      let group = pendingCard(dialogue, focus);
      if (group && questions) throw new Error('请等待学生完成当前题卡；重显请省略 questions');
      if (!group) {
        if (!questions) throw new Error('没有待做题卡；发新题时请传入一道题');
        group = addCard(dialogue, prepareGroup({ questions }, focus, { track_requirements: false }), after);
      }
      displayed = group;
      displayedId = group.id;
      addCardEvent({ kind: 'question_card', cardId: group.id, group: publicGroup(group) });
      return cardContext(group);
    });

  const tools: AgentTool[] = [show];
  if (student) {
    tools.unshift(recordEvidence);
    if (focus && pendingCard(dialogue, focus)) tools.push(markAssisted);
  }
  if (cardQuotes.size) tools.unshift(assessCard);
  if (!navigating) tools.push(move);
  const context = {
    phase: after ? '课后' : '课堂', focus: pointContext(focus),
    points: dialogue.points.map((point) => {
      const { id, title, status, requirements } = pointContext(point)!;
      return { id, title, status, skipped: point.skipped, requirements };
    }),
    history: messageContext(student ? recent.slice(0, -1) : recent), student_message: student?.text ?? null,
    student_message_id: student?.messageId ?? null, ...cardsContext(displayed ?? undefined), card_result: cardResult,
  };
  const reply = await generateReply(PROMPT, context, tools, emit, debug, signal, logModelCall);
  if (attempted && !applied.get(attempted)?.length) applyPoint(attempted, []);
  for (const [point, updates] of applied) {
    if (!updates.length && point !== attempted) continue;
    const quotes = student ?
      updates.flatMap((update) => update.evidenceRefs.flatMap((ref) =>
        'messageId' in ref && ref.messageId === student.messageId ? [ref.quote] : [])) :
      updates.map((update) => update.evidence);
    const evidence = [...new Set(quotes)].join('\n');
    (point.assessment_history ??= []).push({
      stage, result: evidence ? point.status : 'unknown', studentText, evidence,
    });
  }

  setFocus(focus);
  dialogue.reply = reply;
  const assistant: Message = { role: 'assistant', text: reply, pointId: focus?.id ?? null, phase: phase(), toolCards };
  // A displayed tool card stays linked to its assistant message even if a later tool moved focus.
  if (displayedId) assistant.cardId = displayedId;
  messages.push(assistant);
  if (after) {
    return { dialogue, messages, feedback: feedback({ dialogue }), postclassStage: focus ? 'remediation' : 'open' };
  }
  return { dialogue, messages, phase: 'discussion' };
}
