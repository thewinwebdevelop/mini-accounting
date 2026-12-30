import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "./store.mjs";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const cwd = fileURLToPath(new URL(".", import.meta.url));
import { compare } from "./audit.mjs";
import { writeFileSync } from "node:fs";
test("audit keeps ambiguous rows separate and handles reload", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const x = {
    id: "1",
    name: "ขาว",
    sku: "new",
    status: "มีข้อผิดพลาด",
    err: "<img>",
  };
  const v = { productId: "1", variationId: "2", sku: "old", option: " ขาว" };
  const b = { variants: [v], rows: [{ target: v, master: "SH-747" }] };
  assert.equal(compare([x, x], b).report.length, 3);
  writeFileSync(join(dir, "audit.json"), JSON.stringify(compare([x], b)));
  const web = spawn(process.execPath, ["web.mjs", dir, "0"], { cwd });
  t.after(() => web.kill());
  const url = String((await once(web.stdout, "data"))[0]).trim();
  assert.equal((await fetch(url + "/alias", { method: "POST" })).status, 403);
  const browser = await createRequire(import.meta.url)(
    "playwright",
  ).chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const p = await browser.newPage();
  await p.goto(url + "/sku-audit");
  await p.waitForSelector("summary");
  await p.check("#sept");
  await p.click("summary");
  assert.equal(await p.locator("img").count(), 0);
  await p.fill("#q", "absent");
  assert.equal(await p.locator("tbody tr").count(), 0);
  await p.reload();
  await p.waitForSelector("summary");
  assert.match(await p.locator("tbody").innerText(), /รหัสต่าง/);
});
