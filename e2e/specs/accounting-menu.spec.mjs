import {expect,test} from "../fixtures/playwright.fixture.mjs";

test("accounting menu opens annual folders and Lucky checklist across headers", async ({ownerPage:page, authenticatedPage}) => {
  for (const path of ["/", "/google-drive", "/consignment-costs"]) {
    await page.goto(path);
    await page.getByLabel("เปิดเมนู").click();
    const nav = page.locator("nav.menu-panel");
    for (const label of ["ระบบฝากขาย","ระบบบัญชี","ต้นทุนสินค้าฝากขาย","ทะเบียนฝากขายรายเดือน","ฝากขายลัคกี้","Checklist งานค้าง","เอกสารบัญชีรายปี","เงินกู้ยืมจากหุ้นส่วน","ตั้งค่า Google Drive"]) {
      await expect(nav.getByText(label,{exact:true})).toBeVisible();
    }
    await nav.getByText("เอกสารบัญชีรายปี").click();
    await page.reload();
    await expect(page.getByText("เอกสารบัญชี ปี 2569")).toHaveAttribute("href",/^https:\/\/drive.google.com\/drive\/folders\//);
    await expect(page.getByText("เอกสารบัญชี ปี 2570")).toBeVisible();
  }
  await page.goto("/");
  await page.getByLabel("เปิดเมนู").click();
  await page.getByText("ฝากขายลัคกี้",{exact:true}).click();
  await expect(page.getByText("ทะเบียนคุมยอดรวม ปี 2569")).toHaveAttribute("href",/^https:\/\/docs.google.com\/spreadsheets/);
  await page.getByText("Checklist งานค้าง").click();
  await page.reload();
  await expect(page.getByText(/สิงหาคม/)).toHaveAttribute("href",/#gid=25690811$/);
  for (const path of ["/lucky-consignment","/lucky-checklist","/accounting-files"]) {
    expect((await authenticatedPage.request.get(path)).status()).toBe(403);
  }
  expect((await page.request.get("/api/healthz/release/bad")).status()).toBe(404);
});
