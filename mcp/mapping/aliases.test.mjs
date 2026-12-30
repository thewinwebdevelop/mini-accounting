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
test("alias scope, missing code, refresh, review, unlink, MCP and revision conflicts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "alias-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openStore(dir);
  const base = {
    shop: "test",
    parent: "old",
    option: "ขาว",
    components: [{ sku: "SH-577-ขาว", quantity: 1 }],
  };
  db.save(
    { revision: 0, items: [base, { ...base, option: "ดำ", saleSku: "X" }] },
    "draft",
    "OpenBot",
  );
  const v = {
    shop: "test",
    parent: "SH-577",
    productId: "1",
    variationId: "2",
    option: "ขาว",
    sku: "SH-577-W",
    title: "test",
  };
  const refresh = (sku) =>
    db.alias.ingest({
      source: "test",
      variants: [
        { ...v, sku },
        { ...v, shop: "other" },
        { ...v, variationId: "3", sku: "X", option: "แดง" },
      ],
    });
  refresh(v.sku);
  assert.throws(() => db.alias.ingest({ source: "dup", variants: [v, v] }));
  const [a, b] = db.alias.snapshot().rows;
  assert.equal(a.status, "suggested");
  assert.equal(b.status, "check");
  assert.throws(() =>
    db.alias.edit({
      ref: a.ref,
      seq: a.seq,
      selected: JSON.stringify(["other", "1", "2"]),
    }),
  );
  const web = spawn(process.execPath, ["web.mjs", dir, "0"], { cwd });
  t.after(() => web.kill());
  const url = String((await once(web.stdout, "data"))[0]).trim();
  assert.equal((await fetch(url + "/alias", { method: "POST" })).status, 403);
  const browser = await createRequire(import.meta.url)(
    "playwright",
  ).chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const p = await browser.newPage();
  p.setDefaultTimeout(4000);
  await p.goto(url + "/sku-alias");
  await p.locator("tbody button").first().click();
  await p.click("#confirmLink");
  await p.waitForSelector(".confirmed");
  await p.reload();
  await p.locator("tbody button").first().click();
  assert.match(await p.innerText("#preview"), /SH-577-W/);
  assert.match(await p.innerText("#history"), /ยืนยันแล้ว/);
  assert.throws(() =>
    db.alias.edit({ ref: a.ref, seq: a.seq, selected: null }),
  );
  const command = () =>
    JSON.parse(
      execFileSync(process.execPath, ["client.mjs", dir, "alias", "SH-577-W"], {
        cwd,
      }),
    );
  assert.equal(command().rows[0].status, "confirmed");
  refresh("new");
  assert.equal(command().rows[0].target.sku, "new");
  await p.reload();
  await p.locator("tbody button").first().click();
  await p.click("#unlink");
  await p.waitForSelector(".unlinked");
  await p.reload();
  await p.waitForSelector(".unlinked");
  assert.equal(db.state().revision, 1);
  db.close();
});

test("preserve variant IDs, propagate parent only by product, flag conflicting model and absent SKU", () => {
  const dir = mkdtempSync(join(tmpdir(), "alias-fixture-"));
  const db = openStore(dir);
  try {
    const base = {
      shop: "shop",
      parent: "SKU-02068",
      components: [{ sku: "SH-747-ขาว", quantity: 1 }],
    };
    db.save(
      {
        revision: 0,
        items: ["ขาว", "ครีม", "แดง"].map((option) => ({ ...base, option })),
      },
      "draft",
      "OpenBot",
    );
    const variants = ["ขาว", "ครีม", "แดง"].map((option, i) => ({
      shop: "shop",
      productId: "22",
      variationId: String(i),
      title: "",
      parent: i ? "" : "SH-747",
      option,
      sku: ["SH-747-ขาว", "SH-748-ครีม", ""][i],
    }));
    db.alias.ingest({ source: "fixture", variants });
    const rows = db.alias.snapshot().rows;
    assert.deepEqual(
      rows.map((r) => r.status),
      ["suggested", "check", "check"],
    );
    assert.equal(rows[1].target.parent, "SH-747");
    assert.equal(rows[2].target.variationId, "2");
    assert.equal(rows[2].target.sku, "");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
