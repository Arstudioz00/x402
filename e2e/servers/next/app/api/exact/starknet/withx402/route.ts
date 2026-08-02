import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import {
  server,
  STARKNET_PAYEE_ADDRESS,
  STARKNET_NETWORK,
  STARKNET_ASSET,
  STARKNET_DEFAULT_ASSET,
  STARKNET_AMOUNT,
} from "@/proxy";

/**
 * Handler for the protected endpoint
 */
const handler = async (_: NextRequest) => {
  return NextResponse.json({
    message: "Protected Starknet endpoint accessed successfully (withX402)",
    timestamp: new Date().toISOString(),
  });
};

/**
 * Protected Starknet endpoint using withX402 wrapper
 * Only exported if STARKNET_PAYEE_ADDRESS is configured
 */
export const GET = STARKNET_PAYEE_ADDRESS
  ? withX402(
      handler,
      {
        accepts: {
          payTo: STARKNET_PAYEE_ADDRESS,
          scheme: "exact",
          price: {
            amount: STARKNET_AMOUNT || "1000",
            asset: STARKNET_ASSET || STARKNET_DEFAULT_ASSET,
          },
          network: STARKNET_NETWORK,
        },
        extensions: {
          ...declareDiscoveryExtension({
            output: {
              example: {
                message: "Protected Starknet endpoint accessed successfully (withX402)",
                timestamp: "2024-01-01T00:00:00Z",
              },
              schema: {
                properties: {
                  message: { type: "string" },
                  timestamp: { type: "string" },
                },
                required: ["message", "timestamp"],
              },
            },
          }),
        },
      },
      server,
    )
  : async () => {
      return NextResponse.json({ error: "Starknet not configured" }, { status: 503 });
    };
