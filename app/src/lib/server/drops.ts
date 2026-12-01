// Hash de las jugadas que firma la llave de sesión de la ronda.
import crypto from "crypto";

export function dropsHash(drops: { t: number; x: number }[]): string {
  return crypto.createHash("sha256").update(JSON.stringify(drops.map((d) => [d.t, d.x]))).digest("hex");
}
