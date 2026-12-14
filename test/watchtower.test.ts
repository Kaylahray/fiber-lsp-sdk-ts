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

test('watchtower token (UDT) payouts keep the token and its amount, any stablecoin', async () => {
  const w = await import('../dist/watchtower.js');
  // An xUDT type: 32-byte args, like a stablecoin's owner lock hash.
  const udt: Script = { code_hash: bytes('25'), hash_type: 'type', args: bytes('05') };
  const amount = (n: bigint): Hex => {
    let s = '';
    for (let i = 0; i < 16; i++) s += ((n >> BigInt(8 * i)) & 0xffn).toString(16).padStart(2, '0');
    return `0x${s}`;
  };
  const tokens = 20n * CKB; // 20 dollars at 8 decimals
  const fiberLock: Script = { code_hash: bytes('00'), hash_type: 'data', args: '0x' };
  const udtTemplate = (remainder: bigint | null, payoutCapacity: bigint): Transaction => ({
    version: '0x0',
    cell_deps: [{ out_point: point('dd'), dep_type: 'code' }],
    header_deps: [],
    inputs: [{ since: '0x0', previous_output: point('c0') }],
    outputs: [
      ...(remainder === null ? [] : [{ capacity: hex(remainder), lock: other, type: udt }]),
      { capacity: hex(payoutCapacity), lock: fiberLock, type: udt },
    ],
    outputs_data: [...(remainder === null ? [] : [amount(5n * CKB)]), amount(tokens)],
    witnesses: ['0x1234'],
  });
  const floor = w.occupiedCapacity(lock, udt, 16);
  assert.equal(floor, 142n * CKB);
  const spent = (tx: Transaction, inputs: bigint) =>
    inputs - tx.outputs.reduce((a, o) => a + BigInt(o.capacity), 0n);

  // Last party out: all of the source's CKB goes with the tokens; inputs minus outputs is the fee.
  const all = w.fundWatchtowerTemplate(
    udtTemplate(null, 120n * CKB),
    lock,
    null,
    null,
    w.WATCHTOWER_FEE,
    300n * CKB,
  );
  assert.deepEqual(all.transaction.outputs[0], {
    capacity: hex(300n * CKB - w.WATCHTOWER_FEE),
    lock,
    type: udt,
  });
  assert.equal(all.transaction.outputs_data[0], amount(tokens));
  assert.equal(all.tokens, tokens);
  assert.deepEqual(all.udtTypeScript, udt);
  assert.equal(spent(all.transaction, 300n * CKB), w.WATCHTOWER_FEE);

  // Partial claim: the residual stays exactly as issued; the payout takes what is left.
  const part = udtTemplate(142n * CKB, 142n * CKB);
  assert.equal(w.needsCoin(part, lock, null, w.WATCHTOWER_FEE, 300n * CKB), false);
  const partial = w.fundWatchtowerTemplate(part, lock, null, null, w.WATCHTOWER_FEE, 300n * CKB);
  assert.deepEqual(partial.transaction.outputs[0], part.outputs[0]);
  assert.equal(partial.transaction.outputs_data[0], part.outputs_data[0]);
  assert.equal(spent(partial.transaction, 300n * CKB), w.WATCHTOWER_FEE);

  // Residual keeps all the source's CKB: the tenant's coin pays for the payout cell.
  const bare = udtTemplate(300n * CKB, 142n * CKB);
  assert.equal(w.needsCoin(bare, lock, null, w.WATCHTOWER_FEE, 300n * CKB), true);
  assert.equal(w.coinNeeded(bare, lock, 300n * CKB), floor + w.WATCHTOWER_FEE);
  assert.throws(() =>
    w.fundWatchtowerTemplate(bare, lock, null, null, w.WATCHTOWER_FEE, 300n * CKB),
  );
  const coin = {
    outPoint: point('ee', '0x1'),
    output: { capacity: hex(200n * CKB), lock, type: null },
  };
  const paid = w.fundWatchtowerTemplate(bare, lock, null, coin, w.WATCHTOWER_FEE, 300n * CKB);
  assert.equal(BigInt(paid.transaction.outputs[1]!.capacity), 200n * CKB - w.WATCHTOWER_FEE);
  assert.equal(paid.transaction.outputs[1]!.type, udt);
  assert.equal(spent(paid.transaction, 500n * CKB), w.WATCHTOWER_FEE);
  const tooSmall = { ...coin, output: { ...coin.output, capacity: hex(100n * CKB) } };
  assert.throws(() =>
    w.fundWatchtowerTemplate(bare, lock, null, tooSmall, w.WATCHTOWER_FEE, 300n * CKB),
  );

  // Without the source cell, or with a bad amount, a token payout is refused.
  assert.throws(() => w.fundWatchtowerTemplate(udtTemplate(null, 120n * CKB), lock, null, null));
  const bad = { ...udtTemplate(null, 120n * CKB), outputs_data: ['0x01' as Hex] };
  assert.throws(() =>
    w.fundWatchtowerTemplate(bad, lock, null, null, w.WATCHTOWER_FEE, 300n * CKB),
  );
});
