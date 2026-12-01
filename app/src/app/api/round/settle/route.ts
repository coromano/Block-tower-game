import { NextResponse } from "next/server";
import { BN } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { VENTANA_LIQUIDACION, settleMessage } from "@/lib/config";
import { CONFIG_PDA, VAULT_PDA, jugadorPda, pozoLibre } from "@/lib/program";
import { serverProgram } from "@/lib/server/gameAuthority";
import { dropsHash, roundSeed } from "@/lib/server/seed";
import { replayRound, validateDrops } from "@/lib/sim/towerSim";
import { scoreRound } from "@/lib/skill";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Liquida una ronda: repite la partida en el servidor con la semilla de la
 * ronda y los lanzamientos del jugador, calcula el puntaje de habilidad y
 * acredita el premio on-chain. El cliente nunca informa su propio puntaje.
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

    const { program, accounts, connection, authority } = serverProgram();
    const jugadorKey = jugadorPda(user);
    const [config, jugador, vaultLamports, rent] = await Promise.all([
      accounts.config.fetchNullable(CONFIG_PDA),
      accounts.jugador.fetchNullable(jugadorKey),
      connection.getBalance(VAULT_PDA),
      connection.getMinimumBalanceForRentExemption(0),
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

    const bloques = jugador.rondaBloques.toNumber();
    if (drops.length > bloques) {
      return NextResponse.json({ error: "Lanzaste más bloques de los comprometidos" }, { status: 400 });
    }

    const precio = config.precioBloque.toNumber();
    const result = scoreRound(replayRound(roundSeed(user.toBase58(), rondaId), drops), precio);

    // Mismos topes que aplica el contrato, para no enviar transacciones que fallen.
    const topeMult = Math.floor((precio * bloques * config.maxMultiplicadorBps) / 10_000);
    const topePozo = Math.floor((pozoLibre(vaultLamports, rent, config) * config.maxPayoutBps) / 10_000);
    const premio = Math.max(0, Math.min(result.payoutLamports, topeMult, topePozo));

    const signature = await program.methods
      .liquidarPartida(new BN(rondaId), new BN(result.score), new BN(premio))
      .accountsPartial({
        config: CONFIG_PDA,
        vault: VAULT_PDA,
        jugador: jugadorKey,
        gameAuthority: authority.publicKey,
      })
      .rpc();

    return NextResponse.json({
      signature,
      score: result.score,
      premioLamports: premio,
      premioCalculado: result.payoutLamports,
      limitadoPorPozo: premio < result.payoutLamports,
      blocks: result.blocks,
    });
  } catch (e) {
    console.error("round/settle", e);
    const msg = e instanceof Error ? e.message : "Error desconocido";
    return NextResponse.json({ error: `No se pudo liquidar: ${msg}` }, { status: 500 });
  }
}
