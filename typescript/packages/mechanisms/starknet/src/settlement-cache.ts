/**
 * Settlement bookkeeping for the Starknet `exact` facilitator.
 *
 * Mirrors the sibling mechanisms' `settlement-cache` module. Both maps are
 * optimizations, not the authority: the SNIP-9 nonce is the onchain replay
 * protection, and a settlement that already landed is reconciled from chain
 * state. A horizontally scaled facilitator should back these with a shared
 * store so a duplicate `/settle` landing on another replica is rejected rather
 * than re-broadcast.
 */

/** A landed tx older than the rescue scan window can no longer be matched. */
const SETTLED_TX_TTL_SECONDS = 4 * 60 * 60;

/**
 * Compose the in-memory dedup key from payer and nonce, numerically normalized.
 *
 * @param payer - The payer account contract address
 * @param nonce - The SNIP-9 OutsideExecution nonce
 * @returns The composite `payer:nonce` key
 */
export function nonceKey(payer: string, nonce: string): string {
  return `${BigInt(payer)}:${BigInt(nonce)}`;
}

/**
 * Normalize a felt to its decimal string, for use as a numeric map key.
 *
 * @param felt - The felt value
 * @returns The normalized key, or null when the value is not a felt
 */
function feltKey(felt: string): string | null {
  try {
    return BigInt(felt).toString();
  } catch {
    return null;
  }
}

/**
 * In-memory settlement bookkeeping for one facilitator instance.
 *
 * Both maps are optimizations, not the authority: the SNIP-9 nonce is the
 * onchain replay protection, and a horizontally scaled facilitator needs a
 * shared store for full coverage.
 */
export class SettlementCache {
  /** (payer, nonce) → the epoch second past which the authorization cannot execute. */
  private readonly inFlight = new Map<string, number>();

  /** txHash felt → the (payer, nonce) it settles, and when it was bound. */
  private readonly settledTx = new Map<string, { key: string; at: number }>();

  /**
   * (payer, nonce) → when this facilitator last attempted to broadcast it.
   *
   * Outlives the in-flight guard so a caller that lost its success response can
   * still retry after eviction, and so the consumed-nonce rescue can require
   * that WE attempted this authorization. A settled SNIP-9 payload is public:
   * its signature is compiled into the settlement transaction's calldata, so
   * anyone who reads the chain can replay it. Caller binding means only this
   * facilitator (or a replica sharing its feePayer) can ever consume the nonce,
   * so a rescue request with no local attempt on record is not a retry - it is
   * a third party presenting someone else's completed payment.
   */
  private readonly attempted = new Map<string, number>();

  /**
   * Whether a settlement for this authorization is already outstanding.
   *
   * @param key - The composite `payer:nonce` key
   * @returns True when a settlement is in flight
   */
  isInFlight(key: string): boolean {
    return this.inFlight.has(key);
  }

  /**
   * Whether this facilitator ever attempted to settle this authorization.
   *
   * @param key - The composite `payer:nonce` key
   * @returns True when an attempt is on record
   */
  hasAttempted(key: string): boolean {
    return this.attempted.has(key);
  }

  /**
   * Mark an authorization as being settled, until it can no longer execute, and
   * record the attempt for the longer rescue-eligibility window.
   *
   * @param key - The composite `payer:nonce` key
   * @param heldUntilSec - Epoch second past which the guard may be evicted
   */
  hold(key: string, heldUntilSec: number): void {
    this.inFlight.set(key, heldUntilSec);
    this.attempted.set(key, Math.floor(Date.now() / 1000));
  }

  /**
   * Release an authorization after a broadcast that provably consumed nothing.
   *
   * @param key - The composite `payer:nonce` key
   */
  release(key: string): void {
    this.inFlight.delete(key);
  }

  /**
   * Bind a landed tx to (payer, nonce). One tx may only ever settle one nonce,
   * otherwise a self-attesting account could turn a single onchain payment into
   * many free resource releases.
   *
   * Keys numerically: transaction hashes are felts, and the two sources that
   * must collide here - the hash the executor returns and the hash carried on a
   * scanned event - share no padding or case convention.
   *
   * @param txHash - The landed settlement transaction hash
   * @param payer - The payer account contract address
   * @param nonce - The SNIP-9 OutsideExecution nonce
   * @returns False if the tx is already bound to a different nonce, else true
   */
  bindTxToNonce(txHash: string, payer: string, nonce: string): boolean {
    const txKey = feltKey(txHash);
    if (txKey === null) return false;
    const key = nonceKey(payer, nonce);
    const prior = this.settledTx.get(txKey);
    if (prior !== undefined && prior.key !== key) return false;
    this.settledTx.set(txKey, { key, at: Math.floor(Date.now() / 1000) });
    return true;
  }

  /**
   * Evict guards whose authorization can no longer execute, and landed-tx
   * bindings older than the rescue scan window.
   *
   * @param nowSec - The current time in epoch seconds
   */
  evictExpired(nowSec: number): void {
    for (const [key, expiry] of this.inFlight) {
      if (expiry <= nowSec) this.inFlight.delete(key);
    }
    for (const [tx, { at }] of this.settledTx) {
      if (nowSec - at > SETTLED_TX_TTL_SECONDS) this.settledTx.delete(tx);
    }
    // Attempts age out on the same window as the landed-tx bindings: past it the
    // consuming transaction is outside the rescue scan range anyway.
    for (const [key, at] of this.attempted) {
      if (nowSec - at > SETTLED_TX_TTL_SECONDS) this.attempted.delete(key);
    }
  }
}
