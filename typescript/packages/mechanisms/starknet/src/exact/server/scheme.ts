import type {
  AssetAmount,
  Money,
  MoneyParser,
  Network,
  PaymentRequirements,
  Price,
  SchemeNetworkServer,
} from "@x402/core/types";
import { convertToTokenAmount, numberToDecimalString, parseMoneyString } from "@x402/core/utils";
import {
  STARKNET_ADDRESS_REGEX,
  STARKNET_MAINNET_CAIP2,
  STARKNET_SEPOLIA_CAIP2,
  USDC_MAINNET,
  USDC_SEPOLIA,
} from "../../constants";
import { feltEquals } from "../../utils";

/** Circle USDC decimals on both Starknet networks. */
const USDC_DECIMALS = 6;

/** Core's documented fallback when an asset's precision is unknown. */
const DEFAULT_DECIMALS = 6;

/**
 * Default asset a bare `Money` price resolves to, per network. A network with no
 * entry has no default: the caller must supply an explicit `AssetAmount`, rather
 * than silently being priced in some other network's token.
 */
const DEFAULT_USDC: Record<string, string> = {
  [STARKNET_MAINNET_CAIP2]: USDC_MAINNET,
  [STARKNET_SEPOLIA_CAIP2]: USDC_SEPOLIA,
};

/**
 * Starknet server implementation for the Exact payment scheme.
 */
export class ExactStarknetScheme implements SchemeNetworkServer {
  readonly scheme = "exact";
  private moneyParsers: MoneyParser[] = [];

  /**
   * Register a custom money parser in the parser chain.
   *
   * @param parser - Custom function to convert amount to AssetAmount (or null to skip)
   * @returns The service instance for chaining
   */
  registerMoneyParser(parser: MoneyParser): ExactStarknetScheme {
    this.moneyParsers.push(parser);
    return this;
  }

  /**
   * Parses a price into an asset amount.
   *
   * @param price - The price to parse
   * @param network - The network to use
   * @returns Promise that resolves to the parsed asset amount
   */
  async parsePrice(price: Price, network: Network): Promise<AssetAmount> {
    if (typeof price === "object" && price !== null && "amount" in price) {
      if (!price.asset) {
        throw new Error(`Asset address must be specified for AssetAmount on network ${network}`);
      }
      if (!STARKNET_ADDRESS_REGEX.test(price.asset)) {
        throw new Error(`Invalid asset address format: ${price.asset}`);
      }
      return { amount: price.amount, asset: price.asset, extra: price.extra || {} };
    }

    const amount = this.parseMoneyToDecimal(price as Money);

    for (const parser of this.moneyParsers) {
      const result = await parser(amount, network);
      if (result !== null) {
        return result;
      }
    }

    return this.defaultMoneyConversion(amount, network);
  }

  /**
   * Build payment requirements for this scheme/network combination.
   *
   * @param paymentRequirements - The base payment requirements
   * @param supportedKind - The supported kind configuration
   * @param supportedKind.x402Version - The x402 protocol version
   * @param supportedKind.scheme - The payment scheme
   * @param supportedKind.network - The network identifier
   * @param supportedKind.extra - Extra metadata including the required feePayer address
   * @param extensionKeys - Extension keys supported by the facilitator
   * @returns Enhanced payment requirements with feePayer in extra
   */
  enhancePaymentRequirements(
    paymentRequirements: PaymentRequirements,
    supportedKind: {
      x402Version: number;
      scheme: string;
      network: Network;
      extra?: Record<string, unknown>;
    },
    extensionKeys: string[],
  ): Promise<PaymentRequirements> {
    void extensionKeys;

    const extra: Record<string, unknown> = {
      ...paymentRequirements.extra,
      // Taken VERBATIM from the facilitator's /supported entry (spec rule 1).
      // Assigned unconditionally: `extra` is merchant-controlled, and letting a
      // locally configured value survive would let a resource server advertise a
      // feePayer its facilitator cannot settle through - an unspendable 402.
      feePayer: supportedKind.extra?.feePayer,
    };

    return Promise.resolve({ ...paymentRequirements, extra });
  }

  /**
   * Report the decimal precision of an asset, used to convert dollar-format
   * settlement overrides to atomic units. Synchronous by interface contract, so
   * it cannot read `decimals()` onchain: only the known default asset is
   * resolved, and anything else falls back to core's documented default of 6.
   *
   * @param asset - The token contract address
   * @param network - The CAIP-2 network identifier
   * @returns Number of decimal places for the asset
   */
  getAssetDecimals(asset: string, network: Network): number {
    const defaultAsset = DEFAULT_USDC[network];
    if (defaultAsset && feltEquals(asset, defaultAsset)) return USDC_DECIMALS;
    return DEFAULT_DECIMALS;
  }

  /**
   * Parse Money to a decimal number.
   *
   * @param money - The money value to parse
   * @returns Decimal number
   */
  private parseMoneyToDecimal(money: string | number): number {
    if (typeof money === "number") {
      return money;
    }

    return parseMoneyString(money);
  }

  /**
   * Default money conversion to USDC.
   *
   * @param amount - The decimal amount
   * @param network - The network to use
   * @returns The parsed asset amount in USDC
   */
  private defaultMoneyConversion(amount: number, network: Network): AssetAmount {
    const asset = DEFAULT_USDC[network];
    if (!asset) {
      throw new Error(
        `No default asset for network ${network}; specify an explicit AssetAmount price`,
      );
    }
    // Circle USDC has 6 decimals on both Starknet networks.
    const tokenAmount = convertToTokenAmount(numberToDecimalString(amount), USDC_DECIMALS);
    return { amount: tokenAmount, asset, extra: {} };
  }
}
