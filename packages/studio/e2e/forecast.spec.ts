import { expect, test } from "@playwright/test";
test("forecast view keeps branch selection explicit", async ({ page }) => { await page.goto("/forecast"); await expect(page.getByRole("heading", { name: "Forecast" })).toBeVisible(); await expect(page.getByRole("button", { name: "Select branch" }).first()).toBeDisabled(); });
