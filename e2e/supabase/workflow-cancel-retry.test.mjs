import assert from 'node:assert/strict';
import test from 'node:test';
import { createSupabaseRuntime } from '../fixtures/supabase-runtime.fixture.mjs';

// Every step runs on a new app with an empty local root, like a cold Cloud Run
// instance. The Google Sheet clean-up fails after the stock was returned, so the
// repeated cancellation has to finish from what Supabase holds.
test('a stock cancellation stopped by Google Sheets finishes on a fresh instance and returns the stock once', {
  skip: !process.env.E2E_SUPABASE_CONFIG,
}, async () => {
  const runtime = await createSupabaseRuntime();
  const tag = runtime.runId.replace(/[^a-z0-9]/gi, '').toUpperCase();
  const accountingMonth = '2099-10';
  const receivedDate = '2001-02-04';
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());
  const utcToday = new Date().toISOString().slice(0, 10);
  const sourceKeys = [];
  let stockSku;

  async function onFreshApp(run) {
    const app = await runtime.startApp();
    try { return await run(app); } finally { await app.stop(); }
  }
  const post = (app, route, body = {}) => app.request(route, { method: 'POST', body });
  const document = async (kind, no) => (await runtime.db(`documents?source_key=eq.document:${kind}:${no}&select=status,payload`))[0];
  const movements = () => runtime.db(`inventory_stock_movements?stock_sku_source_id=eq.${stockSku.id}&select=*&order=source_id`);
  const onHand = async () => Number((await onFreshApp(app => app.request(`/api/inventory/stock-card?stockSkuId=${stockSku.id}`))).balance.quantityOnHand);

  try {
    for (const table of ['document_number_sequences', 'workflow_transaction_sequences']) {
      assert.deepEqual(await runtime.db(`${table}?accounting_month=eq.${accountingMonth}&select=accounting_month`), [],
        `reserved E2E month ${accountingMonth} is in use; refusing to mutate it`);
      runtime.track(table, 'accounting_month', accountingMonth);
    }
    runtime.track('document_number_requests', 'accounting_month', accountingMonth);
    runtime.track('workflow_transaction_requests', 'accounting_month', accountingMonth);
    for (const date of new Set([receivedDate, today, utcToday])) {
      const existing = await runtime.db(`inventory_movement_sequences?movement_date=eq.${date}&select=movement_date`);
      if (!existing.length) runtime.track('inventory_movement_sequences', 'movement_date', date);
    }

    const transaction = await onFreshApp(async app => {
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
      return started;
    });
    const steps = transaction.templateSnapshot.documentSteps;
    const stepId = kind => steps.find(step => step.documentKind === kind).stepId;
    const lines = [{ stockSkuId: String(stockSku.id), sku: stockSku.sku, description: tag, quantity: '4', unitCost: '50' }];

    const orderNo = await onFreshApp(async app => {
      const form = new FormData();
      form.set('payload', JSON.stringify({
        documentKind: 'purchase_order', accountingMonth, documentDate: receivedDate, title: tag, vendorName: tag,
        businessPurpose: 'isolated Supabase cancellation check', transactionNo: transaction.transactionNo, workflowStepId: stepId('purchase_order'), lines,
      }));
      const { documentNo } = await app.request('/api/workflow-documents', { method: 'POST', body: form });
      sourceKeys.push(`document:purchase_order:${documentNo}`);
      return documentNo;
    });

    const receiptNo = await onFreshApp(async app => {
      // The form page loads its transaction first.
      await app.request(`/api/workflow-transactions/${transaction.transactionNo}`);
      const form = new FormData();
      form.set('payload', JSON.stringify({
        accountingMonth, receiptDate: receivedDate, receiptTitle: tag, receiptType: 'stock_purchase', payeeName: tag,
        businessPurpose: 'isolated Supabase cancellation check', transactionNo: transaction.transactionNo,
        workflowTemplateId: transaction.workflowTemplateId, workflowStepId: stepId('substitute_receipt'), lines,
      }));
      form.set('paymentSlip', new Blob(['slip'], { type: 'image/jpeg' }), 'slip.jpg');
      const saved = await app.request('/api/substitute-receipts', { method: 'POST', body: form });
      sourceKeys.push(`document:substitute_receipt:${saved.receiptNo}`);
      return saved.receiptNo;
    });
    await onFreshApp(app => post(app, `/api/substitute-receipts/${receiptNo}/approve`));
    await onFreshApp(app => post(app, `/api/substitute-receipts/${receiptNo}/receive-stock`, { receivedDate }));
    assert.equal(await onHand(), 4);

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

    const cancel = `/api/workflow-transactions/${transaction.transactionNo}/cancel`;
    const press = () => onFreshApp(app => post(app, cancel, { confirmed: true }));
    const settled = async () => ({
      receipt: (await document('substitute_receipt', receiptNo)).status,
      order: (await document('purchase_order', orderNo)).status,
      stock: await onHand(),
      moves: (await movements()).map(({ source_id: id, movement_type: type, quantity, movement_date: date }) => ({ id, type, quantity: Number(quantity), date })),
    });

    runtime.mock.scriptResponse({ provider: 'google', method: 'GET', endpoint: '/drive/v3/files', status: 500, body: { error: 'sheet unavailable' } });
    const stopped = await press();
    assert.equal(stopped.status, 'cancellation_pending');
    assert.equal((await document('workflow_transaction', transaction.transactionNo)).status, 'cancellation_pending');
    const afterFailure = await settled();
    assert.equal(afterFailure.receipt, 'voided');
    assert.equal(afterFailure.order, 'cancelled');
    assert.equal(afterFailure.stock, 0, 'the stock is returned before the sheet is cleaned');
    assert.equal(afterFailure.moves.length, 2);

    const finished = await press();
    assert.equal(finished.status, 'cancelled');
    assert.equal((await document('workflow_transaction', transaction.transactionNo)).status, 'cancelled');
    assert.deepEqual(await settled(), afterFailure, 'finishing the cancellation leaves the stock and documents as they were');

    assert.equal((await press()).status, 'cancelled');
    assert.deepEqual(await settled(), afterFailure, 'a third press changes nothing');
    // Ids are cached per connection, so they do not follow the order of events.
    const purchase = afterFailure.moves.find(move => move.type === 'purchase_in');
    const reversals = await runtime.db(`inventory_stock_movement_reversals?original_movement_source_id=eq.${purchase.id}&select=*`);
    assert.equal(reversals.length, 1);
  } finally {
    if (stockSku) {
      for (const { source_id: id } of await movements()) runtime.track('inventory_stock_movements', 'source_id', id);
      for (const { source_id: id } of await movements()) runtime.track('inventory_stock_movement_reversals', 'original_movement_source_id', id);
    }
    for (const key of sourceKeys) {
      runtime.track('documents', 'source_key', key);
      const [saved] = await runtime.db(`documents?source_key=eq.${encodeURIComponent(key)}&select=folder_path`);
      for (const file of await runtime.db(`document_files?document_source_key=eq.${encodeURIComponent(key)}&select=source_key`)) {
        runtime.track('document_files', 'source_key', file.source_key);
      }
      const ledger = await runtime.db('storage_migration_records?select=migration_name,source_key,bucket_name,object_path');
      for (const row of ledger.filter(item => saved?.folder_path && item.source_key.startsWith(`file:${saved.folder_path}/`))) {
        runtime.trackExact('storage_migration_records', { migration_name: row.migration_name, source_key: row.source_key });
        runtime.trackObject(row.bucket_name, row.object_path);
      }
    }
    await runtime.stop();
  }
});
