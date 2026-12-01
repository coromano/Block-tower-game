# Lanzamiento de Block Tower

## Despliegue actual (devnet)

| | Dirección |
|---|---|
| Programa | `ACL72wX9trDQ6YYJdbhYAPmZXfirVejpmCqBnThN5VfV` |
| Vault (SOL del juego) | `3Fjc4akGzXTXwrVg2hrgWRGS1DyFRSJKhWNu8j66dkvt` |
| Multisig Squads (2 de 2) | `Eh6ncv6fb7rWCEgnqi7cEaGvntKLFbegLehTFxBogZuo` |
| Vault del multisig = admin + upgrade authority | `BZYabhV1HWagGuyZN9PPpYGzbHZLVsw13nQMKnEgYoxC` |
| Game authority (servidor) | `AXNbURcrXmeTYqZnFfi7X2VuXiR99xKkjzqZw4wd2Vuc` |
| Comisiones | `26iqDnyRhSfQXP5px9tfMrUrjyCeCqkxFPU7rmyB1KQu` |

Timelock de configuración: 24 h. Goteo: 1 %/hora.

## Cómo se mueve el dinero (bóveda sin retiros)

```
Jugador ──compra──▶ VAULT (PDA) ─┬─ 1 % ─▶ billetera de comisiones
                                 ├─ 10 % ─▶ JACKPOT
                                 ├─ 10 % ─▶ BOLSA DE TEMPORADA
                                 └─ resto ─▶ RESERVA ──goteo %/hora──▶ LIBERADO (premios de ronda)

Ronda ─▶ servidor repite la partida ─▶ liquidar_partida ─▶ premio (+ racha) desde LIBERADO
                                                        └▶ jackpot si puntaje ≥ objetivo
Fin de temporada ─▶ cerrar_temporada (cualquiera) ─▶ top 10 (30/20/12/10/8/6/5/4/3/2 %)
Jugador ◀──── reclamar ──── (nunca se pausa)
```

- **Nadie puede retirar el SOL del vault**, ni el admin: esa instrucción no existe.
  Solo sale como premio hacia jugadores. El único ingreso del dueño es la comisión de compra.
- **Goteo**: el pozo no se reparte de golpe; cada hora se libera un % fijo de la reserva.
- **Admin**: solo puede *proponer* cambios (esperan el timelock, visibles para todos),
  pausar compras en emergencias y donar al pozo. Debe ser un multisig (Squads).
- **Game authority** (servidor): acredita premios dentro de los topes on-chain.
- **Límites duros en el código** (nadie los puede cambiar): comisión ≤ 10 %, goteo ≤ 5 %/h,
  premio ≤ 5x la apuesta, bolsas ≤ 50 %, racha ≤ x2, timelock ≥ 1 h.

### Auditoría
- La **semilla** de cada ronda la fija el contrato en `iniciar_ronda` (pública).
- Las **jugadas** quedan dentro de la transacción de `liquidar_partida`.
- Cualquiera puede repetir la ronda: `GET /api/verificar?tx=<firma>` devuelve
  `"verificado": true` si puntaje y premio coinciden con la simulación.
- El panel **🔍 Transparencia** muestra vault, bolsas, admin, servidor y si el
  programa ya es inmutable.

### Pago por habilidad
`puntos = segundos vivo × (1 + 0.25 × niveles de altura)` por bloque;
premio base = `precio × 0.9 × min(3, puntos / 40)`; la racha suma +20 % por ronda
seguida sobre el mínimo (hasta x2). Valores en `app/src/lib/skill.ts` y en la config.

## Gobernanza recomendada
1. **Beta (devnet)**: upgrade authority y admin en un multisig Squads
   (https://app.squads.so), p. ej. 2 de 3 firmas.
2. **Auditoría** del contrato + build verificable (`solana-verify`).
3. **Inmutable**: `solana program set-upgrade-authority <PROGRAM_ID> --final`.
   Desde ahí nadie, ni el multisig, puede cambiar el código.

## Paso 1 — Desplegar el contrato (devnet primero)

```bash
anchor build
anchor deploy --provider.cluster devnet
# Inicializar (solo la upgrade authority puede): desde la web, panel 👑,
# con el multisig como "Admin". Después:
solana program set-upgrade-authority <PROGRAM_ID> --new-upgrade-authority <VAULT_SQUADS> --skip-new-upgrade-authority-signer-check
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

4. Deploy.

## Paso 4 — Inicializar
1. Abre la web con la billetera que es upgrade authority: aparece **👑 Administración**.
2. Pon como *Admin* la dirección del multisig, revisa parámetros y **Inicializar casino**.
3. **Fondear** la reserva con el SOL inicial (no se puede retirar: solo sale como premios).

## Antes de pasar a mainnet
- Calibrar `app/src/lib/skill.ts` con datos de devnet (el retorno promedio real).
- Auditoría del contrato.
- Revisar la regulación de juegos con dinero real en los países donde opere.
- Limitación conocida: el cliente conoce la semilla de su ronda (la necesita para
  mostrar los eventos), así que un bot podría optimizar sus lanzamientos.
- La game authority es el único punto de confianza que queda: si se filtra su llave,
  podría acreditar premios inflados dentro de los topes. Se reemplaza con
  `proponer_config` (con timelock) y todo lo que firma es auditable con /api/verificar.

## Tests

```bash
anchor test                       # 17 tests del contrato + cargo test (ranking)
cd app && npm run lint && npm run build
```
