import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 } });

test("mobile navigation does not squeeze the Skoob workspace", async ({ page }) => {
  await page.goto("/");

  const openNavigation = page.getByRole("button", { name: "打开导航" });
  await expect(openNavigation).toBeVisible();
  await expect(page.getByRole("heading", { name: "还没有书" })).toBeVisible();

  await openNavigation.click();
  await expect(page.getByRole("button", { name: "项目设置" })).toBeVisible();
  await page.getByRole("button", { name: "项目设置" }).click();

  await expect(page).toHaveURL(/#\/settings$/);
  await expect(page.getByRole("heading", { name: "项目设置" })).toBeVisible();
  await expect(openNavigation).toBeVisible();
});
