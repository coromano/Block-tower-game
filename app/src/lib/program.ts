import { AnchorProvider, BN, Idl, Program } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import idlJson from "./idl.json";
import { PROGRAM_ID } from "./config";

export const IDL = { ...idlJson, address: PROGRAM_ID.toBase58() } as Idl;

const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
export const CONFIG_PDA = pda(Buffer.from("config"));
export const VAULT_PDA = pda(Buffer.from("vault"));
export const TEMPORADA_PDA = pda(Buffer.from("temporada"));
export const jugadorPda = (user: PublicKey) => pda(Buffer.from("player"), user.toBuffer());
export const BPF_UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const PROGRAM_DATA_PDA = PublicKey.findProgramAddressSync([PROGRAM_ID.toBuffer()], BPF_UPGRADEABLE_LOADER)[0];

/** Mismo reparto que PREMIOS_TEMPORADA_BPS en el contrato. */
export const PREMIOS_TEMPORADA_BPS = [3000, 2000, 1200, 1000, 800, 600, 500, 400, 300, 200];

export type ConfigParams = {
  admin: PublicKey;
  gameAuthority: PublicKey;
  feeWallet: PublicKey;
  feeBps: number;
  precioBloque: BN;
  maxMultiplicadorBps: number;
  goteoBpsHora: number;
  jackpotBps: number;
  jackpotPagoBps: number;
  jackpotPuntaje: BN;
  temporadaBps: number;
  temporadaDuracion: BN;
  rachaPuntajeMin: BN;
  rachaBonoBps: number;
  rachaMax: number;
};

export type ConfigAccount = ConfigParams & {
  pausado: boolean;
  timelockSeg: BN;
  propuesta: ConfigParams | null;
  propuestaEta: BN;
  totalPendiente: BN;
  liberado: BN;
  jackpot: BN;
  bolsaTemporada: BN;
  ultimoGoteo: BN;
};

export type TemporadaAccount = {
  id: BN;
  fin: BN;
  top: { jugador: PublicKey; puntaje: BN }[];
};

export type JugadorAccount = {
  authority: PublicKey;
  creditos: BN;
  pendiente: BN;
  totalInvertido: BN;
  totalGanado: BN;
  recordPuntaje: BN;
  partidas: BN;
  racha: number;
  rondaId: BN;
  rondaBloques: BN;
  rondaInicio: BN;
  rondaClave: PublicKey;
  rondaSemilla: number;
  rondaActiva: boolean;
};

type Fetcher<T> = { fetchNullable(k: PublicKey): Promise<T | null> };
type Accounts = {
  config: Fetcher<ConfigAccount>;
  jugador: Fetcher<JugadorAccount>;
  temporada: Fetcher<TemporadaAccount>;
};

export function getProgram(provider: AnchorProvider) {
  const program = new Program(IDL, provider);
  return { program, accounts: program.account as unknown as Accounts };
}

export type Bolsas = {
  reserva: number;
  liberado: number;
  jackpot: number;
  temporada: number;
  pendiente: number;
};

/**
 * Estado de las bolsas del vault "ahora", incluyendo el goteo acumulado desde
 * la última transacción (misma fórmula que `gotear` en el contrato).
 */
export function calcularBolsas(c: ConfigAccount | null, vaultLamports: number, renta: number, ahoraSeg: number): Bolsas {
  if (!c) return { reserva: Math.max(0, vaultLamports - renta), liberado: 0, jackpot: 0, temporada: 0, pendiente: 0 };
  const pendiente = c.totalPendiente.toNumber();
  const jackpot = c.jackpot.toNumber();
  const temporada = c.bolsaTemporada.toNumber();
  let liberado = c.liberado.toNumber();
  let reserva = Math.max(0, vaultLamports - renta - pendiente - liberado - jackpot - temporada);
  const dt = Math.max(0, ahoraSeg - c.ultimoGoteo.toNumber());
  const goteo = Math.min(reserva, Math.floor((reserva * c.goteoBpsHora * dt) / (3600 * 10_000)));
  liberado += goteo;
  reserva -= goteo;
  return { reserva, liberado, jackpot, temporada, pendiente };
}
