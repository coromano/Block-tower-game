/**
 * Simulación determinista de la torre.
 *
 * El mismo código corre en el navegador (para jugar y dibujar) y en el
 * servidor (para repetir la ronda y calcular el puntaje real). Para que ambos
 * lleguen al mismo resultado:
 *   - el tiempo avanza en ticks fijos (60 por segundo), nunca con Date.now();
 *   - todo lo aleatorio que afecta la física usa un RNG con semilla;
 *   - los únicos datos que manda el cliente son sus lanzamientos {tick, x}.
 * Los efectos puramente visuales (partículas) viven en el renderer.
 */
import Matter from "matter-js";

export const SIM = {
  WIDTH: 1200,
  HEIGHT: 700,
  ZONES: 8,
  BLOCK: 25,
  TICKS_PER_SEC: 60,
  TICK_MS: 1000 / 60,
  ROUND_SECONDS: 60,
  EVENT_INTERVAL_TICKS: 300, // un sorteo de eventos cada 5 s
  DROP_COOLDOWN_TICKS: 30, // 0.5 s entre lanzamientos
  MAX_DROPS_PER_ROUND: 40,
  FLOOR_SEGMENT: 100,
} as const;

export const ROUND_TICKS = SIM.ROUND_SECONDS * SIM.TICKS_PER_SEC;
export const ZONE_WIDTH = SIM.WIDTH / SIM.ZONES;
export const FLOOR_TOP = SIM.HEIGHT - 20;
const MIN_X = SIM.BLOCK;
const MAX_X = SIM.WIDTH - SIM.BLOCK;

export type SimEvent = "quake" | "hole" | "fire" | "trap" | "pop";
export type Drop = { t: number; x: number };

export type BlockRecord = {
  id: number;
  owner: string;
  userName: string;
  dropTick: number;
  diedTick: number | null;
  bestLevels: number;
  body: Matter.Body | null;
  burning: boolean;
  fireLife: number;
  skinKey: string;
};

export type BlockStat = {
  dropTick: number;
  survivedTicks: number;
  bestLevels: number;
  alive: boolean;
};

export type BlackHole = {
  x: number;
  y: number;
  life: number;
  scale: number;
  state: "growing" | "stable" | "shrinking";
  rotation: number;
};

/** RNG mulberry32: rápido, determinista y idéntico en cualquier motor JS. */
export function createRng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const clampDropX = (x: number) =>
  Math.round(Math.min(MAX_X, Math.max(MIN_X, x)));

export class TowerSim {
  readonly engine: Matter.Engine;
  readonly records: BlockRecord[] = [];
  readonly holes: BlackHole[] = [];
  readonly floor: Matter.Body[] = [];
  readonly removedFloor = new Set<Matter.Body>();
  tick = 0;
  onEvent?: (e: SimEvent) => void;

  private readonly rng: () => number;
  private readonly live = new Map<number, BlockRecord>();
  private trapRestores: { tick: number; segs: Matter.Body[] }[] = [];
  private quakeTicks = 0;
  private nextId = 1;

  constructor(seed: number) {
    // Los ids internos de Matter influyen en el orden de colisiones: reiniciarlos
    // hace que cliente y servidor partan del mismo estado exacto.
    const common = Matter.Common as unknown as { _nextId: number; _seed: number };
    common._nextId = 0;
    common._seed = seed >>> 0;

    this.rng = createRng(seed);
    this.engine = Matter.Engine.create({ enableSleeping: false });
    const world = this.engine.world;

    const n = Math.ceil(SIM.WIDTH / SIM.FLOOR_SEGMENT);
    for (let i = 0; i < n; i++) {
      this.floor.push(
        Matter.Bodies.rectangle(
          SIM.FLOOR_SEGMENT / 2 + i * SIM.FLOOR_SEGMENT,
          SIM.HEIGHT + 10,
          SIM.FLOOR_SEGMENT,
          60,
          { isStatic: true, label: "floor" },
        ),
      );
    }
    const wallL = Matter.Bodies.rectangle(0, SIM.HEIGHT / 2, 20, SIM.HEIGHT * 2, { isStatic: true });
    const wallR = Matter.Bodies.rectangle(SIM.WIDTH, SIM.HEIGHT / 2, 20, SIM.HEIGHT * 2, { isStatic: true });
    // Techo invisible: evita que los bloques salgan volando del mapa.
    const roof = Matter.Bodies.rectangle(SIM.WIDTH / 2, -200, SIM.WIDTH, 20, { isStatic: true });
    Matter.Composite.add(world, [...this.floor, wallL, wallR, roof]);
  }

  /** Bloques vivos (orden de lanzamiento). */
  get liveBlocks(): BlockRecord[] {
    return Array.from(this.live.values());
  }

  drop(x: number, owner: string, userName = "", skinKey = ""): BlockRecord {
    const s = SIM.BLOCK;
    const body = Matter.Bodies.rectangle(clampDropX(x), -50, s, s, {
      restitution: 0.1,
      friction: 0.9,
      density: 0.002,
      label: "block",
    });
    const rec: BlockRecord = {
      id: this.nextId++,
      owner,
      userName,
      dropTick: this.tick,
      diedTick: null,
      bestLevels: 0,
      body,
      burning: false,
      fireLife: 0,
      skinKey,
    };
    this.records.push(rec);
    this.live.set(rec.id, rec);
    Matter.Composite.add(this.engine.world, body);
    return rec;
  }

  step() {
    this.tick++;
    const t = this.tick;

    if (t % SIM.EVENT_INTERVAL_TICKS === 0) this.rollEvents();

    for (let i = this.trapRestores.length - 1; i >= 0; i--) {
      const r = this.trapRestores[i];
      if (r.tick <= t) {
        Matter.Composite.add(this.engine.world, r.segs);
        r.segs.forEach((s) => this.removedFloor.delete(s));
        this.trapRestores.splice(i, 1);
      }
    }

    const blocks = this.liveBlocks;

    if (this.quakeTicks > 0) {
      this.quakeTicks--;
      // La fase cambia con la altura: el terremoto "corta" la torre en vez de
      // moverla entera como un bloque rígido (las columnas perfectas caen).
      for (const b of blocks) {
        const body = b.body!;
        const fx = Math.sin(t * 0.67 + body.position.y * 0.02) * 0.02;
        Matter.Body.applyForce(body, body.position, { x: fx * body.mass, y: -0.001 * body.mass });
      }
    }

    this.updateHoles(blocks);
    this.updateFire();

    Matter.Engine.update(this.engine, SIM.TICK_MS);

    for (const b of this.liveBlocks) {
      if (b.body!.position.y > SIM.HEIGHT + 100) this.kill(b, "pop");
    }

    // La altura solo cuenta cuando el bloque está quieto (apilado de verdad).
    if (t % 10 === 0) {
      for (const b of this.liveBlocks) {
        const body = b.body!;
        if (body.speed < 0.3 && body.angularSpeed < 0.05) {
          const h = FLOOR_TOP - (body.position.y + SIM.BLOCK / 2);
          const levels = Math.max(0, Math.floor((h + 6) / SIM.BLOCK));
          if (levels > b.bestLevels) b.bestLevels = levels;
        }
      }
    }
  }

  /** Estadísticas por bloque de un dueño, al tick `endTick` (fin de ronda). */
  stats(owner: string, endTick = this.tick): BlockStat[] {
    return this.records
      .filter((r) => r.owner === owner)
      .map((r) => {
        const end = r.diedTick ?? endTick;
        return {
          dropTick: r.dropTick,
          survivedTicks: Math.max(0, end - r.dropTick),
          bestLevels: r.bestLevels,
          alive: r.diedTick === null,
        };
      });
  }

  private kill(b: BlockRecord, ev?: SimEvent) {
    if (!b.body) return;
    Matter.Composite.remove(this.engine.world, b.body);
    b.body = null;
    b.diedTick = this.tick;
    b.burning = false;
    this.live.delete(b.id);
    if (ev) this.onEvent?.(ev);
  }

  private rollEvents() {
    const r = this.rng;
    if (r() < 0.3) this.floorTrap();
    if (r() < 0.6) this.earthquake();
    if (r() < 0.35) this.fire();
    if (r() < 0.25) this.blackHole();
  }

  private earthquake() {
    this.quakeTicks = 96;
    this.onEvent?.("quake");
  }

  private floorTrap() {
    const idx = Math.floor(this.rng() * (this.floor.length - 1));
    const segs = [this.floor[idx], this.floor[idx + 1]].filter((s) => !this.removedFloor.has(s));
    const restoreIn = Math.floor(this.rng() * 600) + 1200; // 20-30 s
    if (segs.length === 0) return;
    Matter.Composite.remove(this.engine.world, segs);
    segs.forEach((s) => this.removedFloor.add(s));
    this.trapRestores.push({ tick: this.tick + restoreIn, segs });
    this.onEvent?.("trap");
  }

  private fire() {
    this.onEvent?.("fire");
    const candidates = this.liveBlocks.filter((b) => !b.burning);
    if (candidates.length === 0) return;
    for (let i = 0; i < 2 && i < candidates.length; i++) {
      const victim = candidates[Math.floor(this.rng() * candidates.length)];
      victim.burning = true;
      victim.fireLife = 120;
    }
  }

  private blackHole() {
    this.holes.push({
      x: this.rng() * (SIM.WIDTH - 200) + 100,
      y: this.rng() * (SIM.HEIGHT - 300) + 200,
      life: 400,
      scale: 0.1,
      state: "growing",
      rotation: 0,
    });
    this.onEvent?.("hole");
  }

  private updateHoles(blocks: BlockRecord[]) {
    if (this.holes.length === 0) return;
    for (let i = this.holes.length - 1; i >= 0; i--) {
      const h = this.holes[i];
      h.rotation += 0.05;
      if (h.state === "growing") {
        if (h.scale < 1) h.scale *= 1.05;
        else h.state = "stable";
      }
      h.life--;
      if (h.life < 20) {
        h.state = "shrinking";
        h.scale *= 0.9;
      }
      if (h.life <= 0) {
        this.holes.splice(i, 1);
        continue;
      }
      for (const b of blocks) {
        const body = b.body;
        if (!body) continue;
        const dx = h.x - body.position.x;
        const dy = h.y - body.position.y;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d < 30 * h.scale) {
          this.kill(b);
          continue;
        }
        if (d < 350) {
          body.friction = 0.1;
          body.frictionStatic = 0.1;
          body.frictionAir = 0.005;
          const str = 0.005 * body.mass * Math.pow((350 - d) / 350, 2);
          Matter.Body.applyForce(body, body.position, { x: (dx / d) * str, y: (dy / d) * str });
        } else if (body.friction === 0.1) {
          body.friction = 0.9;
          body.frictionStatic = 0.9;
          body.frictionAir = 0.01;
        }
      }
    }
  }

  private updateFire() {
    const burning = this.liveBlocks.filter((b) => b.burning);
    if (burning.length === 0) return;
    for (const b of burning) {
      if (!b.body) continue;
      b.fireLife--;
      for (const n of this.liveBlocks) {
        if (n.burning || !n.body) continue;
        const dx = b.body.position.x - n.body.position.x;
        const dy = b.body.position.y - n.body.position.y;
        if (dx * dx + dy * dy < 32 * 32 && this.rng() < 0.02) {
          n.burning = true;
          n.fireLife = 120;
        }
      }
      if (b.fireLife <= 0) this.kill(b);
    }
  }
}

/** Valida la lista de lanzamientos que manda el cliente. */
export function validateDrops(raw: unknown): Drop[] | string {
  if (!Array.isArray(raw)) return "drops debe ser una lista";
  if (raw.length > SIM.MAX_DROPS_PER_ROUND) return "demasiados lanzamientos";
  const drops: Drop[] = [];
  let last = -Infinity;
  for (const d of raw) {
    const t = (d as Drop)?.t;
    const x = (d as Drop)?.x;
    if (!Number.isInteger(t) || t < 0 || t >= ROUND_TICKS) return "tick inválido";
    if (typeof x !== "number" || !Number.isFinite(x)) return "posición inválida";
    if (t - last < SIM.DROP_COOLDOWN_TICKS) return "lanzamientos demasiado seguidos";
    last = t;
    drops.push({ t, x: clampDropX(x) });
  }
  return drops;
}

/** Repite una ronda completa a partir de la semilla y los lanzamientos. */
export function replayRound(seed: number, drops: Drop[], owner = "player"): BlockStat[] {
  const sim = new TowerSim(seed);
  let i = 0;
  while (sim.tick < ROUND_TICKS) {
    while (i < drops.length && drops[i].t === sim.tick) sim.drop(drops[i++].x, owner);
    sim.step();
  }
  return sim.stats(owner, ROUND_TICKS);
}
