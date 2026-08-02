import { describe, it, expect, vi } from "vitest";
import { ExactStarknetScheme as ExactStarknetClient } from "../../src/exact/client/scheme";
import { ExactStarknetScheme as ExactStarknetFacilitator } from "../../src/exact/facilitator/scheme";
import { ExactStarknetScheme as ExactStarknetServer } from "../../src/exact/server/scheme";
import {
  STARKNET_MAINNET_CAIP2,
  STARKNET_SEPOLIA_CAIP2,
  STARKNET_ADDRESS_REGEX,
  CHAIN_IDS,
  USDC_MAINNET,
  USDC_SEPOLIA,
  ANY_CALLER,
  STARKNET_ERROR_REASONS,
  getStarknetChainId,
  getStarknetRpcUrl,
  feltEquals,
  parseU256,
  isValidStarknetAddress,
  parseAmount,
  amountStringEquals,
  chainIdSafeToFelt,
  parseOutsideExecution,
  buildCanonicalOutsideExecutionTypedData,
  buildTransferCall,
  chainIdToFelt,
} from "../../src/index";
import type { PaymentRequirements } from "@x402/core/types";
import type { FacilitatorStarknetSigner } from "../../src/signer";

const FEE_PAYER = "0x0000000000000000000000000000000000000000000000000000000000000123";

function mockFacilitatorSigner(addresses: string[]): FacilitatorStarknetSigner {
  return {
    getAddresses: () => addresses,
    executeFromOutside: vi.fn(async () => ({ transactionHash: "0xabc" })),
  };
}

describe("@x402/starknet", () => {
  describe("exports", () => {
    it("should export the three scheme classes", () => {
      expect(ExactStarknetClient).toBeDefined();
      expect(ExactStarknetFacilitator).toBeDefined();
      expect(ExactStarknetServer).toBeDefined();
    });

    it("should export constants", () => {
      expect(STARKNET_MAINNET_CAIP2).toBe("starknet:SN_MAIN");
      expect(STARKNET_SEPOLIA_CAIP2).toBe("starknet:SN_SEPOLIA");
      expect(STARKNET_ADDRESS_REGEX).toBeDefined();
      expect(CHAIN_IDS[STARKNET_MAINNET_CAIP2]).toBe("0x534e5f4d41494e");
      expect(USDC_MAINNET).toBeDefined();
      expect(USDC_SEPOLIA).toBeDefined();
      expect(ANY_CALLER).toBe("0x414e595f43414c4c4552");
      expect(STARKNET_ERROR_REASONS.INVALID_CALLER).toBe("invalid_exact_starknet_payload_caller");
    });

    it("should export network helper functions", () => {
      expect(getStarknetChainId).toBeDefined();
      expect(getStarknetRpcUrl).toBeDefined();
    });

    it("should export low-level utility functions", () => {
      expect(feltEquals).toBeDefined();
      expect(parseU256).toBeDefined();
      expect(isValidStarknetAddress).toBeDefined();
      expect(parseAmount).toBeDefined();
      expect(amountStringEquals).toBeDefined();
      expect(chainIdSafeToFelt).toBeDefined();
    });

    it("should export typed-data helpers", () => {
      expect(parseOutsideExecution).toBeDefined();
      expect(buildCanonicalOutsideExecutionTypedData).toBeDefined();
      expect(buildTransferCall).toBeDefined();
      expect(chainIdToFelt).toBeDefined();
    });
  });

  describe("ExactStarknetServer", () => {
    it("should have scheme property set to exact", () => {
      const server = new ExactStarknetServer();
      expect(server.scheme).toBe("exact");
    });
  });

  describe("ExactStarknetClient", () => {
    it("should have scheme property set to exact", () => {
      const client = new ExactStarknetClient({
        address: "0x1",
        signMessage: () => ["0x1", "0x2"],
      });
      expect(client.scheme).toBe("exact");
    });
  });

  describe("ExactStarknetFacilitator", () => {
    it("should return the announced feePayer in getExtra", () => {
      const facilitator = new ExactStarknetFacilitator(mockFacilitatorSigner([FEE_PAYER]));
      const extra = facilitator.getExtra(STARKNET_SEPOLIA_CAIP2);
      expect(extra).toBeDefined();
      expect(extra?.feePayer).toBe(FEE_PAYER);
    });

    it("should refuse construction when no signer addresses exist", () => {
      expect(() => new ExactStarknetFacilitator(mockFacilitatorSigner([]))).toThrow(
        /must announce at least one feePayer/,
      );
    });

    it("should return all signer addresses in getSigners", () => {
      const facilitator = new ExactStarknetFacilitator(mockFacilitatorSigner([FEE_PAYER, "0x456"]));
      expect(facilitator.getSigners(STARKNET_SEPOLIA_CAIP2)).toEqual([FEE_PAYER, "0x456"]);
    });
  });

  describe("ExactStarknetServer enhancePaymentRequirements", () => {
    const baseRequirements: PaymentRequirements = {
      scheme: "exact",
      network: STARKNET_SEPOLIA_CAIP2,
      asset: USDC_SEPOLIA,
      amount: "1000",
      payTo: "0x456",
      maxTimeoutSeconds: 3600,
    };

    it("should add feePayer from supportedKind.extra", async () => {
      const server = new ExactStarknetServer();
      const enhanced = await server.enhancePaymentRequirements(
        baseRequirements,
        {
          x402Version: 2,
          scheme: "exact",
          network: STARKNET_SEPOLIA_CAIP2,
          extra: { feePayer: FEE_PAYER },
        },
        [],
      );
      expect(enhanced.extra?.feePayer).toBe(FEE_PAYER);
    });

    it("should not add feePayer when supportedKind.extra has none", async () => {
      const server = new ExactStarknetServer();
      const enhanced = await server.enhancePaymentRequirements(
        baseRequirements,
        {
          x402Version: 2,
          scheme: "exact",
          network: STARKNET_SEPOLIA_CAIP2,
          extra: {},
        },
        [],
      );
      expect(enhanced.extra?.feePayer).toBeUndefined();
    });
  });
});
