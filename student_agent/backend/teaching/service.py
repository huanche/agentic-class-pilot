"""Session-facing classroom state and compatibility for saved snapshots."""
from __future__ import annotations

from copy import deepcopy

from backend.content.knowledge import CURRICULUM_VERSION, learning_points
from backend.contracts import SessionError
from backend.evidence.feedback import lesson_feedback
from backend.teaching import question_cards, typed_state
from backend.teaching.progression import initial_state, normalize, progress
from backend.teaching.prompts import opening_message


def new_dialogue(points: list[dict], *, continuous=False) -> dict:
    dialogue = dict(initial_state(points), curriculum_version=CURRICULUM_VERSION, cards_version=1)
    if continuous and typed_state.active(dialogue):
        dialogue["dialogue_version"] = 1
        dialogue.pop("current_task", None)
    return dialogue


def describe(dialogue: dict | None) -> dict:
    normalized = normalize(dialogue) if dialogue else None
    return {"agentStage": (normalized or {}).get("stage"),
            "typedTeaching": typed_state.active(dialogue),
            "learningProgress": progress(normalized) if normalized else None}


def opening_text(dialogue: dict) -> str:
    return opening_message(dialogue["points"])


def prepare(materials: list[dict], course_id: str | None = None, lesson_id: str | None = None) -> tuple[dict, dict]:
    result = learning_points(materials, course_id, lesson_id)
    coverage = {"partial": result.partial, "acceptedCount": len(result.points),
                "rejectedCount": result.rejected_count,
                "candidateCount": result.candidate_count,
                "repairAttempted": result.repair_attempted, "modelCalls": result.model_calls,
                "duplicateCount": result.duplicate_count}
    return new_dialogue(result.points, continuous=True), coverage


def current_feedback(session: dict) -> dict | None:
    saved = session.get("feedback")
    if saved and saved.get("schemaVersion", 1) < 3 and session.get("dialogue"):
        return lesson_feedback(session)
    return saved


def _legacy_finish(session: dict) -> dict:
    if session["phase"] == "done" and session.get("feedback"):
        return {}
    if session["phase"] not in {"discussion", "done"}:
        raise SessionError(409, "请先进入复述与讨论")
    dialogue = normalize(session["dialogue"])
    if dialogue["stage"] != "wrapup":
        dialogue["completion_reason"] = "student_ended_early"
        dialogue["ended_at_stage"] = dialogue["stage"]
    feedback = lesson_feedback(dict(session, dialogue=dialogue))
    return {"phase": "done", "dialogue": dialogue, "feedback": feedback}


def is_typed(session):
    return typed_state.active(session.get("dialogue"))


def is_continuous(session):
    return is_typed(session) and typed_state.continuous(session.get("dialogue"))


def describe_session(session):
    if is_typed(session):
        view = describe(session["dialogue"])
        if is_continuous(session):
            view["continuousDialogue"] = True
        view["questionGroups"] = [question_cards.public_group(g) for g in session["dialogue"].get("question_groups", [])]
        current = typed_state.current(session["dialogue"], after_class=session.get("phase") == "done")
        active_group = next((group for group in reversed(view["questionGroups"])
                             if current and current["id"] == group["point_id"]), None)
        for group in view["questionGroups"]:
            group["active"] = bool(active_group and group["id"] == active_group["id"])
        view["afterClassComplete"] = all(p["status"] == "mastered" for p in session["dialogue"]["points"])
        view["reviewingCard"] = bool(session["dialogue"].get("review_point_id"))
        view["canGoNextPoint"] = typed_state.next_point(session["dialogue"], after_class=session.get("phase") == "done") is not None
        if is_continuous(session):
            view["canSkipLastPoint"] = typed_state.can_skip_last(session["dialogue"], after_class=session.get("phase") == "done")
            view["canGoNextPoint"] |= view["canSkipLastPoint"]
        view["canGoPreviousPoint"] = typed_state.previous_point(session["dialogue"], after_class=session.get("phase") == "done") is not None
        return view
    return describe(session.get("dialogue"))


def requires_lesson_reset(session):
    return (session.get("phase") in {"discussion", "video"}
            and (session.get("phase") == "discussion" or bool(session.get("dialogue")))
            and not is_continuous(session))


def require_compatible_snapshot(session):
    if requires_lesson_reset(session):
        raise SessionError(409, "课堂已升级，请重置本课重新开始", code="INVALID_ACTION")


def _require_stream(session):
    require_compatible_snapshot(session)
    raise SessionError(409, "请通过流式学习命令继续对话", code="INVALID_ACTION")


def start_discussion(session):
    if session["phase"] == "done":
        return {}
    require_compatible_snapshot(session)
    if session["phase"] == "discussion":
        return {}
    return _require_stream(session)


def classroom_turn(session, text):
    return _require_stream(session)


def card_turn(session, group_id, answers):
    return _require_stream(session)


def navigate_point_turn(session, direction="next"):
    return _require_stream(session)


def start_postclass(session):
    if session["phase"] == "done" and session.get("postclassStage") in {"remediation", "open"}:
        return {}
    return _require_stream(session)


def postclass_turn(session, text):
    return _require_stream(session)


def finish(session):
    if is_typed(session):
        if session["phase"] == "done":
            if is_continuous(session):
                return {"postclassStage": "paused"}
            return {"postclassStage": "paused" if typed_state.current(session["dialogue"], after_class=True) else "completed",
                    "feedback": typed_state.feedback(session)}
        if session["phase"] != "discussion" and not (
                is_continuous(session) and session["phase"] == "video"
                and session.get("preparation") in {"ready", "partial"}):
            raise SessionError(409, "请先进入知识点学习")
        dialogue = deepcopy(session["dialogue"])
        early = (any(point["status"] != "mastered" for point in dialogue["points"])
                 if is_continuous(session) else dialogue["stage"] != "wrapup")
        if early:
            dialogue["completion_reason"] = "student_ended_early"
        feedback = typed_state.feedback(dict(session, dialogue=dialogue))
        return {"phase": "done", "dialogue": dialogue, "feedback": feedback,
                "classroomFeedback": deepcopy(feedback)}
    return _legacy_finish(session)
