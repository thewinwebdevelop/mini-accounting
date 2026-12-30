import { readFile } from "node:fs/promises";
import { expect, test } from "../fixtures/playwright.fixture.mjs";

test("partner loan pool, skipped months, capped repayments and reload", async ({ownerPage:page, authenticatedPage}) => {
  expect((await authenticatedPage.request.get("/api/partner-loans")).status()).toBe(403);
  await page.goto("/");
  await page.getByLabel("เปิดเมนู").click();
  await page.getByRole("link",{name:"เงินกู้ยืมจากหุ้นส่วน"}).click();
  const submit = async (id,date,amount) => {
    const form = page.locator("#"+id);
    await form.locator("[name=date]").fill(date);
    await form.locator("[name=amount]").fill(amount);
    await form.locator("button").click();
  };
  await submit("borrow","2026-12-23","49999");
  await expect(page.locator("#balance")).toHaveText("49,999.00");
  await submit("borrow","2026-12-25","40000");
  await expect(page.locator("#balance")).toHaveText("89,999.00");
  await submit("profit","2027-01","-500");
  await expect(page.locator("#schedule")).toContainText("-500.00");
  await submit("profit","2027-02","30000");
  await expect(page.locator("#schedule")).toContainText("9,000.00");
  await submit("pay","2027-02-28","9001");
  await expect(page.getByRole("status")).toContainText("ยอดคืนเกิน");
  await submit("pay","2027-02-28","9000");
  await expect(page.locator("#balance")).toHaveText("80,999.00");
  await submit("profit","2027-03","500000");
  await expect(page.locator("#schedule")).toContainText("80,999.00");
  await page.reload();
  await expect(page.locator("#history")).toContainText("2026-12-23รับเงินกู้49,999.00");
  await expect(page.locator("#history")).toContainText("2026-12-25รับเงินกู้40,000.00");
  await expect(page.locator("#history")).toContainText("คืนงวด 2027-02");
  await expect(page.locator("#balance")).toHaveText("80,999.00");
  await expect(page.locator("#schedule")).toContainText("80,999.00");
  await expect(page.locator("#schedule")).toContainText("2027-02-10");
  expect((await authenticatedPage.request.get("/api/partner-loans?format=csv")).status()).toBe(403);
  const downloaded = page.waitForEvent("download");
  await page.getByRole("link",{name:"ดาวน์โหลดทะเบียนเงินกู้ CSV"}).click();
  const csv = await readFile(await (await downloaded).path(),"utf8");
  expect(csv.trim().split("\r\n").slice(1)).toEqual([
    "1,2026-12-23,รับเงินกู้จากหุ้นส่วน,,49999.00,0.00,49999.00",
    "2,2026-12-25,รับเงินกู้จากหุ้นส่วน,,40000.00,0.00,89999.00",
    "5,2027-02-28,คืนเงินต้น,2027-02,0.00,9000.00,80999.00"
  ]);
});
