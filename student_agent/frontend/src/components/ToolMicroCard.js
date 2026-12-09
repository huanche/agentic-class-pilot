"use client";
import QuestionGroup from "./QuestionGroup";
export default function ToolMicroCard({ card, busy, onSubmit }) {
  if (!card) return null;
  if (card.kind === "question_card") return <div className="tool-micro-card tool-micro-card--question"><QuestionGroup group={card.group} busy={busy} onSubmit={onSubmit} /></div>;
  if (card.kind === "mastery_unlocked") return <aside className="tool-micro-card" role="status">✨ 已点亮掌握要求 <strong>{card.pointTitle}</strong><div>{(card.summaries || card.requirementIds || []).join("、")}</div></aside>;
  if (card.kind === "focus_moved") return <aside className="tool-micro-card" role="status">🔀 知识点切换 <strong>{card.fromPointTitle} → {card.toPointTitle || "已完成"}</strong>{card.skipped && <span> 已跳过</span>}</aside>;
  if (card.kind === "card_assisted") return <aside className="tool-micro-card" role="status">💡 已标记提示题目</aside>;
  return null;
}
