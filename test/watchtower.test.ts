// Watchtower payouts: funding the watchtower's claim template for the tenant.
import type { Hex } from '../src/utils.js';
import type { OutPoint, Script, Transaction } from '../src/types.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const CKB = 100_000_000n;
const hex = (n: bigint): Hex => `0x${n.toString(16)}`;
const bytes = (b: string): Hex => `0x${b.repeat(32)}`;
const point = (b: string, index: Hex = '0x0'): OutPoint => ({ tx_hash: bytes(b), index });
const lock: Script = { code_hash: bytes('9b'), hash_type: 'type', args: `0x${'aa'.repeat(20)}` };
const other: Script = { code_hash: bytes('11'), hash_type: 'type', args: '0x' };
const template = (payout: bigint, outputs = 1): Transaction => ({
  version: '0x0',
  cell_deps: [{ out_point: point('dd'), dep_type: 'code' }],
  header_deps: [],
  inputs: [{ since: '0x0', previous_output: point('c0') }],
  outputs: [
    ...(outputs === 2 ? [{ capacity: '0x100' as Hex, lock: other, type: null }] : []),
    {
      capacity: hex(payout),
      lock: { code_hash: bytes('00'), hash_type: 'data', args: '0x' },
      type: null,
    },
  ],
  outputs_data: outputs === 2 ? ['0x', '0x'] : ['0x'],
  witnesses: ['0x1234'],
});

test('watchtower payout goes to the tenant lock and pays the fee from the payout', async () => {
  const w = await import('../dist/watchtower.js');
  assert.equal(w.occupiedCapacity(lock), 61n * CKB);

  // Big enough: no coin, fee taken from the payout, residual output untouched.
  const t = template(175n * CKB, 2);
  const big = w.fundWatchtowerTemplate(t, lock, null, null);
  assert.equal(big.additionalInputs.length, 0);
  assert.deepEqual(big.transaction.outputs[0], t.outputs[0]);
  assert.deepEqual(big.transaction.outputs[1], {
    capacity: hex(175n * CKB - w.WATCHTOWER_FEE),
    lock,
    type: null,
  });
  assert.deepEqual(big.transaction.witnesses, ['0x1234']);
  assert.equal(t.outputs[1]!.lock.args, '0x', 'template is not modified');

  // Too small alone: needs the tenant's coin, which joins the payout output.
  const small = template(25n * CKB);
  assert.equal(w.needsCoin(small, lock, null), true);
  assert.throws(() => w.fundWatchtowerTemplate(small, lock, null, null));
  const coin = {
    outPoint: point('ee', '0x1'),
    output: { capacity: hex(100n * CKB), lock, type: null },
  };
  const joined = w.fundWatchtowerTemplate(small, lock, null, coin);
  assert.deepEqual(joined.additionalInputs, [coin.outPoint]);
  assert.deepEqual(joined.transaction.inputs[1], { previous_output: coin.outPoint, since: '0x0' });
  assert.equal(BigInt(joined.transaction.outputs[0]!.capacity), 125n * CKB - w.WATCHTOWER_FEE);
  assert.equal(joined.transaction.witnesses.length, 2);
  // Someone else's coin is refused.
  assert.throws(() =>
    w.fundWatchtowerTemplate(small, lock, null, {
      ...coin,
      output: { ...coin.output, lock: other },
    }),
  );

  // A TLC timeout claim always adds the coin, carrying the required timestamp.
  const since = (0x40n << 56n) | 1_800_000_000n;
  const timeout = w.fundWatchtowerTemplate(template(175n * CKB), lock, since, coin);
  assert.equal(timeout.transaction.inputs[1]!.since, hex(since));

  // The wallet may only fill its own witnesses.
  const signed: Transaction = { ...joined.transaction, witnesses: ['0x1234', '0xabcd'] };
  assert.equal(w.sameExceptWalletWitnesses(joined.transaction, signed), true);
  assert.equal(
    w.sameExceptWalletWitnesses(joined.transaction, { ...signed, witnesses: ['0x99', '0xabcd'] }),
    false,
  );
  assert.equal(w.sameExceptWalletWitnesses(joined.transaction, { ...signed, outputs: [] }), false);

  // Lineage: straight from the commitment, through a residual, or unknown.
  const txs: Record<string, Transaction> = {
    [bytes('c0')]: { ...template(1n), inputs: [{ since: '0x0', previous_output: point('c9') }] },
  };
  const known = (h: Hex) => h === bytes('c9');
  const get = async (h: Hex) => txs[h] ?? null;
  assert.equal(await w.findCommitmentSource(point('c9'), known, get), bytes('c9'));
  assert.equal(await w.findCommitmentSource(point('c0'), known, get), bytes('c9'));
  assert.equal(await w.findCommitmentSource(point('c0', '0x1'), known, get), null);
  assert.equal(await w.findCommitmentSource(point('ab'), known, get), null);
});
