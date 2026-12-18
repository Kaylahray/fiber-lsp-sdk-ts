import { check } from './errors.js';
import { canonical, fromHex, toHex } from './utils.js';
import { closeTemplate, transactionHash, packScript } from './wasm/index.js';
import type { RecoverySummary, OpeningRecord, PaymentRecord } from './state.js';
import type {
  ChainProvider,
  FundingTerms,
  NetworkConfig,
  OpenResult,
  OutPoint,
  Transaction,
  ParsedInvoice,
  Script,
} from './types.js';
import type { Hex } from './utils.js';
export function rawTransaction(tx: Transaction): unknown {
  const { witnesses: _, ...raw } = tx;
  return {
    ...raw,
    outputs: raw.outputs.map((output) => ({ ...output, type: output.type ?? null })),
  };
}
export function sameRaw(a: Transaction, b: Transaction): boolean {
  return canonical(rawTransaction(a)) === canonical(rawTransaction(b));
}
export function stateName(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if ('state_name' in value && typeof value.state_name === 'string') return value.state_name;
    if ('state' in value && typeof value.state === 'string') return value.state;
    const keys = Object.keys(value);
    if (keys.length === 1) return keys[0]!;
  }
  throw new Error('Invalid channel state');
}
export function latest(records: RecoverySummary[], remote: boolean): RecoverySummary | undefined {
  return records
    .filter((r) => r.forRemote === remote)
    .reduce<RecoverySummary | undefined>(
      (a, b) => (!a || fromHex(b.version) > fromHex(a.version) ? b : a),
      undefined,
    );
}
export function settled(records: RecoverySummary[]): [bigint, bigint] | null {
  const a = latest(records, false),
    b = latest(records, true);
  if (
    !a ||
    !b ||
    !a.complete ||
    a.tlcs.length ||
    b.tlcs.length ||
    a.localAmount !== b.localAmount ||
    a.remoteAmount !== b.remoteAmount
  )
    return null;
  return [fromHex(a.localAmount), fromHex(a.remoteAmount)];
}
export function versions(records: RecoverySummary[]): [Hex, Hex] {
  return [latest(records, false)?.version ?? '0x0', latest(records, true)?.version ?? '0x0'];
}
export function verifyInvoice(
  parsed: ParsedInvoice,
  network: NetworkConfig,
  asset: Script | undefined,
  now: number,
): asserts parsed is ParsedInvoice & { amount: bigint } {
  check(parsed.signed, 'VERIFICATION', 'Invoice must be signed');
  check(
    parsed.currency === network.currency,
    'VERIFICATION',
    'Invoice network differs from this tenant',
  );
  check(
    parsed.amount !== null && parsed.amount > 0n,
    'INVALID_ARGUMENT',
    'A fixed positive invoice amount is required',
  );
  check(parsed.expiresAt > now, 'VERIFICATION', 'Invoice has expired');
  check(!parsed.allowMpp, 'VERIFICATION', 'MPP invoices are not supported');
  check(
    canonical(parsed.udtTypeScript ?? null) === canonical(asset ?? null),
    'VERIFICATION',
    'Invoice asset differs from the selected channel',
  );
}
export async function verifyFunding(
  chain: ChainProvider,
  proposal: OpenResult,
  terms: FundingTerms,
  network: NetworkConfig,
  approved: OutPoint[],
): Promise<void> {
  const tx = proposal.unsigned_funding_tx;
  check(
    tx.inputs.length > 0 && tx.outputs.length > 0 && tx.outputs.length === tx.outputs_data.length,
    'VERIFICATION',
    'Malformed funding transaction',
  );
  check(
    canonical(approved) === canonical(tx.inputs.map((i) => i.previous_output)),
    'VERIFICATION',
    'Wallet approved different funding inputs',
  );
  check(
    new Set(tx.inputs.map((i) => canonical(i.previous_output))).size === tx.inputs.length,
    'VERIFICATION',
    'Duplicate funding input',
  );
  const allowed = [...network.fundingCellDeps, ...(terms.fundingLockScriptCellDeps ?? [])];
  check(
    tx.cell_deps.every((d) => allowed.some((a) => canonical(a) === canonical(d))),
    'VERIFICATION',
    'Unapproved funding dependency',
  );
  check(
    tx.header_deps.length === 0 &&
      tx.version === '0x0' &&
      tx.inputs.every((i) => i.since === '0x0'),
    'VERIFICATION',
    'Unexpected funding transaction constraints',
  );
  let inputCapacity = 0n,
    outputCapacity = 0n,
    localCapacity = 0n,
    localTokens = 0n;
  const tokenAmount = (data: string): bigint => {
    check(/^0x[0-9a-f]{32}$/.test(data), 'VERIFICATION', 'Invalid UDT data');
    return BigInt(`0x${data.slice(2).match(/../g)!.reverse().join('')}`);
  };
  for (const input of tx.inputs) {
    const cell = await chain.getCell(input.previous_output, network);
    check(cell, 'VERIFICATION', 'Cannot independently resolve a funding input');
    const capacity = fromHex(cell.output.capacity);
    inputCapacity += capacity;
    if (canonical(cell.output.lock) === canonical(terms.fundingLockScript)) {
      localCapacity += capacity;
      if (terms.udtTypeScript && canonical(cell.output.type) === canonical(terms.udtTypeScript))
        localTokens += tokenAmount(cell.data);
    }
  }
  for (let i = 0; i < tx.outputs.length; i++) {
    const output = tx.outputs[i]!;
    const capacity = fromHex(output.capacity);
    outputCapacity += capacity;
    if (canonical(output.lock) === canonical(terms.fundingLockScript)) {
      localCapacity -= capacity;
      if (terms.udtTypeScript && canonical(output.type) === canonical(terms.udtTypeScript))
        localTokens -= tokenAmount(tx.outputs_data[i]!);
    }
  }
  check(
    inputCapacity >= outputCapacity && inputCapacity - outputCapacity <= terms.maxFundingFee,
    'VERIFICATION',
    'Funding fee exceeds approved limit',
  );
  check(
    localCapacity >= 0n && localCapacity <= terms.maxWalletDebit,
    'VERIFICATION',
    'Wallet CKB debit exceeds approved limit',
  );
  const context = proposal.opening_context;
  check(context, 'VERIFICATION', 'Missing tenant opening context');
  check(
    fromHex(context.remote_amount) === terms.remoteFundingAmount,
    'VERIFICATION',
    'Remote contribution changed',
  );
  if (terms.udtTypeScript) {
    check(
      localTokens === terms.fundingAmount,
      'VERIFICATION',
      'Wallet UDT debit differs from approved contribution',
    );
    check(
      tokenAmount(tx.outputs_data[0]!) === terms.fundingAmount + terms.remoteFundingAmount,
      'VERIFICATION',
      'Funding UDT amount differs from both contributions',
    );
  } else {
    check(
      localCapacity >= terms.fundingAmount &&
        localCapacity <= terms.fundingAmount + terms.maxFundingFee,
      'VERIFICATION',
      'Wallet debit differs from approved contribution and fee',
    );
    check(
      fromHex(tx.outputs[0]!.capacity) === terms.fundingAmount + terms.remoteFundingAmount &&
        tx.outputs_data[0] === '0x',
      'VERIFICATION',
      'Funding capacity differs from approved contributions',
    );
  }
}
export async function fundingConfirmed(
  chain: ChainProvider,
  opening: OpeningRecord,
  network: NetworkConfig,
  requireLive = true,
): Promise<boolean> {
  if (!opening.proposal) return false;
  const original = opening.proposal.unsigned_funding_tx;
  const hash = transactionHash(original);
  if (opening.fundingHash)
    check(
      opening.fundingHash === hash,
      'CORRUPT_DATA',
      'Stored funding hash differs from original transaction',
    );
  const committed = await chain.getTransaction(hash, network);
  if (!committed) return false;
  check(
    sameRaw(committed, original),
    'VERIFICATION',
    'Committed funding transaction differs from approved transaction',
  );
  if (requireLive) {
    const cell = await chain.getLiveCell({ tx_hash: hash, index: '0x0' }, network);
    if (!cell) return false;
    check(
      canonical({ ...cell.output, type: cell.output.type ?? null }) ===
        canonical({ ...original.outputs[0], type: original.outputs[0]?.type ?? null }) &&
        cell.data === original.outputs_data[0],
      'VERIFICATION',
      'Funding cell differs from approved asset and capacity',
    );
  }
  return true;
}
export function makeClose(
  opening: OpeningRecord,
  balances: [bigint, bigint],
  network: NetworkConfig,
): { fee: Hex; transaction: Transaction } {
  const proposal = opening.proposal!;
  const context = proposal.opening_context;
  // Fiber's close carries the funding lock's code cells plus a token's own, the same extra count as the
  // commitment. A tenant registered with a token network keeps that token's cells last in its saved
  // network, so a plain CKB account (fewer commitment code cells) drops them, or its fee is priced too high.
  const fewer =
    network.commitmentCellDeps - (opening.terms.commitmentCellDeps ?? network.commitmentCellDeps);
  const deps = fewer > 0 ? network.fundingCellDeps.slice(0, -fewer) : network.fundingCellDeps;
  return closeTemplate({
    funding: proposal.unsigned_funding_tx,
    localScript: opening.terms.shutdownScript,
    remoteScript: context.remote_shutdown_script,
    asset: opening.terms.udtTypeScript ?? null,
    deps,
    feeRate: toHex(opening.terms.closeFeeRate ?? opening.terms.fundingFeeRate),
    localAmount: toHex(balances[0]),
    remoteAmount: toHex(balances[1]),
    localReserve: context.local_reserved_ckb_amount,
    remoteReserve: context.remote_reserved_ckb_amount,
  });
}
export function verifyCloseTransaction(actual: Transaction, expected: Transaction): void {
  const {
    outputs: a,
    outputs_data: ad,
    ...ar
  } = rawTransaction(actual) as Omit<Transaction, 'witnesses'>;
  const {
    outputs: b,
    outputs_data: bd,
    ...br
  } = rawTransaction(expected) as Omit<Transaction, 'witnesses'>;
  check(
    canonical(ar) === canonical(br) && a.length === b.length && a.length === ad.length,
    'VERIFICATION',
    'Close transaction inputs or dependencies changed',
  );
  const sort = (outputs: typeof a, data: typeof ad) =>
    outputs.map((o, i) => canonical([o, data[i]])).sort();
  check(
    canonical(sort(a, ad)) === canonical(sort(b, bd)),
    'VERIFICATION',
    'Close refund amounts, assets or scripts changed',
  );
}
// Fiber keeps a removed TLC in pending_tlcs (status RemoveAckConfirmed) until the next
// commitment update. It no longer affects balances, so it must not block completing the payment.
const isLive = (t: { status?: Record<string, string> }) =>
  !['RemoveAckConfirmed'].includes(Object.values(t?.status ?? {})[0] ?? '');
// Has the LSP already taken back our outgoing TLC for this payment? Fiber marks a hosted payer's
// payment Failed only after the refund commitment is signed, while the signer signs that refund
// only once the payment is Failed, so neither side moves. Only the remote side removes an outbound
// TLC; a fulfilled one shows its preimage in get_payment first, so the caller also requires that
// there is none.
const REMOVED_BY_REMOTE = ['RemoteRemoved', 'RemoveWaitPrevAck', 'RemoveWaitAck'];
export function outboundRemovedByRemote(
  rawChannel: Record<string, any> | undefined,
  paymentHash: string,
): boolean {
  if (!rawChannel || !Array.isArray(rawChannel.pending_tlcs)) return false;
  const want = paymentHash.toLowerCase();
  return rawChannel.pending_tlcs.some(
    (t: { payment_hash?: string; status?: { Outbound?: string } }) =>
      typeof t?.payment_hash === 'string' &&
      t.payment_hash.toLowerCase() === want &&
      REMOVED_BY_REMOTE.includes(t.status?.Outbound ?? ''),
  );
}
const sameHash = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();
/** A payment still held in the account: its TLC sits in the latest signed commitments. */
export interface HeldPayment {
  paymentHash: Hex;
  amount: bigint;
  incoming: boolean;
}
/**
 * The account's balances with every held payment added back to the side it came from: what Fiber itself
 * reports as `local_balance` / `remote_balance` (its signed commitments leave pending TLCs out of both).
 * Both lanes must be signed with the same held payments, and every held payment must be one of ours:
 * `incoming(hash)` says whether it is paid to us, or `undefined` when it is unknown. Returns null while the
 * lanes are not steady (an update half signed) or a held payment is not ours. With nothing held this is
 * exactly `settled`.
 */
export function baseBalances(
  records: RecoverySummary[],
  incoming: (paymentHash: Hex) => boolean | undefined,
  /** false: only our own latest commitment counts (the channel `ready` check, as before). */
  bothLanes = true,
): { balances: [bigint, bigint]; held: HeldPayment[] } | null {
  const a = latest(records, false),
    b = latest(records, true);
  if (!a || !b || !a.complete) return null;
  const key = (t: { paymentHash: Hex; amount: Hex }) =>
    `${t.paymentHash.toLowerCase()}:${fromHex(t.amount)}`;
  if (
    bothLanes &&
    (a.localAmount !== b.localAmount ||
      a.remoteAmount !== b.remoteAmount ||
      canonical(a.tlcs.map(key).sort()) !== canonical(b.tlcs.map(key).sort()))
  )
    return null;
  let local = fromHex(a.localAmount),
    remote = fromHex(a.remoteAmount);
  const held: HeldPayment[] = [];
  for (const t of a.tlcs) {
    const toUs = incoming(t.paymentHash);
    if (toUs === undefined || held.some((h) => sameHash(h.paymentHash, t.paymentHash))) return null;
    const amount = fromHex(t.amount);
    if (toUs) remote += amount;
    else local += amount;
    held.push({ paymentHash: t.paymentHash, amount, incoming: toUs });
  }
  return { balances: [local, remote], held };
}
/** Direction of one of our payments by hash, for `baseBalances`. */
export const directionOf =
  (payments: PaymentRecord[], channelId: Hex) =>
  (paymentHash: Hex): boolean | undefined => {
    const q = payments.find(
      (q) => q.info.channelId === channelId && sameHash(q.info.paymentHash, paymentHash),
    );
    return q ? q.info.direction === 'incoming' : undefined;
  };
/**
 * Does the LSP's channel report agree with our signed records? Its balances leave held payments in, and it
 * lists their totals separately; its live pending TLCs must be exactly the held payments.
 */
export function matchesChannel(
  base: { balances: [bigint, bigint]; held: HeldPayment[] },
  rawChannel: Record<string, any>,
  opening: OpeningRecord,
  /** false: balances only (the channel `ready` check, as before); true also checks the held payments. */
  strict = true,
): boolean {
  const context = opening.proposal!.opening_context;
  const udt = !!opening.terms.udtTypeScript;
  const sum = (toUs: boolean) =>
    base.held.filter((h) => h.incoming === toUs).reduce((s, h) => s + h.amount, 0n);
  const balancesMatch =
    fromHex(rawChannel.local_balance) + (udt ? 0n : fromHex(context.local_reserved_ckb_amount)) ===
      base.balances[0] &&
    fromHex(rawChannel.remote_balance) +
      (udt ? 0n : fromHex(context.remote_reserved_ckb_amount)) ===
      base.balances[1];
  if (!strict || !balancesMatch) return balancesMatch;
  if (
    fromHex(rawChannel.offered_tlc_balance ?? '0x0') !== sum(false) ||
    fromHex(rawChannel.received_tlc_balance ?? '0x0') !== sum(true) ||
    !Array.isArray(rawChannel.pending_tlcs)
  )
    return false;
  const live = rawChannel.pending_tlcs
    .filter(isLive)
    .map((t: { payment_hash?: string }) => String(t?.payment_hash ?? '').toLowerCase())
    .sort();
  return canonical(live) === canonical(base.held.map((h) => h.paymentHash.toLowerCase()).sort());
}
/**
 * How much a payment that is no longer held moved our side, or undefined while that is not known yet.
 * Incoming: our own decision (released, or cancelled). Outgoing: the LSP's final status (Success, or Failed:
 * the remote side removed it).
 */
function outcome(q: PaymentRecord): bigint | undefined {
  const amount = fromHex(q.authorization?.amount);
  if (q.info.direction === 'incoming') {
    if (q.resolution === 'cancel') return 0n;
    return q.resolution === 'fulfill' || q.releaseStarted ? amount : undefined;
  }
  if (q.info.status === 'Success') return -amount;
  return q.info.status === 'Failed' ? 0n : undefined;
}
/**
 * Is payment `p` finished, with the account's balance moved by exactly what it should? Several payments,
 * incoming and outgoing, may be held at once (each one is authorized on its own by the signer), so the check is over all
 * of them: the base balance (held payments added back) must have moved since `p` started by exactly the
 * payments released since then, counted from each one's own authorization. Cancelled ones move nothing.
 * With one payment at a time this is the original check: settled lanes and `start ± amount`.
 */
export function reconcilePayment(
  p: PaymentRecord,
  records: RecoverySummary[],
  rawChannel: Record<string, any>,
  opening: OpeningRecord,
  payments: PaymentRecord[] = [p],
): boolean {
  const channelId = p.info.channelId;
  const now = baseBalances(records, directionOf(payments, channelId));
  if (!now || !matchesChannel(now, rawChannel, opening)) return false;
  const amount = fromHex(p.authorization?.amount);
  const hash = p.info.paymentHash;
  const seen = [false, true].every((lane, i) =>
    records.some(
      (r) =>
        r.forRemote === lane &&
        fromHex(r.version) > fromHex(p.startVersions[i]) &&
        r.tlcs.some((t) => sameHash(t.paymentHash, hash) && fromHex(t.amount) === amount),
    ),
  );
  if (!seen) return false;
  if (now.held.some((h) => sameHash(h.paymentHash, hash))) return false; // still held
  if (p.info.direction === 'incoming' && p.resolution !== 'cancel' && !p.releaseStarted)
    return false;
  // Every payment held when `p` started, or added after, and no longer held has moved the base balance
  // since then (one finished before `p` started is already in p's start balances). Each must be resolved
  // here first: a TLC that left without our fulfillment or cancellation is not accounted for yet.
  const start = fromHex(p.startVersions[0]);
  let delta = 0n;
  for (const q of payments) {
    const qh = q.info.paymentHash;
    if (!qh || q.info.channelId !== channelId) continue;
    const since = records.some(
      (r) =>
        !r.forRemote &&
        fromHex(r.version) >= start &&
        r.tlcs.some((t) => sameHash(t.paymentHash, qh)),
    );
    if (!since || now.held.some((h) => sameHash(h.paymentHash, qh))) continue;
    const moved = outcome(q);
    if (moved === undefined) return false;
    delta += moved;
  }
  return (
    now.balances[0] === fromHex(p.startBalances[0]) + delta &&
    now.balances[1] === fromHex(p.startBalances[1]) - delta
  );
}
export function rpcNetwork(network: NetworkConfig): Record<string, unknown> {
  return {
    funding_lock: packScript(network.fundingLock),
    commitment_lock: packScript(network.commitmentLock),
    commitment_cell_deps: network.commitmentCellDeps,
    epoch_duration_ms: network.epochDurationMs,
    minimum_shutdown_fee: Number(network.minimumShutdownFee),
  };
}
