import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTestSession, sessionCookie } from '../fixtures/auth.fixture.mjs';
import { test, expect } from '../fixtures/playwright.fixture.mjs';
import { WorkflowTransactionPage } from '../pages/workflow.page.mjs';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAIAAAADnC86AAAATElEQVR4nO3NsQHAMAzDMIf//+yu0QPMUOEBnN2dF3iyTmMRZnZrrMGrUmMNXpUaa/Cq1FiDV6XGGrwqNdbgVamxBq9KjTV41fw8/gCD6wNNCJl4CAAAAABJRU5ErkJggg==', 'base64');
const extraction = {
  fields: {
    vendorName: 'Assistant Vendor',
    accountingMonth: '2026-11',
    expenseDate: '2026-11-20',
    documentNo: 'COW-101',
    description: 'Paper',
    requesterName: 'Owner',
    businessPurpose: 'Office supplies'
  },
  lines: [{
    description: 'Paper',
    quantity: '1',
    unitCost: '100',
    amountBeforeVat: '100',
    vatAmount: '7',
    withholdingTax: '0'
  }],
  warnings: ['ตรวจสอบข้อมูลกับต้นฉบับก่อนยืนยัน']
};
for (const mode of ['manual', 'automatic']) test(`assistant invoice ${mode}: import, review, reload and create existing workflow`, async ({
  ownerPage: page,
  authenticatedPage: other,
  browser,
  localApp: app,
  mock
}) => {
  const ocrBefore = mock.requests.filter(r => r.provider === 'ocr').length;
  const pushesBefore = mock.requests.filter(r => r.path === '/v2/bot/message/push').length;
  await page.goto('/assistant-invoice-import');
  const templates = await page.request.get('/api/workflow-templates').then(r => r.json());
  const template = templates.templates.find(t => t.active !== false && t.documentSteps.length === 3 && t.documentSteps[0].documentType === 'expense_request');
  // Catalog uses documentKind in some existing templates.
  const selected = templates.templates.find(t=>t.templateId==='director_expense_transfer') || template || templates.templates.find(t => t.active !== false && t.documentSteps.length === 3 && t.documentSteps[0].documentKind === 'expense_request');
  expect(selected).toBeTruthy();
  await page.getByLabel('Workflow').selectOption(selected.templateId);
  await page.getByLabel('ข้อมูลที่ผู้ช่วยอ่าน (JSON)').setInputFiles({
    name: 'extraction.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(extraction))
  });
  await page.getByLabel('ไฟล์ต้นฉบับและหลักฐาน').setInputFiles({
    name: 'invoice.png',
    mimeType: 'image/png',
    buffer: png
  });
  const importedResponse = page.waitForResponse(r => r.url().endsWith('/api/assistant-invoice-imports') && r.request().method() === 'POST');
  await page.getByRole('button', {
    name: 'นำเข้าเพื่อตรวจสอบ'
  }).click();
  const imported = await importedResponse;
  await expect(page).toHaveURL(/line-workflow-review\?batchId=/);
  const id = new URL(page.url()).searchParams.get('batchId');
  const retried = await page.request.post('/api/assistant-invoice-imports', {
    data: JSON.parse(imported.request().postData())
  }).then(r => r.json());
  expect(retried.batch.id).toBe(id);
  expect(retried.files).toHaveLength(1);
  await expect(page.locator('[name=vendorName]')).toHaveValue('Assistant Vendor');
  await page.locator('[name=vendorName]').fill('Reviewed Cowork Vendor');
  await page.getByRole('button', {
    name: 'บันทึกข้อมูล',
    exact: true
  }).click();
  await expect(page.locator('[data-status]')).toContainText('บันทึกแล้ว');
  await page.reload();
  await expect(page.locator('[name=vendorName]')).toHaveValue('Reviewed Cowork Vendor');
  const before = await page.request.get(`/api/line-workflow-batches/${id}`).then(r => r.json());
  expect(before.batch.transactionNo).toBeUndefined();
  expect((await other.request.get(`/api/line-workflow-batches/${id}`)).status()).toBe(403);
  expect((await other.request.get(before.files[0].url)).status()).toBe(403);
  expect((await page.request.get(before.files[0].url)).ok()).toBe(true);
  const noLine = await browser.newContext({
    baseURL: app.baseUrl
  });
  await noLine.addCookies([{
    ...sessionCookie(createTestSession({
      userId: 'other-app',
      role: 'owner',
      secret: 'e2e-test-session-secret-012345678901234567890123'
    })),
    url: app.baseUrl
  }]);
  const evidenceId = before.files[0].id;
  for (const action of ['', '/confirm', '/cancel']) {
    const response = action ? await noLine.request.post(`/api/line-intakes/${evidenceId}${action}`, {
      data: {}
    }) : await noLine.request.get(`/api/line-intakes/${evidenceId}`);
    expect(response.status()).toBe(403);
  }
  await noLine.close();
  if (mode === 'automatic') {
    // Simulate JSONB key order in the isolated local fixture, including nested step objects.
    const db = new DatabaseSync(join(app.rootDir, 'data', 'line-workflow.sqlite'));
    try {
      const state = JSON.parse(db.prepare('SELECT data FROM workflow_state WHERE id=1').get().data);
      const snapshot = state.batches[id].templateSnapshot;
      const reverseKeys = obj => Object.fromEntries(Object.entries(obj).reverse());
      const reordered = reverseKeys(snapshot);
      reordered.documentSteps = snapshot.documentSteps.map(reverseKeys);
      state.batches[id].templateSnapshot = reordered;
      db.prepare('UPDATE workflow_state SET data=? WHERE id=1').run(JSON.stringify(state));
    } finally {
      db.close();
    }
    await page.reload();
    await expect(page.locator('[name=vendorName]')).toHaveValue('Reviewed Cowork Vendor');
  }
  await page.getByRole('button', {
    name: mode === 'manual' ? 'ยืนยันและดำเนินการเอง' : 'ยืนยันและทำทุกขั้นตอนอัตโนมัติ',
    exact: true
  }).click();
  await expect(page.locator('[data-status]')).toContainText(mode === 'manual' ? 'ดำเนินการเอง' : 'ครบทุกขั้นตอน', {
    timeout: 30000
  });
  const b = (await page.request.get(`/api/line-workflow-batches/${id}`).then(r => r.json())).batch;
  expect(b.state).toBe(mode === 'manual' ? 'manual' : 'completed');
  expect(b.steps).toHaveLength(mode === 'manual' ? 1 : 3);
  await page.goto(`/expense-request?requestNo=${b.steps[0].documentNo}&transactionNo=${b.transactionNo}&workflowStepId=${b.steps[0].stepId}`);
  await page.reload();
  await expect(page.locator('[name=paymentTargetName]')).toHaveValue('Reviewed Cowork Vendor');
  if (mode === 'automatic') {
    const pv = b.steps.find(step=>step.documentKind==='payment_voucher').documentNo;
    const route = '/api/workflow-documents/payment_voucher/'+pv;
    const url = '/workflow-document?documentKind=payment_voucher&documentNo='+pv+'&transactionNo='+b.transactionNo+'&workflowStepId=step-003';
    await page.goto(url);
    await expect(page.locator('[name=payeeName]')).toHaveValue('Owner');
    const slip = {name:'bank.png',mimeType:'image/png',buffer:Buffer.from('invalid')};
    const multipart = {date:'2026-01-02',reference:'bank-34',amount:'107',evidence_transferSlip:slip};
    const attach = (api,m=multipart)=>api.post(route+'/transfer-slip',{multipart:m});
    expect((await attach(other.request)).status()).toBe(403);
    expect((await attach(page.request)).status()).toBe(400);
    await page.locator('#slipDate').fill(multipart.date);
    await page.locator('#slipRef').fill(multipart.reference);
    await page.locator('#slipAmount').fill('99');
    slip.buffer=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
    await page.locator('#slipFile').setInputFiles(slip);
    await page.locator('#attachSlip').click();
    await expect(page.locator('#workflowDocumentStatus')).toContainText('ยอดโอนไม่ตรง');
    await page.locator('#slipAmount').fill('107');
    await page.locator('#attachSlip').click();
    await expect(page.locator('#slipInfo')).toContainText('bank-34');
    expect((await attach(page.request)).status()).toBe(200);
    expect((await attach(page.request,{...multipart,reference:'other'})).status()).toBe(409);
    for (const flat of [false,true]) {
      if (flat) await page.route('**'+route,async route=>{
        const res=await route.fetch(), {payload,...record}=await res.json();
        await route.fulfill({response:res,json:{...payload,...record}});
      });
      await page.reload();
      await expect(page.locator('#slipInfo')).toContainText('bank-34');
      await expect(page.locator('#attachSlip')).toBeHidden();
      await expect(page.locator('#existingEvidenceFiles a')).toHaveCount(2);
      await expect(page.locator('[name=payeeName]')).toHaveValue('Owner');
      await expect(page.locator('[name=title]')).toHaveValue('COW-101');
      await expect(page.locator('#lineItems [name=description]').first()).toHaveValue('Paper');
    }
    const saved=await page.request.get(route).then(r=>r.json());
    expect(saved.status).toBe('completed');
    expect(saved.payload.expenseVendorName).toBe('Reviewed Cowork Vendor');
    expect(saved.payload.totals.netPayment).toBe('107.00');
    expect(saved.pdfFiles.length).toBe(2);
    for (const f of [...saved.rawFiles,...saved.pdfFiles]) expect((await page.request.get(f.url)).ok()).toBe(true);
  }
  expect(mock.requests.filter(r => r.provider === 'ocr').length).toBe(ocrBefore);
  expect(mock.requests.filter(r => r.path === '/v2/bot/message/push').length).toBe(pushesBefore);
});
test('assistant invoice invalid upload stays on import form and can be corrected', async ({
  ownerPage: page
}) => {
  await page.goto('/assistant-invoice-import');
  await page.getByLabel('Workflow').selectOption({
    index: 1
  });
  await page.getByLabel('ข้อมูลที่ผู้ช่วยอ่าน (JSON)').setInputFiles({
    name: 'bad.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{broken')
  });
  await page.getByLabel('ไฟล์ต้นฉบับและหลักฐาน').setInputFiles({
    name: 'invoice.png',
    mimeType: 'image/png',
    buffer: png
  });
  await page.getByRole('button', {
    name: 'นำเข้าเพื่อตรวจสอบ'
  }).click();
  await expect(page.getByRole('status')).toContainText('JSON');
  await page.getByLabel('ข้อมูลที่ผู้ช่วยอ่าน (JSON)').setInputFiles({
    name: 'good.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(extraction))
  });
  await page.getByLabel('ไฟล์ต้นฉบับและหลักฐาน').setInputFiles({
    name: 'invalid.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('invalid')
  });
  await page.getByRole('button', {
    name: 'นำเข้าเพื่อตรวจสอบ'
  }).click();
  await expect(page.getByRole('status')).toContainText('รองรับไฟล์');
  await expect(page).toHaveURL(/assistant-invoice-import/);
});

test('assistant invoice PDF keeps original evidence and review after reload', async ({ ownerPage: page, localApp: app }) => {
  const pdf = await readFile('output/pdf/document-examples-2026-09-23/generated/99_workflow_packet.pdf');
  await page.goto('/assistant-invoice-import');
  await page.getByLabel('Workflow').selectOption({ index: 1 });
  await page.getByLabel('ข้อมูลที่ผู้ช่วยอ่าน (JSON)').setInputFiles({ name: 'extraction.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(extraction)) });
  await page.getByLabel('ไฟล์ต้นฉบับและหลักฐาน').setInputFiles({ name: 'เอกสาร.pdf', mimeType: 'application/pdf', buffer: pdf });
  await page.getByRole('button', { name: 'นำเข้าเพื่อตรวจสอบ' }).click();
  await expect(page).toHaveURL(/line-workflow-review\?batchId=/);
  const id = new URL(page.url()).searchParams.get('batchId');
  await page.reload();
  await expect(page.locator('[name=vendorName]')).toHaveValue('Assistant Vendor');
  await expect(page.locator('[name=documentNo]')).toHaveValue('COW-101');
  const review = await page.request.get(`/api/line-workflow-batches/${id}`).then(r => r.json());
  expect(review.batch.state).toBe('needs_review');
  expect(review.batch.transactionNo).toBeUndefined();
  expect(review.files).toHaveLength(1);
  expect(review.files[0].name).toBe('เอกสาร.pdf');
  const original = await page.request.get(review.files[0].url);
  expect(original.headers()['content-type']).toBe('application/pdf');
  expect(await original.body()).toEqual(pdf);
  const saved = JSON.parse(await readFile(join(app.rootDir, 'data/line-intakes/index.json'), 'utf8'));
  expect(saved.find(item => item.id === review.files[0].id).mediaKind).toBe('pdf');
});

test('automatic invoice rejects a changed step sequence before creating documents', async ({ ownerPage: page, localApp }) => {
  const response = await page.request.post('/api/assistant-invoice-imports', {
    data: {
      requestId: crypto.randomUUID(), templateId: 'director_expense_transfer', extraction,
      files: [{ name: 'invoice.png', dataBase64: png.toString('base64') }]
    }
  });
  expect(response.ok()).toBeTruthy();
  const { batch: { id } } = await response.json();
  const db = new DatabaseSync(join(localApp.rootDir, 'data', 'line-workflow.sqlite'));
  try {
    const state = JSON.parse(db.prepare('SELECT data FROM workflow_state WHERE id=1').get().data);
    state.batches[id].templateSnapshot.documentSteps.reverse();
    db.prepare('UPDATE workflow_state SET data=? WHERE id=1').run(JSON.stringify(state));
  } finally {
    db.close();
  }
  await page.goto('/line-workflow-review?batchId=' + id);
  await expect(page.locator('[name=vendorName]')).toHaveValue('Assistant Vendor');
  await page.locator('#automatic').click();
  await expect(page.locator('[data-status]')).toContainText('Workflow เปลี่ยนแล้ว');
  await page.reload();
  await expect(page.locator('[name=documentNo]')).toHaveValue('COW-101');
  const { batch } = await page.request.get('/api/line-workflow-batches/' + id).then(r => r.json());
  expect(batch.confirmedRevision).toBeUndefined();
  expect(batch.transactionNo).toBeUndefined();
});

test('expense MCP import opens an owned review and creates only a manual draft', async ({ownerPage:page,authenticatedPage:other,localApp})=>{
  const call = data=>page.request.post('/api/expense-assistant',{headers:{'x-expense-key':localApp.expenseKey},data});
  const data={action:'import',templateId:'director_expense_transfer',
    extraction:{...extraction,fields:{...extraction.fields,documentNo:'MCP-42'}},
    files:[{name:'source.png',dataBase64:png.toString('base64')}]};
  expect((await call({...data,templateId:'unavailable'})).status()).toBe(400);
  const r=await call(data).then(res=>res.json());
  await page.goto(r.reviewUrl);
  await page.reload();
  await expect(page.locator('[name=documentNo]')).toHaveValue('MCP-42');
  await expect(page.getByRole('link',{name:'source.png'})).toBeVisible();
  expect((await other.request.get('/api/line-workflow-batches/'+r.batchId)).status()).toBe(403);
  const input={action:'draft',documentNo:r.documentNo,batchId:r.batchId,revision:r.revision,confirmManual:true};
  expect((await call({...input,confirmManual:false})).status()).toBe(409);
  const result=await call(input).then(res=>res.json());
  expect(result.state).toBe('manual');
  expect(result.steps.map(step=>step.status)).toEqual(['draft','not_started','not_started']);
  expect(result.nextAction).toBe('prepare_step');
  await page.reload();
  await expect(page.locator('#progress')).toContainText(result.steps[0].documentNo);
  await expect(page.locator('#progress')).toContainText('แบบร่าง');
  expect((await call(data).then(res=>res.json())).transactionNo).toBe(result.transactionNo);
});

test('assistant import files each evidence in its own category on the expense form', async ({ ownerPage: page }) => {
  const wanted = [['receipt', 'A1_receipt'], ['otherEvidence', 'A6_other-evidence'], ['businessEvidence', 'A5_business-evidence'], ['vendorPaymentSlip', 'A3_vendor-payment-slip'], ['reimbursementSlip', 'A4_reimbursement-slip']];
  const data = {
    requestId: crypto.randomUUID(),
    templateId: 'director_expense_transfer',
    extraction: { ...extraction, fields: { ...extraction.fields, documentNo: 'COW-EVIDENCE' } },
    // Bytes after the PNG end marker keep the synthetic files distinct.
    files: wanted.map(([evidenceType], i) => ({ name: `${evidenceType}.png`, evidenceType, dataBase64: Buffer.concat([png, Buffer.from([i])]).toString('base64') }))
  };
  const bad = await page.request.post('/api/assistant-invoice-imports', { data: { ...data, files: [{ ...data.files[0], evidenceType: 'unknown' }] } });
  expect(bad.status()).toBe(400);
  const response = await page.request.post('/api/assistant-invoice-imports', { data });
  expect(response.ok(), await response.text()).toBe(true);
  const { batch } = await response.json();
  await page.goto('/line-workflow-review?batchId=' + batch.id);
  await page.getByRole('button', { name: 'ยืนยันและดำเนินการเอง', exact: true }).click();
  await expect(page.locator('[data-status]')).toContainText('ดำเนินการเอง', { timeout: 30000 });
  const b = (await page.request.get(`/api/line-workflow-batches/${batch.id}`).then(r => r.json())).batch;
  await page.goto(`/expense-request?requestNo=${b.steps[0].documentNo}&transactionNo=${b.transactionNo}&workflowStepId=${b.steps[0].stepId}`);
  await page.reload();
  for (const [key, stored] of wanted) {
    const card = page.locator(`[data-evidence-card="${key}"]`);
    await expect(card.locator('[data-upload-count]')).toHaveText('1 ไฟล์');
    await expect(card.locator('[data-file-list]')).toContainText(stored);
  }
  await expect(page.locator('[data-evidence-card="fullTaxInvoice"] [data-upload-count]')).toHaveText('0 ไฟล์');
});

test('each step on the web keeps only the files assigned to it', async ({ ownerPage: page, localApp }) => {
  const send = data => page.request.post('/api/expense-assistant', { headers: { 'x-expense-key': localApp.expenseKey }, data });
  const call = async data => { const r = await send(data); expect(r.status(), await r.text()).toBe(200); return r.json(); };
  // Bytes after the PNG end marker keep the synthetic files distinct.
  const file = (name, n, evidenceType, evidenceSteps) => ({ name, evidenceType, evidenceSteps, dataBase64: Buffer.concat([png, Buffer.from([n])]).toString('base64') });
  const imported = await call({ action: 'import', templateId: 'director_expense_transfer',
    extraction: { ...extraction, fields: { ...extraction.fields, documentNo: 'STEP-FILES' } }, files: [file('receipt.png', 1, 'receipt', [1])] });
  const { batchId } = imported;

  // Every step at once is refused while the substitute receipt has no evidence, and nothing is confirmed.
  await page.goto('/line-workflow-review?batchId=' + batchId);
  await expect(page.locator('[name=documentNo]')).toHaveValue('STEP-FILES');
  await page.locator('#automatic').click();
  await expect(page.locator('[data-status]')).toContainText('ขั้น 2 ใบรับรองแทนใบเสร็จต้องมีหลักฐาน');
  await page.reload();
  const { batch } = await page.request.get('/api/line-workflow-batches/' + batchId).then(r => r.json());
  expect(batch.confirmedRevision).toBeUndefined();

  const { transactionNo } = await call({ action: 'draft', documentNo: 'STEP-FILES', batchId, revision: batch.revision, confirmManual: true });
  const { document: first } = await call({ action: 'prepare', batchId });
  await page.goto(`/expense-request?requestNo=${first.documentNo}`);
  await page.reload();
  await expect(page.locator('[data-evidence-card="receipt"] [data-file-list]')).toContainText('A1_receipt');
  const approve = async path => {
    for (const action of ['approve', 'complete']) {
      const r = await page.request.post(`/api/${path}/${action}`, { data: {} });
      expect(r.ok(), await r.text()).toBe(true);
    }
  };
  await approve(`expense-requests/${first.documentNo}`);
  const added = await call({ action: 'evidence', batchId, files: [file('driver-slip.png', 2, 'vendorPaymentSlip', [2]), file('refund.png', 3, 'reimbursementSlip', [3])] });

  // Step 2 is filled on the web instead: the form attaches the same single file.
  const receiptStep = added.steps[1];
  await page.goto(`/substitute-receipt?transactionNo=${transactionNo}&workflowTemplateId=director_expense_transfer&receiptType=general_expense&workflowStepId=${receiptStep.stepId}`);
  await expect(page.locator('[data-invoice-evidence-note]')).toContainText('1 ไฟล์');
  await page.locator('#saveDraft').click();
  await expect(page.locator('#substituteReceiptStatus')).toContainText('บันทึกแบบร่าง');
  await page.reload();
  const { steps } = await call({ action: 'status', batchId });
  await page.goto(`/substitute-receipt?receiptNo=${steps[1].documentNo}`);
  await page.reload();
  await expect(page.locator('body')).toContainText('B1_payment-slip_001.png');
  await expect(page.locator('body')).not.toContainText('B4_other-evidence');
  const second = (await call({ action: 'prepare', batchId })).document;
  expect(second.evidence).toEqual([{ name: 'driver-slip.png', heading: 'B1 สลิป/Statement/หลักฐานชำระเงิน' }]);

  // The voucher gets only the refund slip.
  await approve(`substitute-receipts/${second.documentNo}`);
  const third = (await call({ action: 'prepare', batchId })).document;
  expect(third.evidence.map(x => x.name)).toEqual(['refund.png']);
  await page.goto(`/workflow-document?documentKind=payment_voucher&documentNo=${third.documentNo}`);
  await page.reload();
  await expect(page.locator('#existingEvidenceFiles a')).toHaveText(['reimbursementslip_001.png']);
});

test('expense MCP imports the same bill again only after its workflow is cancelled', async ({ ownerPage: page, localApp }) => {
  test.setTimeout(120000);
  const post = data => page.request.post('/api/expense-assistant', { headers: { 'x-expense-key': localApp.expenseKey }, data });
  const ok = async data => {
    const response = await post(data);
    expect(response.status(), await response.text()).toBe(200);
    return response.json();
  };
  const files = types => types.map((evidenceType, i) => ({ name: `bill-${i}.png`, evidenceType, dataBase64: Buffer.concat([png, Buffer.from([i])]).toString('base64') }));
  const bill = types => ({ action: 'import', templateId: 'director_expense_transfer', files: files(types),
    extraction: { ...extraction, fields: { ...extraction.fields, documentNo: 'MCP-AGAIN' } } });
  const draft = r => ok({ action: 'draft', documentNo: r.documentNo, batchId: r.batchId, revision: r.revision, confirmManual: true });
  const wrong = bill([undefined, undefined]);
  const right = bill(['receipt', 'otherEvidence']);

  const first = await ok(wrong);
  const old = await draft(first);
  // Still in use: other data is refused and the same data returns the same review.
  expect((await post(right)).status()).toBe(409);
  expect((await ok(wrong)).transactionNo).toBe(old.transactionNo);

  const workflow = new WorkflowTransactionPage(page);
  await workflow.open(old.transactionNo);
  await workflow.cancelWithConfirmation();
  // The first attempt can stay pending on the monthly sheet. Until it is finished nothing starts over.
  if ((await ok({ action: 'status', batchId: first.batchId })).workflowStatus === 'cancellation_pending') {
    expect((await post(right)).status()).toBe(409);
    await mkdir(join(localApp.rootDir, 'config'), { recursive: true });
    await writeFile(join(localApp.rootDir, 'config', 'google-drive-config.json'), JSON.stringify({ clientId: 'fixture-client', clientSecret: 'fixture-secret' }));
    await writeFile(join(localApp.rootDir, 'config', 'google-drive-token.json'), JSON.stringify({ refresh_token: 'fixture-refresh', access_token: 'fixture-access', expiresAt: Date.now() + 3600000 }));
    expect(await workflow.cancelViaRequest()).toMatchObject({ statusCode: 200, body: { status: 'cancelled' } });
  }
  expect(await ok({ action: 'status', batchId: first.batchId })).toMatchObject({ workflowStatus: 'cancelled' });

  // Two requests at once still make one new review.
  const [a, b] = await Promise.all([ok(right), ok(right)]);
  expect(b.batchId).toBe(a.batchId);
  expect(a.batchId).not.toBe(first.batchId);
  expect(a).toMatchObject({ state: 'needs_review', restartedFrom: { batchId: first.batchId, transactionNo: old.transactionNo } });
  expect(a.transactionNo).toBeUndefined();
  expect(a.evidence.map(e => e.evidenceType)).toEqual(['receipt', 'otherEvidence']);
  const next = await draft(a);
  expect(next.transactionNo).not.toBe(old.transactionNo);
  expect((await ok(right)).transactionNo).toBe(next.transactionNo);
  expect((await post(wrong)).status()).toBe(409);

  await page.goto(a.reviewUrl);
  await page.reload();
  await expect(page.locator('[name=documentNo]')).toHaveValue('MCP-AGAIN');
  await expect(page.locator('#progress')).toContainText(next.steps[0].documentNo);
  // The cancelled one keeps its own record.
  expect(await ok({ action: 'status', batchId: first.batchId })).toMatchObject({ workflowStatus: 'cancelled', transactionNo: old.transactionNo });
});

test('the review page starts with the tax invoice, shows each type and keeps the form when it changes', async ({ ownerPage: page, localApp }) => {
  const call = async data => { const r = await page.request.post('/api/expense-assistant', { headers: { 'x-expense-key': localApp.expenseKey }, data }); expect(r.status(), await r.text()).toBe(200); return r.json(); };
  // Bytes after the PNG end marker keep the synthetic files distinct.
  const file = (name, n, evidenceType) => ({ name, evidenceType, evidenceSteps: [1], dataBase64: Buffer.concat([png, Buffer.from([n])]).toString('base64') });
  const bill = (documentNo, files) => call({ action: 'import', templateId: 'director_expense_transfer', extraction: { ...extraction, fields: { ...extraction.fields, documentNo } }, files });
  const typed = await bill('PRIMARY-1', [file('slip.png', 1, 'vendorPaymentSlip'), file('bill.png', 2, 'receipt'), file('tax.png', 3, 'fullTaxInvoice')]);
  await page.goto('/line-workflow-review?batchId=' + typed.batchId);
  const chosen = page.locator('#primary option:checked');
  await expect(chosen).toHaveText('tax.png (ใบกำกับภาษีเต็มรูป)');
  await expect(page.locator('#files')).toContainText('slip.png (สลิปจ่ายเงินให้ผู้ขาย)');
  // An edit that is not saved yet survives the change, and so does the saved invoice.
  await page.locator('[name=vendorName]').fill('Typed by hand');
  await page.locator('#primary').selectOption({ label: 'bill.png (ใบเสร็จรับเงิน)' });
  await expect(page.locator('[data-status]')).toContainText('ข้อมูลในฟอร์มยังเป็นชุดเดิม');
  await expect(page.locator('[name=vendorName]')).toHaveValue('Typed by hand');
  await page.locator('#save').click();
  await expect(page.locator('[data-status]')).toContainText('บันทึกแล้ว');
  await page.reload();
  await expect(chosen).toHaveText('bill.png (ใบเสร็จรับเงิน)');
  await expect(page.locator('[name=vendorName]')).toHaveValue('Typed by hand');
  await expect(page.locator('[name=documentNo]')).toHaveValue('PRIMARY-1');

  // Without an invoice or a receipt the field is blank, on the web and through MCP.
  const slips = () => [file('slip.png', 1, 'vendorPaymentSlip'), file('order.png', 2, 'otherEvidence')];
  const web = await bill('PRIMARY-2', slips());
  await page.goto('/line-workflow-review?batchId=' + web.batchId);
  await expect(chosen).toHaveText('ไม่ระบุ');
  await page.locator('#manual').click();
  await expect(page.locator('[data-status]')).toContainText('ดำเนินการเอง', { timeout: 30000 });
  await page.reload();
  await expect(page.locator('#progress')).toContainText('แบบร่าง');
  const mcp = await bill('PRIMARY-3', slips());
  expect(await call({ action: 'draft', documentNo: 'PRIMARY-3', batchId: mcp.batchId, revision: mcp.revision, confirmManual: true })).toMatchObject({ state: 'manual' });
});
