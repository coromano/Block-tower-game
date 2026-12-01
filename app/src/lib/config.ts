import { PublicKey } from "@solana/web3.js";
import idlJson from "./idl.json";

export const RPC_URL = process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
export const CLUSTER = process.env.NEXT_PUBLIC_SOLANA_CLUSTER || "devnet";
export const PROGRAM_ID = new PublicKey(process.env.NEXT_PUBLIC_PROGRAM_ID?.trim() || idlJson.address);
export const LAMPORTS_PER_SOL = 1_000_000_000;

/** Mensaje que la llave de sesión de la ronda firma para entregar las jugadas. */
export function settleMessage(wallet: string, rondaId: string, dropsHash: string) {
  return `Block Tower - liquidar ronda #${rondaId}\nBilletera: ${wallet}\nJugadas: ${dropsHash}`;
}

/** Una ronda sin liquidar vence a los 3 min (igual que RONDA_EXPIRA_SEG on-chain). */
export const RONDA_EXPIRA_SEG = 180;
/**
 * Ventana (segundos desde que la ronda se abrió on-chain) en la que el servidor
 * acepta liquidarla. Es más corta que dos rondas seguidas: no alcanza el tiempo
 * para jugar una ronda, recargar y repetirla sabiendo qué eventos vienen.
 */
export const VENTANA_LIQUIDACION = { min: 50, max: 95 };

export const sol = (lamports: number) => lamports / LAMPORTS_PER_SOL;
export const lamports = (sol: number) => Math.round(sol * LAMPORTS_PER_SOL);
