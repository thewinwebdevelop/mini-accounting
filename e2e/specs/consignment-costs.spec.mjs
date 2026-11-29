import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "../fixtures/playwright.fixture.mjs";

test("imports costs, fills a Shopee report, retries sync, and preserves a closed report", async ({ ownerPage: page, localApp, mock, authenticatedPage }) => {
  const config = path.join(localApp.rootDir, "config");
  await mkdir(config, { recursive: true });
  await writeFile(path.join(config, "google-drive-config.json"), JSON.stringify({ clientId: "fixture-client", clientSecret: "fixture-secret" }));
  await writeFile(path.join(config, "google-drive-token.json"), JSON.stringify({ access_token: "fixture-access", refresh_token: "fixture-refresh", expiresAt: Date.now() + 3600000 }));
  const catalog = "ConsignmentCatalogFixture";
  const report = "ShopeeCostsReportFixture";
  const range = (id, value) => `/v4/spreadsheets/${id}/values/${encodeURIComponent(value)}`;
  const summaryRange = range(report, "'สรุปตาม SKU'!A7:F");
  const costRange = range(report, "'สรุปตาม SKU'!F7:F9");
  const catalogTable = page.getByRole("table", { name: "รายการต้นทุน", exact: true });
  const summary = [
    ["ชื่อสินค้า", "Parent SKU", "ตัวเลือก SKU", "ชื่อตัวเลือก", "จำนวนที่นับ (ชิ้น)"],
    ["เสื้อฝากขาย", "P1", "FIX-01", "ฟ้า", 4],
    ["กระโปรงฝากขาย", "P2", "ไม่ระบุ", "ครีม", 2],
  ];
  mock.scriptResponse({ provider: "google", endpoint: range(catalog, "'ต้นทุน'!A:Z"), body: {
    values: [["ชื่อสินค้า", "SKU", "ชื่อตัวเลือก", "ต้นทุนสินค้า"], ["เสื้อฝากขาย", "FIX-01", "ฟ้า", 29.5]],
  } });
  const mockSummary = () => mock.scriptResponse({ provider: "google", endpoint: summaryRange, body: { values: summary } });
  const deny = await authenticatedPage.request.get("/api/consignment-costs");
  expect(deny.status()).toBe(403);
  await page.goto("/");
  await page.getByLabel("เปิดเมนู").click();
  await page.getByRole("link", { name: "ต้นทุนสินค้าฝากขาย" }).click();
  await expect(page.getByRole("heading", { name: "ต้นทุนสินค้าฝากขาย" })).toBeVisible();
  await page.getByLabel("ลิงก์ Google Sheet สำหรับนำเข้า").fill(`https://docs.google.com/spreadsheets/d/${catalog}/edit`);
  await page.getByLabel("ชื่อแท็บต้นทุน").fill("ต้นทุน");
  await page.getByRole("button", { name: "ตรวจรายการนำเข้า" }).click();
  await expect(page.getByLabel("รายการนำเข้า")).toContainText("29.50");
  await expect(catalogTable).not.toContainText("FIX-01");
  await page.getByRole("button", { name: "บันทึกรายการนำเข้า" }).click();
  await expect(catalogTable).toContainText("FIX-01");
  await page.reload();
  await expect(catalogTable).toContainText("29.50");

  mockSummary();
  mock.scriptResponse({ provider: "google", endpoint: costRange, body: { updatedRows: 3 } });
  await page.goto(`/consignment-costs?report=${report}`);
  await page.getByRole("button", { name: "ดึงต้นทุนเข้ารายงาน" }).click();
  await expect(page.getByLabel("ต้นทุน กระโปรงฝากขาย ครีม")).toBeVisible();
  expect(JSON.parse(mock.requests.findLast((r) => r.method === "PUT" && decodeURIComponent(r.path) === decodeURIComponent(costRange)).body).values)
    .toEqual([["ต้นทุนต่อหน่วย (บาท)"], [29.5], [""]]);
  await page.reload();
  await page.getByLabel("ต้นทุน กระโปรงฝากขาย ครีม").fill("0");
  mockSummary();
  mock.scriptResponse({ provider: "google", endpoint: costRange, status: 503, body: { error: "retry" } });
  await page.getByRole("button", { name: "บันทึกและอัปเดต Google Sheet" }).click();
  await expect(page.getByRole("status")).toContainText("ซิงก์ไม่สำเร็จ");
  await page.reload();
  await expect(catalogTable).toContainText("กระโปรงฝากขาย");
  mockSummary();
  mock.scriptResponse({ provider: "google", endpoint: costRange, body: { updatedRows: 3 } });
  await page.getByRole("button", { name: "ดึงต้นทุนเข้ารายงาน" }).click();
  await expect(page.getByRole("status")).toContainText("อัปเดต Google Sheet แล้ว");
  expect(JSON.parse(mock.requests.findLast((r) => r.method === "PUT" && decodeURIComponent(r.path) === decodeURIComponent(costRange)).body).values)
    .toEqual([["ต้นทุนต่อหน่วย (บาท)"], [29.5], [0]]);
  const editAmount = async amount => {
    await page.getByRole("row").filter({ hasText: "FIX-01" }).getByRole("button", { name: "แก้ไข" }).click();
    await page.getByLabel("ต้นทุนต่อหน่วย (บาท)", { exact: true }).fill(amount);
    await page.getByRole("button", { name: "บันทึกต้นทุน", exact: true }).click();
    await expect(catalogTable).toContainText(`${amount}.00`);
  };
  await editAmount("35");
  mockSummary();
  mock.scriptResponse({ provider: "google", endpoint: costRange, body: { updatedRows: 3 } });
  await page.getByRole("button", { name: "ดึงต้นทุนเข้ารายงาน" }).click();
  await expect(page.getByRole("status")).toContainText("อัปเดต Google Sheet แล้ว");
  expect(JSON.parse(mock.requests.findLast(request => request.method === "PUT").body).values)
    .toEqual([["ต้นทุนต่อหน่วย (บาท)"], [35], [0]]);
  await page.getByRole("button", { name: "ปิดรายงาน", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("ปิดรายงานแล้ว");
  await editAmount("45");
  await page.reload();
  await expect(catalogTable).toContainText("45.00");
  await expect(page.getByRole("status")).toContainText("ปิดรายงานแล้ว");
  await expect(page.getByRole("button", { name: "ดึงต้นทุนเข้ารายงาน" })).toBeHidden();
  const priorWrites = mock.requests.filter(request => request.method === "PUT").length;
  const closedResponse = await page.request.post(`/api/consignment-costs/reports/${report}/sync`, { data: {} });
  expect(await closedResponse.json()).toMatchObject({ closed: true, missing: [] });
  expect(mock.requests.filter(request => request.method === "PUT")).toHaveLength(priorWrites);

  const nextReport = "ShopeeNextMonthFixture";
  mock.scriptResponse({ provider: "google", endpoint: range(nextReport, "'สรุปตาม SKU'!A7:F"), body: { values: summary } });
  mock.scriptResponse({ provider: "google", endpoint: range(nextReport, "'สรุปตาม SKU'!F7:F9"), body: { updatedRows: 3 } });
  await page.goto(`/consignment-costs?report=${nextReport}`);
  await page.getByRole("button", { name: "ดึงต้นทุนเข้ารายงาน" }).click();
  await expect(page.getByRole("status")).toContainText("อัปเดต Google Sheet แล้ว");
  expect(JSON.parse(mock.requests.findLast(request => request.method === "PUT").body).values)
    .toEqual([["ต้นทุนต่อหน่วย (บาท)"], [45], [0]]);
});
