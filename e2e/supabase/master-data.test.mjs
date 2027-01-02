import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupabaseRuntime } from '../fixtures/supabase-runtime.fixture.mjs';

test('vendor create/update/list persists across fresh app instances with exact cleanup', { skip: !process.env.E2E_SUPABASE_CONFIG }, async () => {
  const runtime = await createSupabaseRuntime();
  try {
    const first = await runtime.startApp();
    // Register the unique business key before creation so failed HTTP responses
    // still leave a cleanup target.
    runtime.track('vendors', 'name', runtime.runId);
    const { vendor } = await first.request('/api/vendors', { method: 'POST', body: { name: runtime.runId, phone: '0800000000' } });
    assert.ok(vendor.id);
    const next = await runtime.startApp();
    const persisted = await next.request(`/api/vendors/${encodeURIComponent(vendor.id)}`);
    assert.equal(persisted.vendor.name, runtime.runId);
    const updated = await next.request(`/api/vendors/${encodeURIComponent(vendor.id)}`, { method: 'PATCH', body: { phone: '0811111111', status: 'inactive' } });
    assert.equal(updated.vendor.phone, '0811111111');
    assert.equal(updated.vendor.status, 'inactive');
    const reread = await first.request(`/api/vendors/${encodeURIComponent(vendor.id)}`);
    assert.equal(reread.vendor.phone, '0811111111');
  } finally { await runtime.stop(); }
});

test('user profile and position selection persist across app instances', { skip: !process.env.E2E_SUPABASE_CONFIG }, async () => {
  const runtime = await createSupabaseRuntime();
  runtime.track('app_user_profiles', 'user_id', runtime.userId);
  try {
    const first = await runtime.startApp();
    const { positions } = await first.request('/api/company-positions');
    assert.ok(positions.length);
    const { profile } = await first.request('/api/auth/profile', { method: 'PATCH', body: { firstName: runtime.runId, lastName: 'Test', companyPositionId: positions[0].id } });
    assert.equal(profile.firstName, runtime.runId);
    const second = await runtime.startApp();
    const fresh = await second.request('/api/auth/profile');
    assert.equal(fresh.profile.firstName, runtime.runId);
    assert.equal(fresh.profile.companyPositionId, positions[0].id);
  } finally { await runtime.stop(); }
});

test('company settings persist across instances without using local configuration', { skip: !process.env.E2E_SUPABASE_CONFIG }, async () => {
  const runtime = await createSupabaseRuntime();
  try {
    assert.deepEqual(await runtime.db('company_settings?setting_key=eq.default'), [], 'Use isolated Supabase; existing company settings must not be overwritten');
    runtime.track('company_settings', 'setting_key', 'default');
    const first = await runtime.startApp();
    await first.request('/api/company-settings', { method: 'POST', body: { legalName: runtime.runId, taxId: '0105559999999', address: 'E2E address', branch: 'E2E branch' } });
    const second = await runtime.startApp();
    const persisted = await second.request('/api/company-settings');
    assert.equal(persisted.legalName, runtime.runId);
    assert.equal(persisted.address, 'E2E address');
  } finally { await runtime.stop(); }
});

test('named approvers and new positions are stored by the real database, and a stale change stores nothing', { skip: !process.env.E2E_SUPABASE_CONFIG }, async () => {
  const runtime = await createSupabaseRuntime();
  const post = (app, route, body) => app.request(route, { method: 'POST', body, headers: { origin: new URL(app.baseUrl).origin } });
  try {
    const app = await runtime.startApp();
    await assert.rejects(app.request('/api/document-approvers'), /403/, 'an admin is not the owner');
    await runtime.db(`app_user_roles?user_id=eq.${runtime.userId}`, { method: 'DELETE' });
    await runtime.db('app_user_roles', { method: 'POST', body: { user_id: runtime.userId, role_code: 'owner' } });
    const owner = await runtime.startApp({ role: 'owner' });
    const { revision } = await owner.request('/api/document-approvers');
    runtime.track('company_positions', 'label', runtime.runId);
    await post(owner, '/api/company-positions', { revision, label: runtime.runId });
    await assert.rejects(post(owner, '/api/company-positions', { revision, label: `${runtime.runId}-stale` }), /409/);
    assert.deepEqual(await runtime.db(`company_positions?label=eq.${runtime.runId}-stale`), []);
    // A far start date: this approver never governs the documents of other tests.
    const approver = { userId: runtime.userId, name: runtime.runId, position: 'Test position', documentKinds: ['payment_voucher'], startDate: '2999-01-01', endDate: '' };
    const added = await post(owner, '/api/document-approvers', { revision: revision + 1, approver });
    const { id } = added.approvers.find(item => item.userId === runtime.userId);
    await assert.rejects(post(owner, '/api/document-approvers', { revision: revision + 1, id, approver: null }), /409/);
    const again = await runtime.startApp({ role: 'owner' });
    const saved = await again.request('/api/document-approvers');
    assert.equal(saved.approvers.find(item => item.id === id).name, runtime.runId);
    assert.ok(saved.positions.some(position => position.label === runtime.runId));
    // The history cannot be changed or deleted, not even with the server key.
    await assert.rejects(runtime.db(`document_approver_revisions?seq=eq.${revision + 2}`, { method: 'DELETE' }), /permission denied/);
    const removed = await post(again, '/api/document-approvers', { revision: revision + 2, id, approver: null });
    assert.ok(!removed.approvers.some(item => item.id === id));
    assert.equal(removed.history[0].before.name, runtime.runId);
  } finally { await runtime.stop(); }
});

test('a bank account and its history are stored by the real database, and a stale change stores nothing', { skip: !process.env.E2E_SUPABASE_CONFIG }, async () => {
  const runtime = await createSupabaseRuntime();
  const route = '/api/auth/payment-account';
  const post = (app, revision, accountNo) => app.request(route, { method: 'POST', body: { revision, account: { bankName: 'E2E bank', accountNo, accountName: runtime.runId } }, headers: { origin: new URL(app.baseUrl).origin } });
  try {
    const app = await runtime.startApp();
    assert.deepEqual(await app.request(route), { revision: 0, account: null, history: [] });
    await post(app, 0, '000-0-00123-4');
    await assert.rejects(post(app, 0, '0000005678'), /409/);
    await assert.rejects(post(app, 1, '123'), /400/);
    await post(app, 1, '0000005678');
    const again = await runtime.startApp();
    const saved = await again.request(route);
    assert.deepEqual([saved.revision, saved.account.accountNo, saved.history.map(row => row.last4)], [2, '0000005678', ['5678', '1234']]);
    // Rows are only ever added, also with the server key.
    for (const [method, body] of [['PATCH', { account_no: '0000000000' }], ['DELETE']])
      await assert.rejects(runtime.db(`user_payment_accounts?user_id=eq.${runtime.userId}`, { method, ...(body && { body }) }), /permission denied/);
  } finally { await runtime.stop(); }
});
