import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { crc32, deflateSync } from 'node:zlib';
import { createSupabaseRuntime } from '../fixtures/supabase-runtime.fixture.mjs';
const { canonicalHash } = createRequire(import.meta.url)('../../forms/data-backend.logic.js');
const skip = !process.env.E2E_SUPABASE_CONFIG;
const RPC = 'rpc/compare_and_swap_documents';

test('several documents and their files are stored together by the real database, or none of them', { skip }, async () => {
  const runtime = await createSupabaseRuntime();
  const keys = ['a', 'b'].map(x => `document:payment_voucher:${runtime.runId}-${x}`);
  const record = (key, payload) => ({ source_key: key, document_kind: 'payment_voucher', document_no: key.slice(26), status: 'draft', accounting_month: '2026-09', folder_path: key, payload, source_hash: canonicalHash(payload) });
  const file = (key, n) => ({ source_key: `${key}/pdf/${n}.pdf`, document_source_key: key, document_source_hash: '', bucket_name: 'sweet-house-files', object_path: `${key}/${n}.pdf`, source_sha256: 'x', byte_size: 1, content_type: 'application/pdf', original_name: `${n}.pdf` });
  const change = (key, from, to, n = to) => ({ source_key: key, expected_source_hash: canonicalHash({ v: from }), record: record(key, { v: to }), files: [file(key, n)] });
  const swap = changes => runtime.db(RPC, { method: 'POST', body: { p_changes: changes } });
  const stored = async () => Promise.all(keys.map(async key => [(await runtime.db(`documents?source_key=eq.${encodeURIComponent(key)}`))[0].payload.v, (await runtime.db(`document_files?document_source_key=eq.${encodeURIComponent(key)}`)).map(f => f.original_name)]));
  try {
    for (const key of keys) {
      runtime.track('documents', 'source_key', key);
      await runtime.db('documents', { method: 'POST', body: record(key, { v: 1 }) });
    }
    for (const key of keys) runtime.track('document_files', 'document_source_key', key);
    assert.equal(await swap([change(keys[0], 1, 2), change(keys[1], 1, 2)]), true);
    const two = [[2, ['2.pdf']], [2, ['2.pdf']]];
    assert.deepEqual(await stored(), two);
    // The first change alone is fine, the second is stale: neither document nor file changes.
    for (const order of [[0, 1], [1, 0]])
      assert.equal(await swap(order.map(i => change(keys[i], i ? 1 : 2, 3))), false);
    assert.equal(await swap([change(keys[0], 2, 3), { ...change(keys[1], 2, 3), expected_source_hash: '' }]), false);
    assert.equal(await swap([change(keys[0], 2, 3), change(`${keys[1]}-missing`, 2, 3)]), false);
    await assert.rejects(swap([change(keys[0], 2, 3), { ...change(keys[1], 2, 3), files: [{ ...file(keys[1], 3), byte_size: 'x' }] }]), /400/);
    await assert.rejects(swap([]), /DOCUMENT_CHANGES_REQUIRED/);
    assert.deepEqual(await stored(), two);
    // Two callers at once, in opposite order: one wins completely, neither waits for ever.
    for (let v = 2; v < 12; v++) {
      const results = await Promise.all([swap([change(keys[0], v, v + 1, 'left'), change(keys[1], v, v + 1, 'left')]), swap([change(keys[1], v, v + 1, 'right'), change(keys[0], v, v + 1, 'right')])]);
      assert.deepEqual([...results].sort(), [false, true]);
      const winner = results[0] ? 'left.pdf' : 'right.pdf';
      assert.deepEqual(await stored(), [[v + 1, [winner]], [v + 1, [winner]]]);
    }
    const anonymous = await fetch(`${runtime.url}/rest/v1/${RPC}`, { method: 'POST', headers: { apikey: runtime.anonKey, authorization: `Bearer ${runtime.anonKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ p_changes: [change(keys[0], 12, 13)] }) });
    assert.ok([401, 403, 404].includes(anonymous.status), String(anonymous.status));
  } finally { await runtime.stop(); }
});

// A picture of noise, large enough to be kept in Storage only.
function largePng(size = 400) {
  const chunk = (type, body) => {
    const data = Buffer.concat([Buffer.from(type), body]);
    const [length, check] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(body.length);
    check.writeUInt32BE(crc32(data));
    return Buffer.concat([length, data, check]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 2], 8);
  const rows = Buffer.concat(Array.from({ length: size }, () => Buffer.concat([Buffer.alloc(1), randomBytes(size * 3)])));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

// A one-page PDF of a given size.
function largePdf(size) {
  const objects = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Filler 4 0 R>>'];
  const parts = [Buffer.from('%PDF-1.4\n')];
  const offsets = [];
  const add = (...more) => { offsets.push(parts.reduce((n, p) => n + p.length, 0)); parts.push(Buffer.concat(more.map(x => Buffer.from(x)))); };
  objects.forEach((body, i) => add(`${i + 1} 0 obj${body}endobj\n`));
  add(`4 0 obj<</Length ${size}>>stream\n`, randomBytes(size), '\nendstream endobj\n');
  const start = parts.reduce((n, p) => n + p.length, 0);
  parts.push(Buffer.from(`xref\n0 5\n0000000000 65535 f \n${offsets.map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size 5/Root 1 0 R>>\nstartxref\n${start}\n%%EOF`));
  return Buffer.concat(parts);
}

test('a monthly set is approved, pulled back and closed on fresh instances with the real database and storage', { skip }, async () => {
  const runtime = await createSupabaseRuntime();
  const key = randomBytes(32).toString('hex');
  const env = { EXPENSE_MCP_OWNER: runtime.userId, EXPENSE_MCP_APPROVE: '1', EXPENSE_SETS: '1', LINE_WORKFLOW_ENABLED: '1', EXPENSE_MCP_HASH: createHash('sha256').update(key).digest('hex') };
  const start = () => runtime.startApp({ role: 'owner', env });
  const image = n => Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'), Buffer.from(`${runtime.runId}${n}`)]).toString('base64');
  let app, batchId;
  const call = data => app.request('/api/expense-assistant', { method: 'POST', headers: { 'x-expense-key': key }, body: data });
  const documents = () => runtime.db(`documents?owner_user_id=eq.${runtime.userId}&document_kind=in.(expense_request,substitute_receipt,payment_voucher)&select=source_key,document_kind,document_no,status,payload`);
  const statuses = async () => Object.fromEntries((await documents()).map(d => [d.document_kind, d.status]));
  const signers = [];
  try {
    await runtime.db(`app_user_roles?user_id=eq.${runtime.userId}`, { method: 'DELETE' });
    await runtime.db('app_user_roles', { method: 'POST', body: { user_id: runtime.userId, role_code: 'owner' } });
    app = await start();
    const post = (route, body) => app.request(route, { method: 'POST', body, headers: { origin: new URL(app.baseUrl).origin } });
    for (const [role, kind] of [['reviewer', 'expense_request'], ['payer', 'payment_voucher']]) {
      const { revision } = await app.request('/api/document-approvers');
      const saved = await post('/api/document-approvers', { revision, role, signer: { userId: runtime.userId, name: `${role} e2e`, position: 'Test', documentKinds: [kind], startDate: '2026-01-01' } });
      signers.push([role, saved.signers.find(s => s.role === role && s.userId === runtime.userId).id]);
    }
    await post('/api/auth/payment-account', { revision: 0, account: { bankName: 'E2E bank', accountNo: '0000001234', accountName: 'Owner' } });

    const made = await call({ action: 'set_create', templateId: 'director_expense_transfer', title: runtime.runId, accountingMonth: '2026-09', businessPurpose: 'E2E', requesterName: 'Owner' });
    batchId = made.batchId;
    const photo = largePng();
    let set = await call({ action: 'set_save_bill', batchId, billId: '1', files: [{ name: 'photo.png', dataBase64: photo.toString('base64'), evidenceType: 'businessEvidence' }, { name: 'one.png', dataBase64: image(1), evidenceType: 'receipt' }],
      bill: { documentNo: runtime.runId.slice(0, 20), vendorName: runtime.runId, expenseDate: '2026-09-01', category: 'ค่าส่ง/ขนส่ง', purpose: 'E2E', amountBeforeVat: '100.00', vatAmount: '7.00', paidAmount: '107.00' } });
    assert.deepEqual(set.bills[0].files.map(x => [x.name, x.attachmentNo, x.shownOnStep]), [['one.png', 'A1-001', 2], ['photo.png', 'A5-001', 2]]);
    await call({ action: 'set_create_draft', batchId, revision: set.revision, confirmManual: true });
    // Three files of 17 MB fit Storage one by one, their packet would not: nothing is sent for approval.
    for (let n = 0; n < 3; n++) await call({ action: 'set_save_bill', batchId, billId: '2', files: [{ name: `large${n}.pdf`, dataBase64: largePdf(17 * 1024 * 1024).toString('base64'), evidenceType: n ? 'businessEvidence' : 'receipt' }],
      ...(!n && { bill: { documentNo: `L${runtime.runId}`.slice(0, 20), vendorName: runtime.runId, expenseDate: '2026-09-02', category: 'ค่าส่ง/ขนส่ง', purpose: 'E2E', amountBeforeVat: '50.00', vatAmount: '0.00', paidAmount: '50.00' } }) });
    await assert.rejects(call({ action: 'prepare', batchId }), /ยังไม่ได้ส่งขออนุมัติ ให้นำบางบิลออกจากชุดด้วย expense_set_remove/);
    assert.deepEqual(await statuses(), { expense_request: 'draft' });
    await call({ action: 'set_remove', batchId, billId: '2' });
    let prepared = await call({ action: 'prepare', batchId });
    const approve = () => call({ action: 'set_approve', batchId, setReviewToken: prepared.approval.setReviewToken, netPayment: prepared.approval.netPayment, confirmApproval: true });
    await approve();
    assert.deepEqual(await statuses(), { expense_request: 'completed', substitute_receipt: 'completed', payment_voucher: 'draft' });

    app = await start();
    await call({ action: 'set_pull_back', batchId, reason: 'E2E', confirmNotTransferred: true });
    assert.deepEqual(await statuses(), { expense_request: 'draft', substitute_receipt: 'draft', payment_voucher: 'draft' });
    const request = prepared.documents[0];
    app = await start();
    const arrange = () => call({ action: 'set_arrange', batchId, moves: [{ fileIds: [set.bills[0].files[1].fileId], step: 1 }] });
    await arrange();
    app = await start();
    set = await call({ action: 'set_status', batchId });
    assert.deepEqual(set.bills[0].files.map(x => [x.name, x.shownOnStep]), [['one.png', 2], ['photo.png', 1]]);
    prepared = await call({ action: 'prepare', batchId });
    const earlier = (await call({ action: 'review', batchId, documentNo: request.documentNo })).document;
    assert.match(JSON.stringify(earlier), /v001_/, 'the approved version is still readable');
    await assert.rejects(arrange(), /ดึงกลับเป็นร่างก่อน/);
    await approve();

    app = await start();
    const saved = (await documents()).find(d => d.document_kind === 'expense_request');
    assert.deepEqual(saved.payload.expenseSet.evidence.map(x => [x.attachmentNo, x.showOn]), [['A1-001', 'substitute_receipt'], ['A5-001', 'expense_request']]);
    // The original is the one that was sent: in Storage, and through a server that does not hold it.
    const [{ storedName }] = saved.payload.evidenceFiles.businessEvidence;
    const [row] = await runtime.db(`document_files?document_source_key=eq.${encodeURIComponent(saved.source_key)}&object_path=like.*${storedName}*&select=bucket_name,object_path,byte_size`);
    assert.ok((await runtime.readObject(row.bucket_name, row.object_path)).equals(photo));
    const served = await fetch(new URL(`/api/expense-requests/${saved.document_no}/files/raw/${storedName}`, app.baseUrl), { headers: { cookie: app.cookie } });
    assert.ok(Buffer.from(await served.arrayBuffer()).equals(photo));
    const today = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
    const close = more => call({ action: 'set_close', refId: made.refId, payeeName: 'Owner', amount: '107.00', transferDate: today, bankReference: runtime.runId, files: [{ name: 'slip.png', dataBase64: image('slip') }], ...more });
    assert.equal((await close({ amount: '1.00' })).closed, false);
    assert.equal((await statuses()).payment_voucher, 'draft');
    const closed = await close();
    assert.deepEqual([closed.closed, closed.workflowStatus], [true, 'completed']);
    app = await start();
    assert.equal((await close()).alreadyClosed, true);
    const voucher = (await documents()).find(d => d.document_kind === 'payment_voucher');
    assert.deepEqual([voucher.status, voucher.payload.transferProof.reference, voucher.payload.paymentDate, voucher.payload.documentDate], ['completed', runtime.runId, today, today]);
    const certificate = (await documents()).find(d => d.document_kind === 'substitute_receipt');
    assert.equal(certificate.payload.receiptDate, today, 'dated by its last submit, not by its bill');
    for (const d of [voucher, certificate]) assert.match(d.document_no, /-2026-09-/, 'the month of the bills');
  } finally {
    try {
      for (const [role, id] of signers) {
        const { revision } = await app.request('/api/document-approvers');
        await app.request('/api/document-approvers', { method: 'POST', body: { revision, role, id, signer: null }, headers: { origin: new URL(app.baseUrl).origin } });
      }
      const rows = await runtime.db(`documents?owner_user_id=eq.${runtime.userId}&select=source_key`);
      for (const { source_key: name } of rows) {
        runtime.track('documents', 'source_key', name);
        for (const file of await runtime.db(`document_files?document_source_key=eq.${encodeURIComponent(name)}&select=source_key,bucket_name,object_path`)) {
          runtime.track('document_files', 'source_key', file.source_key);
          runtime.trackObject(file.bucket_name, file.object_path);
        }
      }
      for (let i = 0; batchId && i < 20; i++) {
        const [row] = await runtime.db('line_workflow_state?id=eq.1&select=version,data');
        delete row.data.batches[batchId];
        for (const [name, slip] of Object.entries(row.data.slips || {})) if (slip.setId === batchId) delete row.data.slips[name];
        for (const [name, job] of Object.entries(row.data.jobs || {})) if (job.batchId === batchId) delete row.data.jobs[name];
        if (await runtime.db('rpc/line_workflow_state_cas', { method: 'POST', body: { expected_version: row.version, next_data: row.data } }) === true) break;
        assert.ok(i < 19);
      }
    } finally { await runtime.stop(); }
  }
});
