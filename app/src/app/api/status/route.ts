import { NextResponse } from "next/server";
import { gameAuthorityKeypair } from "@/lib/server/gameAuthority";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Indica si el servidor de rondas está configurado y cuál es su llave pública. */
export async function GET() {
  let gameAuthority: string | null = null;
  try {
    gameAuthority = gameAuthorityKeypair()?.publicKey.toBase58() ?? null;
  } catch {
    gameAuthority = null;
  }
  const sessions = (process.env.SESSION_SECRET?.length ?? 0) >= 32;
  return NextResponse.json({ gameAuthority, ready: Boolean(gameAuthority && sessions) });
}
