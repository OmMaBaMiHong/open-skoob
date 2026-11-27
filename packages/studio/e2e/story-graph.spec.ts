import { expect, test } from "@playwright/test";
test("Story Graph renders editor, tree, and inspector", async ({ page }) => { await page.goto("/story-graph"); await expect(page.getByRole("heading", { name: "Story Graph" })).toBeVisible(); await expect(page.getByText("First choice").first()).toBeVisible(); await expect(page.getByRole("button", { name: "Validate" })).toBeDisabled(); });
