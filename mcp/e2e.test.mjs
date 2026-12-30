import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("MCP vendor create, restart, read, validation and write isolation", async t => {
  const root = await mkdtemp(join(tmpdir(), "sweet-mcp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function connect(write) {
    const client = new Client({ name: "e2e", version: "1" });
    const transport = new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL("./local.mjs", import.meta.url)), root],
      env: { SWEET_HOUSE_MCP_WRITE: write ? "1" : "0" } });
    await client.connect(transport);
    t.after(() => client.close());
    return client;
  }
  const write = { name: "sweet_house_write", arguments: {
    route: "vendors", method: "POST", body: { name: "ร้านทดสอบ", address: "เชียงใหม่" } } };
  const writer = await connect(true);
  const created = await writer.callTool(write);
  assert.ok(!created.isError, created.content[0].text);
  const { vendor } = JSON.parse(created.content[0].text);
  assert.match(vendor.id, /^VENDOR-/);
  await writer.close();
  const reader = await connect(false);
  assert.deepEqual((await reader.listTools()).tools.map(t => t.name), ["sweet_house_read"]);
  const origin = (await reader.listTools()).tools[0].description.match(/http:\/\/127[.]0[.]0[.]1:\d+/)[0];
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage();
    await page.goto(origin + "/substitute-receipt-vendors");
    await page.reload();
    await page.locator('[data-edit-vendor="' + vendor.id + '"]').click({ timeout: 5000 });
    assert.equal(await page.inputValue("#vendorName"), "ร้านทดสอบ");
    assert.equal(await page.inputValue("#vendorAddress"), "เชียงใหม่");
  } finally {
    await browser.close();
  }
  const read = args => reader.callTool({ name: "sweet_house_read", arguments: args });
  const detail = await read({ route: "vendors", segments: [vendor.id] });
  const saved = JSON.parse(detail.content[0].text).vendor;
  assert.equal(saved.id, vendor.id);
  assert.equal(saved.name, "ร้านทดสอบ");
  assert.equal(saved.address, "เชียงใหม่");
  for (const args of [{ route: "vendors", segments: [".."] }, { route: "internal" },
    { route: "vendors", segments: ["missing"] }]) assert.ok((await read(args)).isError);
  assert.ok((await reader.callTool(write)).isError);
});
