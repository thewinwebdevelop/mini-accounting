import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createSupabaseRuntime } from '../fixtures/supabase-runtime.fixture.mjs';

// Every step runs on a new app with an empty local root, like a cold Cloud Run
// instance, so only Supabase can carry the stock rule and the receipt forward.
// The first cancellation cannot reach the monthly sheet and stays pending,
// because Google Drive is not connected yet or because it answers with an error.
for (const documentKind of ['goods_receipt', 'substitute_receipt']) {
  for (const planLost of [false, true]) {
    test(`${documentKind} adds stock once and a repeated cancellation returns it once${planLost ? ' without the saved plan' : ''}`, {
      skip: !process.env.E2E_SUPABASE_CONFIG,
    }, () => checkStockWorkflow({ documentKind, planLost }));
  }
}
test('goods_receipt returns its stock once when Google Drive fails during the cancellation', {
  skip: !process.env.E2E_SUPABASE_CONFIG,
}, () => checkStockWorkflow({ documentKind: 'goods_receipt', driveFails: true }));

test('goods_receipt waits for its named approver before any stock moves', {
  skip: !process.env.E2E_SUPABASE_CONFIG,
}, () => checkStockWorkflow({ documentKind: 'goods_receipt', named: true }));

// 01:00 on 1 January in Bangkok is still 31 December in UTC.
const CANCELLED_AT = '2001-12-31T18:00:00.000Z';
const RETURN_DATE = '2002-01-01';
const REPEATED_AT = '2002-01-02T09:00:00.000Z';

async function checkStockWorkflow({ documentKind, planLost = false, driveFails = false, named = false }) {
  const runtime = await createSupabaseRuntime();
  const tag = runtime.runId.replace(/[^a-z0-9]/gi, '').toUpperCase();
  const accountingMonth = '2099-11';
  const receivedDate = '2001-02-03';
  const sourceKeys = [];
  let stockSku;
  let approverId;

  async function onFreshApp(run, options) {
    const app = await runtime.startApp(options);
    try { return await run(app); } finally { await app.stop(); }
  }
  const post = (app, route, body = {}) => app.request(route, { method: 'POST', body });
  // Only this file approves goods receipts, so the setting does not reach other tests.
  const saveApprover = approver => onFreshApp(async app => {
    const { revision } = await app.request('/api/document-approvers');
    const state = await app.request('/api/document-approvers', { method: 'POST', headers: { origin: new URL(app.baseUrl).origin }, body: { revision, id: approverId, approver } });
    approverId = approver ? state.approvers.find(item => item.name === approver.name).id : undefined;
  }, { role: 'owner' });
  const card = app => app.request(`/api/inventory/stock-card?stockSkuId=${stockSku.id}`);

  try {
    for (const table of ['document_number_sequences', 'workflow_transaction_sequences']) {
      assert.deepEqual(await runtime.db(`${table}?accounting_month=eq.${accountingMonth}&select=accounting_month`), [],
        `reserved E2E month ${accountingMonth} is in use; refusing to mutate it`);
      runtime.track(table, 'accounting_month', accountingMonth);
    }
    runtime.track('document_number_requests', 'accounting_month', accountingMonth);
    runtime.track('workflow_transaction_requests', 'accounting_month', accountingMonth);
    for (const date of [receivedDate, RETURN_DATE]) {
      const existing = await runtime.db(`inventory_movement_sequences?movement_date=eq.${date}&select=movement_date`);
      if (!existing.length) runtime.track('inventory_movement_sequences', 'movement_date', date);
    }

    const { transaction, step } = await onFreshApp(async app => {
      const { category } = await post(app, '/api/inventory/categories', { name: tag });
      runtime.track('inventory_product_categories', 'source_id', category.id);
      const { product } = await post(app, '/api/inventory/products', { productCode: tag, name: tag, category: category.name });
      runtime.track('inventory_products', 'source_id', product.id);
      ({ stockSku } = await post(app, '/api/inventory/stock-skus', { productId: product.id, sku: tag, defaultUnitCost: 50 }));
      runtime.track('inventory_stock_skus', 'source_id', stockSku.id);
      const started = await post(app, '/api/workflow-transactions', {
        templateId: 'stock_no_tax_invoice_company_bank', accountingMonth, title: tag,
      });
      sourceKeys.push(`document:workflow_transaction:${started.transactionNo}`);
      return { transaction: started, step: started.templateSnapshot.documentSteps.find(item => item.documentKind === documentKind) };
    });
    assert.equal(transaction.templateSnapshot.documentSteps.at(-1).receivesStock, true);
    const transactionRow = `documents?source_key=eq.${encodeURIComponent(sourceKeys[0])}`;
    if (documentKind === 'substitute_receipt') {
      // Without the stamp this is a workflow started before goods receipts took over the stock.
      const [{ payload }] = await runtime.db(`${transactionRow}&select=payload`);
      for (const item of payload.templateSnapshot.documentSteps) delete item.receivesStock;
      await runtime.db(transactionRow, { method: 'PATCH', body: { payload } });
    }

    // The cancellation has to close a document that is still a draft as well.
    const orderForm = new FormData();
    orderForm.set('payload', JSON.stringify({
      documentKind: 'purchase_order', accountingMonth, documentDate: receivedDate, title: tag, vendorName: tag,
      businessPurpose: 'isolated Supabase stock check', transactionNo: transaction.transactionNo,
      workflowStepId: transaction.templateSnapshot.documentSteps.find(item => item.documentKind === 'purchase_order').stepId,
      lines: [{ description: tag, quantity: '4', unitCost: '50' }],
    }));
    const order = await onFreshApp(app => app.request('/api/workflow-documents', { method: 'POST', body: orderForm }));
    const orderKey = `document:purchase_order:${order.documentNo}`;
    sourceKeys.push(orderKey);

    const line = { stockSkuId: String(stockSku.id), sku: stockSku.sku, description: tag, quantity: '4', unitCost: '50' };
    const isGoodsReceipt = documentKind === 'goods_receipt';
    const documentNo = await onFreshApp(async app => {
      const form = new FormData();
      form.set('payload', JSON.stringify({
        accountingMonth, businessPurpose: 'isolated Supabase stock check', transactionNo: transaction.transactionNo,
        workflowTemplateId: transaction.workflowTemplateId, workflowStepId: step.stepId, lines: [line],
        ...(isGoodsReceipt
          ? { documentKind, documentDate: receivedDate, receivedDate, title: tag }
          : { receiptType: 'stock_purchase', receiptDate: receivedDate, receiptTitle: tag, payeeName: tag, paymentChannel: 'โอน', paymentReference: tag }),
      }));
      if (!isGoodsReceipt) form.set('evidence_paymentSlip', new Blob(['slip'], { type: 'text/plain' }), 'slip.txt');
      const saved = await app.request(isGoodsReceipt ? '/api/workflow-documents' : '/api/substitute-receipts', { method: 'POST', body: form });
      const number = isGoodsReceipt ? saved.documentNo : saved.receiptNo;
      sourceKeys.push(`document:${documentKind}:${number}`);
      return number;
    });
    const route = isGoodsReceipt ? `/api/workflow-documents/goods_receipt/${documentNo}` : `/api/substitute-receipts/${documentNo}`;
    if (isGoodsReceipt) await onFreshApp(app => post(app, `${route}/submit`));
    const receiptRow = `documents?source_key=eq.${encodeURIComponent(`document:${documentKind}:${documentNo}`)}&select=payload`;
    const approver = { userId: runtime.userId, name: `Approver ${tag}`, position: 'Test position', documentKinds: ['goods_receipt'], startDate: '2001-01-01', endDate: '' };
    if (named) {
      const someoneElse = randomUUID();
      runtime.track('app_users', 'id', someoneElse);
      await runtime.db('app_users', { method: 'POST', body: { id: someoneElse, line_user_id: `${runtime.runId}-other`, display_name: 'Other', status: 'active' } });
      await runtime.db('app_user_roles', { method: 'POST', body: { user_id: someoneElse, role_code: 'accounting' } });
      await runtime.db(`app_user_roles?user_id=eq.${runtime.userId}`, { method: 'DELETE' });
      await runtime.db('app_user_roles', { method: 'POST', body: { user_id: runtime.userId, role_code: 'owner' } });
      await saveApprover({ ...approver, userId: someoneElse });
      await onFreshApp(async app => {
        await assert.rejects(post(app, `${route}/approve`), /403.*ไม่ใช่ผู้มีสิทธิ์อนุมัติ/);
        await assert.rejects(post(app, `${route}/complete`), /: 4\d\d /);
        assert.equal((await card(app)).movements.length, 0, 'a refused approval adds no stock');
      });
      const [{ payload }] = await runtime.db(receiptRow);
      assert.deepEqual([payload.status, payload.approverSnapshot], ['pending_approval', undefined]);
      await saveApprover(approver);
    }
    await onFreshApp(async app => {
      await post(app, `${route}/approve`);
      assert.equal((await card(app)).movements.length, 0, 'approval alone does not add stock');
    });

    if (named) {
      await saveApprover({ ...approver, name: `Renamed ${tag}` });
      await onFreshApp(app => post(app, `${route}/approve`));
      const [{ payload }] = await runtime.db(receiptRow);
      assert.deepEqual(payload.approverSnapshot, { userId: runtime.userId, name: approver.name, position: approver.position });
      await saveApprover(null);
    }

    const receive = app => post(app, `${route}/${isGoodsReceipt ? 'complete' : 'receive-stock'}`, isGoodsReceipt ? {} : { receivedDate });
    const completed = await onFreshApp(receive);
    const movementId = isGoodsReceipt ? completed.stockReceipt.movementIds[0] : completed.stockMovements[0].id;
    runtime.track('inventory_stock_movements', 'source_id', movementId);
    await onFreshApp(async app => {
      await receive(app).catch(() => {});
      const { balance, movements } = await card(app);
      assert.equal(Number(balance.quantityOnHand), 4, 'receiving again does not add stock twice');
      assert.equal(movements.length, 1);
      assert.equal(movements[0].referenceType, documentKind);
      assert.equal(movements[0].referenceNo, documentNo);
      assert.equal(movements[0].movementDate, receivedDate);
    });

    const connectDrive = async () => {
      assert.deepEqual(await runtime.db('integration_credentials?credential_key=in.(google-drive-config,google-drive-token)'), [],
        'existing Google credentials must not be overwritten');
      runtime.track('integration_credentials', 'credential_key', 'google-drive-config');
      runtime.track('integration_credentials', 'credential_key', 'google-drive-token');
      await onFreshApp(async app => {
        await post(app, '/api/google-drive/config', { clientId: tag, clientSecret: 'e2e-secret', driveBasePath: tag });
        runtime.mock.scriptResponse({ provider: 'google', endpoint: '/token', body: { access_token: 'e2e-access', refresh_token: 'e2e-refresh', expires_in: 3600, scope: 'drive.file' } });
        const callback = await fetch(new URL('/api/google-drive/oauth2callback?code=e2e-code', app.baseUrl), { headers: { cookie: app.cookie }, redirect: 'manual' });
        assert.equal(callback.headers.get('location'), '/google-drive?auth=success');
      });
    };
    const cancel = `/api/workflow-transactions/${transaction.transactionNo}/cancel`;
    const cancelOnFreshApp = now => onFreshApp(app => post(app, cancel, { confirmed: true }), { now });
    const assertReturnedOnce = async () => {
      const { balance, movements } = await onFreshApp(card);
      assert.equal(Number(balance.quantityOnHand), 0, 'cancelling returns the received stock once');
      assert.equal(movements.length, 2);
      // Ids are cached per connection, so they do not follow the order of events.
      const returned = movements.find(movement => String(movement.id) !== String(movementId));
      assert.equal(returned.movementDate, RETURN_DATE, 'the stock returns on the Bangkok date of the first cancellation');
      assert.equal((await runtime.db(`inventory_stock_movement_reversals?original_movement_source_id=eq.${movementId}&select=*`)).length, 1);
      const [{ status }] = await runtime.db(`documents?source_key=eq.${encodeURIComponent(orderKey)}&select=status`);
      assert.equal(status, 'cancelled');
    };
    if (driveFails) {
      await connectDrive();
      runtime.mock.scriptResponse({ provider: 'google', method: 'GET', endpoint: '/drive/v3/files', status: 500, body: { error: 'sheet unavailable' } });
    }
    const pending = await cancelOnFreshApp(CANCELLED_AT);
    assert.equal(pending.status, 'cancellation_pending');
    assert.ok(pending.cancellation.pendingEffects.length && pending.cancellation.pendingEffects.every(effect => effect.type === 'sheet'));
    await assertReturnedOnce();
    if (planLost) {
      const planFile = `document_files?document_source_key=eq.${encodeURIComponent(sourceKeys[0])}&source_key=like.*workflow-cancellation.json`;
      assert.equal((await runtime.db(planFile, { method: 'DELETE' })).length, 1);
    }

    // The monthly sheet becomes reachable, so the repeated cancellation can finish.
    if (!driveFails) await connectDrive();

    assert.equal((await cancelOnFreshApp(REPEATED_AT)).status, 'cancelled');
    await cancelOnFreshApp(REPEATED_AT);
    await assertReturnedOnce();
    const reloaded = await onFreshApp(app => app.request(`/api/workflow-transactions/${transaction.transactionNo}`));
    assert.equal(reloaded.status, 'cancelled');
    const receiptKey = `document:${documentKind}:${documentNo}`;
    const [{ payload: receipt }] = await runtime.db(`documents?source_key=eq.${encodeURIComponent(receiptKey)}&select=payload`);
    // A completed goods receipt keeps its status and records the cancellation; a received substitute receipt is voided.
    assert.equal(receipt.status, isGoodsReceipt ? 'completed' : 'voided');
    assert.equal(receipt.statusHistory.filter(entry => entry.parentCancellation?.transactionNo === transaction.transactionNo).length, 1,
      'the receipt records the cancellation once in Supabase');
  } finally {
    if (approverId) await saveApprover(null);
    if (stockSku) {
      const movements = await runtime.db(`inventory_stock_movements?stock_sku_source_id=eq.${stockSku.id}&select=source_id`);
      for (const { source_id: id } of movements) runtime.track('inventory_stock_movements', 'source_id', id);
      for (const { source_id: id } of movements) runtime.track('inventory_stock_movement_reversals', 'original_movement_source_id', id);
    }
    await trackDocuments(runtime, sourceKeys);
    await runtime.stop();
  }
}

async function trackDocuments(runtime, sourceKeys) {
  for (const key of sourceKeys) {
    runtime.track('documents', 'source_key', key);
    const [document] = await runtime.db(`documents?source_key=eq.${encodeURIComponent(key)}&select=folder_path`);
    for (const file of await runtime.db(`document_files?document_source_key=eq.${encodeURIComponent(key)}&select=source_key`)) {
      runtime.track('document_files', 'source_key', file.source_key);
    }
    const ledger = await runtime.db('storage_migration_records?select=migration_name,source_key,bucket_name,object_path');
    for (const row of ledger.filter(item => document?.folder_path && item.source_key.startsWith(`file:${document.folder_path}/`))) {
      runtime.trackExact('storage_migration_records', { migration_name: row.migration_name, source_key: row.source_key });
      runtime.trackObject(row.bucket_name, row.object_path);
    }
  }
}

test('a document saved on a fresh app finds its workflow, and a missing workflow or one being cancelled refuses it', {
  skip: !process.env.E2E_SUPABASE_CONFIG,
}, async () => {
  const runtime = await createSupabaseRuntime();
  const tag = runtime.runId.replace(/[^a-z0-9]/gi, '').toUpperCase();
  const accountingMonth = '2099-11';
  const sourceKeys = [];
  const save = async (route, payload) => {
    const app = await runtime.startApp();
    try {
      const body = new FormData();
      body.set('payload', JSON.stringify(payload));
      const saved = await app.request(route, { method: 'POST', body });
      const documentKind = payload.documentKind || (saved.receiptNo ? 'substitute_receipt' : 'expense_request');
      sourceKeys.push(`document:${documentKind}:${saved.documentNo || saved.receiptNo || saved.requestNo}`);
      return saved;
    } finally { await app.stop(); }
  };
  const call = async (route, body) => {
    const app = await runtime.startApp();
    try { return await app.request(route, { method: 'POST', body }); } finally { await app.stop(); }
  };

  try {
    for (const table of ['document_number_sequences', 'workflow_transaction_sequences']) {
      assert.deepEqual(await runtime.db(`${table}?accounting_month=eq.${accountingMonth}&select=accounting_month`), [],
        `reserved E2E month ${accountingMonth} is in use; refusing to mutate it`);
      runtime.track(table, 'accounting_month', accountingMonth);
    }
    runtime.track('document_number_requests', 'accounting_month', accountingMonth);
    runtime.track('workflow_transaction_requests', 'accounting_month', accountingMonth);

    const transaction = await call('/api/workflow-transactions', { templateId: 'outsource_expense_cash', accountingMonth, title: tag });
    sourceKeys.push(`document:workflow_transaction:${transaction.transactionNo}`);
    const payloadFor = (documentKind, transactionNo = transaction.transactionNo) => ({
      accountingMonth, businessPurpose: 'isolated Supabase workflow check', transactionNo,
      workflowTemplateId: transaction.workflowTemplateId,
      workflowStepId: transaction.templateSnapshot.documentSteps.find(step => step.documentKind === documentKind).stepId,
      ...(documentKind === 'expense_request' ? {
        requestType: 'reimbursement', requestTitle: tag, requesterName: tag, paymentTargetName: tag,
        expenseLines: [{ description: tag, amountBeforeVat: '10', vatAmount: '0', withholdingTax: '0' }],
      } : documentKind === 'substitute_receipt' ? {
        receiptType: 'general_expense', receiptDate: '2001-02-03', receiptTitle: tag, payeeName: tag,
        lines: [{ description: tag, quantity: '1', unitCost: '10' }],
      } : { documentKind, documentDate: '2001-02-03', title: tag, vendorName: tag, lines: [{ description: tag, quantity: '1', unitCost: '10' }] }),
    });
    const routes = {
      '/api/expense-drafts': 'expense_request',
      '/api/expense-requests': 'expense_request',
      '/api/substitute-receipt-drafts': 'substitute_receipt',
      '/api/substitute-receipts': 'substitute_receipt',
    };
    for (const [route, documentKind] of Object.entries(routes)) {
      await assert.rejects(save(route, payloadFor(documentKind, 'TXN-2099-11-9999')), /ไม่พบ Workflow ที่ผูกกับเอกสาร/);
    }
    const draft = await save('/api/expense-drafts', payloadFor('expense_request'));
    await save('/api/expense-requests', { ...payloadFor('expense_request'), requestNo: draft.requestNo });
    await save('/api/substitute-receipt-drafts', payloadFor('substitute_receipt'));

    // Google Drive is not connected, so the cancellation stays pending.
    assert.equal((await call(`/api/workflow-transactions/${transaction.transactionNo}/cancel`, { confirmed: true })).status, 'cancellation_pending');
    const before = await runtime.db(`documents?accounting_month=eq.${accountingMonth}&select=source_key`);
    for (const [route, documentKind] of Object.entries({ ...routes, '/api/workflow-documents': 'payment_voucher' })) {
      await assert.rejects(save(route, payloadFor(documentKind)), /Workflow นี้อยู่ระหว่างการยกเลิก/, route);
    }
    assert.deepEqual(await runtime.db(`documents?accounting_month=eq.${accountingMonth}&select=source_key`), before);
  } finally {
    await trackDocuments(runtime, sourceKeys);
    await runtime.stop();
  }
});
