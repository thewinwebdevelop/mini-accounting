import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");
const cwd = fileURLToPath(new URL(".", import.meta.url));
test("MCP proposals, browser review, revision conflict, reverse search and isolated persistence", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mapping-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const web = spawn(process.execPath, ["web.mjs", dir, "0"], { cwd });
  t.after(() => web.kill());
  const url = String((await once(web.stdout, "data"))[0]).trim();
  const call = (name, body, query = "") =>
    JSON.parse(
      execFileSync(process.execPath, ["client.mjs", dir, name, query], {
        cwd,
        input: JSON.stringify(body),
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
  const item = {
    shop: "demo",
    parent: "SH-123",
    option: "เซต",
    productId: "123",
    variationId: "44",
    components: [
      { sku: "A", quantity: 1, cost: 80 },
      { sku: "SH-577-ขาว", quantity: 1, cost: 75 },
    ],
  };
  const items = [
    item,
    {
      ...item,
      option: "เสื้อ",
      variationId: "45",
      components: [item.components[0]],
    },
  ];
  assert.equal(call("draft", { revision: 0, items }).draftsSaved, 2);
  assert.throws(() => call("draft", { revision: 0, items }));
  assert.throws(() => call("draft", { revision: 1, items: [item, item] }));
  assert.throws(() => call("review", { revision: 1, items }));
  assert.equal((await fetch(url + "/review", { method: "POST" })).status, 403);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const p = await browser.newPage();
  p.setDefaultTimeout(4000);
  p.on("dialog", (d) => d.accept());
  await p.goto(url + "/sku-mapping");
  await p.click("#where");
  assert.equal(await p.locator(".card").count(), 1);
  await p.click(".card");
  assert.equal(await p.inputValue("#variationId"), "44");
  await p.locator(".qty").last().fill("2");
  await p.click("#review");
  await p.waitForSelector(".done");
  await p.reload();
  await p.click(".card:has(.done)");
  assert.equal(await p.locator(".qty").last().inputValue(), "2");
  assert.match(await p.innerText("#summary"), /230.00/);
  assert.equal(await p.inputValue("#option"), "เซต");
  const data = call("lookup", undefined, "577");
  assert.equal(data.rows[0].status, "reviewed");
  assert.equal(data.rows[0].components[1].quantity, 2);
  call("draft", { revision: data.revision, items: [item] });
  await p.click("#save");
  await p.waitForSelector("#message.error");
  await p.setViewportSize({ width: 390, height: 844 });
  await p.reload();
  await p.click('.card:has-text("เซต")');
  assert.match(await p.innerText("#prior"), /× 2/);
  await p.click("#discard");
  await p.waitForSelector("#message:not(:empty)");
  assert.equal(call("lookup", undefined, "577").total, 1);
  await p.click("#add");
  await p.fill("#parent", "SH-333");
  await p.fill("#option", "ดำ");
  await p.fill(".sku", "TEST");
  await p.click("#black");
  await p.click("#save");
  await p.waitForSelector("#message:not(:empty)");
  await p.reload();
  await p.click('.card:has-text("333")');
  assert.equal(await p.locator(".sku").last().inputValue(), "SH-577-ดำ");
  assert.equal(
    await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
  );
  await p.locator("summary").first().click();
  await p.fill("#bulk", "ฟ้า | SH-333-ฟ้า\nชมพู | SH-333-ชมพู");
  await p.selectOption("#extra", "SH-577-ขาว");
  await p.click("#propose");
  await p.waitForSelector("#message:not(:empty)");
  await p.reload();
  await p.click("#where");
  assert.equal(await p.locator(".card").count(), 4);
  assert.deepEqual(readdirSync(dir), ["mapping.sqlite"]);
});
