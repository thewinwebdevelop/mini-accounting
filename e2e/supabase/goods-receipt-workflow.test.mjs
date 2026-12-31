import assert from 'node:assert/strict';
import test from 'node:test';
import { createSupabaseRuntime } from '../fixtures/supabase-runtime.fixture.mjs';

// Every step runs on a new app with an empty local root, like a cold Cloud Run
// instance, so only Supabase can carry the stock rule and the receipt forward.
test('goods receipt adds stock once and cancelling returns it across fresh instances', {
  skip: !process.env.E2E_SUPABASE_CONFIG,
}, async () => {
  const runtime = await createSupabaseRuntime();
  const tag = runtime.runId.replace(/[^a-z0-9]/gi, '').toUpperCase();
  const accountingMonth = '2099-11';
  const receivedDate = '2001-02-03';
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());
  const sourceKeys = [];
  let stockSku;

  async function onFreshApp(run) {
    const app = await runtime.startApp();
    try { return await run(app); } finally { await app.stop(); }
  }
  const post = (app, route, body = {}) => app.request(route, { method: 'POST', body });
  const card = app => app.request(`/api/inventory/stock-card?stockSkuId=${stockSku.id}`);

  try {
    for (const table of ['document_number_sequences', 'workflow_transaction_sequences']) {
      assert.deepEqual(await runtime.db(`${table}?accounting_month=eq.${accountingMonth}&select=accounting_month`), [],
        `reserved E2E month ${accountingMonth} is in use; refusing to mutate it`);
      runtime.track(table, 'accounting_month', accountingMonth);
    }
    runtime.track('document_number_requests', 'accounting_month', accountingMonth);
    runtime.track('workflow_transaction_requests', 'accounting_month', accountingMonth);
    for (const date of [receivedDate, today]) {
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
      return { transaction: started, step: started.templateSnapshot.documentSteps.at(-1) };
    });
    assert.equal(step.documentKind, 'goods_receipt');
    assert.equal(step.receivesStock, true);

    const documentNo = await onFreshApp(async app => {
      const form = new FormData();
      form.set('payload', JSON.stringify({
        documentKind: 'goods_receipt', accountingMonth, documentDate: receivedDate, receivedDate, title: tag,
        businessPurpose: 'isolated Supabase stock check', transactionNo: transaction.transactionNo, workflowStepId: step.stepId,
        lines: [{ stockSkuId: String(stockSku.id), sku: stockSku.sku, description: tag, quantity: '4', unitCost: '50' }],
      }));
      const saved = await app.request('/api/workflow-documents', { method: 'POST', body: form });
      sourceKeys.push(`document:goods_receipt:${saved.documentNo}`);
      return saved.documentNo;
    });
    const route = `/api/workflow-documents/goods_receipt/${documentNo}`;
    await onFreshApp(app => post(app, `${route}/submit`));
    await onFreshApp(async app => {
      await post(app, `${route}/approve`);
      assert.equal((await card(app)).movements.length, 0, 'approval alone does not add stock');
    });

    const completed = await onFreshApp(app => post(app, `${route}/complete`));
    const [movementId] = completed.stockReceipt.movementIds;
    runtime.track('inventory_stock_movements', 'source_id', movementId);
    await onFreshApp(async app => {
      await post(app, `${route}/complete`).catch(() => {});
      const { balance, movements } = await card(app);
      assert.equal(Number(balance.quantityOnHand), 4, 'completing again does not add stock twice');
      assert.equal(movements.length, 1);
      assert.equal(movements[0].referenceType, 'goods_receipt');
      assert.equal(movements[0].referenceNo, documentNo);
      assert.equal(movements[0].movementDate, receivedDate);
    });

    // With the monthly sheet reachable the cancellation finishes at once.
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
    assert.equal((await onFreshApp(app => post(app, cancel, { confirmed: true }))).status, 'cancelled');
    await onFreshApp(async app => {
      await post(app, cancel, { confirmed: true }).catch(() => {});
      const { balance, movements } = await card(app);
      assert.equal(Number(balance.quantityOnHand), 0, 'cancelling returns the received stock once');
      assert.equal(movements.length, 2);
      const reloaded = await app.request(`/api/workflow-transactions/${transaction.transactionNo}`);
      assert.equal(reloaded.status, 'cancelled');
    });
  } finally {
    if (stockSku) {
      const movements = await runtime.db(`inventory_stock_movements?stock_sku_source_id=eq.${stockSku.id}&select=source_id`);
      for (const { source_id: id } of movements) runtime.track('inventory_stock_movements', 'source_id', id);
      for (const { source_id: id } of movements) runtime.track('inventory_stock_movement_reversals', 'original_movement_source_id', id);
    }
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
    await runtime.stop();
  }
});
