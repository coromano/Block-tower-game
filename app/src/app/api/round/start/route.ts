import { NextResponse } from "next/server";
import { PublicKey } from "@solana/web3.js";
import { VENTANA_LIQUIDACION } from "@/lib/config";
import { jugadorPda } from "@/lib/program";
import { serverProgram } from "@/lib/server/gameAuthority";
import { roundSeed } from "@/lib/server/seed";
import { ROUND_TICKS, SIM } from "@/lib/sim/towerSim";

/** Si la ronda empieza más tarde que esto, no termina dentro de la ventana de liquidación. */
const MAX_DEMORA_INICIO = VENTANA_LIQUIDACION.max - SIM.ROUND_SECONDS - 10;

export const runtime = "nodejs";

/**
 * Devuelve la semilla de la ronda activa del jugador. La ronda ya se abrió
 * on-chain con `iniciar_ronda` (los bloques ya están descontados), así que
 * conocer la semilla no da ventaja para re-intentar.
 */
export async function POST(req: Request) {
  try {
    const { wallet } = await req.json();
    let user: PublicKey;
    try {
      user = new PublicKey(wallet);
    } catch {
      return NextResponse.json({ error: "Billetera inválida" }, { status: 400 });
    }
    const { accounts } = serverProgram();
    const jugador = await accounts.jugador.fetchNullable(jugadorPda(user));
    if (!jugador?.rondaActiva) return NextResponse.json({ error: "No hay una ronda activa" }, { status: 404 });
    if (Date.now() / 1000 > jugador.rondaInicio.toNumber() + MAX_DEMORA_INICIO) {
      return NextResponse.json({ error: "La ronda venció" }, { status: 410 });
    }
    const rondaId = jugador.rondaId.toString();
    return NextResponse.json({
      rondaId,
      seed: roundSeed(user.toBase58(), rondaId),
      bloques: jugador.rondaBloques.toNumber(),
      roundTicks: ROUND_TICKS,
    });
  } catch (e) {
    console.error("round/start", e);
    return NextResponse.json({ error: "No se pudo iniciar la ronda" }, { status: 500 });
  }
}
