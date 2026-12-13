// Refunds for a hosted payer whose outgoing TLC the LSP has already taken back.
import test from 'node:test';
import assert from 'node:assert/strict';

test('outboundRemovedByRemote spots only our outgoing TLC taken back by the LSP', async () => {
  const { outboundRemovedByRemote } = await import('../dist/verification.js');
  const hash = `0x${'ab'.repeat(32)}`;
  const tlc = (status: Record<string, string>, payment_hash = hash) => ({
    id: '0x1',
    amount: '0x64',
    payment_hash,
    status,
  });
  const channel = (...pending_tlcs: unknown[]) => ({ channel_id: '0x01', pending_tlcs });
  for (const s of ['RemoteRemoved', 'RemoveWaitPrevAck', 'RemoveWaitAck'])
    assert.equal(
      outboundRemovedByRemote(
        channel(tlc({ Outbound: s })),
        hash.toUpperCase().replace('0X', '0x'),
      ),
      true,
      s,
    );
  // Still live, already gone, incoming, another payment, or no channel: no refund approval.
  for (const s of ['LocalAnnounced', 'Committed', 'RemoveAckConfirmed'])
    assert.equal(outboundRemovedByRemote(channel(tlc({ Outbound: s })), hash), false, s);
  assert.equal(outboundRemovedByRemote(channel(tlc({ Inbound: 'LocalRemoved' })), hash), false);
  assert.equal(
    outboundRemovedByRemote(
      channel(tlc({ Outbound: 'RemoteRemoved' }, `0x${'cd'.repeat(32)}`)),
      hash,
    ),
    false,
  );
  assert.equal(outboundRemovedByRemote(channel(), hash), false);
  assert.equal(outboundRemovedByRemote(undefined, hash), false);
  assert.equal(outboundRemovedByRemote({ channel_id: '0x01' }, hash), false);
});
