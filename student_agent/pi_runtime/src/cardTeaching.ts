import { grade, type QuestionGroup } from './questionCards.js';

type CardState = { question_groups?: QuestionGroup[] };
type Focus = { id: string };

export function pendingCard(dialogue: CardState, focus: Focus) {
  return (dialogue.question_groups ?? []).findLast((group) =>
    group.point_id === focus.id && Object.keys(group.results).length < group.questions.length) ?? null;
}

export function addCard(dialogue: CardState, group: QuestionGroup, afterClass = false) {
  group.phase = afterClass ? 'postclass' : 'discussion';
  (dialogue.question_groups ??= []).push(group);
  return group;
}

export function gradeSubmission(dialogue: CardState, focus: Focus, id: string, answers: Record<string, number>) {
  const group = dialogue.question_groups?.find((candidate) => candidate.id === id);
  if (!group || group.point_id !== focus.id) throw new Error('题卡已改变');
  Object.assign(group, grade(group, answers));
  return group;
}

export { pendingCard as pending_card, addCard as add_card, gradeSubmission as grade_submission };
