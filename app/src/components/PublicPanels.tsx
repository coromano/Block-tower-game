"use client";
import { useState } from "react";
import { PublicKey } from "@solana/web3.js";
import type { Casino } from "@/hooks/useCasino";
import { CLUSTER, PROGRAM_ID, sol } from "@/lib/config";
import { PREMIOS_TEMPORADA_BPS, VAULT_PDA } from "@/lib/program";

const corto = (k: PublicKey | string) => {
  const s = typeof k === "string" ? k : k.toBase58();
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
};
const explorer = (addr: string) =>
  `https://explorer.solana.com/address/${addr}${CLUSTER === "mainnet-beta" ? "" : `?cluster=${CLUSTER}`}`;

function cuentaRegresiva(seg: number) {
  if (seg <= 0) return "cerrando…";
  const d = Math.floor(seg / 86_400);
  const h = Math.floor((seg % 86_400) / 3600);
  const m = Math.floor((seg % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : `${h}h ${m}m`;
}

/** Jackpot y ranking de la temporada. */
export function TemporadaPanel({ casino, yo }: { casino: Casino; yo?: string }) {
  const { config, temporada, bolsas, ahora } = casino;
  if (!config || !temporada) return null;
  const top = temporada.top.filter((p) => !p.jugador.equals(PublicKey.default));
  return (
    <div className="bg-gray-900 border border-fuchsia-600/60 p-4 rounded-xl shadow-lg">
      <div className="flex justify-between items-baseline mb-1">
        <h2 className="text-sm font-bold text-fuchsia-400 uppercase">💎 Jackpot</h2>
        <span className="font-mono font-bold text-fuchsia-300">{sol(bolsas.jackpot).toFixed(4)} SOL</span>
      </div>
      <p className="text-[10px] text-gray-400 mb-3">
        Supera <b className="text-white">{config.jackpotPuntaje.toString()} pts</b> en una ronda y te llevas el{" "}
        {config.jackpotPagoBps / 100}%. Crece con cada compra mientras nadie lo logre.
      </p>
      <div className="flex justify-between items-baseline border-t border-gray-700 pt-2">
        <h2 className="text-sm font-bold text-yellow-400 uppercase">🏁 Temporada {temporada.id.toString()}</h2>
        <span className="text-[10px] text-gray-400">{cuentaRegresiva(temporada.fin.toNumber() - ahora)}</span>
      </div>
      <p className="text-[10px] text-gray-400 mb-2">
        Bolsa: <b className="text-yellow-300">{sol(bolsas.temporada).toFixed(4)} SOL</b> para el top 10 (mejor ronda de cada
        uno).
      </p>
      <ol className="space-y-1">
        {top.length === 0 && <li className="text-[10px] text-gray-500 italic">Nadie ha jugado esta temporada todavía.</li>}
        {top.map((p, i) => (
          <li
            key={p.jugador.toBase58()}
            className={`flex justify-between text-xs rounded px-2 py-1 ${p.jugador.toBase58() === yo ? "bg-yellow-900/40" : "bg-gray-800"}`}
          >
            <span>
              <b className="text-gray-500 mr-1">#{i + 1}</b>
              {p.jugador.toBase58() === yo ? "TÚ" : corto(p.jugador)}
            </span>
            <span className="font-mono">
              {p.puntaje.toString()} · <span className="text-yellow-400">{PREMIOS_TEMPORADA_BPS[i] / 100}%</span>
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Todo lo necesario para auditar la bóveda, a la vista de cualquier jugador. */
export function TransparenciaPanel({ casino, notify }: { casino: Casino; notify: (m: string) => void }) {
  const { config, bolsas, vaultLamports, upgradeAuthority, ahora } = casino;
  const [busy, setBusy] = useState(false);
  if (!config) return null;
  const eta = config.propuestaEta.toNumber();
  const filas: [string, string, string?][] = [
    ["Programa", corto(PROGRAM_ID), explorer(PROGRAM_ID.toBase58())],
    ["Vault", corto(VAULT_PDA), explorer(VAULT_PDA.toBase58())],
    ["Actualizaciones", upgradeAuthority ? corto(upgradeAuthority) : "INMUTABLE ✅", upgradeAuthority ? explorer(upgradeAuthority.toBase58()) : undefined],
    ["Admin", corto(config.admin), explorer(config.admin.toBase58())],
    ["Servidor", corto(config.gameAuthority), explorer(config.gameAuthority.toBase58())],
    ["Timelock", `${config.timelockSeg.toNumber() / 3600} h`],
  ];
  return (
    <div className="bg-gray-900 border border-gray-700 p-4 rounded-xl shadow-lg">
      <h2 className="text-sm font-bold text-cyan-400 uppercase mb-2">🔍 Transparencia</h2>
      <div className="grid grid-cols-2 gap-1 text-[10px] font-mono mb-2">
        <span className="text-gray-400">Total en vault</span>
        <span className="text-right">{sol(vaultLamports).toFixed(4)}</span>
        <span className="text-gray-400">Reserva (goteando)</span>
        <span className="text-right">{sol(bolsas.reserva).toFixed(4)}</span>
        <span className="text-gray-400">Liberado p/ premios</span>
        <span className="text-right text-green-400">{sol(bolsas.liberado).toFixed(4)}</span>
        <span className="text-gray-400">Jackpot</span>
        <span className="text-right">{sol(bolsas.jackpot).toFixed(4)}</span>
        <span className="text-gray-400">Temporada</span>
        <span className="text-right">{sol(bolsas.temporada).toFixed(4)}</span>
        <span className="text-gray-400">Debido a jugadores</span>
        <span className="text-right">{sol(bolsas.pendiente).toFixed(4)}</span>
      </div>
      <p className="text-[10px] text-gray-500 mb-2">
        Goteo: {config.goteoBpsHora / 100}% de la reserva por hora. El admin no tiene forma de retirar fondos.
      </p>
      <div className="space-y-0.5 text-[10px] font-mono border-t border-gray-700 pt-2">
        {filas.map(([k, v, href]) => (
          <div key={k} className="flex justify-between">
            <span className="text-gray-400">{k}</span>
            {href ? (
              <a href={href} target="_blank" rel="noreferrer" className="text-cyan-300 hover:underline">
                {v}
              </a>
            ) : (
              <span>{v}</span>
            )}
          </div>
        ))}
      </div>
      {config.propuesta && (
        <div className="mt-2 p-2 rounded border border-amber-600/60 bg-amber-900/20 text-[10px]">
          ⚠️ Cambio de configuración propuesto. Se puede aplicar{" "}
          {ahora >= eta ? "ya" : `en ${Math.ceil((eta - ahora) / 60)} min`}.
          {ahora >= eta && (
            <button
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await casino.aplicarConfig();
                  notify("Configuración aplicada");
                } catch (e) {
                  notify("Error: " + (e instanceof Error ? e.message : String(e)));
                } finally {
                  setBusy(false);
                }
              }}
              className="block w-full mt-1 py-1 border border-amber-500 rounded font-bold disabled:opacity-50"
            >
              APLICAR (cualquiera puede)
            </button>
          )}
        </div>
      )}
    </div>
  );
}
