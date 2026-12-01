# Lanzamiento de Block Tower

## Cómo se mueve el dinero

```
Jugador ──compra bloques──▶ VAULT (PDA del contrato) ──1 % comisión──▶ billetera de comisiones
                                   │
   ronda de 60 s ─▶ servidor repite la partida ─▶ liquidar_partida (premio según habilidad)
                                   │
Jugador ◀──────── reclamar ────────┘   (solo el propio jugador puede retirar su premio)
Admin   ◀──── retirar_casa ───── solo el saldo libre (nunca lo que se debe a jugadores)
```

- **Vault**: el SOL no lo guarda una persona, sino una cuenta controlada por el contrato.
- **Admin (tu billetera)**: la que inicializa el juego desde la web. Puede cambiar
  parámetros, pausar, sembrar el pozo y retirar ganancias de la casa.
- **Game authority (llave del servidor)**: solo puede *acreditar* premios, con topes
  on-chain (máx. 3x lo apostado en la ronda y máx. 10 % del pozo libre). No puede sacar SOL.

### Pago por habilidad
1. El jugador compromete N bloques con `iniciar_ronda` (se descuentan ya, no hay reintentos gratis).
2. Juega 60 s. El cliente solo registra sus lanzamientos `{tick, x}`.
3. El servidor repite la ronda con la misma semilla y física determinista y calcula:
   `puntos = segundos vivo × (1 + 0.25 × niveles de altura)` por bloque.
4. Premio = `precio × 0.9 × min(3, puntos / 40)` por bloque. Valores en `app/src/lib/skill.ts`.

## Paso 1 — Desplegar el contrato (devnet primero)

```bash
anchor keys sync          # genera el ID del programa y actualiza declare_id!
anchor build
anchor deploy --provider.cluster devnet
anchor keys list          # este es tu NEXT_PUBLIC_PROGRAM_ID
```

Después de `anchor build`, copia el IDL nuevo al frontend:

```bash
cp target/idl/casino_solana.json app/src/lib/idl.json
```

## Paso 2 — Llave del servidor

```bash
solana-keygen new -o authority.json
solana airdrop 1 $(solana-keygen pubkey authority.json) --url devnet
```

Necesita un poco de SOL para pagar las comisiones de red de las liquidaciones.
**No subas `authority.json` al repositorio.**

## Paso 3 — Vercel

1. *Add New → Project* → importa este repositorio.
2. **Root Directory: `app`** (importante; el framework se detecta como Next.js).
3. Variables de entorno (ver `.env.example`):

| Variable | Valor |
|---|---|
| `NEXT_PUBLIC_SOLANA_RPC_URL` | RPC (para mainnet usa uno privado: Helius, Triton, QuickNode) |
| `NEXT_PUBLIC_SOLANA_CLUSTER` | `devnet` o `mainnet-beta` |
| `NEXT_PUBLIC_PROGRAM_ID` | el de `anchor keys list` |
| `GAME_AUTHORITY_SECRET_KEY` | contenido de `authority.json` (secreto) |
| `SESSION_SECRET` | `openssl rand -hex 32` (secreto) |

4. Deploy.

## Paso 4 — Conectar tu billetera de tesorería

1. Abre la web desplegada y conecta **tu** billetera (Phantom/Solflare/Backpack).
2. Aparece el panel **👑 Tesorería (admin)**: la autoridad del juego se completa sola
   desde el servidor; elige la billetera de comisiones, precio y topes.
3. **Inicializar casino** → tu billetera queda como admin.
4. **Fondear pozo** con el SOL inicial para pagar premios.

## Antes de pasar a mainnet
- Calibrar `app/src/lib/skill.ts` con datos de devnet (el retorno promedio real).
- Auditoría del contrato.
- Revisar la regulación de juegos con dinero real en los países donde opere.
- Limitación conocida: el cliente conoce la semilla de su ronda (la necesita para
  mostrar los eventos), así que un bot podría optimizar sus lanzamientos. Para eliminarlo
  habría que transmitir los eventos desde el servidor en tiempo real.

## Tests

```bash
anchor test                       # 16 tests del contrato en validador local
cd app && npm run lint && npm run build
```
