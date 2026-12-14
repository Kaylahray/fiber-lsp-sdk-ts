// Watchtower payouts for hosted tenants.
// When the LSP's commitment lands on chain, the LSP's watchtower prepares a claim for this tenant's
// share and asks the tenant to fund and sign it (ExternalFundingRequired). This file builds the
// funded transaction from the watchtower's template; the Rust signer re-checks every rule.
import { check } from './errors.js';
import type { Hex } from './utils.js';
import type { CellOutput, OutPoint, Script, Transaction } from './types.js';

/** Fee taken from the payout: 0.001 CKB, far more than the largest claim at 1000 shannons/KB. */
export const WATCHTOWER_FEE = 100_000n;
const SHANNONS = 100_000_000n;

/** CKB an output must hold: 8 for capacity, each script's code hash + hash type + args, and its data. */
export function occupiedCapacity(lock: Script, type: Script | null = null, dataBytes = 0): bigint {
  const script = (s: Script) => 33 + (s.args.length - 2) / 2;
  return BigInt(8 + script(lock) + (type ? script(type) : 0) + dataBytes) * SHANNONS;
}

export interface WatchtowerCoin {
  outPoint: OutPoint;
  output: CellOutput;
}

export interface WatchtowerPayout {
  transaction: Transaction;
  /** Inputs after inputs[0], in order (the tenant's own coin, if one was needed). */
  additionalInputs: OutPoint[];
  /** CKB that reaches the tenant's lock, before any coin the tenant added. */
  payout: bigint;
  fee: bigint;
  /** For a token (UDT) account: the token's type script and the amount claimed. Null for CKB. */
  udtTypeScript: Script | null;
  tokens: bigint | null;
}

/** A token amount is 16 bytes, little endian (sUDT / xUDT). */
function tokenAmount(data: Hex | undefined): bigint {
  check(data && data.length === 34, 'VERIFICATION', 'Watchtower token payout has invalid data');
  let n = 0n;
  for (let i = 32; i >= 2; i -= 2) n = (n << 8n) | BigInt(parseInt(data.slice(i, i + 2), 16));
  return n;
}

/**
 * The payout output (the last one) and the CKB it can hold before the fee and any coin.
 * CKB claim: the template's own payout capacity. Token claim: inputs[0]'s capacity minus the
 * other outputs, since the watchtower gives a token payout only the least CKB it needs.
 */
function payoutOf(template: Transaction, sourceCapacity: bigint | null) {
  const index = template.outputs.length - 1;
  const output = template.outputs[index];
  check(output, 'VERIFICATION', 'Watchtower template has no payout');
  if (!output.type) return { index, output, available: BigInt(output.capacity), tokens: null };
  check(sourceCapacity !== null, 'NOT_READY', 'Watchtower token payout needs the source cell');
  const others = template.outputs.slice(0, index).reduce((a, o) => a + BigInt(o.capacity), 0n);
  return {
    index,
    output,
    available: sourceCapacity - others,
    tokens: tokenAmount(template.outputs_data[index]),
  };
}

/** The least CKB the payout output needs: tenant lock, plus the token type and amount if any. */
function payoutFloor(output: CellOutput, lock: Script): bigint {
  return occupiedCapacity(lock, output.type ?? null, output.type ? 16 : 0);
}

/** The smallest coin that makes this claim payable (only meaningful when needsCoin is true). */
export function coinNeeded(
  template: Transaction,
  lock: Script,
  sourceCapacity: bigint | null = null,
  fee = WATCHTOWER_FEE,
): bigint {
  const { output, available } = payoutOf(template, sourceCapacity);
  const short = payoutFloor(output, lock) + fee - available;
  const plain = occupiedCapacity(lock);
  return short > plain ? short : plain;
}

/**
 * True when the template can't be paid out without one of the tenant's own coins.
 * `sourceCapacity` (inputs[0]'s capacity) is required for token payouts.
 */
export function needsCoin(
  template: Transaction,
  lock: Script,
  requiredExpirySince: bigint | null,
  fee = WATCHTOWER_FEE,
  sourceCapacity: bigint | null = null,
): boolean {
  const { output, available } = payoutOf(template, sourceCapacity);
  return requiredExpirySince !== null || available - fee < payoutFloor(output, lock);
}

/**
 * Fund the watchtower's template: the payout output (the last one) gets the tenant's lock and
 * pays the fee; a residual commitment output, inputs[0], cell_deps and witness[0] stay exactly as
 * issued. A token payout keeps its type and amount, so any UDT (stablecoin) works. A TLC timeout
 * claim (requiredExpirySince) or a payout too small to stand alone adds the tenant's coin. Inputs
 * minus outputs is exactly the fee, as the Rust signer requires.
 */
export function fundWatchtowerTemplate(
  template: Transaction,
  lock: Script,
  requiredExpirySince: bigint | null,
  coin: WatchtowerCoin | null,
  fee = WATCHTOWER_FEE,
  sourceCapacity: bigint | null = null,
): WatchtowerPayout {
  check(
    template.outputs.length === 1 || template.outputs.length === 2,
    'VERIFICATION',
    'Unexpected watchtower template',
  );
  check(
    template.inputs.length === 1 && template.witnesses.length >= 1,
    'VERIFICATION',
    'Unexpected watchtower template',
  );
  const { index, output, available, tokens } = payoutOf(template, sourceCapacity);
  const type = output.type ?? null;
  if (type) check(tokens! > 0n, 'VERIFICATION', 'Watchtower token payout is empty');
  else check(available > fee, 'VERIFICATION', 'Watchtower payout is smaller than the fee');
  const tx: Transaction = JSON.parse(JSON.stringify(template));
  const additionalInputs: OutPoint[] = [];
  let capacity = available - fee;
  if (needsCoin(template, lock, requiredExpirySince, fee, sourceCapacity)) {
    check(coin, 'NOT_READY', 'A little CKB is needed in this account to claim the payout');
    check(
      !coin.output.type &&
        coin.output.lock.code_hash === lock.code_hash &&
        coin.output.lock.hash_type === lock.hash_type &&
        coin.output.lock.args === lock.args,
      'VERIFICATION',
      'Watchtower coin must be plain CKB of this account',
    );
    if (requiredExpirySince !== null)
      check(requiredExpirySince >> 56n === 0x40n, 'VERIFICATION', 'Unexpected watchtower timeout');
    tx.inputs.push({
      previous_output: coin.outPoint,
      since: `0x${(requiredExpirySince ?? 0n).toString(16)}` as Hex,
    });
    // One witness slot per input; the wallet fills witness[1].
    while (tx.witnesses.length < tx.inputs.length) tx.witnesses.push('0x');
    additionalInputs.push(coin.outPoint);
    capacity += BigInt(coin.output.capacity);
  }
  check(capacity >= payoutFloor(output, lock), 'NOT_READY', 'Watchtower payout is too small');
  tx.outputs[index] = { capacity: `0x${capacity.toString(16)}` as Hex, lock, type };
  // A token payout keeps its 16-byte amount; a CKB payout has no data.
  tx.outputs_data[index] = type ? template.outputs_data[index]! : '0x';
  return {
    transaction: tx,
    additionalInputs,
    payout: available - fee,
    fee,
    udtTypeScript: type,
    tokens,
  };
}

/** The wallet may only add witness[1..]: the raw transaction and witness[0] must be unchanged. */
export function sameExceptWalletWitnesses(before: Transaction, after: Transaction): boolean {
  const { witnesses: a, ...rawA } = before;
  const { witnesses: b, ...rawB } = after;
  return JSON.stringify(rawA) === JSON.stringify(rawB) && a[0] === b[0] && b.length === a.length;
}

/**
 * Walk back from inputs[0] to the commitment this claim descends from. Each watchtower spend
 * keeps the commitment cell (or its residual) at inputs[0] / outputs[0], so the parent of a
 * residual is found by following inputs[0]. Returns the first known commitment hash met, or null.
 */
export async function findCommitmentSource(
  start: OutPoint,
  known: (txHash: Hex) => boolean,
  getTransaction: (hash: Hex) => Promise<Transaction | null>,
  maxHops = 16,
): Promise<Hex | null> {
  let point = start;
  for (let hop = 0; hop <= maxHops; hop++) {
    if (BigInt(point.index) !== 0n) return null;
    if (known(point.tx_hash)) return point.tx_hash;
    const parent = await getTransaction(point.tx_hash);
    const first = parent?.inputs[0];
    if (!first) return null;
    point = first.previous_output;
  }
  return null;
}
