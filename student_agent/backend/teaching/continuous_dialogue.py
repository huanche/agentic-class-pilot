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


PROMPT = """你是本课的导师。围绕当前知识点（focus）主动开展教学，结合已有对话和学生的实际表现推进，帮助学生达到这个知识点的掌握要求。
收到题卡提交后，先判断这次作答证明了哪些掌握要求，能确认的先记录，再根据更新后的进度回复。
判定时只看题目要求学生作出的区分和学生实际选的内容。题卡解析和导师之前讲过的事实不算学生的作答。
如果因此进入下一个知识点，先反馈学生刚才证明了什么，再衔接新知识点的教学。
仍有缺口时，针对具体缺口给反馈或请学生解释；只有下一题能评估新的缺口或学生希望继续练习时才发新题。"""


class Source(BaseModel):
    model_config = ConfigDict(extra="forbid")
    message_id: str
    quote: str = Field(min_length=1, max_length=2000)


class Confirmation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    point_id: str
    requirement_id: str
    sources: list[Source] = Field(min_length=1, max_length=8)


class CardAssessment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    requirement_id: str
    question_ids: list[str] = Field(min_length=1, max_length=4)
    justification: str = Field(min_length=1, description=(
        "写明要求包含的判定要点，以及学生作答已经证明了哪些要点。"))
    unproven_parts: list[str] = Field(description=(
        "逐项列出本轮题卡没有证明的要点。只在题目和所选答案足以证明整条要求时填空列表。"))


class CardQuestion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    prompt: str
    options: list[str]
    answer: int = Field(strict=True)
    explanation: str


def _json(value):
    return json.dumps(value, ensure_ascii=False)


def _point_context(point):
    if point is None:
        return None
    return {key: point[key] for key in ("id", "title", "type", "details", "status")} | {
        "requirements": [{key: item[key] for key in ("id", "text", "status")} for item in point["requirements"]]}


def _history(messages, focus, *, resuming):
    recent = set(range(max(0, len(messages) - 24), len(messages)))
    by_point = defaultdict(list)
    for index, message in enumerate(messages):
        by_point[message.get("pointId")].append(index)
    if focus:
        recent.update(by_point[focus["id"]][-16:])
    if resuming:
        for indices in by_point.values():
            recent.update(indices[-6:])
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
        "answer_result": "unclear",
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
    for card in dialogue.get("question_groups", []):
        point = pending.get(card["point_id"])
        question_count = len(card["questions"])
        result_count = len(card["results"])
        if point and result_count and (question_count == 1 or result_count < question_count):
            # Older snapshots only have the tutor message that displayed the card.
            sequence = card.get("last_submission_sequence", card_mentions.get(card["id"], 0))
            if sequence > latest_card[0]:
                latest_card = (sequence, point)
    if latest_card[0] >= latest_chat[0]:
        return latest_card[1]
    return latest_chat[1] or next(iter(pending.values()), None)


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
    dialogue.pop("current_task", None)
    points = {point["id"]: point for point in dialogue["points"]}
    for point in points.values():
        # Drop retired annotations from older snapshots on the next teaching turn.
        point.pop("open_issue", None)
        point.pop("since_progress", None)
    messages = list(session["messages"])
    focus = typed_state.current(dialogue, after_class=after_class)
    if direction is not None:
        focus = _navigation_target(dialogue, focus, direction, after_class=after_class)
    elif resuming:
        focus = _resume_topic(dialogue, points, messages)
    _set_focus(dialogue, focus, after_class=after_class)

    student = None
    if text is not None:
        text = text.strip()
        student = {"role": "student", "text": text, "messageId": session.get("_studentMessageId") or uuid4().hex,
                   "pointId": focus["id"] if focus else None, "phase": _phase(dialogue, after_class, focus)}
        messages.append(student)
    recent = _history(messages, focus, resuming=resuming)
    visible = {message["messageId"]: message for message in recent if message.get("messageId")}
    attempted = focus if student and focus and focus["status"] != "mastered" else None
    applied = defaultdict(list)
    displayed_card = None
    card_result = None
    card_quotes = {}
    student_text = text or ""

    if card_id is not None:
        group = card_teaching.grade_submission(dialogue, focus, card_id, answers)
        submitted_point_id = focus["id"]
        displayed_card = group
        group["last_submission_sequence"] = len(messages) + 1
        remaining = len(group["questions"]) - len(group["results"])
        assisted_ids = set(group.get("assisted_question_ids", []))
        card_quotes = {
            q["id"]: f"{q['prompt']}：选择 {q['options'][answers[q['id']]]}"
            for q in group["questions"]
            if q["id"] in answers and group["results"][q["id"]]["correct"]
            and not group.get("assisted") and q["id"] not in assisted_ids
        }
        student_text = "\n".join(card_quotes.values())
        submitted_results = {key: dict(group["results"][key]) for key in answers}
        for key in card_quotes:
            # 判分解析是给学生的反馈，不参与这次掌握证据判断。
            submitted_results[key].pop("explanation", None)
        card_result = {"card_id": card_id, "submitted": submitted_results,
                       "remaining": remaining, "eligible_question_ids": list(card_quotes)}

    def card_context(current_card=None):
        if current_card is None and focus:
            current_card = card_teaching.pending_card(dialogue, focus)
        card = _card_context(current_card) if current_card else None
        if card and card["id"] == card_id:
            for key in card_quotes:
                card["results"][key].pop("explanation", None)
        return {
            "card": card,
            "card_history": [_card_context(group) for group in dialogue.get("question_groups", [])
                             if focus and group["point_id"] == focus["id"] and group is not current_card],
        }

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
    def assess_card_evidence(assessments: list[CardAssessment]) -> dict:
        """在回复前，评估本轮题卡对掌握要求的覆盖情况。系统只确认 unproven_parts 为空的要求。

        只引用 card_result.eligible_question_ids 中独立答对的题。按题干和学生所选内容判断实际考查了什么。
        对照要求原文逐项核对事实、位置、条件、原因或步骤。假设学生只知道题目直接考到的部分，
        其余部分完全不知道，如果仍能选对，就不能确认整条要求。
        例如，要求回答操作的类型和位置，只选对「插入」不能证明知道插入位置，即使解析已经给出了位置。
        只认得正确选项也不能据此确认需要解释、论证或实际设计的能力。
        即使选对的题只覆盖了部分要求，也可以提交评估。把剩余缺口填入 unproven_parts 并请学生补充。
        """
        point = points[submitted_point_id]
        requirement_ids = {item["id"] for item in point["requirements"]}
        selected_ids = [item.requirement_id for item in assessments]
        if not set(selected_ids) <= requirement_ids or len(set(selected_ids)) != len(selected_ids):
            raise ValueError("掌握确认必须对应本轮题卡所在知识点的有效要求，每项最多提交一次")
        updates = []
        for item in assessments:
            question_ids = list(dict.fromkeys(item.question_ids))
            if not set(question_ids) <= card_quotes.keys():
                raise ValueError("只能引用本轮提交中独立答对的题目")
            if item.unproven_parts:
                continue
            quotes = [card_quotes[qid] for qid in question_ids]
            updates.append({"requirement_id": item.requirement_id, "status": "demonstrated",
                            "evidence": "\n".join(quotes), "gap": "",
                            "evidenceRefs": [{"cardId": card_id, "questionId": qid} for qid in question_ids],
                            "sourceText": "\n".join(quotes),
                            "sources": [{"turn": len(messages) + 1, "quote": quote} for quote in quotes]})
        if not updates:
            return {"focus": _point_context(focus), "progress": []}
        turns = [message["text"] if message["role"] == "student" else "" for message in messages]
        return apply_evidence({submitted_point_id: updates}, turns=[*turns, student_text])

    @tool
    def mark_card_assisted(question_ids: list[str]) -> dict:
        """给待做题卡的题目提供实质性提示前，标记对应题目。这些题仍可提交和判分。"""
        group = card_teaching.pending_card(dialogue, focus) if focus else None
        pending_ids = {q["id"] for q in group["questions"] if q["id"] not in group["results"]} if group else set()
        if not question_ids or not set(question_ids) <= pending_ids:
            raise ValueError("只能标记当前待做题卡中未提交的题目")
        assisted_ids = sorted(set(group.get("assisted_question_ids", [])) | set(question_ids))
        group["assisted_question_ids"] = assisted_ids
        return {"card_id": group["id"], "assisted_question_ids": assisted_ids}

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
        """把当前知识点的一道单选或判断题发成可点击的题卡。学生在卡片上选择并提交后，系统会判分并显示解析。

        发新题前参考 card 和 card_history，避免重复已有题目或只改题干措辞。
        发新题时传入仅包含一道题的 questions。填写 prompt（题干）、options（2–4 个不同选项）、
        answer（正确选项的下标，从 0 开始）、explanation（判分解析）。
        系统会打乱选项，题干和解析请引用选项文字。有未提交的题卡时，省略 questions 可重新显示原题卡。
        学生提交后先反馈并推进教学，需要针对新的缺口练习或学生主动要求练习时再发下一张。
        """
        nonlocal displayed_card
        if not focus or dialogue.get("cards_version") != 1:
            raise ValueError("题卡需要当前知识点和支持题卡的会话")
        if questions is not None and len(questions) != 1:
            raise ValueError("每张题卡只能包含一道题")
        group = card_teaching.pending_card(dialogue, focus)
        if group is not None and questions is not None:
            raise ValueError("请等待学生完成当前题卡；如需显示原题卡，请省略 questions")
        if group is None:
            if questions is None:
                raise ValueError("没有待做题卡；发新题时请传入一道题")
            group = question_cards.prepare_group(
                {"questions": [questions[0].model_dump()]},
                focus, track_requirements=False)
            card_teaching.add_card(dialogue, group, after_class=after_class)
        displayed_card = group
        return _card_context(group)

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
    }
    tools = [show_question_card]
    if student:
        tools.insert(0, record_evidence)
        if focus and card_teaching.pending_card(dialogue, focus):
            tools.append(mark_card_assisted)
    if card_quotes:
        tools.insert(0, assess_card_evidence)
    if direction is None:
        tools.append(move_focus)
    reply = _reply(context, tools)

    if attempted and not applied[attempted["id"]]:
        _apply_point(attempted, [], student_text, stage)
    for point_id, updates in applied.items():
        point = points[point_id]
        if student:
            evidence = "\n".join(dict.fromkeys(ref["quote"] for update in updates
                for ref in update["evidenceRefs"] if ref["messageId"] == student["messageId"]))
        else:
            evidence = "\n".join(dict.fromkeys(update["evidence"] for update in updates))
        if updates or point is attempted:
            point["assessment_history"].append({"stage": stage,
                "result": point["status"] if evidence else "unknown",
                "studentText": student_text, "evidence": evidence})

    _set_focus(dialogue, focus, after_class=after_class)
    dialogue["reply"] = reply
    message = {"role": "assistant", "text": reply, "pointId": focus["id"] if focus else None,
               "phase": _phase(dialogue, after_class, focus)}
    if displayed_card and focus and displayed_card["point_id"] == focus["id"]:
        message["cardId"] = displayed_card["id"]
    messages.append(message)
    return _changes(session, dialogue, messages, after_class=after_class)
