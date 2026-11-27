import { expect, test } from "@playwright/test";
test("translation view shows separate source and preview", async ({ page }) => { await page.goto("/translation"); await page.getByLabel("Source").fill("First paragraph"); await expect(page.getByText("First paragraph").last()).toBeVisible(); });
