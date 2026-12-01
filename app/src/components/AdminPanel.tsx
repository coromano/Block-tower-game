"use client";
import { useEffect, useState } from "react";
import { BN } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { useWallet } from "@solana/wallet-adapter-react";
import type { Casino } from "@/hooks/useCasino";
import { lamports, sol } from "@/lib/config";
import type { ConfigParams } from "@/lib/program";

const input = "w-full bg-gray-800 border border-gray-600 rounded px-2 py-1 text-white text-xs font-mono";
const label = "text-[10px] text-gray-400 block mt-2";

/** Formulario en unidades humanas (SOL, %, horas). */
type Form = {
  admin: string;
  gameAuthority: string;
  feeWallet: string;
  feePct: number;
  precioSol: number;
  maxMult: number;
  goteoPctHora: number;
  jackpotPct: number;
  jackpotPagoPct: number;
  jackpotPuntaje: number;
  temporadaPct: number;
  temporadaDias: number;
  rachaPuntaje: number;
  rachaBonoPct: number;
  rachaMax: number;
};

const pct = (bps: number) => bps / 100;
const toBps = (p: number) => Math.round(p * 100);

function fromParams(p: ConfigParams): Form {
  return {
    admin: p.admin.toBase58(),
    gameAuthority: p.gameAuthority.toBase58(),
    feeWallet: p.feeWallet.toBase58(),
    feePct: pct(p.feeBps),
    precioSol: sol(p.precioBloque.toNumber()),
    maxMult: p.maxMultiplicadorBps / 10_000,
    goteoPctHora: pct(p.goteoBpsHora),
    jackpotPct: pct(p.jackpotBps),
    jackpotPagoPct: pct(p.jackpotPagoBps),
    jackpotPuntaje: p.jackpotPuntaje.toNumber(),
    temporadaPct: pct(p.temporadaBps),
    temporadaDias: p.temporadaDuracion.toNumber() / 86_400,
    rachaPuntaje: p.rachaPuntajeMin.toNumber(),
    rachaBonoPct: pct(p.rachaBonoBps),
    rachaMax: p.rachaMax,
  };
}

function toParams(f: Form): ConfigParams {
  return {
    admin: new PublicKey(f.admin),
    gameAuthority: new PublicKey(f.gameAuthority),
    feeWallet: new PublicKey(f.feeWallet),
    feeBps: toBps(f.feePct),
    precioBloque: new BN(lamports(f.precioSol)),
    maxMultiplicadorBps: Math.round(f.maxMult * 10_000),
    goteoBpsHora: toBps(f.goteoPctHora),
    jackpotBps: toBps(f.jackpotPct),
    jackpotPagoBps: toBps(f.jackpotPagoPct),
    jackpotPuntaje: new BN(f.jackpotPuntaje),
    temporadaBps: toBps(f.temporadaPct),
    temporadaDuracion: new BN(Math.round(f.temporadaDias * 86_400)),
    rachaPuntajeMin: new BN(f.rachaPuntaje),
    rachaBonoBps: toBps(f.rachaBonoPct),
    rachaMax: f.rachaMax,
  };
}

const CAMPOS: [keyof Form, string, number?][] = [
  ["precioSol", "Precio bloque (SOL)", 0.001],
  ["feePct", "Comisión (%, máx 10)", 0.5],
  ["maxMult", "Premio máx. por ronda (x apuesta)", 0.5],
  ["goteoPctHora", "Goteo de la reserva (%/hora, máx 5)", 0.1],
  ["jackpotPct", "Compra → jackpot (%)", 1],
  ["jackpotPagoPct", "Jackpot pagado al ganar (%)", 5],
  ["jackpotPuntaje", "Puntaje para el jackpot", 50],
  ["temporadaPct", "Compra → temporada (%)", 1],
  ["temporadaDias", "Duración temporada (días)", 1],
  ["rachaPuntaje", "Puntaje mínimo de racha", 50],
  ["rachaBonoPct", "Bono por racha (% por nivel)", 5],
  ["rachaMax", "Racha máxima", 1],
];

/**
 * Panel del admin. No existe ningún botón de retiro: el contrato no lo permite.
 * El admin solo puede proponer cambios (que esperan el timelock a la vista de
 * todos), pausar compras en una emergencia y donar al pozo.
 */
export default function AdminPanel({ casino, notify }: { casino: Casino; notify: (m: string) => void }) {
  const { publicKey } = useWallet();
  const { config, esAdmin, esUpgradeAuthority } = casino;
  const [form, setForm] = useState<Form | null>(null);
  const [timelockHoras, setTimelockHoras] = useState(24);
  const [montoSol, setMontoSol] = useState("1");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (config) return setForm(fromParams(config));
    if (!publicKey) return;
    fetch("/api/status")
      .then((r) => r.json())
      .catch(() => ({}))
      .then((s: { gameAuthority?: string | null }) =>
        setForm({
          admin: publicKey.toBase58(),
          gameAuthority: s.gameAuthority ?? "",
          feeWallet: publicKey.toBase58(),
          feePct: 1,
          precioSol: 0.01,
          maxMult: 3,
          goteoPctHora: 1,
          jackpotPct: 10,
          jackpotPagoPct: 50,
          jackpotPuntaje: 2000,
          temporadaPct: 10,
          temporadaDias: 7,
          rachaPuntaje: 800,
          rachaBonoPct: 20,
          rachaMax: 5,
        }),
      );
  }, [config, publicKey]);

  const puedeInicializar = !config && esUpgradeAuthority;
  if (!publicKey || !form || (!esAdmin && !puedeInicializar)) return null;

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
  const set = (k: keyof Form, v: string) =>
    setForm({ ...form, [k]: typeof form[k] === "number" ? parseFloat(v) || 0 : v.trim() });

  return (
    <div className="bg-gray-900 border border-amber-500/60 p-4 rounded-xl shadow-lg">
      <h2 className="text-sm font-bold text-amber-400 uppercase mb-1">👑 Administración</h2>
      <p className="text-[10px] text-gray-400 mb-2">
        El admin <b>no puede retirar fondos</b>. Los cambios esperan{" "}
        {config ? `${config.timelockSeg.toNumber() / 3600} h` : "el timelock"} antes de aplicarse, a la vista de todos.
      </p>

      {config && (
        <div className="flex gap-2 mb-2">
          <button
            disabled={busy}
            onClick={() => act(() => casino.pausar(!config.pausado), config.pausado ? "Juego reanudado" : "Juego pausado")}
            className="flex-1 py-1.5 rounded text-[10px] font-bold border border-amber-500 text-amber-300 disabled:opacity-50"
          >
            {config.pausado ? "▶ REANUDAR" : "⏸ PAUSAR COMPRAS"}
          </button>
        </div>
      )}

      <details open={!config}>
        <summary className="text-xs text-gray-300 cursor-pointer">
          {config ? "Proponer cambio de configuración" : "Inicializar el casino"}
        </summary>
        {(["admin", "gameAuthority", "feeWallet"] as const).map((k) => (
          <div key={k}>
            <label className={label}>
              {k === "admin" ? "Admin (ideal: multisig Squads)" : k === "gameAuthority" ? "Autoridad del juego (servidor)" : "Billetera de comisiones"}
            </label>
            <input className={input} value={form[k]} onChange={(e) => set(k, e.target.value)} />
          </div>
        ))}
        <div className="grid grid-cols-2 gap-x-2">
          {CAMPOS.map(([k, l, step]) => (
            <div key={k}>
              <label className={label}>{l}</label>
              <input className={input} type="number" step={step} value={form[k]} onChange={(e) => set(k, e.target.value)} />
            </div>
          ))}
          {!config && (
            <div>
              <label className={label}>Timelock (horas, mín 1, fijo)</label>
              <input className={input} type="number" min={1} value={timelockHoras} onChange={(e) => setTimelockHoras(parseFloat(e.target.value) || 1)} />
            </div>
          )}
        </div>
        <button
          disabled={busy}
          onClick={() =>
            config
              ? act(() => casino.proponerConfig(toParams(form)), "Cambio propuesto: se podrá aplicar cuando venza el timelock")
              : act(() => casino.inicializar(toParams(form), Math.round(timelockHoras * 3600)), "¡Casino inicializado! Ahora siembra el pozo.")
          }
          className="w-full mt-3 py-2 bg-amber-600 hover:bg-amber-500 disabled:opacity-50 rounded text-xs font-bold text-black"
        >
          {config ? "PROPONER CAMBIO" : "INICIALIZAR CASINO"}
        </button>
        {config?.propuesta && (
          <button
            disabled={busy}
            onClick={() => act(() => casino.cancelarPropuesta(), "Propuesta cancelada")}
            className="w-full mt-2 py-1.5 border border-gray-500 text-gray-300 rounded text-[10px] font-bold disabled:opacity-50"
          >
            CANCELAR PROPUESTA PENDIENTE
          </button>
        )}
      </details>

      {config && (
        <>
          <label className={label}>Donar a la reserva (SOL) — sale solo como premios</label>
          <div className="flex gap-2">
            <input className={input} type="number" step="0.1" value={montoSol} onChange={(e) => setMontoSol(e.target.value)} />
            <button
              disabled={busy}
              onClick={() => act(() => casino.fondearPozo(lamports(parseFloat(montoSol) || 0)), "Pozo fondeado")}
              className="px-3 bg-green-700 hover:bg-green-600 disabled:opacity-50 rounded text-[10px] font-bold"
            >
              FONDEAR
            </button>
          </div>
        </>
      )}
    </div>
  );
}
