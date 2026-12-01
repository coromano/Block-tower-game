// Solo servidor: nunca importar desde componentes de cliente.
import { AnchorProvider } from "@coral-xyz/anchor";
import { Connection, Keypair, Transaction, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { RPC_URL } from "../config";
import { getProgram } from "../program";

let cached: Keypair | null | undefined;

/**
 * Llave de la `game_authority`: la única que puede liquidar rondas.
 * Se carga desde GAME_AUTHORITY_SECRET_KEY (base58 o arreglo JSON de bytes).
 * No guarda fondos de jugadores; solo necesita un poco de SOL para comisiones de red.
 */
export function gameAuthorityKeypair(): Keypair | null {
  if (cached !== undefined) return cached;
  const raw = process.env.GAME_AUTHORITY_SECRET_KEY?.trim();
  if (!raw) return (cached = null);
  const bytes = raw.startsWith("[") ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw);
  return (cached = Keypair.fromSecretKey(bytes));
}

export function serverProgram() {
  const kp = gameAuthorityKeypair();
  if (!kp) throw new Error("GAME_AUTHORITY_SECRET_KEY no está configurada");
  const connection = new Connection(process.env.SOLANA_RPC_URL || RPC_URL, "confirmed");
  const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => {
    if (tx instanceof VersionedTransaction) tx.sign([kp]);
    else tx.partialSign(kp);
    return tx;
  };
  const wallet = {
    publicKey: kp.publicKey,
    payer: kp,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => sign(tx),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) => txs.map(sign),
  };
  const provider = new AnchorProvider(connection, wallet, { commitment: "confirmed" });
  return { ...getProgram(provider), connection, authority: kp };
}
