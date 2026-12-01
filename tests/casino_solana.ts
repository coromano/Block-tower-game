import * as anchor from "@coral-xyz/anchor";
import { BN, Idl, Program } from "@coral-xyz/anchor";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { assert } from "chai";
import fs from "fs";
import path from "path";

const idl = JSON.parse(fs.readFileSync(path.join(__dirname, "../app/src/lib/idl.json"), "utf8"));

/**
 * Flujo completo del vault: inicializar, fondear, comprar, iniciar ronda,
 * liquidar (game authority), reclamar y retiro de la casa, más los casos que
 * deben fallar (topes, firmas equivocadas, doble liquidación).
 */
describe("casino_solana", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = new Program(idl as Idl, provider);
  const conn = provider.connection;
  const admin = provider.wallet.publicKey;

  const gameAuthority = Keypair.generate();
  const feeWallet = Keypair.generate().publicKey;
  const player = Keypair.generate();
  const session = Keypair.generate();

  const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const config = pda(Buffer.from("config"));
  const vault = pda(Buffer.from("vault"));
  const jugador = pda(Buffer.from("player"), player.publicKey.toBuffer());

  const PRECIO = new BN(0.01 * LAMPORTS_PER_SOL);
  const params = (over: Partial<Record<string, unknown>> = {}) => ({
    gameAuthority: gameAuthority.publicKey,
    feeWallet,
    feeBps: 100, // 1 %
    precioBloque: PRECIO,
    maxPayoutBps: 1_000, // 10 % del pozo libre por ronda
    maxMultiplicadorBps: 30_000, // 3x
    pausado: false,
    ...over,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const acc = program.account as any;

  const expectFail = async (p: Promise<unknown>, code: string) => {
    try {
      await p;
    } catch (e) {
      assert.include(String(e), code);
      return;
    }
    assert.fail(`se esperaba el error ${code}`);
  };

  const liquidar = (rondaId: number, premio: number, signer = gameAuthority) =>
    program.methods
      .liquidarPartida(new BN(rondaId), new BN(123), new BN(premio))
      .accountsPartial({ config, vault, jugador, gameAuthority: signer.publicKey })
      .signers([signer])
      .rpc();

  before(async () => {
    for (const k of [player.publicKey, gameAuthority.publicKey]) {
      const sig = await conn.requestAirdrop(k, 5 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, "confirmed");
    }
  });

  it("rechaza parámetros fuera de los límites", async () => {
    await expectFail(
      program.methods.inicializar(params({ feeBps: 5_000 })).accountsPartial({ config, vault, admin, systemProgram: SystemProgram.programId }).rpc(),
      "ParametroInvalido",
    );
  });

  it("inicializa la config y el vault", async () => {
    await program.methods.inicializar(params()).accountsPartial({ config, vault, admin, systemProgram: SystemProgram.programId }).rpc();
    const c = await acc.config.fetch(config);
    assert.ok(c.admin.equals(admin));
    assert.ok(c.gameAuthority.equals(gameAuthority.publicKey));
    assert.isAbove(await conn.getBalance(vault), 0);
  });

  it("el admin fondea el pozo", async () => {
    await program.methods
      .fondearPozo(new BN(2 * LAMPORTS_PER_SOL))
      .accountsPartial({ config, vault, donante: admin, systemProgram: SystemProgram.programId })
      .rpc();
  });

  it("el jugador crea su cuenta y compra bloques (99 % al vault, 1 % comisión)", async () => {
    const vaultAntes = await conn.getBalance(vault);
    await program.methods
      .comprarBloques(new BN(10))
      .accountsPartial({ config, vault, jugador, user: player.publicKey, feeWallet, systemProgram: SystemProgram.programId })
      .preInstructions([
        await program.methods.inicializarJugador().accountsPartial({ jugador, user: player.publicKey, systemProgram: SystemProgram.programId }).instruction(),
      ])
      .signers([player])
      .rpc();
    const j = await acc.jugador.fetch(jugador);
    assert.equal(j.creditos.toNumber(), 10);
    const costo = 10 * PRECIO.toNumber();
    assert.equal((await conn.getBalance(vault)) - vaultAntes, costo * 0.99);
    assert.equal(await conn.getBalance(feeWallet), costo * 0.01);
  });

  it("no acepta una billetera de comisiones distinta a la configurada", async () => {
    await expectFail(
      program.methods
        .comprarBloques(new BN(1))
        .accountsPartial({ config, vault, jugador, user: player.publicKey, feeWallet: player.publicKey, systemProgram: SystemProgram.programId })
        .signers([player])
        .rpc(),
      "ConstraintHasOne",
    );
  });

  it("iniciar ronda descuenta los bloques y guarda la llave de sesión", async () => {
    await program.methods
      .iniciarRonda(new BN(4), session.publicKey)
      .accountsPartial({ config, jugador, user: player.publicKey })
      .signers([player])
      .rpc();
    const j = await acc.jugador.fetch(jugador);
    assert.equal(j.creditos.toNumber(), 6);
    assert.isTrue(j.rondaActiva);
    assert.equal(j.rondaId.toNumber(), 1);
    assert.ok(j.rondaClave.equals(session.publicKey));
  });

  it("no permite abrir otra ronda mientras hay una activa", async () => {
    await expectFail(
      program.methods
        .iniciarRonda(new BN(1), session.publicKey)
        .accountsPartial({ config, jugador, user: player.publicKey })
        .signers([player])
        .rpc(),
      "RondaEnCurso",
    );
  });

  it("solo la game authority puede liquidar", async () => {
    await expectFail(liquidar(1, 1, player), "ConstraintHasOne");
  });

  it("rechaza premios sobre el multiplicador máximo", async () => {
    // 4 bloques × 0.01 SOL × 3 = 0.12 SOL de tope
    await expectFail(liquidar(1, 0.13 * LAMPORTS_PER_SOL), "PremioExcesivo");
  });

  it("liquida la ronda y acredita el premio como pendiente", async () => {
    const premio = 0.05 * LAMPORTS_PER_SOL;
    await liquidar(1, premio);
    const j = await acc.jugador.fetch(jugador);
    assert.isFalse(j.rondaActiva);
    assert.equal(j.pendiente.toNumber(), premio);
    assert.equal(j.recordPuntaje.toNumber(), 123);
    const c = await acc.config.fetch(config);
    assert.equal(c.totalPendiente.toNumber(), premio);
  });

  it("no se puede liquidar dos veces la misma ronda", async () => {
    await expectFail(liquidar(1, 1), "RondaInvalida");
  });

  it("el admin no puede retirar lo que se les debe a los jugadores", async () => {
    const rent = await conn.getMinimumBalanceForRentExemption(0);
    const c = await acc.config.fetch(config);
    const libre = (await conn.getBalance(vault)) - rent - c.totalPendiente.toNumber();
    await expectFail(
      program.methods.retirarCasa(new BN(libre + 1)).accountsPartial({ config, vault, admin, systemProgram: SystemProgram.programId }).rpc(),
      "FondosInsuficientes",
    );
  });

  it("el jugador cobra su premio desde el vault", async () => {
    const antes = await conn.getBalance(player.publicKey);
    await program.methods
      .reclamar()
      .accountsPartial({ config, vault, jugador, user: player.publicKey, systemProgram: SystemProgram.programId })
      .signers([player])
      .rpc();
    const despues = await conn.getBalance(player.publicKey);
    assert.approximately(despues - antes, 0.05 * LAMPORTS_PER_SOL, 10_000); // menos la comisión de red
    const j = await acc.jugador.fetch(jugador);
    assert.equal(j.pendiente.toNumber(), 0);
    assert.equal((await acc.config.fetch(config)).totalPendiente.toNumber(), 0);
  });

  it("nadie más puede cobrar por el jugador", async () => {
    const intruso = Keypair.generate();
    await expectFail(
      program.methods
        .reclamar()
        .accountsPartial({ config, vault, jugador, user: intruso.publicKey, systemProgram: SystemProgram.programId })
        .signers([intruso])
        .rpc(),
      "ConstraintSeeds",
    );
  });

  it("solo el admin cambia la config y puede pausar", async () => {
    await expectFail(
      program.methods
        .actualizarConfig(params({ pausado: true }))
        .accountsPartial({ config, admin: player.publicKey })
        .signers([player])
        .rpc(),
      "ConstraintHasOne",
    );
    await program.methods.actualizarConfig(params({ pausado: true })).accountsPartial({ config, admin }).rpc();
    await expectFail(
      program.methods
        .iniciarRonda(new BN(1), session.publicKey)
        .accountsPartial({ config, jugador, user: player.publicKey })
        .signers([player])
        .rpc(),
      "JuegoPausado",
    );
    await program.methods.actualizarConfig(params()).accountsPartial({ config, admin }).rpc();
  });

  it("el admin retira ganancias libres de la casa", async () => {
    await program.methods
      .retirarCasa(new BN(0.1 * LAMPORTS_PER_SOL))
      .accountsPartial({ config, vault, admin, systemProgram: SystemProgram.programId })
      .rpc();
  });
});
