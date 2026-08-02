import { NextResponse } from "next/server";

/**
 * Starknet endpoint requiring payment (proxy middleware)
 */
export const runtime = "nodejs";

export async function GET() {
  return NextResponse.json({
    message: "Protected Starknet endpoint accessed successfully",
    timestamp: new Date().toISOString(),
  });
}
