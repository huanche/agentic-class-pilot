import type { Dialogue } from './continuousDialogue.js';

type State = Dialogue & { selected_point_id?: string; postclass_point_id?: string; mastery_version?: number };
type Scope = { after_class?: boolean };

export function current(state: State, options: Scope = {}) {
  if (state.dialogue_version === 1) {
    const id = state.focus_id === undefined ? state.points[0]?.id : state.focus_id;
    return state.points.find((point) => point.id === id) ?? null;
  }
  const review = state.points.find((point) => point.id === state.review_point_id);
  if (review) return review;
  if (options.after_class) {
    return state.points.find((point) => point.id === state.postclass_point_id && point.status !== 'mastered') ??
      state.points.find((point) => point.status !== 'mastered') ?? null;
  }
  if (state.stage !== 'recall' && state.stage !== 'reinforce') return null;
  return state.points.find((point) => point.id === state.selected_point_id && point.status !== 'mastered') ??
    state.points.find((point) => state.stage === 'recall' ? !point.recall_done : point.status !== 'mastered' && !point.reinforce_done) ?? null;
}

export function next_point(state: State, options: Scope = {}) {
  const point = current(state, options);
  return point ? state.points[state.points.indexOf(point) + 1] ?? null : null;
}

export function previous_point(state: State, options: Scope = {}) {
  const point = current(state, options);
  if (point) return state.points[state.points.indexOf(point) - 1] ?? null;
  return state.dialogue_version === 1 ? state.points.at(-1) ?? null : null;
}

export function can_skip_last(state: State, options: Scope = {}) {
  const point = current(state, options);
  return Boolean(point && point.status !== 'mastered' && !next_point(state, options));
}

export function feedback({ dialogue: state }: { dialogue: State }) {
  const counts = { mastered: 0, needs_review: 0, not_assessed: 0 };
  const points = state.points.map((point) => {
    const attempted = Boolean(point.assessment_history?.length);
    const category = point.status === 'mastered' ? 'mastered' : attempted ? 'needs_review' : 'not_assessed';
    counts[category]++;
    const needsHelp = state.mastery_version === 1 ? point.requirements.some((r) => r.status === 'needs_help') :
      Boolean(point.gaps?.length);
    const label = category === 'mastered' ? '已掌握' :
      !attempted ? '尚未学习／评估' : needsHelp ? '待巩固' : '本次尚未确认';
    return {
      id: point.id, title: point.title, category, label, status: point.status,
      knownParts: structuredClone(point.known_parts ?? []), gaps: structuredClone(point.gaps ?? []),
      evidence: point.evidence ?? '',
      suggestion: category === 'mastered' ? '' : point.next_step ||
        (attempted ? '接着原题，先说清还不确定的地方。' : '从这个知识点的第一问开始学习。'),
      ...(state.mastery_version === 1 ? { requirements: structuredClone(point.requirements) } : {}),
      ...(state.dialogue_version === 1 ? { skipped: Boolean(point.skipped) } : {}),
    };
  });
  return {
    schemaVersion: 4, typedTeaching: true, points, counts, endedEarly: state.completion_reason === 'student_ended_early',
    summary: `本课 ${points.length} 个知识点：${counts.mastered} 个已掌握，${counts.needs_review} 个待巩固，${counts.not_assessed} 个尚未学习／评估。`,
  };
}

export { next_point as nextPoint, previous_point as previousPoint };
