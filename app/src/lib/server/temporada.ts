// Solo servidor: cierra la temporada vencida (cualquiera puede hacerlo; el
// servidor lo hace automáticamente antes de liquidar para que no se trabe).
import { PublicKey } from "@solana/web3.js";
import { CONFIG_PDA, TEMPORADA_PDA, TemporadaAccount, jugadorPda } from "../program";
import { serverProgram } from "./gameAuthority";

export async function cerrarTemporadaSiVencio(
  sp: ReturnType<typeof serverProgram>,
  temporada: TemporadaAccount | null,
): Promise<string | null> {
  if (!temporada || Date.now() / 1000 < temporada.fin.toNumber()) return null;
  const top = temporada.top.filter((p) => !p.jugador.equals(PublicKey.default));
  return sp.program.methods
    .cerrarTemporada()
    .accountsPartial({ config: CONFIG_PDA, temporada: TEMPORADA_PDA })
    .remainingAccounts(top.map((p) => ({ pubkey: jugadorPda(p.jugador), isSigner: false, isWritable: true })))
    .rpc();
}
