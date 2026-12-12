import { randomInt, randomUUID } from 'node:crypto';

type CardPoint = { id: string; requirements: { id: string; status?: string }[] };
type Question = { id: string; prompt: string; options: string[]; answer: number; explanation: string; target_ids?: string[] };
export type QuestionResult = { choice: number; correct: boolean; answer: number; explanation: string };
export type QuestionGroup = {
  id: string; point_id: string; phase?: 'discussion' | 'postclass'; questions: Question[];
  results: Record<string, QuestionResult>; assisted?: boolean; assisted_question_ids?: string[];
  last_submission_sequence?: number;
};

type QuestionInput = Omit<Question, 'id'>;

export function validateGroup(payload: { questions: QuestionInput[] }, point: CardPoint, track = true): QuestionGroup {
  if (!Array.isArray(payload?.questions) || payload.questions.length < 1 || payload.questions.length > 4) {
    throw new Error('题组须包含一至四题');
  }
  const allowed = new Set(point.requirements.map((item) => item.id));
  const questions = payload.questions.map((question, index) => {
    const { prompt, options, explanation, answer, target_ids: targets } = question;
    if (!prompt?.trim() || !explanation?.trim()) throw new Error('题目和解析不能为空');
    if (!Array.isArray(options) || options.length < 2 || options.length > 4 ||
        options.some((option) => typeof option !== 'string' || !option.trim()) ||
        new Set(options.map((option) => option.trim())).size !== options.length) {
      throw new Error('选项须为二至四个不同的非空文本');
    }
    if (!Number.isInteger(answer) || answer < 0 || answer >= options.length) {
      throw new Error('正确选项索引无效');
    }
    const validated: Question = {
      id: 'q' + (index + 1), prompt: prompt.trim(), options: options.map((option) => option.trim()),
      answer, explanation: explanation.trim(),
    };
    if (track) {
      if (!Array.isArray(targets) || !targets.length || new Set(targets).size !== targets.length ||
          targets.some((id) => !allowed.has(id))) {
        throw new Error('题目必须关联当前知识点的有效要求');
      }
      validated.target_ids = [...targets];
    }
    return validated;
  });
  return { id: randomUUID().replaceAll('-', ''), point_id: point.id, questions, results: {} };
}

export function prepareGroup(
  payload: { questions: QuestionInput[] }, point: CardPoint, options: { track_requirements?: boolean } = {},
) {
  const track = options.track_requirements !== false;
  const group = validateGroup(payload, point, track);
  const confirmed = new Set(point.requirements.filter((item) => item.status === 'demonstrated').map((item) => item.id));
  for (const question of group.questions) {
    if (track && question.target_ids?.some((id) => confirmed.has(id))) throw new Error('题目引用了已确认的要求');
    const order = question.options.map((_, index) => index);
    for (let index = order.length - 1; index > 0; index--) {
      const chosen = randomInt(index + 1);
      [order[index], order[chosen]] = [order[chosen], order[index]];
    }
    question.answer = order.indexOf(question.answer);
    question.options = order.map((index) => question.options[index]);
  }
  return group;
}

export function publicGroup(group: QuestionGroup) {
  const results: Record<string, QuestionResult> = {};
  for (const question of group.questions) {
    if (Object.hasOwn(group.results, question.id)) results[question.id] = structuredClone(group.results[question.id]);
  }
  return {
    id: group.id, point_id: group.point_id, phase: group.phase ?? null,
    questions: group.questions.map(({ id, prompt, options }) => ({ id, prompt, options: [...options] })),
    results,
  };
}

export function grade(group: QuestionGroup, answers: Record<string, number>) {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers) || !Object.keys(answers).length) {
    throw new Error('请选择至少一个答案');
  }
  const result = structuredClone(group);
  for (const [id, choice] of Object.entries(answers)) {
    const question = result.questions.find((item) => item.id === id);
    if (!question || Object.hasOwn(result.results, id)) throw new Error('题目不存在或已经提交');
    if (!Number.isInteger(choice) || choice < 0 || choice >= question.options.length) throw new Error('选项无效');
    result.results[id] = { choice, correct: choice === question.answer, answer: question.answer, explanation: question.explanation };
  }
  return result;
}

export { prepareGroup as prepare_group, publicGroup as public_group, validateGroup as validate_group };
