import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLineWorkflowController } from '../forms/line-workflow-controller.logic.js';
import { createLocalLineIntakeStore } from '../forms/line-intake.logic.js';
const png = 'iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAIAAAADnC86AAAATElEQVR4nO3NsQHAMAzDMIf//+yu0QPMUOEBnN2dF3iyTmMRZnZrrMGrUmMNXpUaa/Cq1FiDV6XGGrwqNdbgVamxBq9KjTV41fw8/gCD6wNNCJl4CAAAAABJRU5ErkJggg==';
const actor = {
  userId: 'app1',
  role: 'owner'
};
function fixture(t) {
  const rootDir = mkdtempSync(join(tmpdir(), 'assistant-invoice-'));
  let scans = 0;
  const catalog = [{
    templateId: "existing",
    active: true,
    name: "Existing",
    documentSteps: []
  }];
  const intakeStore = createLocalLineIntakeStore({ rootDir });
  const c = createLineWorkflowController({
    rootDir,
    env: {
      LINE_WORKFLOW_ENABLED: '1'
    },
    intakeStore,
    templates: async () => catalog,
    scan: async () => {
      scans++;
      throw Error('OCR must not run');
    }
  });
  t.after(() => {
    c.store.close();
    rmSync(rootDir, {
      recursive: true,
      force: true
    });
  });
  return {
    c,
    intakeStore,
    catalog,
    scans: () => scans
  };
}
const body = () => ({
  requestId: '6702fb75-76f7-480e-9379-a630ef57919c',
  templateId: 'existing',
  extraction: {
    fields: {
      vendorName: 'Read by assistant',
      documentNo: 'INV-1'
    },
    lines: [{
      description: 'Paper',
      quantity: '1',
      unitCost: '100',
      amountBeforeVat: '100',
      vatAmount: '7',
      withholdingTax: '0'
    }]
  },
  files: [{
    name: 'invoice.png',
    dataBase64: png
  }]
});
test('assistant import persists private review without LINE identity, OCR, confirmation or duplicate batch', async t => {
  const {
    c,
    scans
  } = fixture(t);
  const input = body();
  const first = await c.importAssistant({
    body: input,
    actor
  });
  assert.equal(first.batch.state, 'needs_review');
  assert.equal(first.edits.vendorName, 'Read by assistant');
  assert.equal(first.batch.confirmedRevision, undefined);
  assert.equal(first.batch.transactionNo, undefined);
  const again = await c.importAssistant({
    body: input,
    actor
  });
  assert.equal(again.batch.id, first.batch.id);
  assert.equal(again.files.length, 1);
  assert.equal((await c.api({
    id: first.batch.id,
    method: 'GET',
    actor
  })).edits.documentNo, 'INV-1');
  assert.equal(scans(), 0);
  await assert.rejects(() => c.api({
    id: first.batch.id,
    method: 'GET',
    actor: {
      ...actor,
      userId: 'other'
    }
  }), {
    statusCode: 403
  });
  await assert.rejects(() => c.importAssistant({
    body: {
      ...input,
      extraction: {
        fields: {
          vendorName: 'Changed'
        }
      }
    },
    actor
  }), {
    statusCode: 409
  });
  await c.api({
    id: first.batch.id,
    action: 'primary',
    method: 'POST',
    body: {
      expectedRevision: again.batch.revision,
      primaryEvidenceId: again.files[0].id
    },
    actor
  });
  assert.equal(scans(), 0);
});
test('assistant import rejects missing actor, unknown workflow and corrupt evidence before creating batch', async t => {
  const {
    c
  } = fixture(t);
  await assert.rejects(() => c.importAssistant({
    body: body(),
    actor: {
      role: 'owner'
    }
  }), {
    statusCode: 403
  });
  await assert.rejects(() => c.importAssistant({
    body: {
      ...body(),
      templateId: 'missing'
    },
    actor
  }), {
    statusCode: 400
  });
  await assert.rejects(() => c.importAssistant({
    body: {
      ...body(),
      files: [{
        name: 'bad.pdf',
        dataBase64: Buffer.from('garbage').toString('base64')
      }]
    },
    actor
  }), {
    statusCode: 400
  });
  assert.equal(c.store.findActive({
    scope: {
      channelId: 'assistant',
      conversationId: body().requestId,
      lineUserId: 'assistant:app1'
    }
  }), null);
});
test('assistant retry returns same batch after workflow is removed', async t => {
  const {
    c,
    catalog
  } = fixture(t);
  const input = body();
  const first = await c.importAssistant({
    body: input,
    actor
  });
  catalog.length = 0;
  assert.equal((await c.importAssistant({
    body: input,
    actor
  })).batch.id, first.batch.id);
});
test('assistant import rejects a combined upload that is too large for the JSON transport', async t => {
  const {
    c
  } = fixture(t);
  const input = {
    ...body(),
    files: [{
      name: 'large.png',
      dataBase64: Buffer.alloc(21 * 1024 * 1024).toString('base64')
    }]
  };
  await assert.rejects(() => c.importAssistant({
    body: input,
    actor
  }), /รวมไม่เกิน 20 MiB/);
});

test('assistant PDF import persists evidence with the Supabase-supported media kind', async t => {
  const { c, intakeStore } = fixture(t);
  const input = body();
  input.files = [{ name: 'invoice.pdf', dataBase64: readFileSync(new URL('../output/pdf/document-examples-2026-09-23/generated/99_workflow_packet.pdf', import.meta.url)).toString('base64') }];
  const result = await c.importAssistant({ body: input, actor });
  assert.equal(result.batch.state, 'needs_review');
  assert.equal((await intakeStore.get(result.files[0].id)).mediaKind, 'pdf');
  assert.equal((await c.importAssistant({ body: input, actor })).batch.id, result.batch.id);
});

// Bytes after the PNG end marker keep the synthetic files distinct.
const file = (n, evidenceType, evidenceSteps) => ({ name: `${n}.png`, evidenceType, evidenceSteps, dataBase64: Buffer.concat([Buffer.from(png, 'base64'), Buffer.from([n])]).toString('base64') });
test('the main invoice is the tax invoice, else the receipt, else none', async t => {
  for (const [types, expected] of [
    [['vendorPaymentSlip', 'receipt', 'fullTaxInvoice'], '3.png'],
    [['businessEvidence', 'receipt'], '2.png'],
    [['vendorPaymentSlip', 'otherEvidence'], undefined],
    // The web form asks for the invoice first and does not ask for a category.
    [[undefined, undefined], '1.png']
  ]) {
    const { c } = fixture(t);
    const { batch, files } = await c.importAssistant({ body: { ...body(), files: types.map((type, i) => file(i + 1, type)) }, actor });
    assert.equal(files.find(f => f.id === batch.primaryEvidenceId)?.name, expected);
  }
});
test('choosing the main invoice, or none, keeps what was read and reviewed', async t => {
  const { c, scans } = fixture(t);
  const { batch, files } = await c.importAssistant({ body: { ...body(), files: [file(1, 'vendorPaymentSlip'), file(2, 'otherEvidence')] }, actor });
  assert.deepEqual(files.map(f => f.evidenceLabel), ['สลิปจ่ายเงินให้ผู้ขาย', 'หลักฐานประกอบอื่น']);
  const id = batch.id;
  const call = (action, data) => c.api({ id, action, method: 'POST', actor, body: data });
  // Blank does not stop the review, with or without the field.
  let b = (await call('review', { expectedRevision: batch.revision, edits: { vendorName: 'Edited' }, primaryEvidenceId: '' })).batch;
  b = (await call('review', { expectedRevision: b.revision, edits: { vendorName: 'Edited' } })).batch;
  assert.equal(b.state, 'ready');
  for (const primaryEvidenceId of [files[1].id, '']) {
    const m = await call('primary', { expectedRevision: b.revision, primaryEvidenceId });
    assert.equal(m.batch.primaryEvidenceId, primaryEvidenceId);
    assert.equal(m.batch.state, 'ready');
    assert.equal(m.edits.vendorName, 'Edited');
    assert.deepEqual(m.batch.extractedContext, batch.extractedContext);
    b = m.batch;
  }
  await assert.rejects(() => call('primary', { expectedRevision: b.revision, primaryEvidenceId: 'other' }), { statusCode: 400 });
  assert.equal(scans(), 0);
});
