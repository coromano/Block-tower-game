import { NextResponse } from "next/server";
import { BN } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { VENTANA_LIQUIDACION, settleMessage } from "@/lib/config";
import { CONFIG_PDA, TEMPORADA_PDA, VAULT_PDA, jugadorPda } from "@/lib/program";
import { serverProgram } from "@/lib/server/gameAuthority";
import { dropsHash } from "@/lib/server/drops";
import { cerrarTemporadaSiVencio } from "@/lib/server/temporada";
import { replayRound, validateDrops } from "@/lib/sim/towerSim";
import { scoreRound } from "@/lib/skill";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Liquida una ronda: repite la partida con la semilla on-chain y las jugadas
 * del jugador, calcula puntaje y premio base, y los envía al contrato junto
 * con las jugadas (quedan públicas para auditoría). El contrato aplica la
 * racha, los topes, el jackpot y el ranking de temporada.
 */
export async function POST(req: Request) {
  try {
    const body = await req.json();
    let user: PublicKey;
    try {
      user = new PublicKey(body?.wallet);
    } catch {
      return NextResponse.json({ error: "Billetera inválida" }, { status: 400 });
    }
    const rondaId = String(body?.rondaId ?? "");
    const drops = validateDrops(body?.drops);
    if (typeof drops === "string") return NextResponse.json({ error: drops }, { status: 400 });

    const sp = serverProgram();
    const { program, accounts, authority } = sp;
    const jugadorKey = jugadorPda(user);
    const [config, jugador, temporada] = await Promise.all([
      accounts.config.fetchNullable(CONFIG_PDA),
      accounts.jugador.fetchNullable(jugadorKey),
      accounts.temporada.fetchNullable(TEMPORADA_PDA),
    ]);
    if (!config) return NextResponse.json({ error: "El juego no está inicializado" }, { status: 503 });
    if (!config.gameAuthority.equals(authority.publicKey)) {
      return NextResponse.json({ error: "La llave del servidor no coincide con la config" }, { status: 503 });
    }
    if (!jugador?.rondaActiva || jugador.rondaId.toString() !== rondaId) {
      return NextResponse.json({ error: "La ronda no está activa o ya fue liquidada" }, { status: 409 });
    }

    // Solo quien abrió la ronda (y tiene su llave de sesión) puede entregar las jugadas.
    const msg = new TextEncoder().encode(settleMessage(user.toBase58(), rondaId, dropsHash(drops)));
    let firmaOk = false;
    try {
      firmaOk = nacl.sign.detached.verify(msg, bs58.decode(String(body?.signature)), jugador.rondaClave.toBytes());
    } catch {
      firmaOk = false;
    }
    if (!firmaOk) return NextResponse.json({ error: "Firma de sesión inválida" }, { status: 401 });

    const transcurrido = Date.now() / 1000 - jugador.rondaInicio.toNumber();
    if (transcurrido < VENTANA_LIQUIDACION.min) {
      return NextResponse.json({ error: "La ronda todavía no termina" }, { status: 425 });
    }
    if (transcurrido > VENTANA_LIQUIDACION.max) {
      return NextResponse.json({ error: "La ronda se entregó demasiado tarde y venció" }, { status: 410 });
    }
    if (drops.length > jugador.rondaBloques.toNumber()) {
      return NextResponse.json({ error: "Lanzaste más bloques de los comprometidos" }, { status: 400 });
    }

    try {
      await cerrarTemporadaSiVencio(sp, temporada);
    } catch (e) {
      console.warn("No se pudo cerrar la temporada", e);
    }

    const result = scoreRound(replayRound(jugador.rondaSemilla, drops), config.precioBloque.toNumber());
    const signature = await program.methods
      .liquidarPartida(new BN(rondaId), new BN(result.score), new BN(result.payoutLamports), drops)
      .accountsPartial({
        config: CONFIG_PDA,
        temporada: TEMPORADA_PDA,
        vault: VAULT_PDA,
        jugador: jugadorKey,
        gameAuthority: authority.publicKey,
      })
      .rpc();

    const despues = await accounts.jugador.fetchNullable(jugadorKey);
    const ganado = (despues?.pendiente.toNumber() ?? 0) - jugador.pendiente.toNumber();
    return NextResponse.json({
      signature,
      score: result.score,
      premioLamports: ganado,
      premioBase: result.payoutLamports,
      racha: despues?.racha ?? 0,
      jackpot: result.score >= config.jackpotPuntaje.toNumber(),
      blocks: result.blocks,
    });
  } catch (e) {
    console.error("round/settle", e);
    const msg = e instanceof Error ? e.message : "Error desconocido";
    return NextResponse.json({ error: `No se pudo liquidar: ${msg}` }, { status: 500 });
  }
}
