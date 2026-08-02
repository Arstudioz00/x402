import { STARKNET_ADDRESS_REGEX } from "./constants";
import { chainIdToFelt } from "./typed-data";

/**
 * Compares two felt values numerically. Starknet addresses have no canonical
 * padding or case, so string comparison is unsafe.
 *
 * @param a - First felt value
 * @param b - Second felt value
 * @returns True when the two values are numerically equal
 */
export function feltEquals(a: string | number | bigint, b: string | number | bigint): boolean {
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
}

/**
 * Parses a Cairo u256 returned as `[low, high]` felts into a bigint.
 *
 * @param result - The `[low, high]` felt array
 * @returns The combined u256 value, or 0 when malformed
 */
export function parseU256(result: string[]): bigint {
  if (!result || result.length < 2) return 0n;
  return BigInt(result[0]) + (BigInt(result[1]) << 128n);
}

/**
 * Validates a Starknet address: a 0x-prefixed felt of 1 to 64 hex digits.
 *
 * @param address - The address to validate
 * @returns True when the address is well-formed
 */
export function isValidStarknetAddress(address: string): boolean {
  if (!address || typeof address !== "string") return false;
  // Single source of truth, shared with the client scheme: an un-prefixed hex
  // string is not an address, and accepting one here let the two layers
  // disagree about the same value.
  return STARKNET_ADDRESS_REGEX.test(address);
}

/**
 * Parses a base-10 atomic-unit amount string. Rejects hex, octal, binary, and
 * whitespace.
 *
 * @param amount - The amount string
 * @returns The amount as a bigint
 */
export function parseAmount(amount: string): bigint {
  if (typeof amount !== "string" || !/^[0-9]+$/.test(amount)) {
    throw new Error("amount must be a base-10 integer string");
  }
  return BigInt(amount);
}

/**
 * Compares two base-10 amount strings numerically. Returns false if either is
 * malformed.
 *
 * @param a - First amount string
 * @param b - Second amount string
 * @returns True when the two amounts are numerically equal
 */
export function amountStringEquals(a: string, b: string): boolean {
  if (!/^[0-9]+$/.test(a) || !/^[0-9]+$/.test(b)) return false;
  return BigInt(a) === BigInt(b);
}

/**
 * Resolves a chainId to its felt value, returning -1 on any parse failure so
 * callers can compare without throwing.
 *
 * @param chainId - The chain id as hex, decimal, or short string
 * @returns The chain id felt value, or -1 when unparseable
 */
export function chainIdSafeToFelt(chainId: string): bigint {
  try {
    return chainIdToFelt(chainId);
  } catch {
    return -1n;
  }
}
