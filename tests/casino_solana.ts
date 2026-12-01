import * as anchor from "@coral-xyz/anchor";
import { BN, Idl, Program } from "@coral-xyz/anchor";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { assert } from "chai";
import fs from "fs";
import path from "path";

const idl = JSON.parse(fs.readFileSync(path.join(__dirname, "../app/src/lib/idl.json"), "utf8"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Bóveda sin retiros del admin: compras, goteo, rondas, racha, jackpot,
 * temporada, timelock de configuración y cobro de premios.
 * Requiere el programa cargado como upgradeable con el wallet del provider
 * como upgrade authority (anchor test lo hace así).
 */
describe("casino_solana", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = new Program(idl as Idl, provider);
  const conn = provider.connection;
  const admin = provider.wallet.publicKey;
  const sp = SystemProgram.programId;

  const gameAuthority = Keypair.generate();
  const feeWallet = Keypair.generate().publicKey;
  const player = Keypair.generate();
  const session = Keypair.generate();

  const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const config = pda(Buffer.from("config"));
  const vault = pda(Buffer.from("vault"));
  const temporada = pda(Buffer.from("temporada"));
  const jugador = pda(Buffer.from("player"), player.publicKey.toBuffer());
  const programData = PublicKey.findProgramAddressSync(
    [program.programId.toBuffer()],
    new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"),
  )[0];

  const PRECIO = 0.01 * LAMPORTS_PER_SOL;
  const params = (over: Record<string, unknown> = {}) => ({
    admin,
    gameAuthority: gameAuthority.publicKey,
    feeWallet,
    feeBps: 100,
    precioBloque: new BN(PRECIO),
    maxMultiplicadorBps: 30_000,
    goteoBpsHora: 500,
    jackpotBps: 1_000,
    jackpotPagoBps: 5_000,
    jackpotPuntaje: new BN(2_000),
    temporadaBps: 1_000,
    temporadaDuracion: new BN(7 * 86_400),
    rachaPuntajeMin: new BN(800),
    rachaBonoBps: 2_000,
    rachaMax: 5,
    ...over,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const acc = program.account as any;
  const cfg = () => acc.config.fetch(config);
  const jug = () => acc.jugador.fetch(jugador);

  const expectFail = async (p: Promise<unknown>, code: string) => {
    try {
      await p;
    } catch (e) {
      assert.include(String(e), code);
      return;
    }
    assert.fail(`se esperaba el error ${code}`);
  };

  const iniciar = (bloques: number) =>
    program.methods
      .iniciarRonda(new BN(bloques), session.publicKey)
      .accountsPartial({ config, jugador, user: player.publicKey })
      .signers([player])
      .rpc();

  const liquidar = (rondaId: number, puntaje: number, premioBase: number, signer = gameAuthority) =>
    program.methods
      .liquidarPartida(new BN(rondaId), new BN(puntaje), new BN(premioBase), [{ t: 0, x: 600 }])
      .accountsPartial({ config, temporada, vault, jugador, gameAuthority: signer.publicKey })
      .signers([signer])
      .rpc();

  const inicializar = (signer: Keypair | null, timelock = 3_600, over = {}) => {
    const m = program.methods
      .inicializar(params(over), new BN(timelock))
      .accountsPartial({
        config,
        temporada,
        vault,
        admin: signer ? signer.publicKey : admin,
        program: program.programId,
        programData,
        systemProgram: sp,
      });
    return signer ? m.signers([signer]).rpc() : m.rpc();
  };

  before(async () => {
    for (const k of [player.publicKey, gameAuthority.publicKey]) {
      await conn.confirmTransaction(await conn.requestAirdrop(k, 5 * LAMPORTS_PER_SOL), "confirmed");
    }
  });

  it("solo la upgrade authority puede inicializar", async () => {
    await expectFail(inicializar(player), "NoAutorizado");
  });

  it("rechaza parámetros fuera de los límites duros", async () => {
    await expectFail(inicializar(null, 3_600, { feeBps: 5_000 }), "ParametroInvalido");
    await expectFail(inicializar(null, 3_600, { goteoBpsHora: 900 }), "ParametroInvalido");
    await expectFail(inicializar(null, 60), "ParametroInvalido");
  });

  it("inicializa config, vault y temporada 1", async () => {
    await inicializar(null);
    const c = await cfg();
    assert.ok(c.admin.equals(admin));
    assert.equal(c.timelockSeg.toNumber(), 3_600);
    const t = await acc.temporada.fetch(temporada);
    assert.equal(t.id.toNumber(), 1);
  });

  it("donar al pozo va a la reserva, no a premios liberados", async () => {
    await program.methods
      .fondearPozo(new BN(1_000 * LAMPORTS_PER_SOL))
      .accountsPartial({ config, vault, donante: admin, systemProgram: sp })
      .rpc();
    assert.isBelow((await cfg()).liberado.toNumber(), 0.1 * LAMPORTS_PER_SOL);
  });

  it("compra: 1 % comisión, 10 % jackpot, 10 % temporada, resto reserva", async () => {
    await program.methods
      .comprarBloques(new BN(10))
      .accountsPartial({ config, vault, jugador, user: player.publicKey, feeWallet, systemProgram: sp })
      .preInstructions([
        await program.methods.inicializarJugador().accountsPartial({ jugador, user: player.publicKey, systemProgram: sp }).instruction(),
      ])
      .signers([player])
      .rpc();
    const costo = 10 * PRECIO;
    const alVault = costo * 0.99;
    const c = await cfg();
    assert.equal(await conn.getBalance(feeWallet), costo * 0.01);
    assert.equal(c.jackpot.toNumber(), Math.floor(alVault * 0.1));
    assert.equal(c.bolsaTemporada.toNumber(), Math.floor(alVault * 0.1));
    assert.equal((await jug()).creditos.toNumber(), 10);
  });

  it("el goteo libera la reserva con el tiempo", async () => {
    const antes = (await cfg()).liberado.toNumber();
    await sleep(3_000);
    await program.methods
      .fondearPozo(new BN(1))
      .accountsPartial({ config, vault, donante: admin, systemProgram: sp })
      .rpc();
    const liberado = (await cfg()).liberado.toNumber() - antes;
    // 5 %/h de ~1000 SOL ≈ 0.014 SOL por segundo
    assert.isAbove(liberado, 0.02 * LAMPORTS_PER_SOL);
    assert.isBelow(liberado, 0.5 * LAMPORTS_PER_SOL);
  });

  it("iniciar ronda descuenta bloques y fija una semilla pública", async () => {
    await iniciar(4);
    const j = await jug();
    assert.equal(j.creditos.toNumber(), 6);
    assert.isTrue(j.rondaActiva);
    assert.isAbove(j.rondaSemilla, 0);
    assert.ok(j.rondaClave.equals(session.publicKey));
    await expectFail(iniciar(1), "RondaEnCurso");
  });

  it("solo la game authority liquida", async () => {
    await expectFail(liquidar(1, 900, 1000, player), "ConstraintHasOne");
  });

  it("liquida con racha x1 (+20 %) y registra el ranking de temporada", async () => {
    await liquidar(1, 900, 1_000_000);
    const j = await jug();
    assert.equal(j.racha, 1);
    assert.isFalse(j.rondaActiva);
    assert.equal(j.pendiente.toNumber(), 1_200_000);
    const t = await acc.temporada.fetch(temporada);
    assert.ok(t.top[0].jugador.equals(player.publicKey));
    assert.equal(t.top[0].puntaje.toNumber(), 900);
    await expectFail(liquidar(1, 900, 1), "RondaInvalida");
  });

  it("el premio nunca supera el multiplicador máximo (3x la apuesta)", async () => {
    const antes = (await jug()).pendiente.toNumber();
    await iniciar(1);
    await liquidar(2, 900, 999 * PRECIO);
    assert.equal((await jug()).pendiente.toNumber() - antes, 3 * PRECIO);
  });

  it("la racha se reinicia si el puntaje no alcanza el mínimo", async () => {
    await iniciar(1);
    await liquidar(3, 100, 0);
    assert.equal((await jug()).racha, 0);
  });

  it("superar el puntaje objetivo paga la mitad del jackpot", async () => {
    const jackpot = (await cfg()).jackpot.toNumber();
    const antes = (await jug()).pendiente.toNumber();
    await iniciar(1);
    await liquidar(4, 2_500, 0);
    const c = await cfg();
    assert.equal(c.jackpot.toNumber(), jackpot - Math.floor(jackpot / 2));
    assert.equal((await jug()).pendiente.toNumber() - antes, Math.floor(jackpot / 2));
    const t = await acc.temporada.fetch(temporada);
    assert.equal(t.top[0].puntaje.toNumber(), 2_500, "el ranking guarda la mejor ronda");
  });

  it("la temporada no se puede cerrar antes de tiempo", async () => {
    await expectFail(
      program.methods
        .cerrarTemporada()
        .accountsPartial({ config, temporada })
        .remainingAccounts([{ pubkey: jugador, isSigner: false, isWritable: true }])
        .rpc(),
      "TemporadaEnCurso",
    );
  });

  it("los cambios de config esperan el timelock y solo los propone el admin", async () => {
    const nuevo = params({ gameAuthority: player.publicKey });
    await expectFail(
      program.methods.proponerConfig(nuevo).accountsPartial({ config, admin: player.publicKey }).signers([player]).rpc(),
      "ConstraintHasOne",
    );
    await program.methods.proponerConfig(nuevo).accountsPartial({ config, admin }).rpc();
    await expectFail(program.methods.aplicarConfig().accountsPartial({ config }).rpc(), "TimelockActivo");
    assert.ok((await cfg()).gameAuthority.equals(gameAuthority.publicKey), "nada cambió todavía");
    await program.methods.cancelarPropuesta().accountsPartial({ config, admin }).rpc();
    assert.isNull((await cfg()).propuesta);
  });

  it("la pausa frena compras y rondas, pero nunca los cobros", async () => {
    await program.methods.pausar(true).accountsPartial({ config, admin }).rpc();
    await expectFail(iniciar(1), "JuegoPausado");
    const antes = await conn.getBalance(player.publicKey);
    const pendiente = (await jug()).pendiente.toNumber();
    await program.methods
      .reclamar()
      .accountsPartial({ config, vault, jugador, user: player.publicKey, systemProgram: sp })
      .signers([player])
      .rpc();
    assert.approximately((await conn.getBalance(player.publicKey)) - antes, pendiente, 10_000);
    assert.equal((await jug()).pendiente.toNumber(), 0);
    await program.methods.pausar(false).accountsPartial({ config, admin }).rpc();
  });

  it("nadie más puede cobrar por el jugador", async () => {
    const intruso = Keypair.generate();
    await expectFail(
      program.methods
        .reclamar()
        .accountsPartial({ config, vault, jugador, user: intruso.publicKey, systemProgram: sp })
        .signers([intruso])
        .rpc(),
      "ConstraintSeeds",
    );
  });

  it("el programa no expone ninguna instrucción de retiro para el admin", () => {
    const nombres = (idl.instructions as { name: string }[]).map((i) => i.name);
    assert.sameMembers(nombres, [
      "inicializar",
      "proponer_config",
      "cancelar_propuesta",
      "aplicar_config",
      "pausar",
      "fondear_pozo",
      "inicializar_jugador",
      "comprar_bloques",
      "iniciar_ronda",
      "liquidar_partida",
      "cerrar_temporada",
      "reclamar",
    ]);
  });
});
