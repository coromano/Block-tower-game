import { AnchorProvider, BN, Idl, Program } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import idlJson from "./idl.json";
import { PROGRAM_ID } from "./config";

export const IDL = { ...idlJson, address: PROGRAM_ID.toBase58() } as Idl;

export const CONFIG_PDA = PublicKey.findProgramAddressSync([Buffer.from("config")], PROGRAM_ID)[0];
export const VAULT_PDA = PublicKey.findProgramAddressSync([Buffer.from("vault")], PROGRAM_ID)[0];
export const jugadorPda = (user: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("player"), user.toBuffer()], PROGRAM_ID)[0];

export type ConfigAccount = {
  admin: PublicKey;
  gameAuthority: PublicKey;
  feeWallet: PublicKey;
  feeBps: number;
  precioBloque: BN;
  maxPayoutBps: number;
  maxMultiplicadorBps: number;
  totalPendiente: BN;
  pausado: boolean;
};

export type JugadorAccount = {
  authority: PublicKey;
  creditos: BN;
  pendiente: BN;
  totalInvertido: BN;
  totalGanado: BN;
  recordPuntaje: BN;
  partidas: BN;
  rondaId: BN;
  rondaBloques: BN;
  rondaInicio: BN;
  rondaClave: PublicKey;
  rondaActiva: boolean;
};

// Anchor genera los nombres de cuentas a partir del IDL; tipamos lo justo.
type Accounts = {
  config: { fetchNullable(k: PublicKey): Promise<ConfigAccount | null> };
  jugador: { fetchNullable(k: PublicKey): Promise<JugadorAccount | null> };
};

export function getProgram(provider: AnchorProvider) {
  const program = new Program(IDL, provider);
  return { program, accounts: program.account as unknown as Accounts };
}

/** Saldo del vault que no se le debe a nadie (lo que se puede repartir). */
export function pozoLibre(vaultLamports: number, rentLamports: number, config: ConfigAccount | null) {
  const pendiente = config ? config.totalPendiente.toNumber() : 0;
  return Math.max(0, vaultLamports - rentLamports - pendiente);
}
