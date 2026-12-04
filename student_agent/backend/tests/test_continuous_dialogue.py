"""Continuous dialogue through the session interface and the real model adapter."""
import json
from uuid import uuid4

import httpx
from openai import DefaultHttpxClient
import pytest

from backend.evidence import records
from backend.session.service import state
from backend.teaching import question_cards, service


POINTS = [
    {"id": "A", "title": "栈", "type": "concept", "details": {"explanation": "栈的删除顺序。", "understandingPoints": ["后进先出"]}},
    {"id": "B", "title": "队列", "type": "concept", "details": {"explanation": "队列的删除顺序。", "understandingPoints": ["先进先出", "从队首删除"]}},
]


@pytest.fixture
def provider(monkeypatch):
    monkeypatch.setenv("STUDENT_AGENT_API_KEY", "offline-key")
    monkeypatch.setenv("STUDENT_AGENT_BASE_URL", "https://dialogue.test/v1")
    packets, inputs = [], []

    def send(self, request, **kwargs):
        body = json.loads(request.content)
        inputs.append(body)
        payload = packets.pop(0)
        if callable(payload):
            payload = payload(body)
        message = {"role": "assistant", "content": payload if isinstance(payload, str)
                   else json.dumps(payload, ensure_ascii=False)}
        if isinstance(payload, dict) and "tool_calls" in payload:
            message = {"role": "assistant", "content": None, **payload}
        return httpx.Response(200, request=request, json={"id": "offline", "object": "chat.completion",
            "created": 0, "model": "offline", "choices": [{"index": 0, "message": message,
            "finish_reason": "tool_calls" if "tool_calls" in message else "stop"}]})

    monkeypatch.setattr(DefaultHttpxClient, "send", send)
    return packets, inputs


def tools_packet(*calls):
    return {"tool_calls": [{"id": uuid4().hex, "type": "function",
        "function": {"name": name, "arguments": json.dumps(arguments, ensure_ascii=False)}}
        for name, arguments in calls]}


def tutor_input(request):
    return json.loads(request["messages"][1]["content"])


def evidence_packet(*items, message_id=None):
    def respond(request):
        source = message_id or tutor_input(request)["student_message_id"]
        return tools_packet(("record_evidence", {"confirmations": [
            {"point_id": point_id, "requirement_id": requirement_id,
             "sources": [{"message_id": source, "quote": quote}]}
            for point_id, requirement_id, quote in items
        ]}))
    return respond


def lesson(points=POINTS):
    dialogue = service.new_dialogue(points, continuous=True)
    return records.normalize({"id": uuid4().hex, "lessonId": "lesson", "phase": "video",
                              "dialogue": dialogue, "messages": [], "courses": []})


def apply(session, command, *args):
    return records.transition(session, dict(session, **command(session, *args)), command_id=uuid4().hex)


def test_cross_point_confirmation_precedes_natural_transition(provider):
    packets, inputs = provider
    packets.append("栈的元素按什么顺序取出？")
    session = apply(lesson(), service.start_discussion)
    answer = "栈后进先出，队列先进先出。栈为什么适合撤销？"
    student_id = uuid4().hex
    session["_studentMessageId"] = student_id
    original_task = session["currentTaskId"]
    packets.extend([
        tools_packet(("record_evidence", {"confirmations": [
            {"point_id": point_id, "requirement_id": "understandingPoints:1",
             "sources": [{"message_id": student_id, "quote": quote}]}
            for point_id, quote in [("A", "栈后进先出"), ("B", "队列先进先出")]]})),
        "撤销先处理最后一次操作，正好符合栈的顺序。你已经说清了队列的顺序，现在想想从哪一端删除？",
    ])
    session = apply(session, service.classroom_turn, answer)
    assert len(session["messages"]) == 3
    student, response = session["messages"][-2:]
    assert student["text"] == answer
    context = tutor_input(inputs[-1])
    assert context["student_message"] == answer
    assert context["student_message_id"] == student["messageId"]
    assert "update_open_question" not in {item["function"]["name"] for item in inputs[-1]["tools"]}
    assert all(message["message_id"] != student["messageId"] for message in context["history"])
    assert student["taskId"] == original_task
    assert response["taskId"] == session["currentTaskId"] != original_task
    assert response["text"].startswith("撤销先处理")
    assert "从哪一端删除" in response["text"]
    assert service.describe_session(session)["learningProgress"]["currentPoint"] == "队列"
    a, b = session["dialogue"]["points"]
    assert a["status"] == "mastered"
    assert [item["status"] for item in b["requirements"]] == ["demonstrated", "unconfirmed"]
    for point in (a, b):
        assert point["requirements"][0]["evidenceRefs"][0]["messageId"] == student["messageId"]
    assert json.loads(inputs[-1]["messages"][-1]["content"])["focus"]["id"] == "B"


@pytest.mark.parametrize("after_class", [False, True], ids=["classroom", "postclass"])
def test_correct_card_can_confirm_mastery_and_advance_without_a_chat_answer(provider, monkeypatch, after_class):
    packets, _ = provider
    monkeypatch.setenv("STUDENT_SERVICE_KEY", "offline-session-key")
    question = {"prompt": "栈的元素按什么顺序弹出？", "options": ["后进先出", "先进先出"],
                "answer": 0, "explanation": "栈按后进先出弹出元素。"}
    packets.extend([tools_packet(("show_question_card", {"questions": [question]})), "请做题。"])
    session = apply(lesson(), service.start_discussion)
    card, = state(session)["questionGroups"]
    if after_class:
        session = apply(session, service.finish)
        classroom_feedback = state(session)["classroomFeedback"]
        packets.extend([tools_packet(("show_question_card", {})), "继续做之前的题。"])
        session = apply(session, service.start_postclass)
    packets.extend([
        tools_packet(("assess_card_evidence", {"assessments": [
            {"requirement_id": "understandingPoints:1", "question_ids": ["q1"],
             "justification": "题目问栈的弹出顺序，学生选了后进先出。", "unproven_parts": []},
        ]})),
        "答对了。接下来看队列。",
    ])
    choice = card["questions"][0]["options"].index("后进先出")
    session = apply(session, service.card_turn, card["id"], {"q1": choice})
    result = state(session)
    assert result["learningProgress"]["currentPoint"] == "队列"
    messages = result["postclassMessages"] if after_class else result["messages"]
    assert messages[-1]["text"] == "答对了。接下来看队列。"
    assert all(message["role"] == "assistant" for message in messages)
    if after_class:
        assert result["classroomFeedback"] == classroom_feedback
        assert result["feedback"]["points"][0]["status"] == "mastered"
    graded, = result["questionGroups"]
    assert graded["results"]["q1"]["correct"]
    assert graded["results"]["q1"]["explanation"] == question["explanation"]
    requirement = session["dialogue"]["points"][0]["requirements"][0]
    assert requirement["status"] == "demonstrated"
    assert requirement["evidenceRefs"] == [{"cardId": card["id"], "questionId": "q1"}]


def test_button_navigation_keeps_history_and_links_the_first_reply_at_the_new_point(provider):
    packets, inputs = provider
    packets.append("栈的元素按什么顺序取出？")
    session = apply(lesson(), service.start_discussion)
    opening = session["messages"][0]
    packets.append("现在来看队列。先到的人会从哪一端离开？")
    session = apply(session, service.navigate_point_turn, "next")
    assert session["messages"][:-1] == [opening]
    reply = session["messages"][-1]
    assert reply["role"] == "assistant"
    assert reply["text"] == "现在来看队列。先到的人会从哪一端离开？"
    assert len(inputs) == 2 and tutor_input(inputs[-1])["focus"]["id"] == "B"
    assert "move_focus" not in {item["function"]["name"] for item in inputs[-1]["tools"]}
    assert service.describe_session(session)["learningProgress"]["currentPoint"] == "队列"

    packets.append("队列按到达顺序处理。最早进来的人应该在哪里等待？")
    session = apply(session, service.classroom_turn, "队列是按什么顺序取的？")
    task = records.public_view(session)["currentTaskPublic"]
    assert task["topicId"] == "B"
    assert task["questionMessageId"] == reply["messageId"]

@pytest.fixture
def command_session(pg, monkeypatch):
    from fastapi.testclient import TestClient
    from backend import main
    from backend.infrastructure import persistence

    monkeypatch.setenv("PLATFORM_TO_STUDENT_KEY", "continuous-test-key")

    def create(points=POINTS):
        sid = uuid4().hex
        persistence.save({"id": sid, "lessonId": "lesson", "classroomId": "room", "videoRevision": "rev",
            "phase": "video", "dialogue": service.new_dialogue(points, continuous=True),
            "messages": [], "courses": [], "preparation": "ready",
            "context": {"userId": "student", "courseId": "course", "publication": {"id": "pub", "version": 1}}}, 0)
        path = f"/api/session/{sid}"
        headers = {"X-Platform-Learning-Key": "continuous-test-key",
                   "X-Platform-Protocol": "platform-cookie-v1", "X-Platform-User-Id": "student",
                   "X-Platform-Course-Id": "course"}

        def read():
            # Each request can reopen the persisted lesson independently of the previous client.
            with TestClient(main.app, headers=headers) as client:
                response = client.get(path)
            assert response.status_code == 200, response.text
            return response.json()

        def command(kind, text=None, **payload):
            view = read()
            if text is not None:
                payload["text"] = text
            if kind in {"next_point", "previous_point"} or "cardId" in payload:
                payload["taskId"] = (view["currentTaskPublic"] or {}).get("taskId")
            with TestClient(main.app, headers=headers) as client:
                response = client.post(path + "/commands", json={"commandId": uuid4().hex, "type": kind,
                    "payload": payload, "expectedStateVersion": view["stateVersion"],
                    "contentGeneration": view["contentGeneration"]})
            assert response.status_code == 200, response.text
            receipt = response.json()
            assert receipt["status"] == "completed", receipt
            return receipt["sessionView"]

        return read, command

    return create


def test_stalled_student_can_skip_then_resume_from_history_without_changing_classroom_snapshot(provider, command_session):
    packets, inputs = provider
    c = {"id": "C", "title": "双端队列", "type": "concept",
         "details": {"explanation": "可以在两端操作。", "understandingPoints": ["可在两端插入"]}}
    read, send = command_session([*POINTS, c])
    packets.append("栈的元素按什么顺序弹出？")
    send("start_discussion")
    answer = "栈后进先出，队列先进先出。栈为什么适合撤销？"
    packets.extend([
        evidence_packet(("A", "understandingPoints:1", "栈后进先出"),
                        ("B", "understandingPoints:1", "队列先进先出")),
        "撤销先处理最近的一次操作，和栈的取出顺序一致。已知道队列的顺序，现在从哪一端出队？",
    ])
    view = send("submit_answer", answer)
    student, response = view["messages"][-2:]
    assert response["taskId"] != student["taskId"]
    assert response["taskId"] == view["currentTaskPublic"]["taskId"]
    for index in range(6):
        packets.append("要用排队例子换个方法继续，还是点右箭头先学下一点？也可以先结束。")
        view = send("submit_answer", "我还是分不清从哪一头删。")
        context = tutor_input(inputs[-1])
        assert "review_recent_dialogue" not in context
        assert sum(message["text"] == "我还是分不清从哪一头删。"
                   for message in context["history"] if message["role"] == "student") == index
        assert view["currentTaskPublic"]["topicId"] == "B"
        assert view["canGoNextPoint"]
    model_requests = len(inputs)
    packets.append("我们来看看双端队列可以在哪些位置插入。")
    switched = send("next_point")
    assert switched["currentTaskPublic"]["topicId"] == "C"
    assert switched["messages"][-1]["text"] == "我们来看看双端队列可以在哪些位置插入。"
    assert len(inputs) == model_requests + 1
    ended = send("finish")
    snapshot = ended["classroomFeedback"]
    assert snapshot["counts"]["mastered"] == 1
    assert snapshot["points"][1]["skipped"] is True
    assert snapshot["points"][1]["requirements"][0]["evidenceRefs"][0]["messageId"] == student["messageId"]
    assert read()["classroomFeedback"] == snapshot
    packets.append("刚才卡在队首删除。想象第一个排队的人办完离开，他原来站在哪里？")
    resumed = send("continue_after_class")
    assert resumed["currentTaskPublic"]["topicId"] == "B"
    context = tutor_input(inputs[-1])
    assert any(m["point_id"] == "B" and m["text"] == "我还是分不清从哪一头删。" for m in context["history"])
    packets.extend([
        evidence_packet(("B", "understandingPoints:2", "从队首删除")),
        "对，先出队的人离开队首。继续看双端队列，它在哪些位置可以插入？",
    ])
    updated = send("submit_answer", "从队首删除。")
    assert updated["feedback"]["counts"]["mastered"] == 2
    assert updated["classroomFeedback"] == snapshot
    assert updated["currentTaskPublic"]["topicId"] == "C"


def test_all_mastered_still_allows_questions_and_review(provider, command_session):
    packets, _ = provider
    _, send = command_session(POINTS[:1])
    packets.append("栈的元素按什么顺序弹出？")
    send("start_discussion")
    packets.extend([
        evidence_packet(("A", "understandingPoints:1", "后进先出")),
        "顺序说对了。这个要求已经达成，你还可以提问或回看。",
    ])
    complete = send("submit_answer", "后进先出。")
    assert complete["afterClassComplete"] and complete["canGoPreviousPoint"]
    packets.append("撤销栈就是一个应用。")
    assert send("submit_answer", "有什么应用？")["messages"][-1]["text"] == "撤销栈就是一个应用。"
    packets.append("我们再看看栈的取出顺序。")
    assert send("previous_point")["messages"][-1]["text"] == "我们再看看栈的取出顺序。"
    packets.append("这次顺序说反了，栈是后进先出。")
    assert send("submit_answer", "先进先出。")["afterClassComplete"]
    assert send("finish")["classroomFeedback"]["endedEarly"] is False
    packets.append("你已经完成本课要求。还想聊聊栈的哪些用法？")
    assert send("continue_after_class")["postclassStage"] == "open"
    packets.append("函数调用栈也遵循后进先出。")
    assert send("postclass_answer", "函数调用也用栈吗？")["postclassStage"] == "open"
    packets.append("递归调用也是一层层返回的。")
    open_chat = send("submit_answer", "递归调用也是吗？")
    assert open_chat["postclassStage"] == "open"
    assert open_chat["messages"][-1]["text"] == "递归调用也是一层层返回的。"

def test_early_exit_before_conversation_starts_at_first_unlearned_point(provider, command_session):
    packets, inputs = provider
    _, send = command_session()
    ended = send("finish")
    assert ended["classroomFeedback"]["counts"]["not_assessed"] == 2
    assert ended["messages"] == []
    packets.append("我们从栈开始，想象一摞盘子。")
    resumed = send("continue_after_class")
    assert resumed["currentTaskPublic"]["topicId"] == "A"
    assert tutor_input(inputs[-1])["history"] == []


def test_card_results_reach_agent_and_chat_can_confirm_mastery(provider, monkeypatch):
    packets, inputs = provider
    monkeypatch.setenv("STUDENT_SERVICE_KEY", "offline-session-key")
    point = {"id": "memory", "title": "Push", "type": "memory",
             "details": {"statement": "Push 是插入操作。", "requiredElements": ["Push 是插入操作。"]}}
    session = lesson([point])

    def turn(command, *args):
        nonlocal session
        session = apply(session, command, *args)
        return state(session)
    first = {"prompt": "Push 的作用？", "options": ["插入", "删除"], "answer": 0,
             "explanation": "Push 将元素放入栈中。"}
    second = {"prompt": "把新元素压入栈顶用哪个操作？", "options": ["Push", "Pop"], "answer": 0,
              "explanation": "Push 将新元素放在栈顶。"}

    def retry_with_one_question(request):
        result = request["messages"][-1]
        assert result["role"] == "tool"
        assert result["content"] == "每张题卡只能包含一道题"
        return tools_packet(("show_question_card", {"questions": [first]}))

    def wait_for_submission(request):
        result = request["messages"][-1]
        assert result["role"] == "tool"
        assert result["content"].startswith("请等待学生完成当前题卡")
        return "试试这道题。"

    packets.extend([
        tools_packet(("show_question_card", {"questions": [first, second]})),
        retry_with_one_question,
        tools_packet(("show_question_card", {"questions": [second]})),
        wait_for_submission,
    ])
    opened = turn(service.start_discussion)
    card, = opened["questionGroups"]
    assert len(card["questions"]) == 1
    assert opened["messages"][-1]["cardId"] == card["id"]
    choice = card["questions"][0]["options"].index("插入")
    packets.extend([tools_packet(("show_question_card", {"questions": [second]})), "答对了，Push 将元素压入栈中。"])
    continued = turn(service.card_turn, card["id"], {"q1": choice})
    assert not continued["afterClassComplete"]
    graded, next_card = continued["questionGroups"]
    assert graded["id"] == card["id"] and graded["results"]["q1"]["correct"]
    assert next_card["id"] != card["id"] and next_card["results"] == {}
    assert continued["messages"][-1]["cardId"] == next_card["id"]
    assert len(next_card["questions"]) == 1 and "answer" not in next_card["questions"][0]
    context = tutor_input(inputs[-2])
    assert context["card_result"]["submitted"]["q1"]["correct"]
    assert context["card_result"]["remaining"] == 0
    assert context["card"]["results"]["q1"]["choice_text"] == "插入"
    assert len(context["card"]["questions"]) == 1

    closed = turn(service.finish)["classroomFeedback"]
    packets.extend([tools_packet(("show_question_card", {})), "继续上次的第二题。"])
    resumed = turn(service.start_postclass)
    assert resumed["postclassMessages"][-1]["cardId"] == next_card["id"]

    packets.append("答对了。请用自己的话解释 Push。")
    choice = next_card["questions"][0]["options"].index("Push")
    updated = turn(service.card_turn, next_card["id"], {"q1": choice})
    assert not updated["afterClassComplete"]
    assert all(message["role"] == "assistant" for message in updated["messages"])
    assert updated["classroomFeedback"] == closed
    assert updated["feedback"]["points"][0]["requirements"][0]["status"] == "unconfirmed"
    assert updated["currentTaskPublic"]["taskId"] == resumed["currentTaskPublic"]["taskId"]
    assert tutor_input(inputs[-1])["card_result"]["eligible_question_ids"] == ["q1"]
    tool_names = {item["function"]["name"] for item in inputs[-1]["tools"]}
    assert "assess_card_evidence" in tool_names and "record_evidence" not in tool_names

    packets.extend([evidence_packet(("memory", "requiredElements:1", "Push 是插入操作")),
                    "对，Push 把新元素放进栈。"])
    confirmed = turn(service.postclass_turn, "Push 是插入操作，会把新元素放进栈。")
    assert confirmed["afterClassComplete"]
    assert confirmed["classroomFeedback"] == closed
    assert confirmed["feedback"]["points"][0]["requirements"][0]["evidenceRefs"] == [
        {"messageId": confirmed["postclassMessages"][-2]["messageId"], "quote": "Push 是插入操作"}]

@pytest.mark.parametrize(("point", "question", "requirement_id"), [
    (POINTS[1], {
        "prompt": "甲先到、乙后到。按队列规则，谁先离开？",
        "options": ["甲先离开", "乙先离开"], "answer": 0,
        "explanation": "先到的甲先离开，体现了先进先出。",
    }, "understandingPoints:1"),
    ({
        "id": "design", "title": "有上限的撤销记录", "type": "design",
        "details": {"capability": "设计一个保留最近七步的撤销功能。",
                    "constraints": ["最多保留七步。"], "successCriteria": ["撤销最近一次操作。"]},
    }, {
        "prompt": "第八次操作完成后，哪种保留方式符合上限？",
        "options": ["只留最近七次", "保留全部八次"], "answer": 0,
        "explanation": "只留最近七次能满足七步上限。",
    }, "constraints:1"),
], ids=["concept", "design"])
def test_card_evidence_confirms_only_the_supported_requirement(provider, command_session, point, question, requirement_id):
    packets, inputs = provider
    read, send = command_session([point])
    packets.extend([tools_packet(("show_question_card", {"questions": [question]})), "试试这道选择题。"])
    opened = send("start_discussion")
    card, = opened["questionGroups"]
    assert opened["messages"][-1]["cardId"] == card["id"]
    assert "answer" not in card["questions"][0]

    packets.extend([
        tools_packet(("assess_card_evidence", {"assessments": [
            {"requirement_id": requirement_id, "question_ids": ["q2"],
             "justification": "尝试引用不存在的题。", "unproven_parts": []},
        ]})),
        tools_packet(("assess_card_evidence", {"assessments": [
            {"requirement_id": requirement_id, "question_ids": ["q1"],
             "justification": question["explanation"], "unproven_parts": []},
        ]})),
        "这题选对了。接下来看剩下的要求。",
    ])
    choice = card["questions"][0]["options"].index(question["options"][0])
    graded = send("submit_answer", cardId=card["id"], answers={"q1": choice})
    assert graded["questionGroups"][0]["results"]["q1"]["correct"]
    assert not graded["afterClassComplete"]
    context = tutor_input(inputs[-3])
    assert context["card"]["results"]["q1"]["choice_text"] == question["options"][0]
    assert context["card_result"]["submitted"]["q1"]["correct"]
    assert inputs[-2]["messages"][-1]["content"] == "只能引用本轮提交中独立答对的题目"
    send("finish")
    requirements = read()["classroomFeedback"]["points"][0]["requirements"]
    assert [r["id"] for r in requirements if r["status"] == "demonstrated"] == [requirement_id]


def test_student_can_request_help_and_finish_the_same_card(provider):
    packets, inputs = provider
    point = {"id": "memory", "title": "Push", "type": "memory",
             "details": {"statement": "Push 是插入操作。", "requiredElements": ["Push 是插入操作。"]}}
    packets.extend([tools_packet(("show_question_card", {"questions": [
        {"prompt": "Push 的作用？", "options": ["插入", "删除"], "answer": 0,
         "explanation": "Push 将元素放入栈中。"},
    ]})), "做一下这道题。"])
    session = apply(lesson([point]), service.start_discussion)
    card = service.describe_session(session)["questionGroups"][0]

    packets.extend([
        tools_packet(("mark_card_assisted", {"question_ids": ["q1"]})),
        "想想把元素压入栈顶是增加还是删除。",
    ])
    session = apply(session, service.classroom_turn, "给我个提示。")
    packets.append("这次选对了，再试着自己解释这个操作。")
    session = apply(session, service.card_turn, card["id"], {"q1": card["questions"][0]["options"].index("插入")})

    result = tutor_input(inputs[-1])["card_result"]
    assert result["card_id"] == card["id"] and result["submitted"]["q1"]["correct"]
    assert result["eligible_question_ids"] == []
    assert "assess_card_evidence" not in {item["function"]["name"] for item in inputs[-1]["tools"]}
    assert not service.describe_session(session)["afterClassComplete"]


@pytest.mark.parametrize("choice_text", ["插入", "删除"])
def test_saved_card_grades_without_updating_mastery_and_remains_available(provider, choice_text):
    packets, inputs = provider
    point = {"id": "memory", "title": "Push", "type": "memory", "details": {
        "statement": "Push 从栈顶插入。", "requiredElements": ["说明 Push 是插入操作，位置在栈顶。"]}}
    packets.extend([tools_packet(("show_question_card", {"questions": [
        {"prompt": "Push 的作用？", "options": ["插入", "删除"], "answer": 0,
         "explanation": "Push 是插入操作。"},
    ]})), "做一下这道题。"])
    session = apply(lesson([point]), service.start_discussion)
    session["dialogue"]["question_groups"][0]["questions"][0]["target_ids"] = ["requiredElements:1"]
    card = service.describe_session(session)["questionGroups"][0]
    choice = card["questions"][0]["options"].index(choice_text)
    if choice_text == "插入":
        packets.append(tools_packet(("assess_card_evidence", {"assessments": [
            {"requirement_id": "requiredElements:1", "question_ids": ["q1"],
             "justification": "学生选出操作类型。", "unproven_parts": ["插入位置"]},
        ]})))
    packets.append("Push 会插入元素。它从哪里插入？")
    session = apply(session, service.card_turn, card["id"], {"q1": choice})
    requirement = session["dialogue"]["points"][0]["requirements"][0]
    assert requirement["status"] == "unconfirmed"
    context = tutor_input(inputs[-1])
    assert context["card_result"]["submitted"]["q1"]["correct"] is (choice_text == "插入")
    assert context["card_result"]["eligible_question_ids"] == (["q1"] if choice_text == "插入" else [])

    packets.append(f"你刚才选的是{choice_text}。Push 会插入元素。")
    apply(session, service.classroom_turn, "我刚才选了什么？")
    context = tutor_input(inputs[-1])
    assert context["card_result"] is None
    previous, = context["card_history"]
    assert previous["id"] == card["id"] and previous["results"]["q1"]["choice"] == choice
    assert previous["results"]["q1"]["choice_text"] == choice_text
    assert previous["results"]["q1"]["explanation"] == "Push 是插入操作。"


@pytest.mark.parametrize("next_topic", ["B", None])
def test_resume_uses_history_and_ignores_question_labels_in_older_snapshots(provider, next_topic):
    packets, inputs = provider
    packets.append("栈的元素按什么顺序弹出？")
    session = apply(lesson(POINTS if next_topic else POINTS[:1]), service.start_discussion)
    question = "撤销多个操作时，怎么确定撤销到哪一步？"
    packets.extend([
        evidence_packet(("A", "understandingPoints:1", "后进先出")),
        "取出顺序对了。要回答你问的撤销范围，还需要先区分单次和批量撤销。",
    ])
    session = apply(session, service.classroom_turn, f"后进先出。{question}")
    assert session["dialogue"]["points"][0]["status"] == "mastered"
    if next_topic:
        packets.append("先想想排队时谁先离开。")
        session = apply(session, service.classroom_turn, "好的。")
    session = apply(session, service.finish)
    session["dialogue"]["points"][0]["open_issue"] = {"text": question, "sequence": 2, "encountered": True}
    session["dialogue"]["points"][0]["since_progress"] = 3
    snapshot = session["classroomFeedback"]
    packets.append("继续看队列，可以从哪一端删除元素？" if next_topic else "本课要求已掌握，欢迎继续提问。")
    session = apply(session, service.start_postclass)
    context = tutor_input(inputs[-1])
    assert (context["focus"] or {}).get("id") == next_topic
    assert any(m["role"] == "student" and question in m["text"] for m in context["history"])
    assert "resume_issue" not in context and "open_question" not in (context["focus"] or {})
    assert "update_open_question" not in {item["function"]["name"] for item in inputs[-1]["tools"]}
    assert "open_issue" not in session["dialogue"]["points"][0]
    assert "since_progress" not in session["dialogue"]["points"][0]
    assert session["messages"][-1]["pointId"] == next_topic
    assert session["postclassStage"] == ("remediation" if next_topic else "open")
    assert session["classroomFeedback"] == snapshot


@pytest.mark.parametrize("newer_chat", [False, True])
def test_resume_uses_newest_student_work_across_chat_and_partial_cards(provider, newer_chat):
    packets, inputs = provider
    memory = {"id": "B", "title": "入栈", "type": "memory",
              "details": {"statement": "新元素放在栈顶。", "requiredElements": ["在栈顶插入。"]}}
    packets.extend(["栈的元素按什么顺序弹出？", "先想想盘子的摆放。"])
    session = apply(lesson([POINTS[0], memory]), service.start_discussion)
    session = apply(session, service.classroom_turn, "好的。")
    packets.append("请提交题卡。")
    session = apply(session, service.navigate_point_turn, "next")
    # Restore a multi-question card created before single-question generation.
    saved_card = question_cards.prepare_group({"questions": [
        {"prompt": "从哪端压入？", "options": ["栈顶", "栈底"], "answer": 0,
         "explanation": "压入发生在栈顶。"},
        {"prompt": "Push 会增加还是减少元素？", "options": ["增加", "减少"], "answer": 0,
         "explanation": "入栈会增加元素。"},
    ]}, memory, track_requirements=False)
    session["dialogue"].setdefault("question_groups", []).append(saved_card)
    session["messages"][-1]["cardId"] = saved_card["id"]
    card = service.describe_session(session)["questionGroups"][-1]
    packets.append("这次选错了，压入发生在栈顶。")
    session = apply(session, service.card_turn, card["id"], {"q1": card["questions"][0]["options"].index("栈底")})
    submitted_card = tutor_input(inputs[-1])["card"]
    assert [q["id"] for q in submitted_card["questions"]] == ["q1", "q2"]
    assert "answer" not in submitted_card["questions"][1]
    assert set(submitted_card["results"]) == {"q1"}
    if newer_chat:
        packets.extend(["再看看栈的顺序。", "可以用盘子来想。", "这是刚才那张题卡。"])
        session = apply(session, service.navigate_point_turn, "previous")
        session = apply(session, service.classroom_turn, "我知道最后放在上面，但不明白为什么要先从上面取。")
        session = apply(session, service.navigate_point_turn, "next")
    session = apply(session, service.finish)
    packets.append("我们从刚才做到的地方接着来。")
    apply(session, service.start_postclass)
    context = tutor_input(inputs[-1])
    assert context["focus"]["id"] == ("A" if newer_chat else "B")
    if not newer_chat:
        assert context["card"]["id"] == card["id"]
        assert not context["card"]["results"]["q1"]["correct"]
        assert "q2" not in context["card"]["results"]


@pytest.mark.parametrize(("question_count", "expected_point"), [(1, "B"), (2, "A")],
                         ids=["single-question", "legacy-multiple-questions"])
def test_resume_after_a_card_is_completed(provider, question_count, expected_point):
    packets, inputs = provider
    packets.extend(["来复习栈。", "可以用盘子来想。", "请完成这张题卡。"])
    session = apply(lesson(), service.start_discussion)
    session = apply(session, service.classroom_turn, "为什么要先取最上面的盘子？")
    session = apply(session, service.navigate_point_turn, "next")
    questions = [
        {"prompt": "队列从哪一端删除？", "options": ["队首", "队尾"], "answer": 0, "explanation": "从队首删除。"},
        {"prompt": "谁先离开队列？", "options": ["先到的", "后到的"], "answer": 0, "explanation": "先到的先离开。"},
    ]
    card = question_cards.prepare_group({"questions": questions[:question_count]}, POINTS[1], track_requirements=False)
    session["dialogue"].setdefault("question_groups", []).append(card)
    session["messages"][-1]["cardId"] = card["id"]
    packets.append("已完成题卡。")
    session = apply(session, service.card_turn, card["id"], {q["id"]: q["answer"] for q in card["questions"]})
    session = apply(session, service.finish)
    packets.append("接着学。")
    apply(session, service.start_postclass)
    assert tutor_input(inputs[-1])["focus"]["id"] == expected_point


def test_question_card_history_is_scoped_to_the_current_point(provider):
    packets, inputs = provider
    points = [{"id": point_id, "title": title, "type": "memory",
               "details": {"statement": title, "requiredElements": [title]}}
              for point_id, title in [("A", "栈顶操作"), ("B", "队首操作")]]
    session = lesson(points)
    assert "current_task" not in session["dialogue"]
    session["dialogue"]["current_task"] = {"pointId": "B", "stage": "recall", "question": "旧题目"}
    cards = []
    for point_id, correct, other in [("A", "栈顶", "栈底"), ("B", "队首", "队尾")]:
        packets.extend([tools_packet(("show_question_card", {"questions": [
            {"prompt": f"{point_id} 在哪里操作？", "options": [correct, other], "answer": 0,
             "explanation": f"正确位置是{correct}。"},
        ]})), "请提交题卡。"])
        session = (apply(session, service.start_discussion) if point_id == "A"
                   else apply(session, service.navigate_point_turn, "next"))
        assert "current_task" not in session["dialogue"]
        task = records.public_view(session)["currentTaskPublic"]
        assert task["topicId"] == point_id
        assert task["taskId"] == session["messages"][-1]["taskId"]
        card = service.describe_session(session)["questionGroups"][-1]
        cards.append(card)
        packets.append("看看题卡解析。")
        session = apply(session, service.card_turn, card["id"], {"q1": card["questions"][0]["options"].index(other)})

    packets.extend(["回到栈顶操作。", "你当时选了栈底。"])
    session = apply(session, service.navigate_point_turn, "previous")
    apply(session, service.classroom_turn, "我当时选了什么？")
    for request in inputs[-2:]:
        recent, = tutor_input(request)["card_history"]
        assert recent["id"] == cards[0]["id"]
        assert recent["results"]["q1"]["explanation"] == "正确位置是栈顶。"


def test_card_history_keeps_every_previous_card_on_a_submission_turn(provider):
    packets, inputs = provider
    session = lesson()
    cards = []
    for index in range(6):
        prompt = f"第 {index + 1} 道栈的练习题"
        packets.extend([tools_packet(("show_question_card", {"questions": [
            {"prompt": prompt, "options": ["后进先出", "先进先出"], "answer": 0,
             "explanation": "栈是后进先出的。"},
        ]})), "试试这道题。"])
        if not cards:
            session = apply(session, service.start_discussion)
        else:
            previous = cards[-1]
            choice = previous["questions"][0]["options"].index("后进先出")
            session = apply(session, service.card_turn, previous["id"], {"q1": choice})
        cards.append(service.describe_session(session)["questionGroups"][-1])

    last = cards[-1]
    choice = last["questions"][0]["options"].index("后进先出")
    packets.append("这题也答对了。")
    apply(session, service.card_turn, last["id"], {"q1": choice})
    context = tutor_input(inputs[-1])
    assert context["card"]["id"] == last["id"]
    assert [card["id"] for card in context["card_history"]] == [card["id"] for card in cards[:-1]]
    for remembered, original in zip(context["card_history"], cards):
        assert remembered["questions"] == original["questions"]
        assert remembered["results"]["q1"]["correct"]
        assert remembered["results"]["q1"]["choice_text"] == "后进先出"


def test_assistant_text_cannot_become_evidence_and_original_student_message_is_retained(provider):
    packets, inputs = provider
    packets.append("举个例子，栈后进先出。请讲讲你的理解。")
    session = apply(lesson(), service.start_discussion)
    assistant_id = session["messages"][-1]["messageId"]
    packets.append("你说了正确的顺序，我再解释一下。")
    session = apply(session, service.classroom_turn, "最后放进去的先拿出来。")
    original = session["messages"][-2]
    packets.extend([
        evidence_packet(("A", "understandingPoints:1", "栈后进先出"), message_id=assistant_id),
        evidence_packet(("A", "understandingPoints:1", "最后放进去的先拿出来"), message_id=original["messageId"]),
        tools_packet(("move_focus", {"point_id": "B"})),
        "你前面已经正确说出了取出顺序。接下来看看队列的顺序。",
    ])
    session = apply(session, service.classroom_turn, "听懂了。")
    requirement = session["dialogue"]["points"][0]["requirements"][0]
    assert requirement["studentText"] == original["text"]
    assert requirement["evidenceRefs"][0]["messageId"] == original["messageId"]
    assert any(m["role"] == "tool" and "证据必须逐字引用已有学生消息" in m["content"]
               for m in inputs[-1]["messages"])
    assert session["learningRecords"]["observations"][-1]["assessmentResult"] == "unknown"

def test_failed_reply_does_not_publish_partial_reply_or_mastery(provider):
    from backend.contracts import SessionError

    packets, _ = provider
    packets.append("栈的元素按什么顺序弹出？")
    session = apply(lesson(), service.start_discussion)
    original = json.loads(json.dumps(session))
    assessment = evidence_packet(("A", "understandingPoints:1", "后进先出"))
    advance = tools_packet(("move_focus", {"point_id": "B"}))
    packets.extend([assessment, advance, ""])
    with pytest.raises(SessionError) as failure:
        service.classroom_turn(session, "后进先出。")
    assert failure.value.code == "MODEL_UNAVAILABLE"
    assert session == original
    packets.extend([assessment, advance, "正确。接下来看看队列的顺序。"])
    updated = apply(session, service.classroom_turn, "后进先出。")
    assert updated["dialogue"]["points"][0]["status"] == "mastered"
    assert sum(message["role"] == "student" for message in updated["messages"]) == 1
