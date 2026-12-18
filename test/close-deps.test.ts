import type { ChannelHarness } from './channel-helpers.ts';
import type { TenantRecord } from '../src/state.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionHash } from '../dist/wasm/index.js';
import { channelHarness } from './channel-helpers.ts';

// A phone registered with a token account's network keeps that account's extra code cell (the token's)
// in its saved network. Closing a CKB account on that phone must still price the close Fiber builds:
// the CKB account's own code cells, without the token's.
async function closingHarness() {
  let h: ChannelHarness;
  let closing = false,
    closed = false;
  h = await channelHarness({
    handler: (m) => {
      if (m === 'shutdown_channel') {
        closing = true;
        return {};
      }
      if (m === 'list_channels' && closing)
        return {
          channels: [
            {
              channel_id: h.f.proposal.channel_id,
              is_public: false,
              pubkey: h.f.nodePublicKey,
              state: { state_name: closed ? 'Closed' : 'ShuttingDown', state_flags: '' },
              shutdown_transaction_hash: closed ? transactionHash(h.f.closeTransaction) : null,
              local_balance: `0x${(50000000000n - BigInt(h.f.reserve)).toString(16)}`,
              remote_balance: `0x${(50000000000n - BigInt(h.f.reserve)).toString(16)}`,
              pending_tlcs: [],
              offered_tlc_balance: '0x0',
              received_tlc_balance: '0x0',
            },
          ],
        };
      if (m === 'get_channel_signing_status' && closing)
        return {
          channel_id: h.f.proposal.channel_id,
          status: closed ? { type: 'NoSignatureRequired' } : h.f.closeStatus,
        };
      if (m === 'submit_channel_signature' && closing) {
        closed = true;
        return { type: 'Submitted' };
      }
    },
  });
  const original = h.provider.getTransaction;
  h.provider.getTransaction = async (hash) =>
    hash === transactionHash(h.f.closeTransaction)
      ? h.f.closeTransaction
      : original(hash, (await h.lsp.listTenants())[0].fiberLsp.network);
  await h.client.openChannel({ wallet: h.wallet });
  await h.client.listChannels();
  return h;
}
/** Changes the saved tenant record and the CKB opening's own commitment cell count. */
async function patch(h: ChannelHarness, edit: (r: TenantRecord) => void) {
  const key = `tenant/${h.f.tenantId}`;
  const r = (await h.storage.get<TenantRecord>(key))!;
  edit(r);
  await h.storage.commit([{ key, value: { ...r, revision: r.revision + 1 } }]);
}
/** The saved network becomes a token account's: one more funding and one more commitment code cell. */
const tokenNetwork = (r: TenantRecord) => {
  const n = r.info.fiberLsp.network;
  r.openings[0].terms.commitmentCellDeps = n.commitmentCellDeps;
  n.commitmentCellDeps += 1;
  n.fundingCellDeps = [
    ...n.fundingCellDeps,
    { out_point: { tx_hash: `0x${'ab'.repeat(32)}`, index: '0x0' }, dep_type: 'code' },
  ];
};
test('closing a CKB account on a phone registered with a token network', async () => {
  const h = await closingHarness();
  try {
    await patch(h, tokenNetwork);
    const result = await h.client.closeChannel(h.f.proposal.channel_id);
    assert.equal(result.closed, true);
  } finally {
    await h.lsp.cleanup(h.f.tenantId);
  }
});
test('a CKB close already approved at the wrong fee is approved again at the fee Fiber charges', async () => {
  const h = await closingHarness();
  try {
    // Price the close as the old kit did (the token network's cells), so it is refused and stays stuck.
    await patch(h, (r) => {
      tokenNetwork(r);
      r.openings[0].terms.commitmentCellDeps = r.info.fiberLsp.network.commitmentCellDeps;
    });
    await assert.rejects(
      h.client.closeChannel(h.f.proposal.channel_id),
      /incorrect close destination, amount, asset or fee/,
    );
    // The phone's real record: the CKB account's own count, and the wrong fee still approved.
    await patch(h, (r) => {
      r.openings[0].terms.commitmentCellDeps = r.info.fiberLsp.network.commitmentCellDeps - 1;
    });
    const result = await h.client.closeChannel(h.f.proposal.channel_id);
    assert.equal(result.closed, true);
  } finally {
    await h.lsp.cleanup(h.f.tenantId);
  }
});
