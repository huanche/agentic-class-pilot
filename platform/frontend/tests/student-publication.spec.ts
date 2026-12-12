import { expect, test } from "@playwright/test"

test.use({ storageState: { cookies: [], origins: [] } })

test("课程发布查询失败后可重试，只有确认未发布时才提示等待", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("platform_session_known", "1"))
  await page.route("**/api/v1/users/me*", route =>
    route.fulfill({ json: { id: "student", role: "student", full_name: "学生" } }))
  await page.route("**/api/v1/platform/status", route =>
    route.fulfill({ json: { studentAgentReady: true } }))
  await page.route("**/api/v1/enrollments/my-courses", route =>
    route.fulfill({ json: { data: [{ id: "a", title: "数据结构" }, { id: "b", title: "算法" }] } }))
  await page.route("**/courses/b/published-content", route =>
    route.fulfill({ json: { knowledgePackage: null, classroomAvailable: false } }))
  let available = false
  await page.route("**/courses/a/published-content", route =>
    available
      ? route.fulfill({ json: { knowledgePackage: { entries: [] }, classroomAvailable: true } })
      : route.fulfill({ status: 503, json: { detail: "服务不可用" } }))
  await page.goto("/student")
  await expect(page.getByText("课程资料加载失败")).toBeVisible()
  await expect(page.getByText("等待教师发布")).toHaveCount(1)
  available = true
  await page.getByRole("button", { name: "重试", exact: true }).click()
  await expect(page.getByRole("button", { name: "进入学习" })).toBeEnabled()
})
