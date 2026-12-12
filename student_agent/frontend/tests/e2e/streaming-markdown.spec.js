import { test, expect } from "@playwright/test";

test("streams markdown progressively and sanitizes hostile markup", async ({ page }) => {
  const courses = [{ id: "c", title: "流式课", lessons: [{ id: "lesson", title: "流式讨论", week: 1 }] }];
  const snapshot = Buffer.from(JSON.stringify({ lessonId: "lesson", phase: "discussion" })).toString("base64url") + ".signature";
  let current = { sessionId: "s", userId: "u", lessonId: "lesson", phase: "discussion", agentStage: "recall", stateVersion: 1,
    contentGeneration: 0, courses, messages: [], preparation: "ready", browserCourseKey: "u:c", browserKey: "u:c:lesson", browserSnapshot: snapshot };
  await page.addInitScript(() => localStorage.setItem("student_last_course:u", "c"));
  await page.route("**/api/session/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/identity")) return route.fulfill({ json: { userId: "u", csrfToken: "test" } });
    if (path.endsWith("/platform-entry")) return route.fulfill({ json: { platformUrl: "http://platform.example" } });
    if (path === "/api/session/start") return route.fulfill({ json: { sessionId: "catalog", userId: "u", phase: "idle", courses, messages: [], stateVersion: 0, browserCourseKey: "u:c" } });
    if (path.endsWith("/resume") || path === "/api/session/s") return route.fulfill({ json: current });
    if (path === "/api/session/presence") return route.fulfill({ status: 204 });
    if (path.endsWith("/commands/stream")) {
      const body = route.request().postDataJSON();
      const chunks = ["### 小结\n", "- 要点一\n", "**关键概念**\n", "```python\nx = 1\n```\n", "<script>window.__xss = true</script><img src=x onerror=\"window.__xss = true\">[恶意链接](javascript:window.__xss=true)"];
      current = { ...current, stateVersion: 3, messages: [{ role: "student", phase: "recall", text: body.payload.text }, { role: "assistant", phase: "recall", text: chunks.join("") }] };
      const sse = `event: accepted\ndata: ${JSON.stringify({ commandId: body.commandId, stateVersion: 2 })}\n\n`
        + chunks.map(delta => `event: text_delta\ndata: ${JSON.stringify({ commandId: body.commandId, delta })}\n\n`).join("")
        + `event: completed\ndata: ${JSON.stringify({ commandId: body.commandId, appliedStateVersion: 3, sessionView: current })}\n\n`;
      return route.fulfill({ status: 200, contentType: "text/event-stream", body: sse });
    }
    if (path.endsWith("/commands")) return route.fulfill({ json: { commandId: "legacy", status: "completed", sessionView: current } });
    throw new Error(`Unexpected request: ${path}`);
  });
  await page.goto("/app/");
  await page.getByRole("button", { name: /流式讨论/ }).click();
  await page.getByRole("textbox").fill("请总结");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const log = page.getByRole("log");
  await expect(log.locator("h3")).toHaveText("小结");
  await expect(log.locator("ul li").first()).toContainText("要点一");
  await expect(log.locator("strong")).toHaveText("关键概念");
  await expect(log.locator("code")).toHaveText("x = 1");
  await expect(log.locator("script")).toHaveCount(0);
  await expect(log.locator("[onerror]")).toHaveCount(0);
  await expect(log.locator('a[href^="javascript:"]')).toHaveCount(0);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  await expect(log.getByText("关键概念", { exact: false })).toHaveCount(1);
});

async function liveDiscussion(page, debugEnabled = false) {
  const courses = [{ id: "c", title: "流式课", lessons: [{ id: "lesson", title: "流式讨论", week: 1 }] }];
  const initial = { sessionId: "s", userId: "u", lessonId: "lesson", phase: "discussion", agentStage: "recall",
    typedTeaching: true, continuousDialogue: true, questionGroups: [], messages: [], stateVersion: 1, courses,
    browserCourseKey: "u:c", browserKey: "u:c:lesson", preparation: "ready" };
  let current = initial;
  const calls = [];
  await page.addInitScript(debugEnabled => {
    localStorage.setItem("student_last_course:u", "c");
    const encoder = new TextEncoder();
    const original = window.fetch;
    const commands = [];
    window.liveDiscussion = { commands };
    window.fetch = (path, options) => {
      if (!String(path).endsWith("/commands/stream")) return original(path, options);
      const body = JSON.parse(options.body);
      const command = { body };
      const stream = new ReadableStream({
        start(controller) {
          command.close = () => controller.close();
          command.emit = (event, data) => controller.enqueue(encoder.encode(
            `event: ${event}\ndata: ${JSON.stringify({ commandId: body.commandId, ...data })}\n\n`,
          ));
          const abort = () => { command.aborted = true; controller.error(options.signal.reason); };
          options.signal.addEventListener("abort", abort, { once: true });
          command.emit("accepted", { stateVersion: body.expectedStateVersion + 1, debugEnabled });
        },
      });
      commands.push(command);
      return Promise.resolve(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }));
    };
  }, debugEnabled);
  await page.route("**/api/session/**", route => {
    const path = new URL(route.request().url()).pathname;
    calls.push(path);
    if (path.endsWith("/identity")) return route.fulfill({ json: { userId: "u", csrfToken: "test" } });
    if (path.endsWith("/platform-entry")) return route.fulfill({ json: { platformUrl: "http://platform.example" } });
    if (path.endsWith("/start")) return route.fulfill({ json: {
      ...initial, sessionId: "catalog", lessonId: null, phase: "idle", browserKey: "u:c:catalog",
    } });
    if (path.endsWith("/resume") || path === "/api/session/s") return route.fulfill({ json: current });
    if (path.endsWith("/presence")) return route.fulfill({ status: 204 });
    const commandId = path.split("/").at(-2);
    if (path.endsWith("/abort")) {
      current = { ...initial, stateVersion: 2 };
      return route.fulfill({ json: { commandId, status: "cancelled", sessionView: current } });
    }
    if (path.endsWith("/status")) {
      if (calls.filter(call => call === path).length === 1) {
        return route.fulfill({ json: { commandId, status: "processing", sessionView: current } });
      }
      current = { ...initial, stateVersion: 3, messages: [{ role: "assistant", text: "恢复的完整回复" }] };
      return route.fulfill({ json: { commandId, status: "completed", sessionView: current } });
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  await page.goto("/app/");
  await page.getByRole("button", { name: /流式讨论/ }).click();
  return { initial, calls, set: value => { current = value; } };
}

test("stop removes temporary cards and restores original text for an immediate resend", async ({ page }) => {
  const { initial, calls } = await liveDiscussion(page);
  const input = page.getByRole("textbox");
  const log = page.getByRole("log");
  await input.fill("我的原话");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("button", { name: "停止" })).toBeVisible();
  await page.evaluate(() => {
    const [command] = window.liveDiscussion.commands;
    command.emit("text_delta", { delta: "**临时回复**" });
    command.emit("tool_card", { card: { id: "badge", kind: "mastery_unlocked", pointTitle: "临时徽章", summaries: ["掌握条件"] } });
  });
  await expect(log.getByText("临时回复")).toBeVisible();
  await expect(log.getByText("临时徽章")).toBeVisible();
  await page.getByRole("button", { name: "停止" }).click();
  await expect(input).toHaveValue("我的原话");
  await expect(log.getByText(/临时回复|临时徽章|我的原话/)).toHaveCount(0);
  const stored = await page.evaluate(() => ({
    draft: localStorage.getItem("student_draft:u:s"),
    pending: localStorage.getItem("student_pending_command:u:s"),
    aborted: window.liveDiscussion.commands[0].aborted,
  }));
  expect(stored).toEqual({ draft: "我的原话", pending: null, aborted: true });
  await input.fill("我的原话，补充说明");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("button", { name: "停止" })).toBeVisible();
  const submitted = await page.evaluate(session => {
    const [first, second] = window.liveDiscussion.commands;
    second.emit("completed", { sessionView: session });
    return [first.body, second.body];
  }, { ...initial, stateVersion: 4, messages: [{ role: "assistant", text: "重发成功" }] });
  expect(submitted[1].commandId).not.toBe(submitted[0].commandId);
  expect(submitted[1].expectedStateVersion).toBe(2);
  await expect(log.getByText("重发成功")).toBeVisible();
  expect(calls.filter(path => path.endsWith("/abort"))).toHaveLength(1);
});

for (const interruption of ["disconnect", "reload"]) {
  test(`recovers the same command after ${interruption} without stopping it`, async ({ page }) => {
    const { initial, calls, set } = await liveDiscussion(page);
    await page.getByRole("textbox").fill("待恢复的回答");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByRole("button", { name: "停止" })).toBeVisible();
    const command = await page.evaluate(() => window.liveDiscussion.commands[0].body);
    set({ ...initial, stateVersion: 2, pendingSubmission: { ...command, status: "processing" } });
    if (interruption === "reload") await page.reload();
    else await page.evaluate(() => window.liveDiscussion.commands[0].close());
    await expect(page.getByRole("log").getByText("恢复的完整回复")).toBeVisible();
    expect(calls.filter(path => path.endsWith("/abort"))).toHaveLength(0);
    expect(calls.filter(path => path.endsWith(`/${command.commandId}/status`))).toHaveLength(2);
    expect(await page.evaluate(() => localStorage.getItem("student_pending_command:u:s"))).toBeNull();
  });
}

test("streamed question selections survive completion and grading updates the same card", async ({ page }) => {
  const { initial } = await liveDiscussion(page, true);
  const question = { id: "q1", prompt: "哪一项符合条件？", options: ["选项 A", "选项 B"] };
  const group = { id: "practice", active: true, questions: [question], results: {} };
  const card = { id: "issued", kind: "question_card", cardId: group.id, group };
  await page.getByRole("textbox").fill("请给我一道题");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("button", { name: "停止" })).toBeVisible();
  await page.evaluate(card => window.liveDiscussion.commands[0].emit("tool_card", { card }), card);
  const practice = page.getByRole("region", { name: "知识点练习" });
  const submit = practice.getByRole("button", { name: "提交已完成的题目" });
  await practice.getByRole("radio", { name: "选项 A" }).check();
  await expect(submit).toBeDisabled();
  await expect(practice.getByText("解析：")).toHaveCount(0);

  const issued = { ...initial, stateVersion: 3, questionGroups: [group],
    messages: [{ role: "assistant", cardId: group.id, text: "先做这道题" }] };
  await page.evaluate(session => window.liveDiscussion.commands[0].emit("completed", { sessionView: session }), issued);
  await expect(practice).toHaveCount(1);
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByRole("button", { name: "停止" })).toBeVisible();
  const graded = { ...group, results: { q1: { answer: 0, correct: true, choice: 0, explanation: "因为满足条件" } } };
  await page.evaluate(card => {
    const command = window.liveDiscussion.commands[1];
    command.emit("tool_card", { card });
    command.emit("debug_trace", { kind: "tool_result", toolName: "grade", payload: { graded: true }, durationMs: 5 });
  }, { ...card, id: "graded", group: graded });
  await expect(practice).toHaveCount(1);
  await expect(practice.getByText("因为满足条件")).toBeVisible();
  const drawer = page.locator(".debug-trace-drawer");
  await drawer.locator("summary").click();
  await expect(drawer.getByText(/tool_result.*grade/)).toBeVisible();
  await page.evaluate(session => window.liveDiscussion.commands[1].emit("completed", { sessionView: session }),
    { ...issued, stateVersion: 5, questionGroups: [graded] });
  await expect(page.getByRole("button", { name: "停止" })).toHaveCount(0);
  await expect(drawer.getByText(/tool_result.*grade/)).toBeVisible();
});
