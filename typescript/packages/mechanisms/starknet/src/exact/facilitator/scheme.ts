/**
 * Starknet `exact` facilitator (x402 v2 / SNIP-9).
 *
 * Implements the Facilitator Verification Rules and Settlement steps from
 * specs/schemes/exact/scheme_exact_starknet.md. Verification fails closed: any
 * check that cannot be safely determined rejects the payment. Settlement
 * re-verifies (never trusts a prior /verify), guards against duplicate
 * submissions, broadcasts via the facilitator signer, and reports success only
 * after the transaction is accepted onchain with a SUCCEEDED execution status
 * AND a receipt showing the exact payer → payTo transfer (merchant-truth).
 */

import {
  CallData,
  RpcError,
  type GetTransactionReceiptResponse,
  type RpcProvider,
  type TransactionFinalityStatus,
  hash,
  num,
  typedData as snTypedData,
} from "starknet";
import type {
  Network,
  PaymentPayload,
  PaymentRequirements,
  SchemeNetworkFacilitator,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import {
  ANY_CALLER,
  CHAIN_IDS,
  MAX_SIGNATURE_FELTS,
  MIN_REMAINING_WINDOW_SECONDS,
  READ_BLOCK,
  SKEW_MARGIN_SECONDS,
  STARKNET_ERROR_REASONS,
  TRANSFER_SELECTOR,
  VALID_SIGNATURE_MAGIC,
} from "../../constants";
import type { ExactStarknetPayload } from "../../types";
import {
  buildCanonicalOutsideExecutionTypedData,
  parseOutsideExecution,
  type OutsideExecutionMessage,
} from "../../typed-data";
import {
  amountStringEquals,
  chainIdSafeToFelt,
  feltEquals,
  isValidStarknetAddress,
  parseAmount,
  parseU256,
} from "../../utils";
import { createStarknetProvider, type FacilitatorStarknetSigner } from "../../signer";
import { SettlementCache, nonceKey } from "../../settlement-cache";
import {
  assertExactTransfer,
  containsExactTransfer,
  simulateSettlement,
  type EventLike,
  type SimulationResult,
} from "./simulate";

/**
 * Core standard x402 v2 reason tokens used by this scheme. Starknet-specific
 * tokens come from STARKNET_ERROR_REASONS. Both are bare enum tokens - human
 * context always goes in the separate invalidMessage / errorMessage field.
 */
const CORE_REASONS = {
  INVALID_PAYLOAD: "invalid_payload",
  INVALID_SCHEME: "invalid_scheme",
  INVALID_NETWORK: "invalid_network",
  INVALID_PAYMENT_REQUIREMENTS: "invalid_payment_requirements",
  INSUFFICIENT_FUNDS: "insufficient_funds",
  INVALID_X402_VERSION: "invalid_x402_version",
  UNEXPECTED_VERIFY_ERROR: "unexpected_verify_error",
  UNEXPECTED_SETTLE_ERROR: "unexpected_settle_error",
  INVALID_TRANSACTION_STATE: "invalid_transaction_state",
} as const;

/** Largest value a single u256 limb (low / high) may hold. */
const U128_MAX = (1n << 128n) - 1n;

/**
 * Block window the consumed-nonce rescue scans back over. Comfortably wider than
 * any authorization's validity window at Starknet block times, so a landed
 * payment is still findable after the guard's TTL.
 */
const RESCUE_SCAN_BLOCKS = 500;

/**
 * Narrower window for the legacy-layout pass, whose filter cannot push
 * payer/payTo down to the node. A rescued authorization executed inside its own
 * validity window, so the consuming transaction sits near the chain head.
 */
const RESCUE_LEGACY_SCAN_BLOCKS = 50;

/** Pages of 100 events each pass will read before giving up. */
const RESCUE_SCAN_PAGES = 3;

/** The SNIP-9 v2 entry point a settlement transaction calls on the payer. */
const EXECUTE_FROM_OUTSIDE_V2_SELECTOR = hash.getSelectorFromName("execute_from_outside_v2");

/** Poll interval for post-broadcast confirmation. */
const CONFIRM_RETRY_INTERVAL_MS = 1500;

/**
 * Wall-clock budget for post-broadcast confirmation. Past this the settlement
 * resolves to the non-terminal `settlement_pending` outcome carrying the
 * transaction hash, so the caller reconciles onchain instead of the request
 * hanging on a stuck transaction.
 */
const CONFIRM_DEADLINE_MS = 120_000;

/**
 * Build a rejection. `invalidReason` is always a bare enum token; human context
 * goes in `invalidMessage`. `payer` is included ONLY after the signature has
 * been independently verified (spec rule 9, Facilitator Safety).
 *
 * @param reason - The bare enum reason token
 * @param invalidMessage - Optional human-readable diagnostic context
 * @param payer - Optional payer address, only once its signature is verified
 * @returns The failed VerifyResponse
 */
function invalid(reason: string, invalidMessage?: string, payer?: string): VerifyResponse {
  const res: VerifyResponse = { isValid: false, invalidReason: reason };
  if (invalidMessage) res.invalidMessage = invalidMessage;
  if (payer) res.payer = payer;
  return res;
}

/**
 * Build a SettleResponse, defaulting `transaction` to the empty string so a
 * failure never carries a stale hash unless one is explicitly supplied.
 *
 * @param fields - The response fields to populate
 * @param fields.success - Whether settlement succeeded
 * @param fields.network - The CAIP-2 network identifier
 * @param fields.transaction - The settlement transaction hash, if any
 * @param fields.errorReason - The bare enum error token, on failure
 * @param fields.errorMessage - Optional human-readable diagnostic context
 * @param fields.payer - The payer address, once known
 * @param fields.amount - The settled amount in atomic units
 * @returns The assembled SettleResponse
 */
function settleResponse(fields: {
  success: boolean;
  network: Network;
  transaction?: string;
  errorReason?: string;
  errorMessage?: string;
  payer?: string;
  amount?: string;
}): SettleResponse {
  const res: SettleResponse = {
    success: fields.success,
    transaction: fields.transaction ?? "",
    network: fields.network,
  };
  if (fields.errorReason) res.errorReason = fields.errorReason;
  if (fields.errorMessage) res.errorMessage = fields.errorMessage;
  if (fields.payer) res.payer = fields.payer;
  if (fields.amount) res.amount = fields.amount;
  return res;
}

/**
 * Structurally validate the `exact` Starknet payload before trusting any field.
 *
 * @param p - The candidate `PaymentPayload.payload` value
 * @returns True when `p` has the required `from` / `outsideExecution` shape
 */
function isExactStarknetPayload(p: unknown): p is ExactStarknetPayload {
  if (!p || typeof p !== "object") return false;
  const obj = p as Record<string, unknown>;
  if (typeof obj.from !== "string") return false;
  const oe = obj.outsideExecution as Record<string, unknown> | undefined;
  if (!oe || typeof oe !== "object") return false;
  if (typeof oe.typedData !== "object" || oe.typedData === null) return false;
  if (!Array.isArray(oe.signature) || oe.signature.length === 0) return false;
  // Every element must be a felt. Without this, arbitrary strings reach
  // CallData.compile, which byte-array-encodes them into many more felts than
  // the array has elements - so the MAX_SIGNATURE_FELTS bound below would not
  // actually bound the compiled calldata.
  return oe.signature.every(s => typeof s === "string" && isFeltString(s));
}

/**
 * Checks whether a value is a felt in hex or decimal form.
 *
 * @param value - The candidate felt string
 * @returns True when the string parses as a felt
 */
function isFeltString(value: string): boolean {
  // Length-bounded: a felt is at most 252 bits, so 64 hex digits (or 78 decimal)
  // covers every legal value. Without the bound, MAX_SIGNATURE_FELTS would cap
  // the element COUNT while each element stayed arbitrarily long, and the
  // oversized payload would still be compiled and shipped to the node.
  return /^0x[0-9a-fA-F]{1,64}$/.test(value) || /^[0-9]{1,78}$/.test(value);
}

/**
 * Read the payer's token balance, trying `balanceOf` then the snake_case
 * `balance_of` fallback. A token exposing neither getter throws a
 * `NoBalanceGetter`-tagged error (a requirements defect); other errors fail
 * closed.
 *
 * @param provider - The Starknet read provider
 * @param token - The token contract address
 * @param account - The account whose balance is read
 * @returns The balance as a bigint
 */
async function getBalance(provider: RpcProvider, token: string, account: string): Promise<bigint> {
  try {
    return parseU256(
      await provider.callContract(
        {
          contractAddress: token,
          entrypoint: "balanceOf",
          calldata: [account],
        },
        READ_BLOCK,
      ),
    );
  } catch (error) {
    // Only a missing entry point justifies trying the other spelling. Falling
    // back on ANY error would let a transient fault on `balanceOf` be
    // reclassified by the second attempt, reporting a healthy token as a
    // requirements defect.
    if (!(error instanceof RpcError && error.isType("ENTRYPOINT_NOT_FOUND"))) throw error;

    // Cairo-1 tokens may expose only the snake_case entry point.
    try {
      return parseU256(
        await provider.callContract(
          {
            contractAddress: token,
            entrypoint: "balance_of",
            calldata: [account],
          },
          READ_BLOCK,
        ),
      );
    } catch (fallbackError) {
      // A structured ENTRYPOINT_NOT_FOUND on the fallback too means the token
      // exposes neither getter, so the asset is unusable for this scheme. Any
      // other error (transient RPC, node fault) is not a requirements defect.
      if (fallbackError instanceof RpcError && fallbackError.isType("ENTRYPOINT_NOT_FOUND")) {
        const tagged = new Error("token exposes neither balanceOf nor balance_of");
        tagged.name = "NoBalanceGetter";
        throw tagged;
      }
      throw fallbackError;
    }
  }
}

/**
 * Starknet facilitator implementation for the `exact` payment scheme.
 */
export class ExactStarknetScheme implements SchemeNetworkFacilitator {
  readonly scheme = "exact";
  readonly caipFamily = "starknet:*";

  /**
   * Settlement bookkeeping. Defaults to an instance-scoped cache so two
   * facilitators in one process cannot corrupt each other's guards; pass a
   * shared one to coordinate several schemes, or a store-backed subclass to
   * cover a horizontally scaled facilitator.
   */
  private readonly cache: SettlementCache;

  /**
   * Creates a new ExactStarknetScheme facilitator.
   *
   * @param signer - The facilitator signer that announces feePayers and settles
   * @param config - Optional RPC URL override and L1-finality preference
   * @param config.rpcUrl - Custom JSON-RPC URL, per network resolution otherwise
   * @param config.requireL1Finality - Require ACCEPTED_ON_L1 before reporting success
   * @param config.providerFactory - Supplies the read provider, for a custom
   *   transport, retry policy, or an injected provider in tests
   * @param settlementCache - Optional shared settlement bookkeeping
   */
  constructor(
    private readonly signer: FacilitatorStarknetSigner,
    private readonly config?: {
      rpcUrl?: string;
      requireL1Finality?: boolean;
      providerFactory?: (network: Network) => RpcProvider;
    },
    settlementCache?: SettlementCache,
  ) {
    this.cache = settlementCache ?? new SettlementCache();
    // `extra.feePayer` is REQUIRED on every Starknet exact kind, and a facilitator
    // that cannot commit to a submitting address MUST NOT advertise the kind
    // (spec, Facilitator /supported Entry). Core pushes the kind whatever
    // `getExtra` returns, so the only place to enforce that is here.
    if (signer.getAddresses().length === 0) {
      throw new Error("A Starknet facilitator signer must announce at least one feePayer address");
    }
  }

  /**
   * Get the `extra` advertised for the supported-kinds endpoint. The announced
   * `feePayer` is the address the client MUST set as the SNIP-9 Caller.
   *
   * @param _ - The network identifier (unused)
   * @returns Extra data carrying the announced feePayer address
   */
  getExtra(_: Network): Record<string, unknown> | undefined {
    // Non-empty by construction - the constructor rejects a signer with none.
    const addresses = this.signer.getAddresses();
    return { feePayer: addresses[0] };
  }

  /**
   * Get the signer (feePayer) addresses this facilitator settles through.
   *
   * @param _ - The network identifier (unused)
   * @returns The facilitator-managed feePayer addresses
   */
  getSigners(_: string): string[] {
    // The spec asks for the accounts that actually SIGN the settlement INVOKE.
    // They equal the announced feePayers only in the direct-executor case; a
    // paymaster forwarder is a contract that can never sign.
    const signing = this.signer.getSettlementSigners?.();
    return signing ? [...signing] : [...this.signer.getAddresses()];
  }

  /**
   * Verify a payment payload against its requirements. Fails closed.
   *
   * @param payload - The payment payload to verify
   * @param requirements - The server-supplied payment requirements
   * @returns The verification result with a bare enum reason on failure
   */
  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    try {
      if (!CHAIN_IDS[requirements.network]) {
        return invalid(CORE_REASONS.INVALID_NETWORK, `unsupported network ${requirements.network}`);
      }
      const provider = this.buildProvider(requirements.network);
      return await this.runVerification(payload, requirements, provider, false);
    } catch (error) {
      console.error("[verify] unexpected error:", error instanceof Error ? error.message : error);
      return invalid(CORE_REASONS.UNEXPECTED_VERIFY_ERROR, "verification error");
    }
  }

  /**
   * Settle a payment: re-verify, guard duplicates, broadcast, and confirm.
   *
   * @param payload - The payment payload to settle
   * @param requirements - The server-supplied payment requirements
   * @returns The settlement result; success only after onchain confirmation
   */
  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    const network = requirements.network;
    try {
      if (!CHAIN_IDS[network]) {
        return settleResponse({
          success: false,
          network,
          errorReason: CORE_REASONS.INVALID_NETWORK,
          errorMessage: `unsupported network ${network}`,
        });
      }
      const provider = this.buildProvider(network);
      return await this.runSettlement(payload, requirements, provider);
    } catch (error) {
      // Never leak raw RPC/paymaster internals to clients (spec settlement §7).
      console.error("[settle] unexpected error:", error instanceof Error ? error.message : error);
      return settleResponse({
        success: false,
        network,
        errorReason: CORE_REASONS.UNEXPECTED_SETTLE_ERROR,
        errorMessage: "settlement error",
      });
    }
  }

  /**
   * Build a read-only RpcProvider for a network, honoring the configured URL.
   *
   * @param network - The CAIP-2 network identifier
   * @returns An RpcProvider for the network
   */
  private buildProvider(network: Network): RpcProvider {
    if (this.config?.providerFactory) {
      return this.config.providerFactory(network);
    }
    return createStarknetProvider(network, this.config?.rpcUrl);
  }

  /**
   * Run the full facilitator verification ruleset. When `settlementPhase` is
   * true the verify-phase freshness lower band is skipped (remaining validity
   * necessarily shrinks between /verify and /settle) while the minimum-remaining
   * -window floor still applies.
   *
   * @param payload - The payment payload to verify
   * @param requirements - The server-supplied payment requirements
   * @param provider - The Starknet read provider
   * @param settlementPhase - Whether this is a settlement-time re-verification
   * @returns The verification result with a bare enum reason on failure
   */
  private async runVerification(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    provider: RpcProvider,
    settlementPhase: boolean,
  ): Promise<VerifyResponse> {
    const now = Math.floor(Date.now() / 1000);
    const facilitatorFeePayers = this.signer.getAddresses();

    // --- Payload shape -------------------------------------------------------
    if (!isExactStarknetPayload(payload.payload)) {
      return invalid(CORE_REASONS.INVALID_PAYLOAD, "malformed payment payload");
    }
    const inner = payload.payload as ExactStarknetPayload;
    const payer = inner.from;
    const accepted = payload.accepted;
    // `accepted` arrives from the client over the wire, so its absence is a
    // malformed payload - not an internal error. Checked before any field read.
    if (!accepted || typeof accepted !== "object") {
      return invalid(CORE_REASONS.INVALID_PAYLOAD, "payment payload is missing accepted");
    }

    // Bound the signature array so an oversized signature cannot amplify RPC use.
    if (inner.outsideExecution.signature.length > MAX_SIGNATURE_FELTS) {
      return invalid(CORE_REASONS.INVALID_PAYLOAD, "signature exceeds maximum length");
    }

    // --- Version, scheme, and network ----------------------------------------
    if (payload.x402Version !== 2) {
      return invalid(CORE_REASONS.INVALID_X402_VERSION);
    }
    // `accepted` is client-supplied, so its values are never interpolated into a
    // diagnostic: the bare code already carries the meaning, and echoing
    // attacker-controlled text into whatever the resource server logs or renders
    // is gratuitous. Only facilitator-authored values appear in messages.
    if (requirements.scheme !== "exact" || accepted.scheme !== "exact") {
      return invalid(CORE_REASONS.INVALID_SCHEME, "expected scheme exact");
    }
    const expectedChainId = CHAIN_IDS[requirements.network];
    if (!expectedChainId) {
      return invalid(CORE_REASONS.INVALID_NETWORK, `unsupported network ${requirements.network}`);
    }
    if (accepted.network !== requirements.network) {
      return invalid(
        CORE_REASONS.INVALID_NETWORK,
        `accepted.network does not match ${requirements.network}`,
      );
    }

    // --- Requirements well-formedness ----------------------------------------
    // Fail closed on malformed requirements - never let a missing field silently
    // disable a dependent check (e.g. a NaN window bound).
    if (
      typeof requirements.maxTimeoutSeconds !== "number" ||
      !Number.isFinite(requirements.maxTimeoutSeconds) ||
      requirements.maxTimeoutSeconds <= 0
    ) {
      return invalid(CORE_REASONS.INVALID_PAYMENT_REQUIREMENTS, "invalid maxTimeoutSeconds");
    }
    // A window at or under the settle floor is unsatisfiable: the client signs
    // `Execute Before = now + maxTimeoutSeconds`, and the floor rejects
    // `Execute Before <= now + MIN_REMAINING_WINDOW_SECONDS`, so such an
    // authorization is already too close to expiry the moment it is signed.
    // Reject those requirements once rather than every payment built from them.
    //
    // The bound is the floor alone, NOT floor + skew. The spec only says servers
    // SHOULD advertise comfortably above `skewMargin + minSettleMargin`; a
    // smaller-but-positive window stays legal and merely narrows how long a
    // signature remains usable, so rejecting it outright would refuse
    // spec-conformant requirements.
    if (requirements.maxTimeoutSeconds <= MIN_REMAINING_WINDOW_SECONDS) {
      return invalid(
        CORE_REASONS.INVALID_PAYMENT_REQUIREMENTS,
        `maxTimeoutSeconds must exceed ${MIN_REMAINING_WINDOW_SECONDS}s`,
      );
    }
    let requiredAmount: bigint;
    try {
      requiredAmount = parseAmount(requirements.amount);
      if (requiredAmount <= 0n) throw new Error("non-positive");
    } catch {
      return invalid(
        CORE_REASONS.INVALID_PAYMENT_REQUIREMENTS,
        "invalid amount in payment requirements",
      );
    }
    // Without these, a malformed asset/payTo makes feltEquals return false and
    // the defect surfaces at the accepted-vs-requirements comparison as
    // invalid_payload - blaming the client for the server's own bad 402.
    if (!isValidStarknetAddress(requirements.asset)) {
      return invalid(CORE_REASONS.INVALID_PAYMENT_REQUIREMENTS, "invalid asset address");
    }
    if (!isValidStarknetAddress(requirements.payTo)) {
      return invalid(CORE_REASONS.INVALID_PAYMENT_REQUIREMENTS, "invalid payTo address");
    }

    // --- feePayer (merged spec: required SNIP-9 Caller) ----------------------
    const feePayerRaw = requirements.extra?.feePayer;
    if (typeof feePayerRaw !== "string" || !isValidStarknetAddress(feePayerRaw)) {
      return invalid(
        CORE_REASONS.INVALID_PAYMENT_REQUIREMENTS,
        "extra.feePayer missing or invalid",
      );
    }
    const feePayer = feePayerRaw;
    // feePayer MUST be a concrete address (spec rules 1/4). Zero, the payer, and
    // the ANY_CALLER sentinel would each make the caller binding vacuous - the
    // sentinel silently turns a bound authorization back into a bearer one that
    // anyone could submit.
    // These are defects in the SERVER-SUPPLIED requirements, so they carry the
    // requirements code (spec rule 1), not the caller-binding code - which the
    // error table reserves for `message.Caller` != `extra.feePayer` (rule 4).
    if (feltEquals(feePayer, "0x0")) {
      return invalid(CORE_REASONS.INVALID_PAYMENT_REQUIREMENTS, "extra.feePayer must not be zero");
    }
    if (feltEquals(feePayer, ANY_CALLER)) {
      return invalid(
        CORE_REASONS.INVALID_PAYMENT_REQUIREMENTS,
        "extra.feePayer must not be the ANY_CALLER sentinel",
      );
    }
    if (feltEquals(feePayer, payer)) {
      return invalid(
        CORE_REASONS.INVALID_PAYMENT_REQUIREMENTS,
        "extra.feePayer must not equal the payer",
      );
    }
    // Facilitator safety (spec rules 1/9): only announce/accept a feePayer this
    // facilitator can itself settle through. A stale or foreign value would
    // produce an authorization only some other party could execute.
    if (!facilitatorFeePayers.some(a => feltEquals(feePayer, a))) {
      return invalid(
        CORE_REASONS.INVALID_PAYMENT_REQUIREMENTS,
        "extra.feePayer is not managed by this facilitator",
      );
    }

    // --- accepted must match the server-supplied requirements field-by-field --
    if (
      !feltEquals(accepted.payTo, requirements.payTo) ||
      !feltEquals(accepted.asset, requirements.asset) ||
      !amountStringEquals(accepted.amount, requirements.amount) ||
      accepted.maxTimeoutSeconds !== requirements.maxTimeoutSeconds
    ) {
      return invalid(CORE_REASONS.INVALID_PAYLOAD, "accepted does not match payment requirements");
    }
    if (
      typeof accepted.extra?.feePayer !== "string" ||
      !feltEquals(accepted.extra.feePayer, feePayer)
    ) {
      return invalid(
        CORE_REASONS.INVALID_PAYLOAD,
        "accepted.extra.feePayer does not match payment requirements",
      );
    }

    if (!isValidStarknetAddress(payer)) {
      return invalid(CORE_REASONS.INVALID_PAYLOAD, "bad sender address");
    }
    // Facilitator safety (spec rule 9): the payer must never be a
    // facilitator-managed feePayer - the facilitator would be signing away its
    // own tokens.
    if (facilitatorFeePayers.some(a => feltEquals(payer, a))) {
      return invalid(
        CORE_REASONS.INVALID_PAYLOAD,
        "payer must not be a facilitator-managed feePayer",
      );
    }

    // --- Typed data canonicalization -----------------------------------------
    const parsed = parseOutsideExecution(inner.outsideExecution.typedData);
    if (!parsed.ok) {
      return invalid(CORE_REASONS.INVALID_PAYLOAD, parsed.reason);
    }
    const { chainId, message } = parsed;
    if (chainIdSafeToFelt(chainId) !== BigInt(expectedChainId)) {
      return invalid(
        CORE_REASONS.INVALID_NETWORK,
        `typed data chainId does not match ${requirements.network}`,
      );
    }

    // --- Payment intent and exactness ----------------------------------------
    const calls = message.Calls;
    if (calls.length !== 1) {
      return invalid(CORE_REASONS.INVALID_PAYLOAD, "OutsideExecution must contain exactly 1 call");
    }
    const call = calls[0];
    if (!feltEquals(call.To, requirements.asset)) {
      return invalid(STARKNET_ERROR_REASONS.ASSET_MISMATCH);
    }
    if (!feltEquals(call.Selector, TRANSFER_SELECTOR)) {
      return invalid(CORE_REASONS.INVALID_PAYLOAD, "call is not a transfer");
    }
    const calldata = call.Calldata;
    if (calldata.length !== 3) {
      return invalid(
        CORE_REASONS.INVALID_PAYLOAD,
        "transfer calldata must be exactly [recipient, amount_low, amount_high]",
      );
    }
    if (!feltEquals(calldata[0], requirements.payTo)) {
      return invalid(STARKNET_ERROR_REASONS.RECIPIENT_MISMATCH);
    }
    let amountLow: bigint;
    let amountHigh: bigint;
    try {
      amountLow = BigInt(calldata[1]);
      amountHigh = BigInt(calldata[2]);
    } catch {
      return invalid(CORE_REASONS.INVALID_PAYLOAD, "unparsable transfer amount");
    }
    if (amountLow < 0n || amountHigh < 0n || amountLow > U128_MAX || amountHigh > U128_MAX) {
      return invalid(CORE_REASONS.INVALID_PAYLOAD, "non-canonical u256 limbs");
    }
    const callAmount = amountLow + (amountHigh << 128n);
    if (callAmount !== requiredAmount) {
      return invalid(
        STARKNET_ERROR_REASONS.AMOUNT_MISMATCH,
        `transfer amount ${callAmount}, required ${requiredAmount}`,
      );
    }

    // --- Caller binding (spec rule 4) ----------------------------------------
    // message.Caller MUST equal accepted.extra.feePayer. There is no sentinel
    // branch and no trusted-forwarder exception - any other value would revert
    // onchain and cannot be safely settled.
    if (!feltEquals(message.Caller, feePayer)) {
      return invalid(STARKNET_ERROR_REASONS.INVALID_CALLER, "Caller must equal extra.feePayer");
    }

    // --- Execution time window (spec rule 5) ---------------------------------
    const executeAfter = Number(message["Execute After"]);
    const executeBefore = Number(message["Execute Before"]);
    if (!Number.isFinite(executeAfter) || !Number.isFinite(executeBefore)) {
      return invalid(CORE_REASONS.INVALID_PAYLOAD, "invalid execution time bounds");
    }
    if (executeAfter >= now - SKEW_MARGIN_SECONDS) {
      return invalid(CORE_REASONS.INVALID_PAYLOAD, "Execute After is not sufficiently in the past");
    }
    if (executeBefore <= now + MIN_REMAINING_WINDOW_SECONDS) {
      return invalid(STARKNET_ERROR_REASONS.EXPIRED);
    }
    // Freshness band (verify phase only): the authorization must remain valid
    // for the full advertised settlement window. At settlement re-verification
    // the remaining window has necessarily shrunk, so only the minimum-window
    // floor above applies.
    if (
      !settlementPhase &&
      executeBefore < now + requirements.maxTimeoutSeconds - SKEW_MARGIN_SECONDS
    ) {
      return invalid(
        STARKNET_ERROR_REASONS.EXPIRED,
        "authorization does not remain valid for the advertised settlement window",
      );
    }
    if (executeBefore > now + requirements.maxTimeoutSeconds + SKEW_MARGIN_SECONDS) {
      return invalid(STARKNET_ERROR_REASONS.WINDOW_EXCEEDS_MAX_TIMEOUT);
    }

    // --- Onchain checks (fail closed on any RPC error) -----------------------
    // Independent reads run in parallel; failures are evaluated in rule order.
    let messageHash: string;
    try {
      const canonical = buildCanonicalOutsideExecutionTypedData(chainId, message);
      messageHash = snTypedData.getMessageHash(canonical, payer);
    } catch {
      return invalid(CORE_REASONS.INVALID_PAYLOAD, "cannot hash typed data");
    }

    // The four cheap reads run together. Simulation is deliberately NOT among
    // them: `starknet_simulateTransactions` over the full call tree is by far
    // the most expensive call in the flow, and /verify is unauthenticated, so
    // running it before the signature check would let anyone burn facilitator
    // node budget with forged payloads. It costs one extra round-trip on the
    // happy path.
    const [deployed, sigResult, nonceResult, balanceResult] = await Promise.allSettled([
      provider.getClassHashAt(payer, READ_BLOCK),
      provider.callContract(
        {
          contractAddress: payer,
          entrypoint: "is_valid_signature",
          calldata: CallData.compile({
            hash: messageHash,
            signature: inner.outsideExecution.signature,
          }),
        },
        READ_BLOCK,
      ),
      provider.callContract(
        {
          contractAddress: payer,
          entrypoint: "is_valid_outside_execution_nonce",
          calldata: CallData.compile({ nonce: message.Nonce }),
        },
        READ_BLOCK,
      ),
      getBalance(provider, requirements.asset, payer),
    ]);

    // account must be deployed
    if (deployed.status === "rejected") {
      return invalid(STARKNET_ERROR_REASONS.ACCOUNT_NOT_DEPLOYED);
    }

    // signature over the canonical reconstruction - payer is trusted only once
    // this passes, so it is echoed on responses only from here on.
    if (sigResult.status === "rejected") {
      return invalid(STARKNET_ERROR_REASONS.INVALID_SIGNATURE, "onchain verification failed");
    }
    if (!feltEquals(sigResult.value[0], VALID_SIGNATURE_MAGIC)) {
      return invalid(STARKNET_ERROR_REASONS.INVALID_SIGNATURE);
    }

    // replay protection: SNIP-9 nonce must be unused
    if (nonceResult.status === "rejected") {
      return invalid(
        STARKNET_ERROR_REASONS.NONCE_ALREADY_USED,
        "nonce check failed (account may not support SNIP-9 v2)",
        payer,
      );
    }
    if (!feltEquals(nonceResult.value[0], "0x1")) {
      return invalid(STARKNET_ERROR_REASONS.NONCE_ALREADY_USED, undefined, payer);
    }

    // chain-state preflight: balance. A token exposing neither getter is a
    // requirements defect; an RPC failure fails closed.
    if (balanceResult.status === "rejected") {
      const reason =
        balanceResult.reason instanceof Error && balanceResult.reason.name === "NoBalanceGetter"
          ? CORE_REASONS.INVALID_PAYMENT_REQUIREMENTS
          : CORE_REASONS.UNEXPECTED_VERIFY_ERROR;
      return invalid(reason, "balance check failed", payer);
    }
    if (balanceResult.value < requiredAmount) {
      return invalid(
        CORE_REASONS.INSUFFICIENT_FUNDS,
        `balance ${balanceResult.value}, need ${requiredAmount}`,
        payer,
      );
    }

    // Settlement simulation is mandatory (no disable switch) and runs only now
    // that the payload is authenticated. Only accounts the signer holds keys for
    // can originate the full call tree; a Caller bound to a forwarder
    // deterministically routes to the inner-transfer fallback.
    let simulationResult: SimulationResult;
    try {
      simulationResult = await simulateSettlement(
        provider,
        message,
        inner.outsideExecution.signature,
        payer,
        requirements,
        { originationSenders: this.signer.getOriginationSenders?.() ?? [] },
      );
    } catch {
      return invalid(STARKNET_ERROR_REASONS.SIMULATION_FAILED, "simulation errored", payer);
    }
    if (!simulationResult.ok) {
      return invalid(STARKNET_ERROR_REASONS.SIMULATION_FAILED, simulationResult.reason, payer);
    }

    return { isValid: true, payer };
  }

  /**
   * Re-verify, guard against duplicate submissions, broadcast the signed
   * OutsideExecution, and confirm the onchain effect before reporting success.
   *
   * @param payload - The payment payload to settle
   * @param requirements - The server-supplied payment requirements
   * @param provider - The Starknet read provider
   * @returns The settlement result
   */
  private async runSettlement(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    provider: RpcProvider,
  ): Promise<SettleResponse> {
    const network = requirements.network;
    const rawInner = payload.payload as { from?: unknown } | undefined;
    const payer = typeof rawInner?.from === "string" ? rawInner.from : "";

    // Duplicate guard FIRST (spec Duplicate Settlement Mitigation, step 1): while
    // a settlement for this (payer, nonce) is unresolved, a repeat request MUST
    // be rejected with `duplicate_settlement`. Consulting it only after
    // re-verification would answer a retry during the settlement_pending window
    // with a terminal code - the caller would stop reconciling a payment that may
    // still land. Cheap to check, so it also sheds duplicate load before the RPCs.
    const earlyParsed = parseOutsideExecution(
      (payload.payload as { outsideExecution?: { typedData?: unknown } } | undefined)
        ?.outsideExecution?.typedData,
    );
    if (earlyParsed.ok && isValidStarknetAddress(payer)) {
      this.cache.evictExpired(Math.floor(Date.now() / 1000));
      const key = nonceKey(payer, earlyParsed.message.Nonce);
      // While the guard holds - whether the settlement is still confirming or
      // already succeeded - every repeat request is a duplicate (spec Duplicate
      // Settlement Mitigation, step 1). Answering success for a repeat inside
      // the guard window would let one payment release the resource N times.
      // After eviction a legitimate retry re-enters verification, fails on the
      // consumed nonce, and the rescue path re-authenticates the payload before
      // resolving idempotently - so a lost success response is recoverable
      // without ever trusting the cache alone.
      if (this.cache.isInFlight(key)) {
        // No `payer` on this response: at this point the address is only the
        // client's claim, unverified by any onchain signature check (spec rule 9
        // - echo the payer only once its signature has been independently
        // verified).
        return settleResponse({
          success: false,
          network,
          errorReason: STARKNET_ERROR_REASONS.DUPLICATE_SETTLEMENT,
        });
      }
    }

    // Re-run all verification rules - never trust a prior /verify result.
    // Verification always simulates (the spec's mandatory pre-broadcast check).
    // Settlement phase: the verify-time freshness band is replaced by the
    // minimum-remaining-window check (spec Timeout Mapping).
    const verification = await this.runVerification(payload, requirements, provider, true);
    const parsed = parseOutsideExecution(
      (payload.payload as { outsideExecution?: { typedData?: unknown } } | undefined)
        ?.outsideExecution?.typedData,
    );

    if (!verification.isValid) {
      // Consumed-nonce resolution (spec step 5): if the payment already executed
      // onchain, report success with the landed hash. NONCE_ALREADY_USED is
      // emitted only after verify's signature check; EXPIRED is emitted before
      // it, so a post-eviction retry of an expired-but-landed payload also routes
      // here. rescueLandedTransfer re-confirms authenticity itself, so a forged
      // or expired payload naming a victim's transfer can never rescue-succeed.
      const rescuable =
        verification.invalidReason === STARKNET_ERROR_REASONS.NONCE_ALREADY_USED ||
        verification.invalidReason === STARKNET_ERROR_REASONS.EXPIRED;
      if (rescuable && parsed.ok && isExactStarknetPayload(payload.payload)) {
        const rescueKey = nonceKey(payer, parsed.message.Nonce);
        // The guard must be re-checked HERE, not only at entry: a concurrent
        // request can pass the early gate before the winner holds the guard,
        // then observe the consumed nonce once the winner's broadcast lands.
        // Without this check that straggler would rescue the winner's own
        // settlement and one payment would release the resource twice. When
        // the guard is held by this instance, the settlement is in flight or
        // settled - a repeat is a duplicate, full stop.
        if (this.cache.isInFlight(rescueKey)) {
          return settleResponse({
            success: false,
            network,
            errorReason: STARKNET_ERROR_REASONS.DUPLICATE_SETTLEMENT,
            payer: verification.payer,
          });
        }
        // Only rescue an authorization THIS facilitator actually attempted. A
        // settled SNIP-9 payload is public - signature included, compiled into
        // the settlement transaction's calldata - so without this, anyone who
        // reads the chain could replay a completed payment and be handed a
        // fresh success. Caller binding means only this facilitator (or a
        // replica sharing its feePayer, which needs the shared store) can ever
        // consume the nonce, so no local attempt means this is not a retry.
        // Report what verification actually observed: EXPIRED short-circuits
        // before the onchain nonce read, so claiming nonce_already_used here
        // would assert a consumption this facilitator never checked.
        if (!this.cache.hasAttempted(rescueKey)) {
          return settleResponse({
            success: false,
            network,
            errorReason: verification.invalidReason,
            payer: verification.payer,
          });
        }
        const executedTx = await rescueLandedTransfer(
          provider,
          payer,
          parsed.chainId,
          parsed.message,
          payload.payload.outsideExecution.signature,
          requirements,
          this.cache,
          this.config?.requireL1Finality ?? false,
        );
        if (executedTx) {
          return settleResponse({
            success: true,
            transaction: executedTx,
            network,
            payer,
            amount: requirements.amount,
          });
        }
      }
      return settleResponse({
        success: false,
        network,
        errorReason: verification.invalidReason,
        payer: verification.payer,
      });
    }

    // runVerification guarantees the payload shape and that the typed data parses.
    if (!parsed.ok || !isExactStarknetPayload(payload.payload)) {
      return settleResponse({
        success: false,
        network,
        errorReason: CORE_REASONS.INVALID_PAYLOAD,
        payer,
      });
    }
    const inner = payload.payload;

    const nowSec = Math.floor(Date.now() / 1000);
    this.cache.evictExpired(nowSec);

    // Submit the canonical reconstruction - exactly what the signature was
    // verified against.
    const canonicalTypedData = buildCanonicalOutsideExecutionTypedData(
      parsed.chainId,
      parsed.message,
    );

    const key = nonceKey(payer, parsed.message.Nonce);
    if (this.cache.isInFlight(key)) {
      return settleResponse({
        success: false,
        network,
        errorReason: STARKNET_ERROR_REASONS.DUPLICATE_SETTLEMENT,
        payer,
      });
    }
    // Guard held until the authorization can no longer execute even with
    // sequencer-timestamp lag (spec mitigation step 3).
    this.cache.hold(key, Number(parsed.message["Execute Before"]) + SKEW_MARGIN_SECONDS);

    let transactionHash: string;
    try {
      const result = await this.signer.executeFromOutside(
        { payer, typedData: canonicalTypedData, signature: inner.outsideExecution.signature },
        network,
      );
      transactionHash = result.transactionHash;
      if (!transactionHash) {
        this.cache.release(key); // definitive broadcast failure - allow retries
        return settleResponse({
          success: false,
          network,
          errorReason: CORE_REASONS.UNEXPECTED_SETTLE_ERROR,
          errorMessage: "settlement submission failed",
          payer,
        });
      }
    } catch (error) {
      this.cache.release(key); // definitive broadcast failure - allow retries
      // Log full detail server-side; return a generic message so raw
      // paymaster/RPC internals are not leaked over the wire.
      console.error(
        "[settle] execute_from_outside failed:",
        error instanceof Error ? error.message : error,
      );
      return settleResponse({
        success: false,
        network,
        errorReason: CORE_REASONS.UNEXPECTED_SETTLE_ERROR,
        errorMessage: "settlement submission failed",
        payer,
      });
    }

    // Finality + execution status + actual effect. ACCEPTED_ON_L2 alone is not
    // success (a tx can be accepted and REVERTED), and SUCCEEDED alone is not
    // success either - the receipt MUST show the exact payer → payTo transfer
    // (merchant-truth: the payer's own account could execute differently at
    // settlement than in the verify-time simulation).
    const confirmation = await confirmExecution(
      provider,
      transactionHash,
      payer,
      requirements,
      this.config?.requireL1Finality ?? false,
    );

    if (confirmation.status === "effect-mismatch") {
      // The tx succeeded and consumed the nonce, but did not emit the expected
      // transfer - the authorization is spent, so no retry. The resource server
      // must NOT release the resource.
      return settleResponse({
        success: false,
        network,
        errorReason: CORE_REASONS.INVALID_TRANSACTION_STATE,
        errorMessage: `Transaction ${transactionHash} did not transfer the required amount`,
        payer,
      });
    }

    if (confirmation.status === "reverted") {
      // Our transaction reverted. That rolls back the SNIP-9 nonce, so by
      // itself nothing executed. The only case worth rescuing is a race in
      // which some OTHER transaction executed this same authorization first
      // and ours reverted because the nonce was already gone.
      //
      // rescueLandedTransfer is the authenticated gate: it re-checks the
      // signature and, crucially, that the nonce really IS consumed onchain.
      // Scanning for a matching transfer without that check would credit any
      // unrelated payer -> payTo transfer of the right size to this payment.
      const executedTx = await rescueLandedTransfer(
        provider,
        payer,
        parsed.chainId,
        parsed.message,
        inner.outsideExecution.signature,
        requirements,
        this.cache,
        this.config?.requireL1Finality ?? false,
      );
      if (executedTx && !feltEquals(executedTx, transactionHash)) {
        return settleResponse({
          success: true,
          transaction: executedTx,
          network,
          payer,
          amount: requirements.amount,
        });
      }
      // A revert rolls back the SNIP-9 nonce onchain - the signed authorization
      // is still valid, so allow the client to retry the same payment.
      this.cache.release(key);
      return settleResponse({
        success: false,
        network,
        errorReason: CORE_REASONS.INVALID_TRANSACTION_STATE,
        errorMessage: `Transaction ${transactionHash} reverted`,
        payer,
      });
    }

    if (confirmation.status === "indeterminate") {
      // Broadcast succeeded but confirmation could not be established. The
      // transfer may still land, so this is NON-TERMINAL: surface the tx hash
      // under a distinct settlement_pending code (not a plain failure) and keep
      // the nonce cached so a blind retry cannot double-submit. The caller MUST
      // reconcile the hash onchain before treating the payment as failed. A
      // later retry of the same payload resolves idempotently via
      // findExecutedTransfer / the onchain nonce. Detail is logged server-side,
      // not leaked.
      console.error(
        `[settle] indeterminate confirmation for ${transactionHash}: ${confirmation.detail}`,
      );
      // Built directly (not settleResponse's failure default) so the tx hash
      // survives on a non-terminal, unsuccessful result.
      return {
        success: false,
        transaction: transactionHash,
        network,
        errorReason: STARKNET_ERROR_REASONS.SETTLEMENT_PENDING,
        errorMessage:
          "confirmation pending - reconcile the transaction hash onchain before retrying",
        payer,
      };
    }

    // Bind our own settled tx so it can never later be attributed to a different
    // nonce. A false here means the executor returned a hash already credited to
    // another authorization - one payment about to be counted twice - so it is
    // surfaced rather than silently dropped.
    if (!this.cache.bindTxToNonce(transactionHash, payer, parsed.message.Nonce)) {
      console.error(
        `[settle] refusing to credit ${transactionHash} to a second authorization for ${payer}`,
      );
      return settleResponse({
        success: false,
        network,
        errorReason: CORE_REASONS.UNEXPECTED_SETTLE_ERROR,
        errorMessage: "settlement transaction is already credited to another authorization",
        payer,
      });
    }
    return settleResponse({
      success: true,
      transaction: transactionHash,
      network,
      payer,
      amount: requirements.amount,
    });
  }
}

/**
 * Confirm - safely - that an authorization already executed onchain, and
 * return its transaction hash. Guards the consumed-nonce rescue: because a
 * verify-time rejection (EXPIRED) can precede verify's onchain signature check,
 * this independently re-confirms the payload is authentic (valid signature over
 * the canonical reconstruction) and its nonce is actually consumed before
 * treating any onchain transfer as this payment. Without it, /settle would
 * release a resource for a forged payload naming a victim's recent transfer.
 * Fails closed (null) on any check failure or RPC error.
 *
 * @param provider - The Starknet read provider
 * @param payer - The payer account contract address
 * @param chainId - The chain id felt from the parsed typed data
 * @param message - The parsed OutsideExecution message
 * @param signature - The felt-array signature over the canonical typed data
 * @param requirements - The payment requirements (asset, payTo, amount)
 * @param cache - The instance's settlement bookkeeping, for the replay guard
 * @param requireL1Finality - Require ACCEPTED_ON_L1 on the consuming receipt
 * @returns The consuming transaction hash, or null when nothing safely matched
 */
async function rescueLandedTransfer(
  provider: RpcProvider,
  payer: string,
  chainId: string,
  message: OutsideExecutionMessage,
  signature: string[],
  requirements: PaymentRequirements,
  cache: SettlementCache,
  requireL1Finality: boolean,
): Promise<string | null> {
  try {
    await provider.getClassHashAt(payer, READ_BLOCK); // must be deployed
    const canonical = buildCanonicalOutsideExecutionTypedData(chainId, message);
    const messageHash = snTypedData.getMessageHash(canonical, payer);
    const sig = await provider.callContract(
      {
        contractAddress: payer,
        entrypoint: "is_valid_signature",
        calldata: CallData.compile({ hash: messageHash, signature }),
      },
      READ_BLOCK,
    );
    if (!feltEquals(sig[0], VALID_SIGNATURE_MAGIC)) return null;
    const nonce = await provider.callContract(
      {
        contractAddress: payer,
        entrypoint: "is_valid_outside_execution_nonce",
        calldata: CallData.compile({ nonce: message.Nonce }),
      },
      READ_BLOCK,
    );
    if (feltEquals(nonce[0], "0x1")) return null; // still unused → nothing executed
  } catch {
    return null;
  }
  const executedTx = await findExecutedTransfer(
    provider,
    payer,
    requirements,
    String(message.Nonce),
    requireL1Finality,
  );
  if (!executedTx) return null;
  return cache.bindTxToNonce(executedTx, payer, message.Nonce) ? executedTx : null;
}

/**
 * Best-effort search for the transaction that already executed THIS payment
 * (front-run / retry resolution, spec settlement step 5).
 *
 * The event scan only nominates candidates; nothing it finds is trusted on its
 * own. A candidate is accepted only after it (a) carries this payload's SNIP-9
 * nonce in its calldata, so a different same-amount payment cannot masquerade as
 * this one, and (b) has a receipt showing `execution_status` SUCCEEDED that
 * contains the expected Transfer. Without (b) a transaction still sitting in the
 * pending block - which may yet be dropped - would be reported as a completed
 * payment.
 *
 * Two passes, because no single key filter sees both Transfer layouts. RPC key
 * filters match by POSITION, so the keyed layout's indexed `from`/`to` can be
 * pushed to the node, while the legacy unkeyed layout carries both in `data` and
 * matches only on the selector. A selector-only filter alone would be a
 * correctness bug on an active asset: `starknet_getEvents` returns events in
 * ascending block order from `from_block`, so a bounded page budget would be
 * spent on the OLDEST transfers in the window and never reach this payment.
 *
 * @param provider - The Starknet read provider
 * @param payer - The payer account contract address
 * @param requirements - The payment requirements (asset, payTo, amount)
 * @param outsideExecutionNonce - The SNIP-9 nonce the consuming tx must carry
 * @param requireL1Finality - Require ACCEPTED_ON_L1 on the consuming receipt
 * @returns The consuming transaction hash, or null when none matched
 */
async function findExecutedTransfer(
  provider: RpcProvider,
  payer: string,
  requirements: PaymentRequirements,
  outsideExecutionNonce: string,
  requireL1Finality: boolean,
): Promise<string | null> {
  const transferEventKey = num.toHex(hash.getSelectorFromName("Transfer"));
  try {
    const latest = await provider.getBlockNumber();
    const fromBlock = Math.max(0, latest - RESCUE_SCAN_BLOCKS);

    // Pass 1 - keyed layout (`keys = [selector, from, to]`). The node does the
    // payer/payTo filtering, so the candidate stream is tiny and the whole
    // window fits in the page budget.
    const keyed = await scanForConsumingTx(
      provider,
      requirements,
      payer,
      outsideExecutionNonce,
      requireL1Finality,
      {
        keys: [
          [transferEventKey],
          [num.toHex(BigInt(payer))],
          [num.toHex(BigInt(requirements.payTo))],
        ],
        fromBlock,
      },
    );
    if (keyed) return keyed;

    // Pass 2 - legacy unkeyed layout (`keys = [selector]`), which the filter
    // above structurally cannot match. Only the selector can be pushed down, so
    // this pass is deliberately narrowed to the most recent blocks: a rescued
    // authorization executed inside its own validity window, so the consuming
    // transaction is close to the chain head.
    return await scanForConsumingTx(
      provider,
      requirements,
      payer,
      outsideExecutionNonce,
      requireL1Finality,
      {
        keys: [[transferEventKey]],
        fromBlock: Math.max(0, latest - RESCUE_LEGACY_SCAN_BLOCKS),
      },
    );
  } catch {
    // best-effort only - fall through to the normal failure path
    return null;
  }
}

/**
 * Page one event filter, returning the first candidate that passes every gate.
 *
 * @param provider - The Starknet read provider
 * @param requirements - The payment requirements (asset, payTo, amount)
 * @param payer - The payer account contract address
 * @param outsideExecutionNonce - The SNIP-9 nonce the consuming tx must carry
 * @param requireL1Finality - Require ACCEPTED_ON_L1 on the consuming receipt
 * @param filter - The event filter to page over
 * @param filter.keys - Positional key filter for `starknet_getEvents`
 * @param filter.fromBlock - First block of the scan window
 * @returns The consuming transaction hash, or null when none matched
 */
async function scanForConsumingTx(
  provider: RpcProvider,
  requirements: PaymentRequirements,
  payer: string,
  outsideExecutionNonce: string,
  requireL1Finality: boolean,
  filter: { keys: string[][]; fromBlock: number },
): Promise<string | null> {
  const requiredAmount = BigInt(requirements.amount);
  const nonceFelt = BigInt(outsideExecutionNonce);
  const considered = new Set<string>();
  let continuationToken: string | undefined;

  for (let page = 0; page < RESCUE_SCAN_PAGES; page++) {
    const chunk = await provider.getEvents({
      address: requirements.asset,
      keys: filter.keys,
      from_block: { block_number: filter.fromBlock },
      // Only finalized blocks: a pending transaction can still be dropped, and
      // reporting it as a completed payment would release the resource for a
      // payment that never lands.
      to_block: "latest",
      chunk_size: 100,
      continuation_token: continuationToken,
    });
    for (const event of chunk.events ?? []) {
      const txHash = event.transaction_hash;
      if (!txHash || considered.has(txHash)) continue;
      if (
        !containsExactTransfer(
          [event],
          requirements.asset,
          payer,
          requirements.payTo,
          requiredAmount,
        )
      ) {
        continue;
      }
      considered.add(txHash);
      if (!(await transactionConsumedNonce(provider, txHash, payer, nonceFelt))) continue;
      if (await transactionLandedTransfer(provider, txHash, payer, requirements, requireL1Finality))
        return txHash;
    }
    continuationToken = chunk.continuation_token;
    if (!continuationToken) break;
  }
  return null;
}

/**
 * Confirm a candidate transaction actually completed the payment: its receipt
 * must be FINALIZED (accepted into a block, not merely pending), report
 * `execution_status` SUCCEEDED, and contain the expected Transfer (containment,
 * per settlement step 5 - the transaction was not submitted by this settlement
 * attempt, so its other contents are not ours to constrain).
 *
 * The finality gate is what makes this safe to trust. `execution_status` alone
 * is SUCCEEDED on a pending-block receipt too, and a pending transaction can
 * still be dropped or reorged - reporting one as a completed payment would
 * release the resource for a payment that never lands.
 *
 * @param provider - The Starknet read provider
 * @param txHash - The candidate transaction hash
 * @param payer - The payer account contract address
 * @param requirements - The payment requirements (asset, payTo, amount)
 * @param requireL1Finality - Require ACCEPTED_ON_L1, not merely ACCEPTED_ON_L2
 * @returns True when the receipt proves the payment landed
 */
async function transactionLandedTransfer(
  provider: RpcProvider,
  txHash: string,
  payer: string,
  requirements: PaymentRequirements,
  requireL1Finality: boolean,
): Promise<boolean> {
  try {
    const receipt = await provider.getTransactionReceipt(txHash);
    if (!isFinalized(receipt, requireL1Finality)) return false;
    if (readExecutionStatus(receipt) !== "SUCCEEDED") return false;
    return containsExactTransfer(
      readReceiptEvents(receipt),
      requirements.asset,
      payer,
      requirements.payTo,
      BigInt(requirements.amount),
    );
  } catch {
    return false;
  }
}

/**
 * Whether a receipt describes a transaction that is in a block, rather than one
 * still sitting in the pending block. Fails closed when finality cannot be read.
 *
 * @param receipt - The transaction receipt as returned by starknet.js
 * @param requireL1 - Require settlement on L1, not just acceptance on L2
 * @returns True when the transaction is accepted at the required depth
 */
function isFinalized(receipt: GetTransactionReceiptResponse, requireL1 = false): boolean {
  const direct = receipt as Partial<{ finality_status: string; block_number: number }>;
  const wrapped = receipt as Partial<{
    value: Partial<{ finality_status: string; block_number: number }>;
  }>;
  const finality = direct.finality_status ?? wrapped.value?.finality_status;
  const blockNumber = direct.block_number ?? wrapped.value?.block_number;
  const accepted = requireL1
    ? finality === "ACCEPTED_ON_L1"
    : finality === "ACCEPTED_ON_L2" || finality === "ACCEPTED_ON_L1";
  return accepted && typeof blockNumber === "number";
}

/**
 * Check whether a transaction actually executed THIS payload's authorization:
 * it must call `execute_from_outside_v2` on the payer carrying this SNIP-9
 * nonce, not merely mention the nonce felt somewhere in its calldata.
 *
 * @param provider - The Starknet read provider
 * @param txHash - The candidate transaction hash
 * @param payer - The account the OutsideExecution must have executed on
 * @param nonceFelt - The SNIP-9 nonce as a bigint
 * @returns True when the transaction consumed this authorization
 */
async function transactionConsumedNonce(
  provider: RpcProvider,
  txHash: string,
  payer: string,
  nonceFelt: bigint,
): Promise<boolean> {
  try {
    const tx = await provider.getTransaction(txHash);
    // `in` narrows the TransactionWithHash union without a double cast:
    // only INVOKE variants carry calldata.
    const calldata = "calldata" in tx && Array.isArray(tx.calldata) ? tx.calldata : [];
    return callsExecuteFromOutside(calldata, payer, nonceFelt);
  } catch {
    return false;
  }
}

/**
 * Whether a Cairo-1 multicall calldata contains a call to
 * `execute_from_outside_v2` ON THE PAYER carrying exactly this SNIP-9 nonce.
 *
 * Structural, not a containment scan. The nonce is chosen by whoever built the
 * authorization, so merely asking whether the felt appears somewhere in the
 * calldata proves nothing: a payer can pick a nonce that is guaranteed to occur
 * in an ordinary transfer (the recipient address, the calldata length, `1`) and
 * make an unrelated transaction look like the one that consumed it.
 *
 * The multicall layout is `[calls_len, (to, selector, calldata_len, ...args)*]`
 * and the SNIP-9 v2 args begin `[caller, nonce, ...]`, so relative to the
 * selector: `-1` is the callee and `+3` is the nonce.
 *
 * @param calldata - The transaction's raw calldata felts
 * @param payer - The account the OutsideExecution must have executed on
 * @param nonceFelt - The SNIP-9 nonce as a bigint
 * @returns True when the calldata carries that exact call
 */
function callsExecuteFromOutside(calldata: string[], payer: string, nonceFelt: bigint): boolean {
  for (let i = 1; i + 3 < calldata.length; i++) {
    if (!feltEquals(calldata[i], EXECUTE_FROM_OUTSIDE_V2_SELECTOR)) continue;
    if (!feltEquals(calldata[i - 1], payer)) continue;
    try {
      if (BigInt(calldata[i + 3]) === nonceFelt) return true;
    } catch {
      continue;
    }
  }
  return false;
}

type ConfirmationResult =
  | { status: "succeeded" }
  | { status: "reverted" }
  | { status: "effect-mismatch" }
  | { status: "indeterminate"; detail: string };

/**
 * Wait for finality, then confirm both the execution status and the actual
 * effect. Success requires the transaction to be IN A BLOCK, its
 * `execution_status` to be SUCCEEDED, and its receipt to carry exactly the
 * expected payer → payTo transfer (spec settlement step 6: RPC acceptance or
 * pending status is never sufficient to release the resource).
 *
 * The wait is bounded by a wall-clock deadline rather than by the provider's
 * retry count: starknet.js only consults `retries` on its error path, so a node
 * that keeps answering "still pending" would otherwise hold the request open
 * indefinitely and the non-terminal `settlement_pending` outcome would be
 * unreachable for exactly the stuck transaction it exists to describe.
 *
 * @param provider - The Starknet read provider
 * @param transactionHash - The broadcast settlement transaction hash
 * @param payer - The payer account contract address
 * @param requirements - The payment requirements (asset, payTo, amount)
 * @param requireL1Finality - Whether to wait for ACCEPTED_ON_L1
 * @returns The classified confirmation result
 */
async function confirmExecution(
  provider: RpcProvider,
  transactionHash: string,
  payer: string,
  requirements: PaymentRequirements,
  requireL1Finality: boolean,
): Promise<ConfirmationResult> {
  let lastError = "unknown";
  const successStates: TransactionFinalityStatus[] = requireL1Finality
    ? ["ACCEPTED_ON_L1"]
    : ["ACCEPTED_ON_L2", "ACCEPTED_ON_L1"];
  try {
    await Promise.race([
      provider.waitForTransaction(transactionHash, {
        successStates,
        retryInterval: CONFIRM_RETRY_INTERVAL_MS,
      }),
      deadline(CONFIRM_DEADLINE_MS, "confirmation deadline exceeded"),
    ]);
  } catch (error) {
    lastError = error instanceof Error ? error.message : "waitForTransaction failed";
  }
  // Read the receipt's execution status, retrying transient RPC failures.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const receipt = await provider.getTransactionReceipt(transactionHash);
      const executionStatus = readExecutionStatus(receipt);
      if (executionStatus === "REVERTED") return { status: "reverted" };
      if (executionStatus === "SUCCEEDED") {
        // A SUCCEEDED execution status on a pending-block receipt is not yet a
        // settled payment: require block inclusion (and L1 when configured).
        if (!isFinalized(receipt, requireL1Finality)) {
          lastError = "transaction is not yet in a block";
        } else {
          // Confirm the actual effect: the receipt MUST carry exactly the expected transfer.
          const effect = assertExactTransfer(
            readReceiptEvents(receipt),
            requirements.asset,
            payer,
            requirements.payTo,
            BigInt(requirements.amount),
          );
          return effect.ok ? { status: "succeeded" } : { status: "effect-mismatch" };
        }
      } else {
        lastError = `execution_status=${executionStatus ?? "unknown"}`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : "getTransactionReceipt failed";
    }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 2000));
  }
  return { status: "indeterminate", detail: lastError };
}

/**
 * A promise that rejects once the given budget elapses, used to bound a wait.
 *
 * @param ms - The budget in milliseconds
 * @param message - The rejection message
 * @returns A promise that never resolves and rejects at the deadline
 */
function deadline(ms: number, message: string): Promise<never> {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    // Do not keep the process alive purely for this timer.
    timer.unref?.();
  });
}

/**
 * Read `execution_status` from a receipt. starknet.js returns either the raw
 * receipt or a `{ value }` wrapper depending on the call path, so both shapes
 * are read.
 *
 * @param receipt - The transaction receipt as returned by starknet.js
 * @returns The execution status, or undefined when absent
 */
function readExecutionStatus(receipt: GetTransactionReceiptResponse): string | undefined {
  const direct = receipt as Partial<{ execution_status: string }>;
  const wrapped = receipt as Partial<{ value: Partial<{ execution_status: string }> }>;
  return direct.execution_status ?? wrapped.value?.execution_status;
}

/**
 * Read the event list from a receipt, tolerating the same two shapes as
 * {@link readExecutionStatus}.
 *
 * @param receipt - The transaction receipt as returned by starknet.js
 * @returns The receipt's events, or an empty list when absent
 */
function readReceiptEvents(receipt: GetTransactionReceiptResponse): EventLike[] {
  const direct = receipt as Partial<{ events: EventLike[] }>;
  const wrapped = receipt as Partial<{ value: Partial<{ events: EventLike[] }> }>;
  return direct.events ?? wrapped.value?.events ?? [];
}
