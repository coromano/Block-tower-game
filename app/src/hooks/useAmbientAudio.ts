"use client";
import { useEffect, useRef, useState } from "react";

const AMBIENT = "/sounds/ambient_sound.mp3";
const TENSION = "/sounds/tension_pulse.m4a";
const ONE_SHOTS = ["/sounds/sfx_data.m4a", "/sounds/sfx_chain.m4a", "/sounds/sfx_metal.m4a"];

/**
 * Música de fondo reactiva: un filtro pasa-bajos se abre y una capa de
 * tensión sube a medida que el jugador tiene más bloques vivos.
 * Todo se crea recién cuando el usuario activa el audio (política de autoplay).
 */
export function useAmbientAudio(myBlocks: number) {
  const [enabled, setEnabled] = useState(false);
  const [volume, setVolume] = useState(0.5);
  const [available, setAvailable] = useState(true);

  const bgm = useRef<HTMLAudioElement | null>(null);
  const tension = useRef<HTMLAudioElement | null>(null);
  const oneShot = useRef<HTMLAudioElement | null>(null);
  const ctx = useRef<AudioContext | null>(null);
  const filter = useRef<BiquadFilterNode | null>(null);

  const setup = () => {
    if (bgm.current) return;
    const onError = () => setAvailable(false);
    bgm.current = new Audio(AMBIENT);
    bgm.current.loop = true;
    bgm.current.addEventListener("error", onError, { once: true });
    tension.current = new Audio(TENSION);
    tension.current.loop = true;
    oneShot.current = new Audio();
    try {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx.current = new AC();
      filter.current = ctx.current.createBiquadFilter();
      filter.current.type = "lowpass";
      filter.current.frequency.value = 400;
      ctx.current.createMediaElementSource(bgm.current).connect(filter.current);
      filter.current.connect(ctx.current.destination);
    } catch {
      // Sin Web Audio la música suena igual, solo sin filtro.
    }
  };

  const toggle = () => {
    setup();
    if (ctx.current?.state === "suspended") ctx.current.resume();
    const next = !enabled;
    setEnabled(next);
    if (next) bgm.current?.play().catch(() => setAvailable(false));
    else {
      bgm.current?.pause();
      tension.current?.pause();
      oneShot.current?.pause();
    }
  };

  useEffect(() => {
    if (bgm.current) bgm.current.volume = enabled ? volume : 0;
  }, [volume, enabled]);

  // Filtro + capa de tensión según bloques vivos.
  useEffect(() => {
    if (!enabled) return;
    if (filter.current && ctx.current) {
      const ratio = Math.min(myBlocks, 4) / 4;
      filter.current.frequency.setTargetAtTime(400 * Math.pow(20000 / 400, ratio), ctx.current.currentTime, 0.5);
    }
    const t = tension.current;
    if (t) {
      t.volume = (Math.min(myBlocks, 3) / 3) * volume;
      if (myBlocks > 0 && t.paused) t.play().catch(() => {});
      if (myBlocks === 0 && !t.paused) t.pause();
    }
  }, [myBlocks, enabled, volume]);

  // Efectos sueltos cada 20-45 s.
  useEffect(() => {
    if (!enabled) return;
    let id: ReturnType<typeof setTimeout>;
    const play = () => {
      const a = oneShot.current;
      if (a) {
        a.src = ONE_SHOTS[Math.floor(Math.random() * ONE_SHOTS.length)];
        a.volume = volume;
        a.play().catch(() => {});
      }
      id = setTimeout(play, Math.random() * 25000 + 20000);
    };
    id = setTimeout(play, Math.random() * 10000 + 5000);
    return () => clearTimeout(id);
  }, [enabled, volume]);

  return { enabled, volume, setVolume, available, toggle };
}
