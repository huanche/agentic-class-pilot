"""Continuous classroom and postclass teaching through one tool-calling turn."""
from collections import defaultdict
from copy import deepcopy
import json
from time import monotonic
from uuid import uuid4

from langchain.agents import create_agent
from langchain.agents.middleware import ModelCallLimitMiddleware, ToolErrorMiddleware, wrap_model_call
from langchain.tools import tool
from langchain_core.messages import AIMessage, HumanMessage
from pydantic import BaseModel, ConfigDict, Field

from backend.contracts import SessionError
from backend.infrastructure import model
from backend.teaching import card_teaching, question_cards, requirements, typed_state


PROMPT = """你是本课的导学导师。结合课程资料和已有对话，从学生已经表现出的理解出发，帮助学生弄懂知识点。

直接回应学生的疑问。讲解时说清概念的含义和背后的原因，必要时用具体例子帮助理解。反馈作答时，指出学生理解对了什么、哪里有偏差，以及为什么。学生仍然困惑时，换一种讲法，从让学生困惑的地方讲起。

用自然、易懂的中文交流，帮助学生逐步用自己的话解释所学，并在合适的情境中运用它。"""


class Source(BaseModel):
    model_config = ConfigDict(extra="forbid")
    message_id: str
    quote: str = Field(min_length=1, max_length=2000)


class Confirmation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    point_id: str
    requirement_id: str
    sources: list[Source] = Field(min_length=1, max_length=8)


class CardQuestion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    prompt: str
    options: list[str]
    answer: int = Field(strict=True)
    explanation: str
    target_ids: list[str]


def _json(value):
    return json.dumps(value, ensure_ascii=False)


def _point_context(point):
    if point is None:
        return None
    result = {key: point[key] for key in ("id", "title", "type", "details", "status")} | {
        "requirements": [{key: item[key] for key in ("id", "text", "status")} for item in point["requirements"]]}
    if question := (point.get("open_issue") or {}).get("text"):
        result["open_question"] = question
    return result


def _history(messages, focus, *, resuming, issue_sequence=0):
    recent = set(range(max(0, len(messages) - 24), len(messages)))
    by_point = defaultdict(list)
    for index, message in enumerate(messages):
        by_point[message.get("pointId")].append(index)
    if focus:
        recent.update(by_point[focus["id"]][-16:])
    if resuming:
        for indices in by_point.values():
            recent.update(indices[-6:])
        if 1 <= issue_sequence <= len(messages):
            recent.update(range(max(0, issue_sequence - 3), issue_sequence))
    return [messages[index] for index in sorted(recent)]


def _message_context(messages):
    return [{"message_id": message.get("messageId"), "role": message["role"], "text": message["text"],
             "point_id": message.get("pointId")} for message in messages]


def _card_context(group):
    card = question_cards.public_group(group)
    for question in card["questions"]:
        if result := card["results"].get(question["id"]):
            choice = result.get("choice")
            if type(choice) is int and 0 <= choice < len(question["options"]):
                result["choice_text"] = question["options"][choice]
    return card


def _evidence(points, messages, confirmations, turn_numbers):
    updates = defaultdict(list)
    seen = set()
    for confirmation in confirmations:
        point = points.get(confirmation.point_id)
        pair = (confirmation.point_id, confirmation.requirement_id)
        if not point or pair in seen or not any(item["id"] == confirmation.requirement_id
                                                 for item in point["requirements"]):
            raise ValueError("掌握确认必须对应本课有效要求，每项最多提交一次")
        seen.add(pair)
        refs, student_work = [], []
        for source in confirmation.sources:
            message = messages.get(source.message_id)
            if not message or message["role"] != "student" or not source.quote.strip() or source.quote not in message["text"]:
                raise ValueError("证据必须逐字引用已有学生消息")
            refs.append({"messageId": source.message_id, "quote": source.quote})
            student_work.append(message["text"])
        updates[confirmation.point_id].append({"requirement_id": confirmation.requirement_id,
            "status": "demonstrated", "evidence": "\n".join(ref["quote"] for ref in refs),
            "gap": "", "evidenceRefs": refs, "sourceText": "\n".join(dict.fromkeys(student_work)),
            "sources": [{"turn": turn_numbers[ref["messageId"]], "quote": ref["quote"]} for ref in refs]})
    return updates


def _apply_point(point, updates, student_text, stage, *, turns=None):
    already = {item["id"] for item in point["requirements"] if item["status"] == "demonstrated"}
    updates = [update for update in updates if update["requirement_id"] not in already]
    evidence = "\n".join(dict.fromkeys(update["evidence"] for update in updates))
    outcome = requirements.apply(point, {"updates": updates, "evidence": evidence,
        "answer_result": "misconception" if any(u["status"] == "needs_help" for u in updates) else "unclear",
        "next_step": point["next_step"]}, student_text, turns=turns)
    by_requirement = {update["requirement_id"]: update for update in updates}
    for item in point["requirements"]:
        update = by_requirement.get(item["id"])
        if update:
            item["evidenceRefs"] = update["evidenceRefs"]
            item["studentText"] = update.get("sourceText", student_text)
    point.update(status=outcome["result"], evidence=evidence or point["evidence"],
                 known_parts=outcome["known_parts"], gaps=outcome["gaps"])
    if outcome["result"] == "mastered":
        point.update(recall_done=True, reinforce_done=True, reinforcement_required=False,
                     mastered_in=point.get("mastered_in") or stage)
    return updates


def _set_focus(dialogue, point, *, after_class):
    dialogue["focus_id"] = point["id"] if point else None
    dialogue["review_point_id"] = point["id"] if point and point["status"] == "mastered" else None
    if not after_class:
        dialogue["stage"] = "recall" if point else "wrapup"
        if point is None and all(p["status"] == "mastered" for p in dialogue["points"]):
            dialogue["completion_reason"] = "all_mastered"
    dialogue["current_task"] = typed_state.task(dialogue, after_class=after_class)


def _phase(dialogue, after_class, focus):
    if after_class:
        return "postclass-remediation" if focus else "postclass-open"
    return dialogue["stage"]


def _changes(session, dialogue, messages, *, after_class):
    changed = {"dialogue": dialogue, "messages": messages}
    if after_class:
        changed.update(postclassStage="remediation" if typed_state.current(dialogue, after_class=True) else "open",
                       feedback=typed_state.feedback(dict(session, dialogue=dialogue)))
    else:
        changed["phase"] = "discussion"
    return changed


def _navigation_target(dialogue, focus, direction, *, after_class):
    if direction == "next":
        target = typed_state.next_point(dialogue, after_class=after_class)
        if not target and not typed_state.can_skip_last(dialogue, after_class=after_class):
            raise SessionError(409, "没有可切换的知识点", code="INVALID_ACTION")
        if focus and focus["status"] != "mastered":
            focus["skipped"] = True
    else:
        target = typed_state.previous_point(dialogue, after_class=after_class)
        if not target:
            raise SessionError(409, "没有可切换的知识点", code="INVALID_ACTION")
    return target


def _next_pending(dialogue, focus, *, after_class):
    points = dialogue["points"]
    if not after_class:
        index = points.index(focus)
        points = points[index + 1:] + points[:index]
    return next((point for point in points
                 if point["status"] != "mastered" and (after_class or not point.get("skipped"))), None)


def _resume_topic(dialogue, points, messages):
    open_issues = [(point, point.get("open_issue") or {}) for point in points.values()]
    saved_point, saved_issue = max(
        ((point, issue) for point, issue in open_issues if issue.get("encountered") and issue.get("text")),
        key=lambda pair: pair[1].get("sequence") or 0, default=(None, {}),
    )
    if saved_point:
        return saved_point, saved_issue

    pending = {point_id: point for point_id, point in points.items() if point["status"] != "mastered"}
    latest_chat = (0, None)
    card_mentions = {}
    for sequence, message in enumerate(messages, start=1):
        point_id = message.get("pointId")
        if point_id in pending and message["role"] == "student":
            latest_chat = (sequence, pending[point_id])
        if card_id := message.get("cardId"):
            card_mentions[card_id] = sequence

    latest_card = (-1, None)
    for point in pending.values():
        card = card_teaching.pending_card(dialogue, point)
        if card and card["results"]:
            # Older snapshots only have the tutor message that displayed the card.
            sequence = card.get("last_submission_sequence", card_mentions.get(card["id"], 0))
            if sequence > latest_card[0]:
                latest_card = (sequence, point)
    if latest_card[0] >= latest_chat[0]:
        return latest_card[1], {}
    return latest_chat[1] or next(iter(pending.values()), None), {}


def _recent_completed_card(dialogue, focus):
    cards = [group for group in dialogue.get("question_groups", [])
             if group["results"] and len(group["results"]) == len(group["questions"])]
    if focus:
        topic_cards = [group for group in cards if group["point_id"] == focus["id"]]
        cards = topic_cards or cards
    last_id = dialogue.get("last_completed_card_id")
    return max(reversed(cards), key=lambda group: (group["id"] == last_id, group.get("completed_sequence", 0)),
               default=None)


def _reply(context, tools):
    deadline = monotonic() + 90

    @wrap_model_call
    def bounded_call(request, handler):
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError("教学 Agent 已达到本轮调用预算")
        response = handler(request.override(model_settings={
            **request.model_settings, "parallel_tool_calls": False, "timeout": min(35, remaining),
        }))
        if monotonic() >= deadline:
            raise TimeoutError("教学 Agent 已达到本轮调用预算")
        return response

    def tool_error(error, _request):
        if isinstance(error, ValueError):
            return str(error)[:1000]
        return None

    agent = create_agent(model.teaching_model(), tools=tools, system_prompt=PROMPT,
                         middleware=[ModelCallLimitMiddleware(run_limit=6, exit_behavior="error"),
                                     bounded_call, ToolErrorMiddleware(tool_error)])
    result = agent.invoke({"messages": [HumanMessage(content=_json(context))]},
                          config={"max_concurrency": 1})
    last = result["messages"][-1]
    reply = last.text.strip() if isinstance(last, AIMessage) and not (last.tool_calls or last.invalid_tool_calls) else ""
    if not reply or len(reply) > 6000:
        raise ValueError("教学回复为空或超出长度限制")
    return reply


def run(session, *, text=None, card_id=None, answers=None, direction=None):
    """Return a turn draft for the existing session command to commit."""
    after_class = session["phase"] == "done"
    resuming = direction is None and after_class and session.get("postclassStage") not in {"remediation", "open"}
    stage = "postclass" if after_class else "recall"
    dialogue = deepcopy(session["dialogue"])
    points = {point["id"]: point for point in dialogue["points"]}
    messages = list(session["messages"])
    focus = typed_state.current(dialogue, after_class=after_class)
    resume_issue = {}
    if direction is not None:
        focus = _navigation_target(dialogue, focus, direction, after_class=after_class)
    elif resuming:
        focus, resume_issue = _resume_topic(dialogue, points, messages)
    _set_focus(dialogue, focus, after_class=after_class)

    student = None
    if text is not None:
        text = text.strip()
        student = {"role": "student", "text": text, "messageId": session.get("_studentMessageId") or uuid4().hex,
                   "pointId": focus["id"] if focus else None, "phase": _phase(dialogue, after_class, focus)}
        messages.append(student)
    recent = _history(messages, focus, resuming=resuming, issue_sequence=resume_issue.get("sequence") or 0)
    visible = {message["messageId"]: message for message in recent if message.get("messageId")}
    attempted = focus if student and focus and focus["status"] != "mastered" else None
    applied = defaultdict(list)
    displayed_card = None
    card_result = None
    card_candidates = {}
    student_text = text or ""

    if card_id is not None:
        group, updates, student_text, _ = card_teaching.grade_submission(dialogue, focus, card_id, answers)
        attempted = focus
        card_candidates = {update["requirement_id"]: update for update in updates if update["status"] == "demonstrated"}
        corrections = [update for update in updates if update["status"] == "needs_help"]
        applied[focus["id"]].extend(_apply_point(focus, corrections, student_text, stage))
        displayed_card = group
        group["last_submission_sequence"] = len(messages) + 1
        remaining = len(group["questions"]) - len(group["results"])
        if not remaining:
            group["completed_sequence"] = group["last_submission_sequence"]
            dialogue["last_completed_card_id"] = card_id
        card_result = {"card_id": card_id, "submitted": {key: group["results"][key] for key in answers},
                       "assisted": bool(group.get("assisted")), "remaining": remaining,
                       "eligible_requirements": {rid: [ref["questionId"] for ref in update["evidenceRefs"]]
                                                 for rid, update in card_candidates.items()}}

    def card_context(current_card=None):
        if current_card is None and focus:
            current_card = card_teaching.pending_card(dialogue, focus)
        recent_card = _recent_completed_card(dialogue, focus)
        result = {"card": _card_context(current_card) if current_card else None}
        if recent_card and recent_card is not current_card:
            result["recent_completed_card"] = _card_context(recent_card)
        return result

    def switch_focus(target):
        nonlocal focus
        focus = target
        _set_focus(dialogue, focus, after_class=after_class)
        topic_history = [message for message in messages if focus and message.get("pointId") == focus["id"]][-16:]
        visible.update({m["messageId"]: m for m in topic_history if m.get("messageId")})
        return {"focus": _point_context(focus), "point_history": _message_context(topic_history),
                **card_context()}

    def apply_evidence(updates, *, turns=None):
        active = focus if focus and focus["status"] != "mastered" else None
        for point_id, changes in updates.items():
            point = points[point_id]
            accepted = _apply_point(point, changes, student_text, stage, turns=turns)
            applied[point_id].extend(accepted)
            if any(update["status"] == "demonstrated" for update in accepted):
                point["since_progress"] = 0
        result = {"progress": [_point_context(points[point_id]) for point_id in updates],
                  "focus": _point_context(focus)}
        if active and active["status"] == "mastered":
            result.update(switch_focus(_next_pending(dialogue, active, after_class=after_class)))
        return result

    @tool
    def record_evidence(confirmations: list[Confirmation]) -> dict:
        """在回复学生前，记录学生已通过作答证明的掌握要求。

        每轮有学生发言时，检查其中的解释、解法或设计是否完整证明了尚未确认的要求。
        一旦有充分依据，就在给出最终回复前调用本工具，把本轮能确认的要求一次提交。
        学生同时提出追问时，仍先记录已经证明的要求，再在面向学生的回复中回答追问。

        引用本轮 student_message 时使用 student_message_id。也可引用 history 或 point_history
        中学生的原话和对应的 message_id，可跨轮、跨知识点。
        按原有要求判断，等复合要求各部分都有依据再确认。设计任务看实际构造和原有约束。
        只采纳学生实际展示的理解或能力。简单附和、教师的讲解和聊天中的题卡选项都不足以证明掌握。
        """
        if student is None:
            raise ValueError("本轮没有学生作答")
        turn_numbers = {message["messageId"]: index for index, message in enumerate(messages, 1)
                        if message.get("messageId")}
        turns = [message["text"] if message["role"] == "student" else "" for message in messages]
        return apply_evidence(_evidence(points, visible, confirmations, turn_numbers), turns=turns)

    @tool
    def confirm_card_evidence(requirement_ids: list[str]) -> dict:
        """确认本轮题卡提交能独立证明的完整掌握要求。

        只选择 card_result.eligible_requirements 中的要求。关联题目答对只是候选依据。
        对照要求原文与题目实际考查内容，只有每一部分都有证据时才确认。
        """
        if not set(requirement_ids) <= card_candidates.keys():
            raise ValueError("只能确认本轮题卡判分提供的候选要求")
        return apply_evidence({attempted["id"]: [card_candidates[rid] for rid in dict.fromkeys(requirement_ids)]})

    @tool
    def update_open_question(point_id: str, quote: str | None) -> dict:
        """保存本轮结束后仍待解决的学生具体追问，或标记已有追问已解决。

        保存时逐字引用本轮学生消息中能说清问题的原文。换了知识点仍使用追问所讨论的知识点 ID。
        quote 为 null 表示已有追问已得到回答或学生已理解。课后清除当前已掌握知识点的追问时，
        工具会返回接下来的 focus。普通回应和新知识点的布置不需要记录。
        """
        point = points.get(point_id)
        if point is None:
            raise ValueError("追问必须对应本课知识点")
        if quote is None:
            cleared = point.pop("open_issue", None)
            result = {"point_id": point_id, "open_question": None}
            if cleared and after_class and direction is None and point is focus and point["status"] == "mastered":
                result.update(switch_focus(_next_pending(dialogue, point, after_class=after_class)))
            return result
        if student is None or not quote.strip() or quote not in student["text"]:
            raise ValueError("待解决追问必须逐字引用本轮学生消息")
        point["open_issue"] = {"text": quote, "sequence": len(messages), "encountered": True}
        return {"point_id": point_id, "open_question": quote}

    @tool
    def move_focus(point_id: str | None, skip_quote: str = "") -> dict:
        """切换到本课知识点，并返回新知识点的历史和待做题卡。

        focus.status 为 mastered 时，选合适时机教下一个待学点。phase 为「课堂」时，把标为 skipped 的点留到课后。
        phase 为「课后」且 student_message_id 和 card_result 都为 null 时，可以根据可见历史切回卡住的点。
        学生明确要求跳过未掌握的点时，用 skip_quote 引用本轮请求的原话。
        point_id 为 null 时清空当前知识点，仍按上述跳过规则处理未掌握的点。
        """
        if point_id is not None and point_id not in points:
            raise ValueError("目标知识点必须属于本课")
        target = points.get(point_id)
        returning_to_topic = resuming and target is not None
        if focus is not None and focus is not target and focus["status"] != "mastered" and not returning_to_topic:
            if not student or not skip_quote.strip() or skip_quote not in text:
                raise ValueError("当前点未掌握。跳过须引用学生本轮明确的请求")
            focus["skipped"] = True
        return switch_focus(target)

    @tool
    def show_question_card(questions: list[CardQuestion] | None = None) -> dict:
        """为 focus.type 为 memory 的知识点展示选择题。

        card 中有未提交题目时，省略 questions 可继续展示原题卡。

        出 1–4 道新题时关联待确认的要求，每题有唯一正确选项。
        answer 是正确选项从 0 开始的位置。题干和解析通过选项内容来描述答案。
        """
        nonlocal displayed_card
        if not focus or focus["type"] != "memory" or dialogue.get("cards_version") != 1:
            raise ValueError("当前知识点不支持题卡")
        group = card_teaching.pending_card(dialogue, focus)
        if group is None:
            group = question_cards.prepare_group(
                {"questions": [question.model_dump() for question in (questions or [])]}, focus)
            card_teaching.add_card(dialogue, focus, group, after_class=after_class)
        displayed_card = group
        return _card_context(group)

    @tool
    def mark_card_assisted() -> dict:
        """给 card 中的未提交题目提供实质提示前调用，标记后续作答是在帮助后提交。

        对未提交的题目只提供思路提示，留给学生自己在题卡上作答并提交。
        """
        group = card_teaching.pending_card(dialogue, focus) if focus else None
        if group is None:
            raise ValueError("当前知识点没有未完成的题卡")
        group["assisted"] = True
        return {"card_id": group["id"], "assisted": True}

    context = {
        "phase": "课后" if after_class else "课堂",
        "focus": _point_context(focus),
        "points": [{key: p[key] for key in ("id", "title", "status", "skipped") if key in p} |
                   {"requirements": [{key: r[key] for key in ("id", "text", "status")} for r in p["requirements"]]}
                   for p in points.values()],
        "history": _message_context(recent[:-1] if student else recent),
        "student_message": student["text"] if student else None,
        "student_message_id": student["messageId"] if student else None,
        **card_context(displayed_card),
        "card_result": card_result,
        "review_recent_dialogue": bool(focus and focus.get("since_progress", 0) >= 3),
    }
    if resume_issue:
        context["resume_issue"] = resume_issue["text"]
    tools = [show_question_card, mark_card_assisted]
    if student:
        tools.insert(0, record_evidence)
    if student or any(point.get("open_issue") for point in points.values()):
        tools.append(update_open_question)
    if card_candidates:
        tools.append(confirm_card_evidence)
    if direction is None:
        tools.append(move_focus)
    reply = _reply(context, tools)

    if attempted and card_result is None and not applied[attempted["id"]]:
        _apply_point(attempted, [], student_text, stage)
    if attempted and not any(update["status"] == "demonstrated" for update in applied[attempted["id"]]):
        attempted["since_progress"] = attempted.get("since_progress", 0) + 1
    for point_id, updates in applied.items():
        point = points[point_id]
        if student:
            evidence = "\n".join(dict.fromkeys(ref["quote"] for update in updates
                for ref in update["evidenceRefs"] if ref["messageId"] == student["messageId"]))
        else:
            evidence = "\n".join(dict.fromkeys(update["evidence"] for update in updates))
        if updates or point is attempted:
            point["assessment_history"].append({"stage": stage,
                "result": point["status"] if evidence or card_result else "unknown",
                "studentText": student_text, "evidence": evidence})

    _set_focus(dialogue, focus, after_class=after_class)
    dialogue["reply"] = reply
    message = {"role": "assistant", "text": reply, "pointId": focus["id"] if focus else None,
               "phase": _phase(dialogue, after_class, focus)}
    if displayed_card and focus and displayed_card["point_id"] == focus["id"]:
        message["cardId"] = displayed_card["id"]
    messages.append(message)
    return _changes(session, dialogue, messages, after_class=after_class)
