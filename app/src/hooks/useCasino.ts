"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AnchorProvider, BN } from "@coral-xyz/anchor";
import { useAnchorWallet, useConnection } from "@solana/wallet-adapter-react";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import {
  CONFIG_PDA,
  ConfigAccount,
  ConfigParams,
  JugadorAccount,
  PROGRAM_DATA_PDA,
  TEMPORADA_PDA,
  TemporadaAccount,
  VAULT_PDA,
  calcularBolsas,
  getProgram,
  jugadorPda,
} from "@/lib/program";

const REFRESH_MS = 20_000;
const sp = SystemProgram.programId;

/** Lee la upgrade authority del programa (ProgramData: tag u32, slot u64, Option<Pubkey>). */
function upgradeAuthority(data: Buffer | undefined): PublicKey | null {
  if (!data || data.length < 45 || data[12] !== 1) return null;
  return new PublicKey(data.subarray(13, 45));
}

/** Estado on-chain del casino + acciones de jugador y de administración. */
export function useCasino() {
  const { connection } = useConnection();
  const wallet = useAnchorWallet();

  const [config, setConfig] = useState<ConfigAccount | null>(null);
  const [temporada, setTemporada] = useState<TemporadaAccount | null>(null);
  const [jugador, setJugador] = useState<JugadorAccount | null>(null);
  const [vaultLamports, setVaultLamports] = useState(0);
  const [rent, setRent] = useState(890_880);
  const [upgradeAuth, setUpgradeAuth] = useState<PublicKey | null>(null);
  const [cargado, setCargado] = useState(false);
  const [programaOk, setProgramaOk] = useState(true);
  const [ahora, setAhora] = useState(() => Math.floor(Date.now() / 1000));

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
      const [cfg, temp, vault, info, pdata, r] = await Promise.all([
        ro.accounts.config.fetchNullable(CONFIG_PDA),
        ro.accounts.temporada.fetchNullable(TEMPORADA_PDA),
        connection.getBalance(VAULT_PDA),
        connection.getAccountInfo(ro.program.programId),
        connection.getAccountInfo(PROGRAM_DATA_PDA),
        connection.getMinimumBalanceForRentExemption(0),
      ]);
      setConfig(cfg);
      setTemporada(temp);
      setVaultLamports(vault);
      setRent(r);
      setProgramaOk(Boolean(info?.executable));
      setUpgradeAuth(upgradeAuthority(pdata?.data));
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

  // Reloj para mostrar el goteo y las cuentas regresivas en vivo.
  useEffect(() => {
    const id = setInterval(() => setAhora(Math.floor(Date.now() / 1000)), 5_000);
    return () => clearInterval(id);
  }, []);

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
              .accountsPartial({ jugador: jugadorKey, user, systemProgram: sp })
              .instruction(),
          ];
      return ro.program.methods
        .comprarBloques(new BN(cantidad))
        .accountsPartial({ config: CONFIG_PDA, vault: VAULT_PDA, jugador: jugadorKey, user, feeWallet: config.feeWallet, systemProgram: sp })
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
        .accountsPartial({ config: CONFIG_PDA, vault: VAULT_PDA, jugador: jugadorPda(user), user, systemProgram: sp })
        .rpc();
    });

  const fondearPozo = (lamports: number) =>
    run(async () => {
      const donante = needWallet();
      return ro.program.methods
        .fondearPozo(new BN(lamports))
        .accountsPartial({ config: CONFIG_PDA, vault: VAULT_PDA, donante, systemProgram: sp })
        .rpc();
    });

  // --- Administración (sin retiros: solo parámetros con timelock y pausa) ---
  const inicializar = (params: ConfigParams, timelockSeg: number) =>
    run(async () => {
      const admin = needWallet();
      return ro.program.methods
        .inicializar(params, new BN(timelockSeg))
        .accountsPartial({
          config: CONFIG_PDA,
          temporada: TEMPORADA_PDA,
          vault: VAULT_PDA,
          admin,
          program: ro.program.programId,
          programData: PROGRAM_DATA_PDA,
          systemProgram: sp,
        })
        .rpc();
    });

  const proponerConfig = (params: ConfigParams) =>
    run(async () => {
      const admin = needWallet();
      return ro.program.methods.proponerConfig(params).accountsPartial({ config: CONFIG_PDA, admin }).rpc();
    });

  const cancelarPropuesta = () =>
    run(async () => {
      const admin = needWallet();
      return ro.program.methods.cancelarPropuesta().accountsPartial({ config: CONFIG_PDA, admin }).rpc();
    });

  const aplicarConfig = () =>
    run(async () => ro.program.methods.aplicarConfig().accountsPartial({ config: CONFIG_PDA }).rpc());

  const pausar = (pausado: boolean) =>
    run(async () => {
      const admin = needWallet();
      return ro.program.methods.pausar(pausado).accountsPartial({ config: CONFIG_PDA, admin }).rpc();
    });

  const me = wallet?.publicKey;
  return {
    cargado,
    programaOk,
    config,
    temporada,
    jugador,
    vaultLamports,
    ahora,
    bolsas: calcularBolsas(config, vaultLamports, rent, ahora),
    esAdmin: Boolean(me && config?.admin.equals(me)),
    esUpgradeAuthority: Boolean(me && upgradeAuth?.equals(me)),
    upgradeAuthority: upgradeAuth,
    refresh,
    comprarBloques,
    iniciarRonda,
    reclamar,
    fondearPozo,
    inicializar,
    proponerConfig,
    cancelarPropuesta,
    aplicarConfig,
    pausar,
  };
}

export type Casino = ReturnType<typeof useCasino>;
