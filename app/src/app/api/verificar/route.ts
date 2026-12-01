import { NextResponse } from "next/server";
import { BorshCoder, EventParser } from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import { RPC_URL } from "@/lib/config";
import { IDL } from "@/lib/program";
import { replayRound } from "@/lib/sim/towerSim";
import { scoreRound } from "@/lib/skill";

export const runtime = "nodejs";

/**
 * Auditoría pública: dada la firma de una liquidación, lee de la blockchain la
 * semilla y las jugadas, repite la ronda y compara con lo que se pagó.
 * GET /api/verificar?tx=<firma>
 */
export async function GET(req: Request) {
  const tx = new URL(req.url).searchParams.get("tx");
  if (!tx) return NextResponse.json({ error: "Falta ?tx=<firma>" }, { status: 400 });
  try {
    const conn = new Connection(process.env.SOLANA_RPC_URL || RPC_URL, "confirmed");
    const t = await conn.getTransaction(tx, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    if (!t) return NextResponse.json({ error: "Transacción no encontrada" }, { status: 404 });

    const coder = new BorshCoder(IDL);
    const keys = t.transaction.message.getAccountKeys().staticAccountKeys;
    const ix = t.transaction.message.compiledInstructions
      .filter((i) => keys[i.programIdIndex].toBase58() === IDL.address)
      .map((i) => coder.instruction.decode(Buffer.from(i.data)))
      .find((d) => d?.name === "liquidar_partida");
    if (!ix) return NextResponse.json({ error: "La transacción no es una liquidación" }, { status: 400 });

    const evento = [...new EventParser(new PublicKey(IDL.address), coder).parseLogs(t.meta?.logMessages ?? [])].find(
      (e) => e.name === "PartidaLiquidada",
    );
    if (!evento) return NextResponse.json({ error: "No se encontró el evento de la ronda" }, { status: 400 });

    const data = ix.data as { puntaje: { toString(): string }; premio_base: { toString(): string }; jugadas: { t: number; x: number }[] };
    const ev = evento.data as Record<string, { toString(): string }>;
    const semilla = Number(ev.semilla.toString());
    const repetido = scoreRound(replayRound(semilla, data.jugadas), Number(ev.precio_bloque.toString()));
    const puntajeOk = repetido.score === Number(data.puntaje.toString());
    const premioOk = String(repetido.payoutLamports) === data.premio_base.toString();
    return NextResponse.json({
      verificado: puntajeOk && premioOk,
      tx,
      jugador: ev.jugador.toString(),
      semilla,
      jugadas: data.jugadas.length,
      puntajeDeclarado: Number(data.puntaje.toString()),
      puntajeRepetido: repetido.score,
      puntajeOk,
      premioBaseDeclarado: data.premio_base.toString(),
      premioBaseRepetido: String(repetido.payoutLamports),
      premioPagado: ev.premio.toString(),
      premioJackpot: ev.premio_jackpot.toString(),
      racha: ev.racha.toString(),
    });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
