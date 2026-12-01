"use client";
import { useEffect, useRef, useState } from "react";

const MAX_MENSAJES = 100;

/** Chat local (solo visible en este navegador). */
export default function ChatBox({ usuario }: { usuario: string }) {
  const [mensajes, setMensajes] = useState([{ usr: "Sistema", txt: "¡Bienvenido a Block Tower!" }]);
  const [input, setInput] = useState("");
  const listRef = useRef<HTMLDivElement>(null);

  const enviar = () => {
    const txt = input.trim().slice(0, 200);
    if (!txt) return;
    setMensajes((prev) => [...prev, { usr: usuario || "Anon", txt }].slice(-MAX_MENSAJES));
    setInput("");
  };

  useEffect(() => {
    // Desplaza solo la lista, no toda la página.
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [mensajes]);

  return (
    <div className="bg-gray-900 border border-gray-700 h-48 flex flex-col p-3 rounded-xl">
      <div ref={listRef} className="flex-grow overflow-y-auto space-y-1 mb-2 pr-2">
        {mensajes.map((m, i) => (
          <div key={i} className="text-sm">
            <span className="font-bold text-purple-400">{m.usr}: </span>
            <span className="text-gray-300">{m.txt}</span>
          </div>
        ))}
      </div>
      <div className="flex gap-2">
        <input
          type="text"
          value={input}
          maxLength={200}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && enviar()}
          placeholder="Escribe aquí..."
          className="flex-grow bg-gray-800 rounded px-2 py-1 text-sm border border-gray-700 focus:border-purple-500 outline-none"
        />
        <button onClick={enviar} className="bg-purple-600 px-5 py-1 rounded text-sm font-bold hover:bg-purple-500">
          Enviar
        </button>
      </div>
    </div>
  );
}
