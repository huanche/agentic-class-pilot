import { test, expect } from "@playwright/test";

const playerUrl = "http://127.0.0.1:3107/classroom-player/room-2";
const summary = [{ id: "c", title: "计算机网络", lessons: [
  { id: "L1", title: "第一课", week: 1, lessonNumber: 1, playerUrl: null },
  { id: "L2", title: "分组交换与帧中继基础", week: 2, lessonNumber: 1, playerUrl: null },
] }];
const feedback = { summary: "保留本次学习反馈", points: [] };
const messages = [
  { role: "student", text: "保留我的课堂复述", phase: "recall" },
  { role: "assistant", text: "保留导师回复", phase: "recall", toolCards: [
    { id: "mastery", kind: "mastery_unlocked", pointTitle: "分组交换", summaries: ["解释存储转发"] },
    { id: "focus", kind: "focus_moved", fromPointTitle: "分组交换", toPointTitle: "帧中继" },
  ] },
];
const postclassMessages = [{ role: "assistant", text: "保留我的课后对话", phase: "postclass-open" }];

async function boot(page, { entry = "catalog", missingUrl = false, completed = true, failures = 0, wrongCourse = false, archived = false, requiresReset = false } = {}) {
  const courses = structuredClone(summary);
  courses[0].lessons[1] = { ...courses[0].lessons[1], playerUrl: missingUrl ? null : playerUrl, classroomId: "room-2" };
  const snapshot = Buffer.from(JSON.stringify({ lessonId: "L2", phase: "done" })).toString("base64url") + ".signature";
  const saved = { sessionId: "saved", userId: "u", stateVersion: 5, contentGeneration: 0, lessonId: "L2", phase: requiresReset ? "discussion" : "done", courses, feedback, messages,
    requiresLessonReset: requiresReset, historicalReadOnly: archived,
    postclassMessages, postclassStage: "open", preparation: "ready", browserCourseKey: "u:c" };
  const catalog = { sessionId: "catalog", userId: "u", stateVersion: 0, lessonId: null, phase: "idle", courses: summary,
    messages: [], browserCourseKey: "u:c" };
  const requests = [];
  let attempts = 0;
  await page.addInitScript(({ snapshot, entry, completed }) => {
    localStorage.setItem("student_last_course:u", "c");

    localStorage.setItem("student_browser_last_key:u", entry === "done" ? "u:c:L2" : "u:c:catalog");
    if (completed) localStorage.setItem("student_browser_locator:u:c:L2", JSON.stringify({sessionId:"saved",lessonId:"L2",phase:"done"}));
  }, { snapshot, entry, completed });
  await page.route("**/classroom-player/**", route => route.fulfill({ contentType: "text/html", body: "<p>课堂播放器</p>" }));
  await page.route("**/api/session/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/commands/stream")) return route.fulfill({ status: 404, json: { detail: "Not Found" } });
    if (path === "/api/session/presence") {
      expect(route.request().method()).toBe("POST");
      expect(route.request().headers()["x-csrf-token"]).toBeTruthy();
      return route.fulfill({ status: 204 });
    }
    requests.push(path);
    let body;
    let status = 200;
    if (path.endsWith("/identity")) body = {userId:"u",csrfToken:"synthetic-csrf"};
    else if (path.endsWith("/platform-entry")) body = { freshSessionMode: true, platformUrl: "http://platform.example" };
    else if (path.endsWith("/start")) body = path.endsWith("/postclass/start") ? { ...saved, phase: "postclass" } : catalog;
    else if (path.endsWith("/resume")) {
      status = completed ? 200 : 404;
      body = completed ? saved : { detail: "该课时暂无历史会话", code: "HISTORY_NOT_FOUND" };
    }
    else if (path.endsWith("/browser-restore")) body = saved;
    else if (path.includes("/begin/")) body = { ...saved, phase: "video", feedback: null };
    else if (path.endsWith("/commands")) {
      const command=route.request().postDataJSON();
      const view=command.type==="start_discussion" ? {...saved,phase:"discussion",agentStage:"wrapup"} : command.type==="continue_after_class" ? {...saved,postclassStage:"open"} : saved;
      body={commandId:command.commandId,status:"completed",sessionView:{...view,stateVersion:7}};
    }
    else if (path.endsWith("/reset")) {
      const command = route.request().postDataJSON();
      expect(command.expectedStateVersion).toBe(saved.stateVersion);
      body = { commandId: command.commandId, status: "completed", sessionView: catalog };
    }
    else if (path.endsWith("/discussion")) body = { ...saved, phase: "discussion", agentStage: "wrapup" };
    else if (path.endsWith("/end")) body = saved;
    else if (path.endsWith("/playback")) {
      attempts += 1;
      status = attempts <= failures ? 503 : 200;
      body = status === 503 ? { detail: "平台服务暂不可用" }
        : { courseId: wrongCourse ? "other" : "c", lesson: { ...courses[0].lessons[1], playerUrl } };
    } else throw new Error(`Unexpected API call: ${path}`);
    await route.fulfill({ status, json: body });
  });
  await page.goto("/app/");
  return requests;
}

async function enterCompleted(page) {
  await page.getByRole("button", { name: /分组交换与帧中继基础/ }).click();
  await expect(page.locator("details.knowledge-feedback > summary")).toBeVisible();
  if (await page.locator("details.knowledge-feedback").getAttribute("open") === null) await page.locator("details.knowledge-feedback > summary").click();
  await expect(page.getByText(feedback.summary)).toBeVisible();
}

async function expectReplay(page) {
  await expect(page.getByLabel("课后视频播放器").locator("iframe")).toHaveAttribute("src", `${playerUrl}?embedded=player&replay=1`);
  await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
}

test("replay immediately after ending a lesson", async ({ page }) => {
  const requests = await boot(page, { completed: false });
  await page.getByRole("button", { name: /分组交换与帧中继基础/ }).click();
  await page.getByRole("button", { name: "开始或继续上课" }).click();
  await page.getByRole("button", { name: "进入复述与讨论 →" }).click();
  await page.getByRole("button", { name: "确定进入复述与讨论" }).click();
  await page.getByRole("button", { name: "结束本课并查看反馈" }).click();
  await page.getByRole("button", { name: "回看视频" }).click();
  await expectReplay(page);
  expect(requests.filter(path => path.endsWith("/playback"))).toHaveLength(0);
});

test("embedded player fills the available width and keeps its controls inside the iframe", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 810 });
  await boot(page);
  await enterCompleted(page);
  await page.getByRole("button", { name: "回看视频" }).click();
  const slot = page.getByLabel("课后视频播放器");
  const iframe = slot.locator("iframe");
  const frameBody = page.frameLocator('iframe[title="课程播放器"]').locator("body");
  const resize = height => frameBody.evaluate((_, height) => {
    parent.postMessage({ source: "teacher-workspace", type: "PLAYER_LAYOUT", payload: { height } }, location.origin);
  }, height);
  await expect(iframe).toBeVisible();
  await expect(page.getByRole("button", { name: "打开课堂进程" })).toBeVisible();
  expect((await iframe.boundingBox()).width).toBeGreaterThan(1250);
  await resize(720);
  await expect(iframe).toHaveCSS("height", "720px");
  await expect(slot).toHaveAttribute("data-player-sized", "true");

  await page.setViewportSize({ width: 390, height: 844 });
  await resize(342);
  await expect(iframe).toHaveCSS("height", "342px");
  expect((await iframe.boundingBox()).width).toBeGreaterThan(350);
  await resize(0);
  await expect(iframe).toHaveCSS("height", "342px");
  await expect(page.getByRole("button", { name: "返回学习反馈" })).toBeVisible();
});

test("reenter completed lesson from catalog and retain feedback and conversation", async ({ page }) => {
  await boot(page);
  await enterCompleted(page);
  await page.getByRole("button", { name: "回看视频" }).click();
  await expectReplay(page);
  await page.getByRole("button", { name: "返回学习反馈" }).click();
  await expect(page.locator("details.knowledge-feedback > summary")).toBeVisible();
  if (await page.locator("details.knowledge-feedback").getAttribute("open") === null) await page.locator("details.knowledge-feedback > summary").click();
  await expect(page.getByText(feedback.summary)).toBeVisible();
  await page.getByRole("button", { name: "与 AI 自由提问" }).click();
  await expect(page.getByText(postclassMessages[0].text)).toBeVisible();
  await page.getByRole("button", { name: "返回学习反馈" }).click();
  await page.getByRole("button", { name: "返回课时列表" }).click();
  await expect(page.getByRole("button", { name: /第一课/ })).toBeVisible();
  await enterCompleted(page);
  await page.getByRole("button", { name: "回看视频" }).click();
  await expectReplay(page);
});

test("fresh platform entry restores the completed lesson for replay", async ({ page }) => {
  await boot(page);
  const token = Buffer.from(JSON.stringify({ uid: "u", cid: "c" })).toString("base64url") + ".signature";
  await page.goto(`/app/?launch_token=${token}`);
  await enterCompleted(page);
  await page.getByRole("button", { name: "回看视频" }).click();
  await expectReplay(page);
});

test("reload directly into a completed lesson and replay", async ({ page }) => {
  await boot(page, { entry: "done" });
  await page.getByRole("button", { name: "回看视频" }).click();
  await expectReplay(page);
});

test("completed lesson exposes restored conversation history", async ({ page }) => {
  await boot(page, { entry: "done" });
  for (let visit = 0; visit < 2; visit++) {
    if (visit) await page.reload();
    await page.getByText(/查看历史会话/).click();
    const history = page.getByRole("log", { name: "历史课堂与课后对话" });
    await expect(history).toContainText(messages[0].text);
    const reply = history.locator(".msg__bubble").filter({ hasText: "保留导师回复" });
    await expect(reply.getByText("解释存储转发")).toHaveCount(1);
    await expect(reply.getByText("分组交换 → 帧中继")).toHaveCount(1);
  }
});

test("missing saved URL is fetched without restarting the lesson", async ({ page }) => {
  const requests = await boot(page, { missingUrl: true });
  await enterCompleted(page);
  await page.getByRole("button", { name: "回看视频" }).click();
  await expectReplay(page);
  expect(requests.filter(path => path.endsWith("/playback"))).toHaveLength(1);
  expect(requests.some(path => path.includes("/begin/"))).toBe(false);
});

test("failed playback lookup stays on feedback and can be retried", async ({ page }) => {
  await boot(page, { missingUrl: true, failures: 1 });
  await enterCompleted(page);
  await page.getByRole("button", { name: "回看视频" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("平台服务暂不可用");
  await expect(page.locator("details.knowledge-feedback > summary")).toBeVisible();
  if (await page.locator("details.knowledge-feedback").getAttribute("open") === null) await page.locator("details.knowledge-feedback > summary").click();
  await expect(page.getByText(feedback.summary)).toBeVisible();
  await expect(page.getByLabel("课后视频播放器")).toHaveCount(0);
  await page.getByRole("button", { name: "重试回看" }).click();
  await expectReplay(page);
});

test("playback response from another course is rejected", async ({ page }) => {
  await boot(page, { missingUrl: true, wrongCourse: true });
  await enterCompleted(page);
  await page.getByRole("button", { name: "回看视频" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("播放信息与当前课时不匹配");
  await expect(page.locator("details.knowledge-feedback > summary")).toBeVisible();
  if (await page.locator("details.knowledge-feedback").getAttribute("open") === null) await page.locator("details.knowledge-feedback > summary").click();
  await expect(page.getByText(feedback.summary)).toBeVisible();
  await expect(page.getByLabel("课后视频播放器")).toHaveCount(0);
});

test("player error returns to feedback with a retry action", async ({ page }) => {
  await boot(page);
  await enterCompleted(page);
  await page.getByRole("button", { name: "回看视频" }).click();
  await expectReplay(page);
  await page.frameLocator('iframe[title="课程播放器"]').locator("body").evaluate(() => {
    parent.postMessage({ type: "PLAYER_ERROR", message: "课堂播放器暂不可用" }, location.origin);
  });
  await expect(page.getByRole("main").getByRole("alert")).toContainText("课堂播放器暂不可用");
  await expect(page.locator("details.knowledge-feedback > summary")).toBeVisible();
  if (await page.locator("details.knowledge-feedback").getAttribute("open") === null) await page.locator("details.knowledge-feedback > summary").click();
  await expect(page.getByText(feedback.summary)).toBeVisible();
  await page.getByRole("button", { name: "重试回看" }).click();
  await expectReplay(page);
});


test("archived legacy lesson keeps feedback and replay", async ({ page }) => {
  await boot(page, { archived: true });
  await enterCompleted(page);
  await expect(page.getByRole("button", { name: "与 AI 自由提问" })).toHaveCount(0);
  await page.getByRole("button", { name: "回看视频" }).click();
  await expectReplay(page);
});

test("unfinished legacy lesson offers an explicit reset before starting over", async ({ page }) => {
  const requests = await boot(page, { requiresReset: true });
  await page.getByRole("button", { name: /分组交换与帧中继基础/ }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("课堂已升级，请重置本课重新开始。");
  await page.getByRole("button", { name: "重置本课学习进度" }).click();
  await expect(page.getByRole("group", { name: "确认重置本课学习进度" })).toBeVisible();
  await page.getByRole("button", { name: "确认重置本课" }).click();
  await expect(page.getByRole("button", { name: /分组交换与帧中继基础/ })).toBeVisible();
  expect(requests).toContain("/api/session/saved/reset");
});
