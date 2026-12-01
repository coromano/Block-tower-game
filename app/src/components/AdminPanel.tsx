"use client";
import { useEffect, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import type { Casino, ConfigForm } from "@/hooks/useCasino";
import { lamports, sol } from "@/lib/config";
import { VAULT_PDA } from "@/lib/program";

const input = "w-full bg-gray-800 border border-gray-600 rounded px-2 py-1 text-white text-xs font-mono";
const label = "text-[10px] text-gray-400 block mt-2";

/**
 * Panel del dueño del casino. La billetera que inicializa el juego queda como
 * admin: puede cambiar parámetros, sembrar el pozo y retirar ganancias de la
 * casa (nunca el dinero que se les debe a los jugadores).
 */
export default function AdminPanel({ casino, notify }: { casino: Casino; notify: (m: string) => void }) {
  const { publicKey } = useWallet();
  const { config, esAdmin } = casino;
  const [form, setForm] = useState<ConfigForm | null>(null);
  const [montoSol, setMontoSol] = useState("1");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (config) {
      setForm({
        gameAuthority: config.gameAuthority.toBase58(),
        feeWallet: config.feeWallet.toBase58(),
        feeBps: config.feeBps,
        precioLamports: config.precioBloque.toNumber(),
        maxPayoutBps: config.maxPayoutBps,
        maxMultiplicadorBps: config.maxMultiplicadorBps,
        pausado: config.pausado,
      });
      return;
    }
    if (!publicKey) return;
    fetch("/api/status")
      .then((r) => r.json())
      .catch(() => ({}))
      .then((s: { gameAuthority?: string | null }) =>
        setForm({
          gameAuthority: s.gameAuthority ?? "",
          feeWallet: publicKey.toBase58(),
          feeBps: 100,
          precioLamports: lamports(0.01),
          maxPayoutBps: 1_000,
          maxMultiplicadorBps: 30_000,
          pausado: false,
        }),
      );
  }, [config, publicKey]);

  if (!publicKey || !form || (config && !esAdmin)) return null;

  const act = async (fn: () => Promise<string>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      notify(ok);
    } catch (e) {
      notify("Error: " + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };
  const set = <K extends keyof ConfigForm>(k: K, v: ConfigForm[K]) => setForm({ ...form, [k]: v });

  return (
    <div className="bg-gray-900 border border-amber-500/60 p-4 rounded-xl shadow-lg">
      <h2 className="text-sm font-bold text-amber-400 uppercase mb-1">👑 Tesorería (admin)</h2>
      {!config ? (
        <p className="text-[10px] text-gray-400">
          El juego aún no está inicializado. La billetera conectada quedará como admin del vault.
        </p>
      ) : (
        <div className="text-[10px] text-gray-400 space-y-0.5 font-mono">
          <div>Vault: {VAULT_PDA.toBase58().slice(0, 8)}…</div>
          <div>Balance: {sol(casino.vaultLamports).toFixed(4)} SOL</div>
          <div>Debido a jugadores: {sol(config.totalPendiente.toNumber()).toFixed(4)} SOL</div>
          <div>Libre (casa): {sol(casino.pozoLibre).toFixed(4)} SOL</div>
        </div>
      )}

      <label className={label}>Autoridad del juego (servidor)</label>
      <input className={input} value={form.gameAuthority} onChange={(e) => set("gameAuthority", e.target.value.trim())} />
      <label className={label}>Billetera de comisiones</label>
      <input className={input} value={form.feeWallet} onChange={(e) => set("feeWallet", e.target.value.trim())} />
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className={label}>Precio bloque (SOL)</label>
          <input
            className={input}
            type="number"
            step="0.001"
            value={sol(form.precioLamports)}
            onChange={(e) => set("precioLamports", lamports(parseFloat(e.target.value) || 0))}
          />
        </div>
        <div>
          <label className={label}>Comisión (%)</label>
          <input
            className={input}
            type="number"
            step="0.5"
            max="10"
            value={form.feeBps / 100}
            onChange={(e) => set("feeBps", Math.round((parseFloat(e.target.value) || 0) * 100))}
          />
        </div>
        <div>
          <label className={label}>Máx. por ronda (% pozo)</label>
          <input
            className={input}
            type="number"
            max="20"
            value={form.maxPayoutBps / 100}
            onChange={(e) => set("maxPayoutBps", Math.round((parseFloat(e.target.value) || 0) * 100))}
          />
        </div>
        <div>
          <label className={label}>Multiplicador máx. (x)</label>
          <input
            className={input}
            type="number"
            step="0.5"
            max="5"
            value={form.maxMultiplicadorBps / 10_000}
            onChange={(e) => set("maxMultiplicadorBps", Math.round((parseFloat(e.target.value) || 0) * 10_000))}
          />
        </div>
      </div>
      {config && (
        <label className="flex items-center gap-2 text-[10px] text-gray-300 mt-2">
          <input type="checkbox" checked={form.pausado} onChange={(e) => set("pausado", e.target.checked)} />
          Pausar compras y rondas nuevas
        </label>
      )}
      <button
        disabled={busy}
        onClick={() =>
          config
            ? act(() => casino.actualizarConfig(form), "Configuración actualizada")
            : act(() => casino.inicializar(form), "¡Casino inicializado! Ahora siembra el pozo.")
        }
        className="w-full mt-3 py-2 bg-amber-600 hover:bg-amber-500 disabled:opacity-50 rounded text-xs font-bold text-black"
      >
        {config ? "GUARDAR CONFIGURACIÓN" : "INICIALIZAR CASINO"}
      </button>

      {config && (
        <>
          <label className={label}>Monto (SOL)</label>
          <input className={input} type="number" step="0.1" value={montoSol} onChange={(e) => setMontoSol(e.target.value)} />
          <div className="grid grid-cols-2 gap-2 mt-2">
            <button
              disabled={busy}
              onClick={() => act(() => casino.fondearPozo(lamports(parseFloat(montoSol) || 0)), "Pozo fondeado")}
              className="py-2 bg-green-700 hover:bg-green-600 disabled:opacity-50 rounded text-[10px] font-bold"
            >
              FONDEAR POZO
            </button>
            <button
              disabled={busy}
              onClick={() => act(() => casino.retirarCasa(lamports(parseFloat(montoSol) || 0)), "Retiro realizado")}
              className="py-2 border border-red-500 text-red-400 hover:bg-red-900/20 disabled:opacity-50 rounded text-[10px] font-bold"
            >
              RETIRAR GANANCIA
            </button>
          </div>
        </>
      )}
    </div>
  );
}
