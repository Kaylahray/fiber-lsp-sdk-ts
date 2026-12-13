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

/** CKB a plain output with this lock must hold (8 capacity + 32 code hash + 1 hash type + args). */
export function occupiedCapacity(lock: Script): bigint {
  return BigInt(8 + 33 + (lock.args.length - 2) / 2) * SHANNONS;
}

export interface WatchtowerCoin {
  outPoint: OutPoint;
  output: CellOutput;
}

export interface WatchtowerPayout {
  transaction: Transaction;
  /** Inputs after inputs[0], in order (the tenant's own coin, if one was needed). */
  additionalInputs: OutPoint[];
  /** What reaches the tenant's lock, before any coin the tenant added. */
  payout: bigint;
  fee: bigint;
}

/** True when the template can't be paid out without one of the tenant's own coins. */
export function needsCoin(
  template: Transaction,
  lock: Script,
  requiredExpirySince: bigint | null,
  fee = WATCHTOWER_FEE,
): boolean {
  const payout = template.outputs[template.outputs.length - 1];
  check(payout, 'VERIFICATION', 'Watchtower template has no payout');
  return requiredExpirySince !== null || BigInt(payout.capacity) - fee < occupiedCapacity(lock);
}

/**
 * Fund the watchtower's template: the payout output (the last one) gets the tenant's lock and
 * pays the fee; a residual commitment output, inputs[0], cell_deps and witness[0] stay exactly as
 * issued. A TLC timeout claim (requiredExpirySince) or a payout too small to stand alone adds the
 * tenant's coin.
 */
export function fundWatchtowerTemplate(
  template: Transaction,
  lock: Script,
  requiredExpirySince: bigint | null,
  coin: WatchtowerCoin | null,
  fee = WATCHTOWER_FEE,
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
  const index = template.outputs.length - 1;
  const payoutOutput = template.outputs[index]!;
  check(
    !payoutOutput.type,
    'INVALID_ARGUMENT',
    'Token payouts from the watchtower are not supported',
  );
  const payout = BigInt(payoutOutput.capacity);
  check(payout > fee, 'VERIFICATION', 'Watchtower payout is smaller than the fee');
  const tx: Transaction = JSON.parse(JSON.stringify(template));
  const additionalInputs: OutPoint[] = [];
  let capacity = payout - fee;
  if (needsCoin(template, lock, requiredExpirySince, fee)) {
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
  check(capacity >= occupiedCapacity(lock), 'NOT_READY', 'Watchtower payout is too small');
  tx.outputs[index] = { capacity: `0x${capacity.toString(16)}` as Hex, lock, type: null };
  tx.outputs_data[index] = '0x';
  return { transaction: tx, additionalInputs, payout, fee };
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
