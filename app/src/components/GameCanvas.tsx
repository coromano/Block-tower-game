"use client";
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { BlockRecord, Drop, SIM, SimEvent, TowerSim, ZONE_WIDTH, clampDropX } from "@/lib/sim/towerSim";

export type BloqueVivo = {
  id: number;
  color: string;
  tiempoVida: number;
  owner: string;
  userName: string;
};

export type Skin = { tipo: "color"; color: string; letra: string } | { tipo: "imagen"; url: string };

export interface GameRef {
  /**
   * Reinicia la torre con una semilla. `ranked` detiene la simulación al final
   * de la ronda y limita los lanzamientos a `maxDrops`.
   */
  newRound: (seed: number, ranked: boolean, maxDrops?: number) => void;
  /** Encola un lanzamiento; se aplica justo antes del próximo tick. Respeta el enfriamiento. */
  drop: (x: number) => boolean;
  /** Ticks que faltan para poder volver a lanzar. */
  cooldown: () => number;
  spawnBot: () => void;
  drops: () => Drop[];
  tick: () => number;
  myStats: () => ReturnType<TowerSim["stats"]>;
}

interface GameProps {
  owner: string;
  userName: string;
  skin: Skin;
  masterVolume: number;
  audioEnabled: boolean;
  /** El jugador hace clic en la torre: el padre decide si se puede lanzar. */
  onCanvasClick?: (x: number) => void;
  onEvent?: (e: SimEvent) => void;
  onSurvivors?: (bloques: BloqueVivo[]) => void;
  onTick?: (tick: number) => void;
  onRoundEnd?: () => void;
}

type Particle = { angle: number; distance: number; speed: number; size: number; color: string };
type FireParticle = { x: number; y: number; vx: number; vy: number; life: number; size: number; color: 0 | 1 | 2 };

const SFX: Record<SimEvent, { src: string; vol: number }> = {
  quake: { src: "/sounds/earthquake.m4a", vol: 0.8 },
  hole: { src: "/sounds/blackhole.m4a", vol: 0.6 },
  fire: { src: "/sounds/fire.m4a", vol: 0.5 },
  pop: { src: "/sounds/pop.m4a", vol: 0.4 },
  trap: { src: "/sounds/trap.mp3", vol: 0.7 },
};
const FIRE_COLORS = ["220,20,20", "255,140,0", "255,240,50"];
const MAX_STEPS_PER_FRAME = 5;
/** En ronda clasificatoria el reloj no se pausa: si la pestaña estuvo oculta se recupera el tiempo. */
const MAX_STEPS_RANKED = 240;
const MAX_FIRE_PARTICLES = 400;

function makeCanvas(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function zonesLayer() {
  const c = makeCanvas(SIM.WIDTH, SIM.HEIGHT);
  const ctx = c.getContext("2d")!;
  ctx.strokeStyle = "rgba(255,255,255,0.2)";
  ctx.lineWidth = 2;
  ctx.setLineDash([5, 5]);
  for (let i = 1; i < SIM.ZONES; i++) {
    ctx.beginPath();
    ctx.moveTo(i * ZONE_WIDTH, 0);
    ctx.lineTo(i * ZONE_WIDTH, SIM.HEIGHT);
    ctx.stroke();
  }
  ctx.font = "bold 20px monospace";
  ctx.fillStyle = "rgba(255,255,255,0.5)";
  ctx.textAlign = "center";
  for (let i = 0; i < SIM.ZONES; i++) ctx.fillText(`Z${i + 1}`, i * ZONE_WIDTH + ZONE_WIDTH / 2, 30);
  return c;
}

function floorTexture() {
  const c = makeCanvas(SIM.FLOOR_SEGMENT, 60);
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#1a1a1a";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.strokeStyle = "#444";
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(c.width, 0);
  ctx.stroke();
  ctx.strokeStyle = "#000";
  ctx.lineWidth = 2;
  for (let i = 0; i < 3; i++) {
    const sx = Math.random() * c.width;
    const sy = Math.random() * c.height;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(sx + (Math.random() - 0.5) * 20, sy + 15);
    ctx.stroke();
  }
  return c;
}

function letterTexture(color: string, letra: string) {
  const size = 64;
  const c = makeCanvas(size, size);
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, size, size);
  ctx.strokeStyle = "rgba(255,255,255,0.3)";
  ctx.lineWidth = 4;
  ctx.strokeRect(0, 0, size, size);
  ctx.fillStyle = "white";
  ctx.font = "bold 40px Arial";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.shadowColor = "rgba(0,0,0,0.5)";
  ctx.shadowBlur = 4;
  ctx.fillText(letra.toUpperCase().slice(0, 3), size / 2, size / 2);
  return c;
}

export const skinKey = (s: Skin) => (s.tipo === "color" ? `c|${s.color}|${s.letra}` : `i|${s.url}`);
const skinColor = (key: string) => (key.startsWith("c|") ? key.split("|")[1] : "#ffffff");

const GameCanvas = forwardRef<GameRef, GameProps>(function GameCanvas(props, ref) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // Se crea una sola vez (nunca en cada render: el constructor reinicia ids de Matter).
  const simRef = useRef<TowerSim | null>(null);
  const getSim = () => (simRef.current ??= new TowerSim(Date.now() >>> 0));
  const rankedRef = useRef(false);
  const endedRef = useRef(false);
  const dropsRef = useRef<Drop[]>([]);
  const queueRef = useRef<number[]>([]);
  const lastDropTickRef = useRef(-Infinity);
  const maxDropsRef = useRef(Infinity);
  // Las props cambian; el loop de animación lee siempre la última versión.
  const propsRef = useRef(props);
  useEffect(() => {
    propsRef.current = props;
  });

  const texturesRef = useRef(new Map<string, CanvasImageSource | null>());
  const soundsRef = useRef<Partial<Record<SimEvent, HTMLAudioElement>>>({});
  const holeImgRef = useRef<HTMLImageElement | null>(null);
  const holeParticlesRef = useRef<Particle[]>([]);
  const fireRef = useRef<FireParticle[]>([]);

  const texture = (key: string): CanvasImageSource | null => {
    const cache = texturesRef.current;
    if (cache.has(key)) return cache.get(key)!;
    if (key.startsWith("c|")) {
      const [, color, letra] = key.split("|");
      const t = letterTexture(color, letra || "?");
      cache.set(key, t);
      return t;
    }
    cache.set(key, null); // mientras carga se dibuja gris
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => cache.set(key, img);
    img.src = key.slice(2);
    return null;
  };

  const playSfx = (e: SimEvent) => {
    const p = propsRef.current;
    if (!p.audioEnabled) return;
    let a = soundsRef.current[e];
    if (!a) a = soundsRef.current[e] = new Audio(SFX[e].src);
    a.volume = SFX[e].vol * p.masterVolume;
    a.currentTime = 0;
    a.play().catch(() => {});
  };

  const attachSim = (sim: TowerSim) => {
    sim.onEvent = (e) => {
      playSfx(e);
      if (e === "hole") {
        for (let i = 0; i < 40; i++)
          holeParticlesRef.current.push({
            angle: Math.random() * Math.PI * 2,
            distance: 30 + Math.random() * 100,
            speed: 0.05 + Math.random() * 0.05,
            size: 1 + Math.random() * 2,
            color: Math.random() > 0.5 ? "#A855F7" : "#FFFFFF",
          });
      }
      if (e !== "pop") propsRef.current.onEvent?.(e);
    };
  };

  useImperativeHandle(ref, () => ({
    newRound: (seed, ranked, maxDrops = Infinity) => {
      maxDropsRef.current = maxDrops;
      lastDropTickRef.current = -Infinity;
      const sim = new TowerSim(seed);
      attachSim(sim);
      simRef.current = sim;
      rankedRef.current = ranked;
      endedRef.current = false;
      dropsRef.current = [];
      queueRef.current = [];
      fireRef.current = [];
      holeParticlesRef.current = [];
    },
    drop: (x) => {
      const t = getSim().tick; // la cola se aplica en este mismo tick
      if (endedRef.current) return false;
      if (t - lastDropTickRef.current < SIM.DROP_COOLDOWN_TICKS) return false;
      if (dropsRef.current.length + queueRef.current.length >= maxDropsRef.current) return false;
      lastDropTickRef.current = t;
      queueRef.current.push(clampDropX(x));
      return true;
    },
    cooldown: () => Math.max(0, SIM.DROP_COOLDOWN_TICKS - (getSim().tick - lastDropTickRef.current)),
    spawnBot: () => {
      if (rankedRef.current) return; // los bots romperían la repetición en el servidor
      const color = "#" + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0");
      getSim().drop(Math.random() * SIM.WIDTH, "test-bot", "AutoBot", `c|${color}|BOT`);
    },
    drops: () => dropsRef.current.slice(),
    tick: () => getSim().tick,
    myStats: () => getSim().stats(propsRef.current.owner),
  }));

  useEffect(() => {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d")!;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = SIM.WIDTH * dpr;
    canvas.height = SIM.HEIGHT * dpr;

    const zones = zonesLayer();
    const floorTex = floorTexture();
    const holeImg = new Image();
    holeImg.src = "/blackhole.png";
    holeImgRef.current = holeImg;
    attachSim(getSim());

    let raf = 0;
    let last = performance.now();
    let acc = 0;

    const stepSim = () => {
      const sim = getSim();
      const p = propsRef.current;
      if (rankedRef.current && sim.tick >= SIM.ROUND_SECONDS * SIM.TICKS_PER_SEC) {
        if (!endedRef.current) {
          endedRef.current = true;
          queueRef.current = [];
          p.onRoundEnd?.();
        }
        return false;
      }
      // Lanzamientos encolados: mismo orden que replayRound() en el servidor.
      for (const x of queueRef.current) {
        dropsRef.current.push({ t: sim.tick, x });
        sim.drop(x, p.owner, p.userName, skinKey(p.skin));
      }
      queueRef.current = [];
      sim.step();
      if (sim.tick % 15 === 0) p.onTick?.(sim.tick);
      if (sim.tick % 30 === 0 && p.onSurvivors) {
        p.onSurvivors(
          sim.liveBlocks
            .map((b) => ({
              id: b.id,
              color: skinColor(b.skinKey),
              tiempoVida: Math.floor((sim.tick - b.dropTick) / SIM.TICKS_PER_SEC),
              owner: b.owner,
              userName: b.userName,
            }))
            .sort((a, b) => b.tiempoVida - a.tiempoVida),
        );
      }
      return true;
    };

    const drawBlock = (b: BlockRecord) => {
      const body = b.body!;
      const h = SIM.BLOCK / 2;
      ctx.save();
      ctx.translate(body.position.x, body.position.y);
      ctx.rotate(body.angle);
      const tex = texture(b.skinKey);
      if (tex) ctx.drawImage(tex, -h, -h, SIM.BLOCK, SIM.BLOCK);
      else {
        ctx.fillStyle = "#333";
        ctx.fillRect(-h, -h, SIM.BLOCK, SIM.BLOCK);
      }
      if (b.burning) {
        ctx.fillStyle = "rgba(0,0,0,0.5)";
        ctx.fillRect(-h, -h, SIM.BLOCK, SIM.BLOCK);
      }
      ctx.restore();
    };

    const draw = () => {
      const sim = getSim();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, SIM.WIDTH, SIM.HEIGHT);
      ctx.drawImage(zones, 0, 0);

      for (const seg of sim.floor) {
        if (sim.removedFloor.has(seg)) continue;
        ctx.drawImage(floorTex, seg.position.x - SIM.FLOOR_SEGMENT / 2, seg.position.y - 30);
      }

      const blocks = sim.liveBlocks;
      for (const b of blocks) drawBlock(b);

      // Agujeros negros
      const img = holeImgRef.current;
      if (sim.holes.length === 0) holeParticlesRef.current = [];
      for (const hole of sim.holes) {
        const s = hole.scale;
        const size = 100 * s;
        ctx.globalAlpha = 0.6 * Math.min(1, s);
        for (const p of holeParticlesRef.current) {
          p.angle += p.speed;
          p.distance -= 0.5;
          if (p.distance < 10) p.distance = 60;
          ctx.fillStyle = p.color;
          ctx.beginPath();
          ctx.arc(hole.x + Math.cos(p.angle) * p.distance * s, hole.y + Math.sin(p.angle) * p.distance * s, p.size * s, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
        if (img?.complete && img.naturalWidth) {
          ctx.save();
          ctx.translate(hole.x, hole.y);
          ctx.rotate(hole.rotation);
          ctx.beginPath();
          ctx.arc(0, 0, (size / 2) * 0.85, 0, Math.PI * 2);
          ctx.clip();
          ctx.drawImage(img, -size / 2, -size / 2, size, size);
          ctx.restore();
        }
        ctx.fillStyle = "#000";
        ctx.beginPath();
        ctx.arc(hole.x, hole.y, (size / 2) * 0.55, 0, Math.PI * 2);
        ctx.fill();
      }

      // Fuego (partículas solo visuales)
      const fire = fireRef.current;
      for (const b of blocks) {
        if (!b.burning || fire.length > MAX_FIRE_PARTICLES) continue;
        for (let k = 0; k < 2; k++) {
          const r = Math.random();
          fire.push({
            x: b.body!.position.x + (Math.random() - 0.5) * SIM.BLOCK,
            y: b.body!.position.y + (Math.random() - 0.5) * SIM.BLOCK,
            vx: (Math.random() - 0.5) * 0.3,
            vy: -0.5 - Math.random() * 0.5,
            life: 1,
            size: 3 + Math.random() * 3,
            color: r > 0.6 ? 2 : r > 0.3 ? 1 : 0,
          });
        }
      }
      let w = 0;
      for (const p of fire) {
        p.x += p.vx;
        p.y += p.vy;
        p.life -= 0.06;
        if (p.life <= 0) continue;
        ctx.fillStyle = `rgba(${FIRE_COLORS[p.color]},${p.life * 0.9})`;
        ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
        fire[w++] = p;
      }
      fire.length = w;
    };

    const frame = (now: number) => {
      const ranked = rankedRef.current;
      // En práctica, al volver de otra pestaña no hay ráfaga de ticks.
      acc += ranked ? now - last : Math.min(100, now - last);
      last = now;
      const maxSteps = ranked ? MAX_STEPS_RANKED : MAX_STEPS_PER_FRAME;
      let steps = 0;
      while (acc >= SIM.TICK_MS && steps < maxSteps) {
        if (!stepSim()) {
          acc = 0;
          break;
        }
        acc -= SIM.TICK_MS;
        steps++;
      }
      if (!ranked && steps === maxSteps) acc = 0;
      draw();
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * SIM.WIDTH;
    propsRef.current.onCanvasClick?.(x);
  };

  return (
    <canvas
      ref={canvasRef}
      onClick={handleClick}
      className="block w-full h-auto border-4 border-purple-500 rounded-xl shadow-2xl cursor-crosshair bg-gray-900"
      style={{
        aspectRatio: `${SIM.WIDTH} / ${SIM.HEIGHT}`,
        backgroundImage: "url(/fondo-limpio.png)",
        backgroundSize: "100% 100%",
      }}
    />
  );
});

export default GameCanvas;
