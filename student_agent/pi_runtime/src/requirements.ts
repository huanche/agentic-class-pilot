export type EvidenceSource = { turn: number; quote: string };
type Requirement = {
  id: string; text: string; status: string; evidence?: string; studentText?: string; gap?: string;
  sources?: EvidenceSource[];
};
type Point = { requirements: Requirement[]; assessment_history?: { studentText: string }[]; next_step?: string };
type Update = { requirement_id: string; status: string; evidence: string; sources: EvidenceSource[]; gap?: string };
type Assessment = { updates: Update[]; evidence?: string; answer_result?: string; next_step?: string };

export function initial(point: { type: string; details?: Record<string, string | string[]> }): Requirement[] {
  const fields: Record<string, string[]> = {
    memory: ['requiredElements'], concept: ['understandingPoints'], design: ['capability', 'constraints', 'successCriteria'],
  };
  return (fields[point.type] ?? []).flatMap((field) => {
    const value = point.details?.[field];
    const texts = Array.isArray(value) ? value : value ? [value] : [];
    return texts.map((text, index) => ({
      id: field + ':' + (index + 1), text, status: 'unconfirmed', evidence: '', studentText: '', gap: '',
    }));
  });
}

export function apply(point: Point, assessment: Assessment | null, studentText: string, turns?: string[]) {
  const updates = assessment?.updates ?? [];
  const requirements = new Map(point.requirements.map((item) => [item.id, item]));
  const evidenceTurns = turns ?? [...(point.assessment_history ?? []).map((item) => item.studentText), studentText];
  const seen = new Set<string>();
  const validated = updates.map((update) => {
    const item = requirements.get(update.requirement_id);
    if (!item || seen.has(update.requirement_id)) throw new Error('评估要求必须属于当前知识点，且不能重复');
    seen.add(update.requirement_id);
    if (!['demonstrated', 'needs_help'].includes(update.status) || !update.evidence?.trim()) {
      throw new Error('要求更新必须包含状态和学生表现依据');
    }
    if (update.status === 'needs_help' && !update.gap?.trim()) throw new Error('需要帮助的要求必须说明具体缺口');
    if (!update.sources?.length || update.sources.some(({ turn, quote }) =>
      !Number.isInteger(turn) || !quote?.trim() || !evidenceTurns[turn - 1]?.includes(quote))) {
      throw new Error('Evidence quote must match student turn');
    }
    if (item.status === 'demonstrated' && update.status === 'needs_help' &&
        !update.sources.some((source) => source.turn === evidenceTurns.length)) {
      throw new Error('降级必须引用本轮学生的相反证据');
    }
    return { item, update };
  });
  for (const { item, update } of validated) {
    Object.assign(item, {
      sources: structuredClone(update.sources), status: update.status, evidence: update.evidence, studentText,
      gap: update.status === 'needs_help' ? update.gap : '',
    });
  }
  const open = point.requirements.filter((item) => item.status !== 'demonstrated');
  const known = point.requirements.filter((item) => item.status === 'demonstrated').map((item) => item.text);
  const gaps = open.map((item) => item.status === 'needs_help' ? item.gap ?? '' : '尚未确认：' + item.text);
  const answer = assessment?.answer_result ?? 'unclear';
  const result = point.requirements.length && !open.length ? 'mastered' :
    answer === 'misconception' ? 'misconception' :
    known.length || open.some((item) => item.status === 'needs_help') ? 'partial' :
    answer === 'unanswered' ? 'unanswered' : 'unclear';
  return { result, evidence: assessment?.evidence ?? '', known_parts: known, gaps,
    next_step: assessment?.next_step ?? point.next_step };
}

export function publicRequirements(point: Point) {
  return structuredClone(point.requirements);
}

export { publicRequirements as public };
