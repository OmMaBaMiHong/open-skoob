import { expect, test } from "@playwright/test";
test("Play HUD renders stable gauges", async ({ page }) => { await page.goto("/play"); await expect(page.getByText("Day 1 / 08:00")).toBeVisible(); await expect(page.getByRole("button", { name: "Apply action" })).toBeDisabled(); });
