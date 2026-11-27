import { expect, test } from "@playwright/test";

test("create Story and enter the primary authoring workflow", async ({ page }) => {
  let stories: unknown[] = [];
  await page.route("**/api/v1/stories**", async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      const input = request.postDataJSON();
      const story = { ...input, platform: "other", status: "incubating", targetChapters: 200, chapterWordCount: 3000, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      stories = [story];
      await route.fulfill({ status: 201, json: story });
      return;
    }
    if (/\/stories\/signal-city$/u.test(request.url())) await route.fulfill({ json: stories[0] });
    else if (/\/chapters$/u.test(request.url())) await route.fulfill({ json: [] });
    else await route.fulfill({ json: stories });
  });
  await page.goto("/");
  await page.getByRole("link", { name: "New Story" }).click();
  await page.getByLabel("Story ID").fill("signal-city");
  await page.getByLabel("Title").fill("Signal City");
  await page.getByRole("button", { name: "Create Story" }).click();
  await expect(page.getByRole("heading", { name: "Signal City" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Write next" })).toBeVisible();
});
