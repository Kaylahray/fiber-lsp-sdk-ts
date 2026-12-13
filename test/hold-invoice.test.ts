// Hold invoices: created from a caller's payment hash, released only with the matching preimage.
import type { TenantRecord } from '../src/state.js';
import { FiberLspError } from '../dist/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { channelHarness } from './channel-helpers.ts';

const sha = (b: Buffer) => `0x${createHash('sha256').update(b).digest('hex')}` as const;

test('hold invoice sends only the caller hash and never stores a preimage', async () => {
  const secret = randomBytes(32);
  const payment = sha(secret);
  let sent: Record<string, unknown> | undefined;
  const h = await channelHarness({
    handler: async (method, params) => {
      if (method === 'new_invoice') {
        sent = params as Record<string, unknown>;
        const r = (await h.storage.get<TenantRecord>(`tenant/${h.f.tenantId}`))!;
        assert.equal(r.payments[0].preimage, undefined);
        assert.equal(r.payments[0].hold, true);
        return { invoice_address: h.f.invoice, invoice: h.f.invoiceObject };
      }
    },
  });
  try {
    await h.client.openChannel({ wallet: h.wallet });
    await h.client.listChannels();
    // The fixture invoice has a different hash, so verification must reject it.
    await assert.rejects(
      h.client.createInvoice({
        channelId: h.f.proposal.channel_id,
        amount: 1000n,
        paymentHash: payment,
      }),
      (e) => e instanceof FiberLspError && e.code === 'VERIFICATION',
    );
    assert.ok(sent);
    assert.equal(sent.payment_hash, payment);
    assert.equal(sent.hash_algorithm, 'sha256');
    assert.equal(sent.payment_preimage, undefined);
    const r = (await h.storage.get<TenantRecord>(`tenant/${h.f.tenantId}`))!;
    assert.ok(r.payments.every((p) => p.preimage === undefined));
    assert.ok(!h.calls.some(([m]) => m === 'settle_invoice'));
  } finally {
    await h.lsp.cleanup(h.f.tenantId);
  }
});

test('settleHoldInvoice rejects a wrong preimage and releases nothing', async (t) => {
  const invoice = JSON.parse(
    await readFile(new URL('./fixtures/hosted-invoice.json', import.meta.url), 'utf8'),
  ) as { invoice_address: string; invoice: unknown };
  let channel: Record<string, unknown> | undefined;
  const h = await channelHarness({
    handler(method) {
      if (method === 'list_channels' && channel) return { channels: [channel] };
      if (method === 'get_invoice') return { ...invoice, status: 'Received' };
    },
  });
  t.after(() => h.lsp.cleanup(h.f.tenantId));
  await h.client.openChannel({ wallet: h.wallet });
  const [opened] = await h.client.listChannels();
  assert.ok(opened.ready && opened.raw);
  const parsed = h.client.parseInvoice(invoice.invoice_address);
  assert.ok(parsed.trampolineHint && parsed.amount !== null);
  await h.lsp.cleanup(h.f.tenantId);

  channel = { ...opened.raw, pubkey: parsed.trampolineHint };
  const key = `tenant/${h.f.tenantId}`;
  const saved = (await h.storage.get<TenantRecord>(key))!;
  const record = structuredClone(saved);
  record.info.fiberLsp.nodePublicKey = parsed.trampolineHint;
  record.tenant!.invoice_pubkey = parsed.payeePublicKey;
  record.payments.push({
    info: {
      tenantId: h.f.tenantId,
      operationId: parsed.paymentHash,
      channelId: h.f.proposal.channel_id,
      paymentHash: parsed.paymentHash,
      direction: 'incoming',
      status: 'Received',
      complete: false,
      amount: parsed.amount,
      invoice: invoice.invoice_address,
      version: 1,
    },
    request: {
      expiry: `0x${parsed.expirySeconds.toString(16)}`,
      final_expiry_delta: `0x${parsed.finalTlcExpiryDelta.toString(16)}`,
    },
    authorization: { hash_algorithm: parsed.hashAlgorithm },
    hold: true,
    startVersions: ['0x1', '0x1'],
    startBalances: ['0x0', '0x0'],
    sent: true,
  });
  await h.storage.commit([{ key, value: record, expected: saved }]);
  const client = h.lsp.createClient(h.f.tenantId);

  await assert.rejects(
    client.settleHoldInvoice({ paymentHash: parsed.paymentHash, preimage: `0x${'02'.repeat(32)}` }),
    (e) => e instanceof FiberLspError && e.code === 'INVALID_ARGUMENT',
  );
  const r = (await h.storage.get<TenantRecord>(key))!;
  assert.equal(r.payments.at(-1)!.preimage, undefined);
  assert.ok(!h.calls.some(([m]) => m === 'settle_invoice'));
  assert.ok(!h.calls.some(([m]) => m === 'cancel_invoice'));
});
