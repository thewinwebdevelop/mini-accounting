// Jobs that were started before the monthly sets existed are finished on the web, with the switch on and off.
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { test as base, expect } from "@playwright/test";
import { createAppServer } from "../fixtures/app-server.fixture.mjs";
import { openBefore } from "../../mcp/before-sets.fixture.mjs";

const test = base.extend({
  sets: ["1", { option: true }],
  before: async ({ sets }, use) => {
    const { root, jobs } = await openBefore();
    const app = await createAppServer({ rootDir: root, mockBaseUrl: "http://127.0.0.1:9", env: {
      PATH: process.env.PATH, NODE_ENV: "test", TZ: process.env.TZ || "UTC", EXPENSE_SETS: sets, LINE_WORKFLOW_ENABLED: "1",
      SWEET_HOUSE_PYTHON: process.env.SWEET_HOUSE_PYTHON || process.env.SWEET_HOUSE_PYTHON_BIN || "",
      SWEET_HOUSE_SESSION_SECRET: "e2e-test-session-secret-012345678901234567890123",
      SWEET_HOUSE_AUTH_MODE: "mock", SWEET_HOUSE_MOCK_USER_ID: "fixture", SWEET_HOUSE_MOCK_ROLE: "owner", SWEET_HOUSE_MOCK_DISPLAY_NAME: "Fixture Owner",
    } });
    await use({ root, jobs, url: app.baseUrl });
    await app.stop();
    await rm(root, { recursive: true, force: true });
  },
});

const pages = {
  expense_request: ["/expense-request?requestNo=", "#submitRequest", "#approveRequest", "#completeRequest"],
  substitute_receipt: ["/substitute-receipt?receiptNo=", "#submitForApproval", "#approveReceipt", "#completeReceipt"],
  payment_voucher: ["/workflow-document?documentKind=payment_voucher&documentNo=", "#submitWorkflowDocument", "#approveWorkflowDocument", "#completeWorkflowDocument"],
};

for (const sets of ["1", "0"]) test.describe(`jobs from before the monthly sets, switch ${sets === "1" ? "on" : "off"}`, () => {
  test.use({ sets });
  test.setTimeout(120_000);
  for (const name of ["draft-web", "waiting-web", "partly-web"]) test(`${name} is finished on the web`, async ({ page, before }) => {
    const { transactionNo } = before.jobs[name];
    expect((await page.request.post(`${before.url}api/auth/mock-session`)).ok()).toBe(true);
    const detail = async () => (await page.request.get(`${before.url}api/workflow-transactions/${transactionNo}`)).json();
    const pdfs = async (d) => Object.fromEntries(await Promise.all(d.pdfFiles.map(async (file) => {
      const answer = await page.request.get(new URL(file.url, before.url).href);
      expect(answer.ok()).toBe(true);
      return [file.name, createHash("sha256").update(await answer.body()).digest("hex")];
    })));
    const started = (await detail()).childDocuments;
    const approved = started.filter((d) => d.status === "completed");
    expect(approved).toHaveLength(name === "partly-web" ? 1 : 0);
    const frozen = await Promise.all(approved.map(pdfs));

    for (const [index, [kind, [url, ...buttons]]] of Object.entries(pages).entries()) {
      let document = (await detail()).childDocuments.find((d) => d.documentKind === kind);
      if (document?.status === "completed") continue;
      if (!document) {
        const next = await page.request.post(`${before.url}api/workflow-transactions/${transactionNo}/start-document/step-00${index + 1}`, { data: {} });
        expect(next.ok(), await next.text()).toBe(true);
        await page.goto(new URL((await next.json()).url, before.url).href);
        // The page fills itself from the earlier documents first; sent before that it is refused as empty.
        if (kind === "substitute_receipt") await expect(page.locator("#totalAmountPreview")).not.toHaveText("0.00");
        if (kind === "payment_voucher") {
          await expect(page.locator("#title")).toHaveValue(/OLD/); // filled from the earlier documents
          await page.locator("#title").fill("ใบสำคัญจ่ายของงานเดิม");
          await page.locator('#lineItems [name="vatMode"]').first().selectOption("none");
          await page.locator("#saveWorkflowDocument").click();
        }
      } else {
        await page.goto(new URL(`${url}${document.documentNo}&transactionNo=${transactionNo}`, before.url).href);
      }
      for (const button of buttons) {
        if (button === buttons[0] && document?.status === "pending_approval") continue;
        const saved = page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/api/"));
        await page.locator(button).click();
        if (button !== buttons.at(-1)) await page.locator("#workflowReviewConfirm").click();
        expect((await saved).ok(), await (await saved).text()).toBe(true);
      }
      await expect.poll(async () => (await detail()).childDocuments.find((d) => d.documentKind === kind)?.status).toBe("completed");
      await page.reload();
      await expect(page.locator(buttons[0])).toBeHidden();
    }

    await page.goto(`${before.url}workflow-transaction?transactionNo=${transactionNo}`);
    const closed = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/complete"));
    await page.locator("#completeTransactionButton").click();
    expect((await closed).ok(), await (await closed).text()).toBe(true);
    const finished = await detail();
    expect(finished).toMatchObject({ status: "completed", completedAt: expect.any(String), packet: { complete: true, problemFiles: [] } });
    for (const d of started) expect(finished.childDocuments.map((x) => x.documentNo)).toContain(d.documentNo);
    for (const [i, d] of approved.entries()) expect(await pdfs(finished.childDocuments.find((x) => x.documentNo === d.documentNo))).toEqual(frozen[i]);
    await page.reload();
    await expect(page.locator("#completeTransactionButton")).toBeDisabled();
    await expect(page.locator("#workflowPacketLink")).toBeVisible();
    const packet = await page.request.get(new URL(await page.locator("#workflowPacketLink").getAttribute("href"), before.url).href);
    expect((await packet.body()).subarray(0, 5).toString()).toBe("%PDF-");
  });
});
