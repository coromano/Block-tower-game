"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AnchorProvider, BN } from "@coral-xyz/anchor";
import { useAnchorWallet, useConnection } from "@solana/wallet-adapter-react";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import {
  CONFIG_PDA,
  ConfigAccount,
  JugadorAccount,
  VAULT_PDA,
  getProgram,
  jugadorPda,
  pozoLibre,
} from "@/lib/program";

export type ConfigForm = {
  gameAuthority: string;
  feeWallet: string;
  feeBps: number;
  precioLamports: number;
  maxPayoutBps: number;
  maxMultiplicadorBps: number;
  pausado: boolean;
};

const REFRESH_MS = 20_000;

/** Estado on-chain del casino + acciones (comprar, jugar, reclamar, admin). */
export function useCasino() {
  const { connection } = useConnection();
  const wallet = useAnchorWallet();

  const [config, setConfig] = useState<ConfigAccount | null>(null);
  const [jugador, setJugador] = useState<JugadorAccount | null>(null);
  const [vaultLamports, setVaultLamports] = useState(0);
  const [rent, setRent] = useState(890_880);
  const [cargado, setCargado] = useState(false);
  const [programaOk, setProgramaOk] = useState(true);

  // Lecturas sin billetera: un provider de solo lectura alcanza.
  const ro = useMemo(() => {
    const dummy = {
      publicKey: PublicKey.default,
      signTransaction: async <T,>(t: T) => t,
      signAllTransactions: async <T,>(t: T[]) => t,
    };
    return getProgram(new AnchorProvider(connection, wallet ?? dummy, { commitment: "confirmed" }));
  }, [connection, wallet]);

  const refresh = useCallback(async () => {
    try {
      const [cfg, vault, info, r] = await Promise.all([
        ro.accounts.config.fetchNullable(CONFIG_PDA),
        connection.getBalance(VAULT_PDA),
        connection.getAccountInfo(ro.program.programId),
        connection.getMinimumBalanceForRentExemption(0),
      ]);
      setConfig(cfg);
      setVaultLamports(vault);
      setRent(r);
      setProgramaOk(Boolean(info?.executable));
      setJugador(wallet ? await ro.accounts.jugador.fetchNullable(jugadorPda(wallet.publicKey)) : null);
    } catch (e) {
      console.warn("No se pudo leer el estado on-chain", e);
    } finally {
      setCargado(true);
    }
  }, [ro, connection, wallet]);

  useEffect(() => {
    refresh();
    const id = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, REFRESH_MS);
    return () => clearInterval(id);
  }, [refresh]);

  const run = useCallback(
    async (fn: () => Promise<string>) => {
      const sig = await fn();
      await refresh();
      return sig;
    },
    [refresh],
  );

  const needWallet = () => {
    if (!wallet) throw new Error("Conecta tu billetera");
    return wallet.publicKey;
  };

  /** Compra bloques; si la cuenta de jugador no existe la crea en la misma transacción. */
  const comprarBloques = (cantidad: number) =>
    run(async () => {
      const user = needWallet();
      if (!config) throw new Error("El juego no está inicializado");
      const jugadorKey = jugadorPda(user);
      const pre = jugador
        ? []
        : [
            await ro.program.methods
              .inicializarJugador()
              .accountsPartial({ jugador: jugadorKey, user, systemProgram: SystemProgram.programId })
              .instruction(),
          ];
      return ro.program.methods
        .comprarBloques(new BN(cantidad))
        .accountsPartial({
          config: CONFIG_PDA,
          vault: VAULT_PDA,
          jugador: jugadorKey,
          user,
          feeWallet: config.feeWallet,
          systemProgram: SystemProgram.programId,
        })
        .preInstructions(pre)
        .rpc();
    });

  const iniciarRonda = (bloques: number, claveSesion: PublicKey) =>
    run(async () => {
      const user = needWallet();
      return ro.program.methods
        .iniciarRonda(new BN(bloques), claveSesion)
        .accountsPartial({ config: CONFIG_PDA, jugador: jugadorPda(user), user })
        .rpc();
    });

  const reclamar = () =>
    run(async () => {
      const user = needWallet();
      return ro.program.methods
        .reclamar()
        .accountsPartial({
          config: CONFIG_PDA,
          vault: VAULT_PDA,
          jugador: jugadorPda(user),
          user,
          systemProgram: SystemProgram.programId,
        })
        .rpc();
    });

  // --- Admin ---
  const toParams = (f: ConfigForm) => ({
    gameAuthority: new PublicKey(f.gameAuthority),
    feeWallet: new PublicKey(f.feeWallet),
    feeBps: f.feeBps,
    precioBloque: new BN(f.precioLamports),
    maxPayoutBps: f.maxPayoutBps,
    maxMultiplicadorBps: f.maxMultiplicadorBps,
    pausado: f.pausado,
  });

  const inicializar = (f: ConfigForm) =>
    run(async () => {
      const admin = needWallet();
      return ro.program.methods
        .inicializar(toParams(f))
        .accountsPartial({ config: CONFIG_PDA, vault: VAULT_PDA, admin, systemProgram: SystemProgram.programId })
        .rpc();
    });

  const actualizarConfig = (f: ConfigForm) =>
    run(async () => {
      const admin = needWallet();
      return ro.program.methods.actualizarConfig(toParams(f)).accountsPartial({ config: CONFIG_PDA, admin }).rpc();
    });

  const fondearPozo = (lamports: number) =>
    run(async () => {
      const donante = needWallet();
      return ro.program.methods
        .fondearPozo(new BN(lamports))
        .accountsPartial({ config: CONFIG_PDA, vault: VAULT_PDA, donante, systemProgram: SystemProgram.programId })
        .rpc();
    });

  const retirarCasa = (lamports: number) =>
    run(async () => {
      const admin = needWallet();
      return ro.program.methods
        .retirarCasa(new BN(lamports))
        .accountsPartial({ config: CONFIG_PDA, vault: VAULT_PDA, admin, systemProgram: SystemProgram.programId })
        .rpc();
    });

  const esAdmin = Boolean(wallet && config && config.admin.equals(wallet.publicKey));

  return {
    cargado,
    programaOk,
    config,
    jugador,
    vaultLamports,
    pozoLibre: pozoLibre(vaultLamports, rent, config),
    esAdmin,
    refresh,
    comprarBloques,
    iniciarRonda,
    reclamar,
    inicializar,
    actualizarConfig,
    fondearPozo,
    retirarCasa,
  };
}

export type Casino = ReturnType<typeof useCasino>;
