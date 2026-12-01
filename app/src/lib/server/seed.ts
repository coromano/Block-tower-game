// Solo servidor. La semilla de cada ronda se deriva de (billetera, ronda_id)
// con un secreto del servidor: es fija para esa ronda, así que pedirla de
// nuevo no permite "re-sortear" los eventos.
import crypto from "crypto";

export function roundSeed(wallet: string, rondaId: string): number {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) throw new Error("SESSION_SECRET debe tener al menos 32 caracteres");
  const h = crypto.createHmac("sha256", secret).update(`${wallet}:${rondaId}`).digest();
  return (h.readUInt32BE(0) % 2147483646) + 1;
}

export function dropsHash(drops: { t: number; x: number }[]): string {
  return crypto.createHash("sha256").update(JSON.stringify(drops.map((d) => [d.t, d.x]))).digest("hex");
}
