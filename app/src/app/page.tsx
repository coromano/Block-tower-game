"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import nacl from "tweetnacl";
import bs58 from "bs58";
import type { BloqueVivo, GameRef, Skin } from "@/components/GameCanvas";
import AdminPanel from "@/components/AdminPanel";
import { TemporadaPanel, TransparenciaPanel } from "@/components/PublicPanels";
import ChatBox from "@/components/ChatBox";
import { useCasino } from "@/hooks/useCasino";
import { useAmbientAudio } from "@/hooks/useAmbientAudio";
import { CLUSTER, settleMessage, sol } from "@/lib/config";
import { ROUND_TICKS, SIM, SimEvent, ZONE_WIDTH } from "@/lib/sim/towerSim";
import { scoreRound } from "@/lib/skill";

const WalletMultiButton = dynamic(
  async () => (await import("@solana/wallet-adapter-react-ui")).WalletMultiButton,
  { ssr: false },
);
// Matter.js y el canvas solo existen en el navegador.
const GameCanvas = dynamic(() => import("@/components/GameCanvas"), {
  ssr: false,
  loading: () => (
    <div className="w-full aspect-[12/7] rounded-xl border-4 border-purple-500 bg-gray-900 animate-pulse" />
  ),
});

const SHOW_DEV_TOOLS = process.env.NODE_ENV !== "production" || process.env.NEXT_PUBLIC_SHOW_DEV_TOOLS === "true";
const EVENT_LABEL: Record<Exclude<SimEvent, "pop">, string> = {
  quake: "TERREMOTO 🌍",
  hole: "AGUJERO NEGRO ⚫",
  fire: "FUEGO 🔥",
  trap: "SE ROMPE EL PISO 🕳️",
};

type Ronda = { rondaId: string; bloques: number; claveSecreta: Uint8Array };
type Fase = "practica" | "abriendo" | "jugando" | "liquidando";
type Resultado = { score: number; premioLamports: number; racha?: number; jackpot?: boolean; signature?: string; error?: string };

async function sha256Hex(text: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

const errorMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export default function Home() {
  const { publicKey } = useWallet();
  const casino = useCasino();
  const gameRef = useRef<GameRef>(null);
  const owner = publicKey?.toBase58() ?? "invitado";

  // UI
  const [mensaje, setMensaje] = useState("");
  const msgTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const notify = useCallback((m: string) => {
    setMensaje(m);
    clearTimeout(msgTimer.current);
    msgTimer.current = setTimeout(() => setMensaje(""), 5000);
  }, []);
  const [eventos, setEventos] = useState<string[]>([]);
  const eventTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [survivors, setSurvivors] = useState<BloqueVivo[]>([]);
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState(false);

  // Jugador
  const [nombre, setNombre] = useState("");
  const [registrado, setRegistrado] = useState(false);
  const [zona, setZona] = useState(0);
  const [skinModo, setSkinModo] = useState<"color" | "imagen">("color");
  const [color, setColor] = useState("#3B82F6");
  const [urlImagen, setUrlImagen] = useState("");
  const [nfts, setNfts] = useState<{ mint: string; image: string }[]>([]);
  const [cargandoNfts, setCargandoNfts] = useState(false);
  const [simulacion, setSimulacion] = useState(false);

  // Ronda
  const [fase, setFase] = useState<Fase>("practica");
  const [ronda, setRonda] = useState<Ronda | null>(null);
  const [lanzados, setLanzados] = useState(0);
  const [resultado, setResultado] = useState<Resultado | null>(null);
  const [estimado, setEstimado] = useState<{ score: number; payoutLamports: number } | null>(null);
  const [cantidadCompra, setCantidadCompra] = useState("10");
  const [bloquesRonda, setBloquesRonda] = useState("10");

  const myBlocks = survivors.filter((b) => b.owner === owner).length;
  const audio = useAmbientAudio(myBlocks);
  const letra = (publicKey?.toBase58().slice(0, 3) ?? "YOU").toUpperCase();
  const skin: Skin =
    skinModo === "imagen" && urlImagen ? { tipo: "imagen", url: urlImagen } : { tipo: "color", color, letra };

  const precio = casino.config?.precioBloque.toNumber() ?? 0;
  const creditos = casino.jugador?.creditos.toNumber() ?? 0;
  const pendiente = casino.jugador?.pendiente.toNumber() ?? 0;
  const enRonda = fase === "jugando";
  const juegoListo = casino.programaOk && Boolean(casino.config);

  useEffect(() => {
    try {
      const n = localStorage.getItem("bt:nombre");
      if (n) {
        setNombre(n);
        setRegistrado(true);
      }
    } catch {
      /* almacenamiento bloqueado: se pide el nombre de nuevo */
    }
  }, []);

  const registrar = () => {
    if (nombre.trim().length < 3) return notify("El nombre es muy corto");
    setRegistrado(true);
    try {
      localStorage.setItem("bt:nombre", nombre.trim());
    } catch {
      /* ignorar */
    }
  };

  const onEvent = useCallback((e: SimEvent) => {
    if (e === "pop") return;
    setEventos((prev) => (prev.includes(EVENT_LABEL[e]) ? prev : [...prev, EVENT_LABEL[e]]));
    clearTimeout(eventTimer.current);
    eventTimer.current = setTimeout(() => setEventos([]), 2500);
  }, []);

  // Estimación en vivo (el servidor recalcula todo al final).
  const onRoundTick = useCallback(
    (t: number) => {
      setTick(t);
      if (precio) setEstimado(scoreRound(gameRef.current?.myStats() ?? [], precio));
    },
    [precio],
  );

  // --- Lanzar bloques ---
  const lanzar = (x: number) => {
    if (!registrado) return notify("⚠️ Registra tu nombre primero");
    const g = gameRef.current;
    if (!g) return;
    if (fase === "abriendo" || fase === "liquidando") return;
    if (enRonda && lanzados >= (ronda?.bloques ?? 0)) return notify("Ya usaste todos los bloques de esta ronda");
    if (!g.drop(x)) return;
    if (enRonda) setLanzados((n) => n + 1);
  };
  const lanzarEnZona = () => lanzar(zona * ZONE_WIDTH + SIM.BLOCK + Math.random() * (ZONE_WIDTH - 2 * SIM.BLOCK));

  // Bots de prueba (solo práctica)
  useEffect(() => {
    if (!simulacion || enRonda) return;
    const id = setInterval(() => gameRef.current?.spawnBot(), 1000);
    return () => clearInterval(id);
  }, [simulacion, enRonda]);

  // --- Ronda clasificatoria ---
  const empezarRonda = async () => {
    if (!publicKey) return notify("Conecta tu billetera");
    if (!registrado) return notify("⚠️ Registra tu nombre primero");
    const n = Math.min(parseInt(bloquesRonda) || 0, creditos, SIM.MAX_DROPS_PER_ROUND);
    if (n <= 0) return notify("Compra bloques para jugar una ronda");
    setBusy(true);
    setFase("abriendo");
    setResultado(null);
    try {
      // 1 sola aprobación: la transacción compromete los bloques y registra
      // una llave de sesión efímera que firmará las jugadas al final.
      const sesion = nacl.sign.keyPair();
      await casino.iniciarRonda(n, new PublicKey(sesion.publicKey));
      const r = await fetch("/api/round/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wallet: publicKey.toBase58() }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error);
      setSimulacion(false);
      gameRef.current?.newRound(data.seed, true, data.bloques);
      setRonda({ rondaId: data.rondaId, bloques: data.bloques, claveSecreta: sesion.secretKey });
      setLanzados(0);
      setTick(0);
      setEstimado(null);
      setFase("jugando");
    } catch (e) {
      notify("Error: " + errorMsg(e));
      setFase("practica");
    } finally {
      setBusy(false);
    }
  };

  const volverAPractica = useCallback(() => {
    gameRef.current?.newRound((Math.random() * 2 ** 31) >>> 0, false);
    setRonda(null);
    setFase("practica");
  }, []);

  const liquidar = useCallback(async () => {
    const g = gameRef.current;
    if (!g || !ronda || !publicKey) return;
    setFase("liquidando");
    const drops = g.drops();
    try {
      const wallet = publicKey.toBase58();
      const hash = await sha256Hex(JSON.stringify(drops.map((d) => [d.t, d.x])));
      const firma = nacl.sign.detached(
        new TextEncoder().encode(settleMessage(wallet, ronda.rondaId, hash)),
        ronda.claveSecreta,
      );
      const r = await fetch("/api/round/settle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wallet, rondaId: ronda.rondaId, drops, signature: bs58.encode(firma) }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error);
      setResultado(data);
      await casino.refresh();
    } catch (e) {
      setResultado({ score: 0, premioLamports: 0, error: errorMsg(e) });
    } finally {
      volverAPractica();
    }
  }, [ronda, publicKey, casino, volverAPractica]);

  // --- Caja ---
  const act = async (fn: () => Promise<string>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      notify(ok);
    } catch (e) {
      notify("Error: " + errorMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const cargarNfts = async () => {
    if (!publicKey) return notify("Conecta tu billetera");
    setCargandoNfts(true);
    try {
      // Carga diferida: Metaplex pesa y solo se usa al abrir esta pestaña.
      const [{ createUmi }, { mplTokenMetadata, fetchAllDigitalAssetByOwner }, { publicKey: umiPk }] = await Promise.all([
        import("@metaplex-foundation/umi-bundle-defaults"),
        import("@metaplex-foundation/mpl-token-metadata"),
        import("@metaplex-foundation/umi"),
      ]);
      const umi = createUmi(process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com").use(mplTokenMetadata());
      const assets = await fetchAllDigitalAssetByOwner(umi, umiPk(publicKey.toBase58()));
      const conImagen = await Promise.all(
        assets.slice(0, 30).map(async (a) => {
          try {
            const meta = await fetch(a.metadata.uri).then((r) => r.json());
            return meta?.image ? { mint: a.publicKey.toString(), image: String(meta.image) } : null;
          } catch {
            return null;
          }
        }),
      );
      setNfts(conImagen.filter((x): x is { mint: string; image: string } => x !== null));
    } catch (e) {
      notify("No se pudieron cargar tus NFTs: " + errorMsg(e));
    } finally {
      setCargandoNfts(false);
    }
  };

  const segundosRestantes = enRonda ? Math.max(0, Math.ceil((ROUND_TICKS - tick) / SIM.TICKS_PER_SEC)) : 0;

  return (
    <main className="min-h-screen bg-gray-950 text-white p-3 lg:p-4">
      <div className="mx-auto max-w-[1880px] grid gap-4 xl:grid-cols-[minmax(0,1fr)_20rem] 2xl:grid-cols-[17rem_minmax(0,1fr)_20rem]">
        {/* PANEL IZQUIERDO - CÓMO JUGAR */}
        <aside className="hidden 2xl:block">
          <div className="bg-gray-900 border border-gray-700 p-5 rounded-xl shadow-lg sticky top-4">
            <h2 className="text-sm font-bold text-purple-400 mb-5 uppercase border-b border-gray-700 pb-3">📜 Cómo jugar</h2>
            <ol className="space-y-5 text-[11px] text-gray-400">
              {[
                ["Conecta tu billetera", "Phantom, Solflare o Backpack. Sin billetera puedes practicar gratis."],
                ["Compra bloques", "El SOL va al vault del contrato, no a una persona."],
                ["Juega una ronda de 60 s", "Haz clic en la torre para lanzar. Apila alto y esquiva el caos."],
                ["Cobra según tu habilidad", "El servidor repite tu ronda y paga por tiempo vivo × altura."],
              ].map(([t, d], i) => (
                <li key={t} className="flex gap-3">
                  <span className="bg-gray-800 border border-purple-500/30 text-purple-400 w-7 h-7 flex items-center justify-center rounded-lg font-bold text-xs shrink-0">
                    {i + 1}
                  </span>
                  <div>
                    <strong className="text-sm text-gray-200 block">{t}</strong>
                    {d}
                  </div>
                </li>
              ))}
            </ol>
            <div className="mt-6 p-3 bg-blue-900/10 border border-blue-500/20 rounded-lg text-[10px] text-blue-200/70 leading-relaxed">
              <span className="font-bold text-blue-400">💡 Puntaje:</span> cada bloque suma segundos vivo × (1 + 0.25 × niveles
              de altura). Un bloque arriba de otros vale más, pero cae más fácil.
            </div>
          </div>
        </aside>

        {/* CENTRO */}
        <section className="flex flex-col gap-2 min-w-0">
          <header className="w-full flex flex-wrap gap-3 justify-between items-center px-4 py-2 bg-gray-900/50 rounded-xl border border-gray-800">
            <div>
              <h1 className="text-xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-purple-400 to-pink-600">
                Block Tower
              </h1>
              <div className="flex gap-3 text-[11px] mt-1 font-mono text-gray-400">
                <span>
                  Invertido: <span className="text-red-400">{sol(casino.jugador?.totalInvertido.toNumber() ?? 0).toFixed(3)}</span>
                </span>
                <span>
                  Ganado: <span className="text-green-400">{sol(casino.jugador?.totalGanado.toNumber() ?? 0).toFixed(3)}</span>
                </span>
                <span>
                  Récord: <span className="text-yellow-400">{casino.jugador?.recordPuntaje.toString() ?? 0}</span>
                </span>
              </div>
            </div>
            <div className="text-center">
              <div className="text-[10px] text-yellow-500 font-bold uppercase tracking-widest">🔥 Premios liberados 🔥</div>
              <div className="text-2xl font-black text-yellow-400 tabular-nums">
                {sol(casino.bolsas.liberado).toFixed(4)} <span className="text-sm text-yellow-600">SOL</span>
              </div>
              <div className="text-[10px] text-fuchsia-300">💎 Jackpot {sol(casino.bolsas.jackpot).toFixed(3)} SOL</div>
            </div>
            <div className="flex gap-3 items-center">
              <button
                onClick={audio.toggle}
                disabled={!audio.available}
                aria-label="Audio"
                className={`w-8 h-8 rounded-full flex items-center justify-center border ${
                  audio.enabled ? "bg-green-500/20 border-green-500" : "bg-gray-700/20 border-gray-600"
                } disabled:opacity-50`}
              >
                {audio.enabled ? "🔊" : "🔇"}
              </button>
              {audio.enabled && (
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={audio.volume}
                  onChange={(e) => audio.setVolume(parseFloat(e.target.value))}
                  className="w-20 accent-purple-500"
                  aria-label="Volumen"
                />
              )}
              <WalletMultiButton />
            </div>
          </header>

          {!casino.programaOk && casino.cargado && (
            <div className="text-xs bg-amber-900/30 border border-amber-600/50 text-amber-200 rounded-lg px-3 py-2">
              El contrato no está desplegado en {CLUSTER}. Puedes jugar en modo práctica; las rondas con SOL se activan al
              desplegarlo.
            </div>
          )}

          <div className="relative">
            <div className="absolute top-3 inset-x-0 flex justify-center z-10 pointer-events-none gap-2">
              {enRonda && (
                <div className="px-4 py-1 rounded-full bg-black/70 border border-yellow-500 text-yellow-300 font-mono text-sm">
                  ⏱ {segundosRestantes}s · bloques {lanzados}/{ronda?.bloques}
                  {estimado && precio > 0 && ` · ${estimado.score} pts ≈ ${sol(estimado.payoutLamports).toFixed(4)} SOL`}
                </div>
              )}
            </div>
            <div className="absolute top-14 inset-x-0 flex justify-center z-10 pointer-events-none">
              {eventos.length > 0 && (
                <div className="px-6 py-2 rounded-full border bg-red-900/90 border-red-500 text-white font-bold animate-pulse shadow-xl">
                  ⚠️ {eventos.join(", ")}
                </div>
              )}
            </div>
            <GameCanvas
              ref={gameRef}
              owner={owner}
              userName={registrado ? nombre : ""}
              skin={skin}
              masterVolume={audio.volume}
              audioEnabled={audio.enabled}
              onCanvasClick={lanzar}
              onEvent={onEvent}
              onSurvivors={setSurvivors}
              onTick={enRonda ? onRoundTick : undefined}
              onRoundEnd={liquidar}
            />
          </div>

          <ChatBox usuario={registrado ? nombre : "Anon"} />
        </section>

        {/* PANEL DERECHO */}
        <aside className="flex flex-col gap-4">
          {!registrado && (
            <div className="bg-purple-900 border border-purple-500 p-4 rounded-xl shadow-lg">
              <h2 className="text-sm font-bold mb-2 uppercase">📝 Registro</h2>
              <input
                type="text"
                value={nombre}
                maxLength={16}
                placeholder="Tu nombre"
                onChange={(e) => setNombre(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && registrar()}
                className="w-full bg-black border border-purple-400 rounded px-2 py-1 font-bold text-sm mb-2"
              />
              <button onClick={registrar} className="w-full py-2 bg-purple-600 hover:bg-purple-500 rounded text-xs font-bold">
                REGISTRARME Y JUGAR
              </button>
            </div>
          )}

          {/* RONDA */}
          <div className={`bg-gray-900 border border-blue-600 p-4 rounded-xl shadow-lg ${registrado ? "" : "opacity-50"}`}>
            <h2 className="text-sm font-bold mb-3 uppercase flex justify-between">
              🏗️ {enRonda ? "Ronda en juego" : "Lanzar bloque"}
              <span className={`text-[10px] ${enRonda ? "text-yellow-400" : "text-gray-500"}`}>
                {enRonda ? "CLASIFICATORIA" : "PRÁCTICA (gratis)"}
              </span>
            </h2>
            <div className="grid grid-cols-4 gap-1 mb-3">
              {Array.from({ length: SIM.ZONES }, (_, z) => (
                <button
                  key={z}
                  onClick={() => setZona(z)}
                  className={`py-1 text-[10px] font-bold rounded border ${
                    zona === z ? "bg-yellow-600 border-yellow-400" : "bg-gray-800 border-gray-600 text-gray-400"
                  }`}
                >
                  Z{z + 1}
                </button>
              ))}
            </div>
            <button
              onClick={lanzarEnZona}
              disabled={!registrado || fase === "abriendo" || fase === "liquidando"}
              className="w-full py-3 rounded-lg font-bold text-lg bg-gradient-to-r from-yellow-500 to-yellow-600 hover:from-yellow-400 text-black active:scale-95 disabled:opacity-40"
            >
              LANZAR
            </button>
            <p className="text-[10px] text-gray-500 mt-1 text-center">o haz clic directo sobre la torre</p>

            {!enRonda && (
              <div className="mt-4 border-t border-gray-700 pt-3">
                <label className="text-[11px] text-gray-400">Bloques para la ronda (tienes {creditos})</label>
                <div className="flex gap-2 mt-1">
                  <input
                    type="number"
                    min="1"
                    max={SIM.MAX_DROPS_PER_ROUND}
                    value={bloquesRonda}
                    onChange={(e) => setBloquesRonda(e.target.value)}
                    className="w-20 bg-gray-800 border border-gray-600 rounded px-2 py-1 text-sm"
                  />
                  <button
                    onClick={empezarRonda}
                    disabled={busy || !juegoListo || !publicKey || creditos === 0}
                    className="flex-1 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 rounded text-xs font-bold"
                  >
                    {fase === "abriendo" ? "ABRIENDO..." : "▶ JUGAR RONDA 60s"}
                  </button>
                </div>
                <p className="text-[10px] text-gray-500 mt-1">
                  Los bloques se descuentan al empezar. No cambies de pestaña: la ronda debe entregarse a tiempo.
                </p>
              </div>
            )}
            {fase === "liquidando" && <p className="mt-3 text-xs text-blue-300 animate-pulse">Calculando tu premio…</p>}
            {resultado && (
              <div
                className={`mt-3 p-2 rounded text-xs border ${
                  resultado.error ? "border-red-600 bg-red-900/20 text-red-300" : "border-green-600 bg-green-900/20 text-green-300"
                }`}
              >
                {resultado.error ? (
                  <>Ronda no liquidada: {resultado.error}</>
                ) : (
                  <>
                    <b>{resultado.score} pts</b> → +{sol(resultado.premioLamports).toFixed(4)} SOL
                    {resultado.jackpot && <div className="font-bold text-fuchsia-300">💎 ¡GANASTE EL JACKPOT!</div>}
                    {!!resultado.racha && <div className="text-[10px]">🔥 Racha x{resultado.racha}</div>}
                    {resultado.signature && (
                      <a
                        href={`/api/verificar?tx=${resultado.signature}`}
                        target="_blank"
                        rel="noreferrer"
                        className="block text-[10px] text-cyan-300 underline mt-1"
                      >
                        Verificar esta ronda
                      </a>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          {/* CAJA */}
          <div className="bg-gray-900 border border-gray-700 p-4 rounded-xl shadow-lg">
            <h2 className="text-sm font-bold text-green-400 uppercase mb-3 border-b border-gray-700 pb-2">🏦 Caja</h2>
            {!publicKey ? (
              <p className="text-xs text-gray-400">Conecta tu billetera para comprar bloques y cobrar premios.</p>
            ) : !juegoListo ? (
              <p className="text-xs text-gray-400">
                {casino.cargado ? "El juego aún no está inicializado." : "Cargando…"}
              </p>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-2 text-xs mb-3">
                  <div className="bg-gray-800 rounded p-2">
                    <div className="text-gray-400 text-[10px]">Bloques</div>
                    <div className="font-mono font-bold text-lg">{creditos}</div>
                  </div>
                  <div className="bg-gray-800 rounded p-2">
                    <div className="text-gray-400 text-[10px]">Por cobrar</div>
                    <div className="font-mono font-bold text-lg text-green-400">{sol(pendiente).toFixed(4)}</div>
                  </div>
                  <div className="bg-gray-800 rounded p-2 col-span-2 flex justify-between items-center">
                    <span className="text-gray-400 text-[10px]">
                      Racha 🔥 · +{((casino.config?.rachaBonoBps ?? 0) / 100) * (casino.jugador?.racha ?? 0)}% al premio
                      (≥ {casino.config?.rachaPuntajeMin.toString()} pts)
                    </span>
                    <span className="font-mono font-bold">x{casino.jugador?.racha ?? 0}</span>
                  </div>
                </div>
                {casino.config?.pausado && <p className="text-xs text-amber-400 mb-2">⏸ El juego está en pausa.</p>}
                <label className="text-[11px] text-gray-400">
                  Comprar bloques · {sol(precio).toFixed(4)} SOL c/u
                </label>
                <div className="flex gap-2 mt-1">
                  <input
                    type="number"
                    min="1"
                    max="100"
                    value={cantidadCompra}
                    onChange={(e) => setCantidadCompra(e.target.value)}
                    className="w-20 bg-gray-800 border border-green-700 rounded px-2 py-1 text-sm"
                  />
                  <button
                    disabled={busy || enRonda}
                    onClick={() => {
                      const n = Math.min(100, Math.max(1, parseInt(cantidadCompra) || 0));
                      act(() => casino.comprarBloques(n), `Compraste ${n} bloques`);
                    }}
                    className="flex-1 py-2 bg-green-700 hover:bg-green-600 disabled:opacity-40 rounded text-xs font-bold"
                  >
                    COMPRAR ({sol(precio * (parseInt(cantidadCompra) || 0)).toFixed(3)} SOL)
                  </button>
                </div>
                <button
                  disabled={busy || pendiente === 0}
                  onClick={() => act(() => casino.reclamar(), `Cobraste ${sol(pendiente).toFixed(4)} SOL`)}
                  className="w-full mt-3 py-2 border border-green-500 text-green-400 hover:bg-green-900/20 disabled:opacity-40 rounded text-xs font-bold"
                >
                  COBRAR PREMIOS
                </button>
              </>
            )}
            {mensaje && <p className="mt-2 text-xs text-center text-blue-300 bg-blue-900/20 p-1 rounded break-words">{mensaje}</p>}
          </div>

          {/* SKIN */}
          <div className="bg-gray-900 border border-purple-500 p-4 rounded-xl shadow-lg">
            <h2 className="text-sm font-bold mb-2">🎨 Skin</h2>
            <div className="flex mb-2 text-xs border-b border-gray-700">
              {(["color", "imagen"] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => setSkinModo(m)}
                  className={`flex-1 py-1 ${skinModo === m ? "text-purple-400 border-b-2 border-purple-400" : "text-gray-500"}`}
                >
                  {m === "color" ? "Color" : "NFT"}
                </button>
              ))}
            </div>
            {skinModo === "color" ? (
              <input type="color" value={color} onChange={(e) => setColor(e.target.value)} className="h-6 w-full bg-transparent cursor-pointer" />
            ) : (
              <div className="space-y-2">
                <button
                  onClick={cargarNfts}
                  disabled={cargandoNfts}
                  className="w-full py-1 bg-blue-600 hover:bg-blue-500 rounded text-[10px] font-bold"
                >
                  {cargandoNfts ? "BUSCANDO..." : "📂 CARGAR MIS NFTs"}
                </button>
                {nfts.length === 0 && !cargandoNfts && <p className="text-[9px] text-gray-500 text-center italic">Sin NFTs cargados.</p>}
                <div className="grid grid-cols-3 gap-1 max-h-24 overflow-y-auto">
                  {nfts.map((nft) => (
                    <img
                      key={nft.mint}
                      src={nft.image}
                      alt="NFT"
                      loading="lazy"
                      onClick={() => setUrlImagen(nft.image)}
                      className={`w-full aspect-square object-cover rounded cursor-pointer border-2 ${
                        urlImagen === nft.image ? "border-yellow-400" : "border-gray-700"
                      }`}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* SOBREVIVIENTES */}
          <div className="bg-gray-900 border border-gray-700 p-4 rounded-xl shadow-lg">
            <h2 className="text-yellow-400 font-bold text-sm mb-2 border-b border-gray-700 pb-1">🏆 Sobrevivientes</h2>
            <div className="space-y-1 max-h-64 overflow-y-auto">
              {survivors.slice(0, 10).map((b, i) => (
                <div key={b.id} className="bg-gray-800 p-2 rounded flex justify-between items-center text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-bold text-gray-500">#{i + 1}</span>
                    <span className="w-3 h-3 rounded-sm" style={{ backgroundColor: b.color }} />
                    <span className="font-bold truncate max-w-[110px]">
                      {b.userName || (b.owner === owner ? "TÚ" : "Jugador")}
                    </span>
                  </div>
                  <span className="text-yellow-400 font-mono">{b.tiempoVida}s</span>
                </div>
              ))}
            </div>
          </div>

          <TemporadaPanel casino={casino} yo={publicKey?.toBase58()} />
          <TransparenciaPanel casino={casino} notify={notify} />
          <AdminPanel casino={casino} notify={notify} />

          {SHOW_DEV_TOOLS && !enRonda && (
            <div className="bg-red-900/20 border border-red-500/50 p-4 rounded-xl">
              <h2 className="text-sm font-bold text-red-400 mb-2 uppercase">🛠️ Auto-test</h2>
              <button
                onClick={() => setSimulacion((s) => !s)}
                className={`w-full py-2 rounded text-xs font-bold border ${
                  simulacion ? "bg-red-600 border-red-500 animate-pulse" : "bg-gray-800 text-gray-400 border-gray-700"
                }`}
              >
                {simulacion ? "DETENER" : "LANZAR BOTS"}
              </button>
            </div>
          )}
        </aside>
      </div>
    </main>
  );
}
