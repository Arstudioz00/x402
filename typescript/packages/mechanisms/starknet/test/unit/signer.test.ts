import { describe, expect, it } from "vitest";

import { toFacilitatorStarknetPaymasterSigner } from "../../src/signer";

const FORWARDER = "0x04a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f";
const RELAYER = "0x02eb0b878df018f7b9f722b7af6496f084b246597014d2886332ac2945431bf8";

describe("toFacilitatorStarknetPaymasterSigner", () => {
  it("refuses a config with no feePayer address to announce", () => {
    expect(() =>
      toFacilitatorStarknetPaymasterSigner({
        feePayerAddresses: [],
        paymasterUrl: "https://sepolia.paymaster.example",
      }),
    ).toThrow(/feePayer/);
  });

  it("announces the configured feePayers without exposing internal state", () => {
    const signer = toFacilitatorStarknetPaymasterSigner({
      feePayerAddresses: [FORWARDER],
      paymasterUrl: "https://sepolia.paymaster.example",
    });
    const announced = signer.getAddresses();
    expect(announced).toEqual([FORWARDER]);
    // A caller mutating the returned array must not alter what is announced.
    announced.push("0xdead");
    expect(signer.getAddresses()).toEqual([FORWARDER]);
  });

  // The announced forwarder is a contract that can never sign a transaction, so
  // the /supported signers map must carry the relayers when known - and nothing
  // at all otherwise, rather than an address that will never appear as sender.
  it("advertises relayers, not the forwarder, as settlement signers", () => {
    const withRelayers = toFacilitatorStarknetPaymasterSigner({
      feePayerAddresses: [FORWARDER],
      paymasterUrl: "https://sepolia.paymaster.example",
      relayerAddresses: [RELAYER],
    });
    expect(withRelayers.getSettlementSigners?.()).toEqual([RELAYER]);

    const withoutRelayers = toFacilitatorStarknetPaymasterSigner({
      feePayerAddresses: [FORWARDER],
      paymasterUrl: "https://sepolia.paymaster.example",
    });
    expect(withoutRelayers.getSettlementSigners?.()).toEqual([]);
  });
});
