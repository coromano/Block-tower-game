/**
 * Puntaje de habilidad y premio. Lo usa el servidor para pagar y el cliente
 * para mostrar una estimación en vivo (el servidor siempre tiene la última palabra).
 *
 * Por bloque:  puntos = segundos_sobrevividos × (1 + 0.25 × niveles_de_altura)
 *   - Bloque que sobrevive 40 s en el piso            →  40 pts → 0.9x el precio
 *   - Bloque apilado 2 niveles que sobrevive 40 s     →  60 pts → 1.35x
 *   - Torre de 4 niveles viva toda la ronda (60 s)    → 120 pts → 2.7x (tope)
 * Premio por bloque = precio × RTP × min(MULT_MAX, puntos / PUNTOS_POR_PRECIO)
 *
 * En simulaciones con lanzamientos al azar los bloques viven ~5-20 s por el
 * caos (terremotos, fuego, agujeros negros, piso que se rompe), así que solo
 * quien elige bien dónde y cuándo lanzar recupera lo invertido.
 * CALIBRAR estos valores con datos reales antes de usar dinero real.
 */
import { BlockStat, SIM } from "./sim/towerSim";

export const SKILL = {
  RTP: 0.9, // parte del valor que vuelve al jugador; el resto queda en el pozo
  PUNTOS_POR_PRECIO: 40, // puntos que equivalen a recuperar 1x el precio
  MULT_MAX: 3, // × RTP = 2.7x; el contrato limita a max_multiplicador_bps
  BONO_NIVEL: 0.25,
  NIVELES_MAX: 12,
} as const;

export function blockScore(s: BlockStat): number {
  const seconds = s.survivedTicks / SIM.TICKS_PER_SEC;
  const levels = Math.min(s.bestLevels, SKILL.NIVELES_MAX);
  return seconds * (1 + SKILL.BONO_NIVEL * levels);
}

export function blockMultiplier(score: number): number {
  return Math.min(SKILL.MULT_MAX, score / SKILL.PUNTOS_POR_PRECIO) * SKILL.RTP;
}

export type RoundResult = {
  score: number; // entero, se guarda on-chain como récord
  payoutLamports: number;
  blocks: { score: number; multiplier: number; survivedSec: number; levels: number }[];
};

export function scoreRound(stats: BlockStat[], blockPriceLamports: number): RoundResult {
  let total = 0;
  let payout = 0;
  const blocks = stats.map((s) => {
    const score = blockScore(s);
    const multiplier = blockMultiplier(score);
    total += score;
    payout += blockPriceLamports * multiplier;
    return {
      score: Math.round(score),
      multiplier: Math.round(multiplier * 100) / 100,
      survivedSec: Math.round(s.survivedTicks / SIM.TICKS_PER_SEC),
      levels: s.bestLevels,
    };
  });
  return { score: Math.round(total), payoutLamports: Math.floor(payout), blocks };
}
