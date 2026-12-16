// Several incoming payments held at once (a courier with two jobs): the balance checks over all of them.
import type { OpeningRecord, PaymentRecord, RecoverySummary } from '../src/state.js';
import {
  baseBalances,
  directionOf,
  matchesChannel,
  reconcilePayment,
} from '../dist/verification.js';
import test from 'node:test';
import assert from 'node:assert/strict';

type Hex = `0x${string}`;
const hx = (n: bigint | number) => `0x${BigInt(n).toString(16)}` as Hex;
const A = `0x${'aa'.repeat(32)}` as Hex;
const B = `0x${'bb'.repeat(32)}` as Hex;
const X = `0x${'cc'.repeat(32)}` as Hex;
const CH = `0x${'11'.repeat(32)}` as Hex;
// A dollar account: no CKB reserves to add, so the numbers stay readable.
const opening = {
  proposal: {
    opening_context: { local_reserved_ckb_amount: '0x0', remote_reserved_ckb_amount: '0x0' },
  },
  terms: { udtTypeScript: { code_hash: '0x00', hash_type: 'type', args: '0x' } },
} as unknown as OpeningRecord;

/** Both lanes signed at `version` with the same content, as after each completed update. */
function at(
  version: number,
  local: number,
  remote: number,
  held: [Hex, number][] = [],
): RecoverySummary[] {
  const tlcs = held.map(([paymentHash, amount]) => ({ paymentHash, amount: hx(amount) }));
  return [false, true].map((forRemote) => ({
    forRemote,
    version: hx(version),
    txHash: `0x${'00'.repeat(32)}` as Hex,
    complete: true,
    localAmount: hx(local),
    remoteAmount: hx(remote),
    tlcs,
  }));
}
/** What the LSP's list_channels reports: balances keep held payments in; their totals are listed apart. */
function raw(local: number, remote: number, held: Hex[] = [], heldIn = 0) {
  return {
    local_balance: hx(local),
    remote_balance: hx(remote),
    offered_tlc_balance: '0x0',
    received_tlc_balance: hx(heldIn),
    pending_tlcs: held.map((payment_hash) => ({ payment_hash, status: { Inbound: 'Committed' } })),
  };
}
function incoming(
  hash: Hex,
  amount: number,
  start: number,
  startBalances: [number, number],
): PaymentRecord {
  return {
    info: {
      tenantId: 't',
      operationId: hash,
      channelId: CH,
      paymentHash: hash,
      direction: 'incoming',
      status: 'Open',
      complete: false,
      amount: BigInt(amount),
      version: 0,
    },
    request: {},
    authorization: { amount: hx(amount) },
    startVersions: [hx(start), hx(start)],
    startBalances: [hx(startBalances[0]), hx(startBalances[1])],
    hold: true,
    sent: false,
  } as PaymentRecord;
}
const released = (p: PaymentRecord) =>
  Object.assign(p, { releaseStarted: true, resolution: 'fulfill' as const });

// Room 1000 on the LSP's side. A (100) is held at v2, B (100) joins at v3; A is released at v4, B at v5.
const history = [
  ...at(1, 0, 1000),
  ...at(2, 0, 900, [[A, 100]]),
  ...at(3, 0, 800, [
    [A, 100],
    [B, 100],
  ]),
  ...at(4, 100, 800, [[B, 100]]),
  ...at(5, 200, 800),
];
const upTo = (v: number) => history.filter((r) => Number(BigInt(r.version)) <= v);

test('a second incoming payment starts from the balance with held ones added back', () => {
  const a = incoming(A, 100, 1, [0, 1000]);
  const base = baseBalances(upTo(2), directionOf([a], CH));
  assert.deepEqual(
    base?.balances,
    [0n, 1000n],
    'B starts where A started: A is held, not received',
  );
  assert.deepEqual(
    base?.held.map((h) => h.paymentHash),
    [A],
  );
});

test('the account stays ready while payments are held (the LSP keeps them in its balances)', () => {
  const a = incoming(A, 100, 1, [0, 1000]);
  const b = incoming(B, 100, 2, [0, 1000]);
  const base = baseBalances(upTo(3), directionOf([a, b], CH), false)!;
  assert.ok(matchesChannel(base, raw(0, 1000, [A, B], 200), opening, false));
  assert.ok(matchesChannel(base, raw(0, 1000, [A, B], 200), opening));
  // The comparison the kit made before: signed 800 against the LSP's 1000.
  assert.notEqual(BigInt(upTo(3).at(-1)!.remoteAmount), 1000n);
  assert.ok(
    !matchesChannel(base, raw(0, 1100, [A, B], 200), opening, false),
    'a wrong balance is still caught',
  );
});

test('two held payments: each completes only with the exact balance, counting the other', () => {
  const a = released(incoming(A, 100, 1, [0, 1000]));
  const b = incoming(B, 100, 2, [0, 1000]);
  const ps = [a, b];
  // A released while B is still held.
  assert.ok(reconcilePayment(a, upTo(4), raw(100, 900, [B], 100), opening, ps));
  assert.ok(!reconcilePayment(b, upTo(4), raw(100, 900, [B], 100), opening, ps), 'B is still held');
  released(b);
  assert.ok(
    reconcilePayment(b, upTo(5), raw(200, 800), opening, ps),
    'B counts A, released after B started',
  );
  assert.ok(
    reconcilePayment(a, upTo(5), raw(200, 800), opening, ps),
    'A counts B, added after A started',
  );
});

test('a server Paid without the money moving never completes', () => {
  const a = released(incoming(A, 100, 1, [0, 1000]));
  const b = released(incoming(B, 100, 2, [0, 1000]));
  const lie = [...upTo(4), ...at(5, 100, 900)]; // B's TLC gone, but only 100 ever arrived
  assert.ok(!reconcilePayment(b, lie, raw(100, 900), opening, [a, b]));
});

test('a cancelled payment moves nothing; one gone without our decision blocks the others', () => {
  const a = released(incoming(A, 100, 1, [0, 1000]));
  const b = Object.assign(incoming(B, 100, 2, [0, 1000]), { resolution: 'cancel' as const });
  const cancelled = [...upTo(4), ...at(5, 100, 900)];
  assert.ok(reconcilePayment(b, cancelled, raw(100, 900), opening, [a, b]));
  const unknownFate = incoming(B, 100, 2, [0, 1000]); // no resolution recorded here yet
  assert.ok(!reconcilePayment(a, cancelled, raw(100, 900), opening, [a, unknownFate]));
});

test('a held payment that is not ours means the balances are not trusted', () => {
  const a = incoming(A, 100, 1, [0, 1000]);
  const stranger = at(3, 0, 800, [
    [A, 100],
    [X, 100],
  ]);
  assert.equal(baseBalances(stranger, directionOf([a], CH)), null);
});

test('lanes that disagree are not steady for a new payment', () => {
  const a = incoming(A, 100, 1, [0, 1000]);
  const half = [...upTo(2), { ...at(3, 0, 800, [[A, 100]])[0]!, version: hx(3) }];
  half[half.length - 1] = { ...half[half.length - 1]!, remoteAmount: hx(700) };
  assert.equal(baseBalances(half, directionOf([a], CH)), null);
  assert.ok(
    baseBalances(half, directionOf([a], CH), false),
    'our own lane alone is enough for ready',
  );
});

test('one payment at a time works as before', () => {
  const a = released(incoming(A, 100, 1, [0, 1000]));
  const alone = [...upTo(2), ...at(3, 100, 900)];
  assert.ok(reconcilePayment(a, alone, raw(100, 900), opening));
  assert.ok(
    !reconcilePayment(a, alone, raw(100, 900, [A], 100), opening),
    'the LSP still shows it held',
  );
});

// Sending: a sender with 1000 locks C (100) at v2 and D (100) at v3. C succeeds at v4; D fails at v5.
const C = `0x${'dd'.repeat(32)}` as Hex;
const D = `0x${'ee'.repeat(32)}` as Hex;
function outgoing(
  hash: Hex,
  amount: number,
  start: number,
  status = 'Inflight',
  from: [number, number] = [1000, 0],
): PaymentRecord {
  const p = incoming(hash, amount, start, from);
  return Object.assign(p, { hold: undefined, info: { ...p.info, direction: 'outgoing', status } });
}
const sent = [
  ...at(1, 1000, 0),
  ...at(2, 900, 0, [[C, 100]]),
  ...at(3, 800, 0, [
    [C, 100],
    [D, 100],
  ]),
  ...at(4, 800, 100, [[D, 100]]),
  ...at(5, 900, 100),
];
const sentUpTo = (v: number) => sent.filter((r) => Number(BigInt(r.version)) <= v);
/** The LSP's report for a sender: held payments still in local_balance, their total in offered_tlc_balance. */
function rawOut(local: number, remote: number, held: Hex[] = [], heldOut = 0) {
  return {
    ...raw(local, remote),
    offered_tlc_balance: hx(heldOut),
    pending_tlcs: held.map((payment_hash) => ({ payment_hash, status: { Outbound: 'Committed' } })),
  };
}

test('one payment sent alone completes on Success with the exact balance', () => {
  const c = outgoing(C, 100, 1, 'Success');
  const alone = [...sentUpTo(2), ...at(3, 900, 100)];
  assert.ok(reconcilePayment(c, alone, rawOut(900, 100), opening));
  assert.ok(!reconcilePayment(c, alone, rawOut(1000, 0), opening), 'the money did not move');
});

test('a second send starts from the balance with the held one added back', () => {
  const c = outgoing(C, 100, 1);
  const base = baseBalances(sentUpTo(2), directionOf([c], CH))!;
  assert.deepEqual(base.balances, [1000n, 0n]);
  assert.ok(matchesChannel(base, rawOut(1000, 0, [C], 100), opening));
  // What the kit lets the phone spend (its signed balance) already leaves C out.
  assert.equal(BigInt(sentUpTo(2).at(-1)!.localAmount), 900n);
});

test('two held sends: each completes only once the other one’s fate is known', () => {
  const c = outgoing(C, 100, 1, 'Success');
  const d = outgoing(D, 100, 2);
  assert.ok(
    reconcilePayment(c, sentUpTo(4), rawOut(900, 100, [D], 100), opening, [c, d]),
    'C done, D held',
  );
  // D gone at v5: C must wait until D's result is known, then counts D as nothing.
  assert.ok(!reconcilePayment(c, sentUpTo(5), rawOut(900, 100), opening, [c, d]));
  d.info.status = 'Failed';
  assert.ok(reconcilePayment(c, sentUpTo(5), rawOut(900, 100), opening, [c, d]));
  // Had D succeeded too, 800 would be the only right answer.
  d.info.status = 'Success';
  const both = [...sentUpTo(4), ...at(5, 800, 200)];
  assert.ok(reconcilePayment(d, both, rawOut(800, 200), opening, [c, d]));
  assert.ok(
    !reconcilePayment(d, sentUpTo(5), rawOut(900, 100), opening, [c, d]),
    'a Success that moved nothing',
  );
});

test('a received and a sent payment held together', () => {
  // Our side 1000, the LSP's 100. C (100) out and A (50) in are both held at v2; both finish at v3.
  const a = incoming(A, 50, 1, [1000, 100]);
  const c = outgoing(C, 100, 1, 'Success', [1000, 100]);
  const mixed = [
    ...at(1, 1000, 100),
    ...at(2, 900, 50, [
      [C, 100],
      [A, 50],
    ]),
  ];
  const base = baseBalances(mixed, directionOf([a, c], CH))!;
  assert.deepEqual(base.balances, [1000n, 100n]);
  released(a);
  const after = [...mixed, ...at(3, 950, 150)]; // A in (+50), C out (−100)
  assert.ok(reconcilePayment(a, after, rawOut(950, 150), opening, [a, c]));
  assert.ok(reconcilePayment(c, after, rawOut(950, 150), opening, [a, c]));
  assert.ok(
    !reconcilePayment(c, after, rawOut(1050, 50), opening, [a, c]),
    'C counted as received',
  );
});
