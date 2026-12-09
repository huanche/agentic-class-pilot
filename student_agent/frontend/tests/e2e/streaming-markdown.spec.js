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
