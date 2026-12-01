import type { Metadata, Viewport } from "next";
import { Inter } from "next/font/google";
import "./globals.css";
import AppWalletProvider from "@/components/AppWalletProvider";

const inter = Inter({ subsets: ["latin"], display: "swap" });

export const metadata: Metadata = {
  title: "Block Tower",
  description: "Juego de física en Solana: apila bloques, sobrevive al caos y cobra según tu habilidad.",
};

export const viewport: Viewport = { themeColor: "#030712", width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="es">
      <body className={`${inter.className} bg-gray-950`}>
        <AppWalletProvider>{children}</AppWalletProvider>
      </body>
    </html>
  );
}
