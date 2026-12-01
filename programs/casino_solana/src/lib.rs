use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;
use anchor_lang::system_program::{transfer, Transfer};

declare_id!("ACL72wX9trDQ6YYJdbhYAPmZXfirVejpmCqBnThN5VfV");

// --- SEEDS ---
pub const SEED_CONFIG: &[u8] = b"config";
pub const SEED_VAULT: &[u8] = b"vault";
pub const SEED_JUGADOR: &[u8] = b"player";
pub const SEED_TEMPORADA: &[u8] = b"temporada";

// --- LÍMITES DUROS (no los puede cambiar nadie, ni el admin) ---
pub const BPS: u128 = 10_000;
/// Comisión máxima para la billetera de comisiones: 10 %.
pub const MAX_FEE_BPS: u16 = 1_000;
/// Un premio de ronda nunca supera 5x lo que costaron sus bloques.
pub const MAX_MULTIPLICADOR_BPS: u32 = 50_000;
/// El goteo nunca libera más del 5 % de la reserva por hora.
pub const MAX_GOTEO_BPS_HORA: u16 = 500;
/// Jackpot + temporada nunca se llevan más del 50 % de cada compra.
pub const MAX_BOLSAS_BPS: u16 = 5_000;
/// Bono de racha máximo: +100 % (x2).
pub const MAX_RACHA_TOTAL_BPS: u32 = 10_000;
/// Los cambios de configuración esperan al menos 1 hora a la vista de todos.
pub const MIN_TIMELOCK_SEG: i64 = 3_600;
pub const MAX_BLOQUES_POR_COMPRA: u64 = 100;
/// Bloques máximos por ronda (igual que SIM.MAX_DROPS_PER_ROUND en el frontend).
pub const MAX_BLOQUES_POR_RONDA: u64 = 40;
/// Una ronda sin liquidar vence a los 3 minutos y sus bloques se pierden.
pub const RONDA_EXPIRA_SEG: i64 = 180;
pub const TOP_TEMPORADA: usize = 10;
/// Reparto de la bolsa de temporada entre el top 10 (suma 100 %).
pub const PREMIOS_TEMPORADA_BPS: [u64; TOP_TEMPORADA] =
    [3_000, 2_000, 1_200, 1_000, 800, 600, 500, 400, 300, 200];

/// Block Tower: bóveda sin retiros del dueño.
///
/// Todo el SOL vive en `vault` (PDA). No existe ninguna instrucción que permita
/// al admin sacarlo: solo sale hacia jugadores mediante `reclamar`, después de
/// ganarlo en una ronda, en el jackpot o en el cierre de una temporada.
///
/// El saldo del vault se divide en bolsas contables:
///   reserva   → lo que aún no se puede repartir; gotea a `liberado` cada hora
///   liberado  → fondo para premios de ronda
///   jackpot   → crece con cada compra; se lo lleva quien supere `jackpot_puntaje`
///   temporada → se reparte al top 10 cuando termina la temporada
///   pendiente → premios ya ganados que los jugadores aún no retiraron
///
/// Auditoría: cada liquidación guarda en la transacción la semilla y las
/// jugadas de la ronda, así cualquiera puede repetir la simulación y comprobar
/// el puntaje (ver `scripts/verificar-ronda.ts`).
#[program]
pub mod casino_solana {
    use super::*;

    /// Crea la config, el vault y la primera temporada. Solo puede llamarla la
    /// upgrade authority del programa (evita que un tercero se adelante).
    pub fn inicializar(
        ctx: Context<Inicializar>,
        params: ConfigParams,
        timelock_seg: i64,
    ) -> Result<()> {
        params.validar()?;
        require!(timelock_seg >= MIN_TIMELOCK_SEG, ErrorJuego::ParametroInvalido);
        let ahora = Clock::get()?.unix_timestamp;

        let config = &mut ctx.accounts.config;
        config.aplicar(&params);
        config.timelock_seg = timelock_seg;
        config.ultimo_goteo = ahora;
        config.bump = ctx.bumps.config;
        config.vault_bump = ctx.bumps.vault;

        let temporada = &mut ctx.accounts.temporada;
        temporada.id = 1;
        temporada.fin = ahora + params.temporada_duracion;
        temporada.bump = ctx.bumps.temporada;

        // El vault (cuenta del System Program sin datos) necesita el mínimo de renta.
        let renta = Rent::get()?.minimum_balance(0);
        let faltante = renta.saturating_sub(ctx.accounts.vault.lamports());
        if faltante > 0 {
            pagar(
                &ctx.accounts.system_program,
                ctx.accounts.admin.to_account_info(),
                ctx.accounts.vault.to_account_info(),
                faltante,
            )?;
        }
        emit!(ConfigAplicada { admin: config.admin, game_authority: config.game_authority });
        Ok(())
    }

    /// El admin propone un cambio. Queda visible on-chain y recién se puede
    /// aplicar cuando pasa el timelock, para que los jugadores puedan revisarlo.
    pub fn proponer_config(ctx: Context<AdminConfig>, params: ConfigParams) -> Result<()> {
        params.validar()?;
        let config = &mut ctx.accounts.config;
        let eta = Clock::get()?.unix_timestamp + config.timelock_seg;
        config.propuesta = Some(params.clone());
        config.propuesta_eta = eta;
        emit!(ConfigPropuesta { params, eta });
        Ok(())
    }

    pub fn cancelar_propuesta(ctx: Context<AdminConfig>) -> Result<()> {
        let config = &mut ctx.accounts.config;
        config.propuesta = None;
        config.propuesta_eta = 0;
        Ok(())
    }

    /// Cualquiera puede aplicar una propuesta una vez vencido el timelock.
    pub fn aplicar_config(ctx: Context<AplicarConfig>) -> Result<()> {
        let config = &mut ctx.accounts.config;
        let params = config.propuesta.clone().ok_or(ErrorJuego::SinPropuesta)?;
        require!(
            Clock::get()?.unix_timestamp >= config.propuesta_eta,
            ErrorJuego::TimelockActivo
        );
        config.aplicar(&params);
        config.propuesta = None;
        config.propuesta_eta = 0;
        emit!(ConfigAplicada { admin: config.admin, game_authority: config.game_authority });
        Ok(())
    }

    /// Pausa inmediata de compras y rondas nuevas (emergencias). No afecta
    /// `reclamar` ni `liquidar_partida`: los jugadores siempre pueden cobrar.
    pub fn pausar(ctx: Context<AdminConfig>, pausado: bool) -> Result<()> {
        ctx.accounts.config.pausado = pausado;
        Ok(())
    }

    /// Cualquiera puede donar SOL a la reserva (por ejemplo, para sembrar el pozo).
    pub fn fondear_pozo(ctx: Context<FondearPozo>, monto: u64) -> Result<()> {
        require!(monto > 0, ErrorJuego::MontoInvalido);
        let vault = ctx.accounts.vault.to_account_info();
        gotear(&mut ctx.accounts.config, vault.lamports())?;
        pagar(&ctx.accounts.system_program, ctx.accounts.donante.to_account_info(), vault, monto)?;
        Ok(())
    }

    pub fn inicializar_jugador(ctx: Context<InicializarJugador>) -> Result<()> {
        let jugador = &mut ctx.accounts.jugador;
        jugador.authority = ctx.accounts.user.key();
        jugador.bump = ctx.bumps.jugador;
        Ok(())
    }

    pub fn comprar_bloques(ctx: Context<ComprarBloques>, cantidad: u64) -> Result<()> {
        let vault_info = ctx.accounts.vault.to_account_info();
        let config = &mut ctx.accounts.config;
        require!(!config.pausado, ErrorJuego::JuegoPausado);
        require!(
            cantidad > 0 && cantidad <= MAX_BLOQUES_POR_COMPRA,
            ErrorJuego::CantidadInvalida
        );
        gotear(config, vault_info.lamports())?;

        let costo = config.precio_bloque.checked_mul(cantidad).ok_or(ErrorJuego::Overflow)?;
        let comision = bps(costo, config.fee_bps as u64)?;
        let al_vault = costo - comision;
        let al_jackpot = bps(al_vault, config.jackpot_bps as u64)?;
        let a_temporada = bps(al_vault, config.temporada_bps as u64)?;
        config.jackpot = add(config.jackpot, al_jackpot)?;
        config.bolsa_temporada = add(config.bolsa_temporada, a_temporada)?;

        let user = ctx.accounts.user.to_account_info();
        pagar(&ctx.accounts.system_program, user.clone(), vault_info, al_vault)?;
        if comision > 0 {
            pagar(
                &ctx.accounts.system_program,
                user,
                ctx.accounts.fee_wallet.to_account_info(),
                comision,
            )?;
        }

        let jugador = &mut ctx.accounts.jugador;
        jugador.creditos = add(jugador.creditos, cantidad)?;
        jugador.total_invertido = add(jugador.total_invertido, costo)?;
        emit!(BloquesComprados { jugador: jugador.authority, cantidad, costo, comision });
        Ok(())
    }

    /// El jugador compromete `bloques` (se descuentan ya: no hay reintentos
    /// gratis). La semilla de la ronda se fija on-chain y es pública.
    /// `clave_sesion` es una llave efímera del navegador que firmará las jugadas.
    pub fn iniciar_ronda(ctx: Context<IniciarRonda>, bloques: u64, clave_sesion: Pubkey) -> Result<()> {
        require!(!ctx.accounts.config.pausado, ErrorJuego::JuegoPausado);
        require!(
            bloques > 0 && bloques <= MAX_BLOQUES_POR_RONDA,
            ErrorJuego::CantidadInvalida
        );
        let clock = Clock::get()?;
        let jugador = &mut ctx.accounts.jugador;
        require!(
            !jugador.ronda_activa || clock.unix_timestamp > jugador.ronda_inicio + RONDA_EXPIRA_SEG,
            ErrorJuego::RondaEnCurso
        );
        require!(bloques <= jugador.creditos, ErrorJuego::CreditosInsuficientes);

        jugador.creditos -= bloques;
        jugador.ronda_id = add(jugador.ronda_id, 1)?;
        jugador.ronda_activa = true;
        jugador.ronda_bloques = bloques;
        jugador.ronda_inicio = clock.unix_timestamp;
        jugador.ronda_clave = clave_sesion;
        let h = hashv(&[
            jugador.authority.as_ref(),
            &jugador.ronda_id.to_le_bytes(),
            &clock.slot.to_le_bytes(),
            &clock.unix_timestamp.to_le_bytes(),
        ]);
        let b = h.to_bytes();
        // 31 bits, nunca 0 (igual que el RNG del frontend).
        jugador.ronda_semilla = (u32::from_le_bytes([b[0], b[1], b[2], b[3]]) & 0x7fff_ffff).max(1);

        emit!(RondaIniciada {
            jugador: jugador.authority,
            ronda_id: jugador.ronda_id,
            bloques,
            semilla: jugador.ronda_semilla,
        });
        Ok(())
    }

    /// Solo la `game_authority` liquida. Recibe el puntaje y el premio base que
    /// calculó repitiendo la ronda; el contrato aplica la racha, los topes, el
    /// jackpot y el ranking de temporada. Las jugadas quedan en la transacción
    /// para que cualquiera pueda verificar el puntaje.
    pub fn liquidar_partida(
        ctx: Context<LiquidarPartida>,
        ronda_id: u64,
        puntaje: u64,
        premio_base: u64,
        jugadas: Vec<Jugada>,
    ) -> Result<()> {
        let vault_lamports = ctx.accounts.vault.to_account_info().lamports();
        let config = &mut ctx.accounts.config;
        let jugador = &mut ctx.accounts.jugador;
        require!(
            jugador.ronda_activa && jugador.ronda_id == ronda_id,
            ErrorJuego::RondaInvalida
        );
        require!(
            jugadas.len() as u64 <= jugador.ronda_bloques,
            ErrorJuego::CantidadInvalida
        );
        gotear(config, vault_lamports)?;
        let bloques = jugador.ronda_bloques;

        // Racha: rondas seguidas sobre el puntaje mínimo suben el multiplicador.
        if puntaje >= config.racha_puntaje_min {
            jugador.racha = jugador.racha.saturating_add(1).min(config.racha_max);
        } else {
            jugador.racha = 0;
        }
        let bono_bps = (jugador.racha as u128) * (config.racha_bono_bps as u128);
        let mut premio = (premio_base as u128) * (BPS + bono_bps) / BPS;

        // Topes: multiplicador máximo sobre lo apostado y fondo liberado disponible.
        let costo = (config.precio_bloque as u128) * (bloques as u128);
        premio = premio.min(costo * (config.max_multiplicador_bps as u128) / BPS);
        let premio = (premio as u64).min(config.liberado);
        config.liberado -= premio;

        // Jackpot: lo gana quien supera el puntaje objetivo.
        let mut premio_jackpot = 0;
        if puntaje >= config.jackpot_puntaje && config.jackpot > 0 {
            premio_jackpot = bps(config.jackpot, config.jackpot_pago_bps as u64)?;
            config.jackpot -= premio_jackpot;
        }

        let total = add(premio, premio_jackpot)?;
        jugador.pendiente = add(jugador.pendiente, total)?;
        jugador.total_ganado = add(jugador.total_ganado, total)?;
        jugador.ronda_activa = false;
        jugador.partidas = jugador.partidas.saturating_add(1);
        jugador.record_puntaje = jugador.record_puntaje.max(puntaje);
        config.total_pendiente = add(config.total_pendiente, total)?;

        // Ranking de la temporada en curso.
        let temporada = &mut ctx.accounts.temporada;
        if Clock::get()?.unix_timestamp < temporada.fin {
            temporada.registrar(jugador.authority, puntaje);
        }

        emit!(PartidaLiquidada {
            jugador: jugador.authority,
            ronda_id,
            semilla: jugador.ronda_semilla,
            bloques,
            precio_bloque: config.precio_bloque,
            puntaje,
            premio_base,
            racha: jugador.racha,
            premio,
            premio_jackpot,
            temporada: temporada.id,
        });
        Ok(())
    }

    /// Cualquiera puede cerrar una temporada vencida. `remaining_accounts` son
    /// las cuentas `Jugador` del top, en orden. Reparte la bolsa y abre la siguiente.
    pub fn cerrar_temporada<'info>(ctx: Context<'_, '_, 'info, 'info, CerrarTemporada<'info>>) -> Result<()> {
        let ahora = Clock::get()?.unix_timestamp;
        let config = &mut ctx.accounts.config;
        let temporada = &mut ctx.accounts.temporada;
        require!(ahora >= temporada.fin, ErrorJuego::TemporadaEnCurso);

        let bolsa = config.bolsa_temporada;
        let mut pagado: u64 = 0;
        let mut cuentas = ctx.remaining_accounts.iter();
        for (i, puesto) in temporada.top.iter().enumerate() {
            if puesto.jugador == Pubkey::default() {
                break;
            }
            let info = cuentas.next().ok_or(ErrorJuego::CuentasTemporada)?;
            let esperado = Pubkey::find_program_address(&[SEED_JUGADOR, puesto.jugador.as_ref()], &crate::ID).0;
            require_keys_eq!(info.key(), esperado, ErrorJuego::CuentasTemporada);
            let mut jugador: Account<Jugador> = Account::try_from(info)?;
            let monto = bps(bolsa, PREMIOS_TEMPORADA_BPS[i])?;
            jugador.pendiente = add(jugador.pendiente, monto)?;
            jugador.total_ganado = add(jugador.total_ganado, monto)?;
            jugador.exit(&crate::ID)?;
            pagado = add(pagado, monto)?;
            emit!(PremioTemporada { temporada: temporada.id, puesto: i as u8 + 1, jugador: puesto.jugador, monto });
        }
        // Lo que no se repartió (menos de 10 jugadores) queda para la próxima.
        config.bolsa_temporada -= pagado;
        config.total_pendiente = add(config.total_pendiente, pagado)?;

        temporada.id += 1;
        temporada.fin = ahora + config.temporada_duracion;
        temporada.top = Default::default();
        Ok(())
    }

    /// El jugador retira todo lo que ganó. Nunca se pausa.
    pub fn reclamar(ctx: Context<Reclamar>) -> Result<()> {
        let monto = ctx.accounts.jugador.pendiente;
        require!(monto > 0, ErrorJuego::SinSaldo);
        let seeds: &[&[u8]] = &[SEED_VAULT, &[ctx.accounts.config.vault_bump]];
        transfer(
            CpiContext::new_with_signer(
                ctx.accounts.system_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.user.to_account_info(),
                },
                &[seeds],
            ),
            monto,
        )?;
        ctx.accounts.jugador.pendiente = 0;
        let config = &mut ctx.accounts.config;
        config.total_pendiente = config.total_pendiente.saturating_sub(monto);
        emit!(PremioReclamado { jugador: ctx.accounts.user.key(), monto });
        Ok(())
    }
}

// --- HELPERS ---

fn bps(monto: u64, bps: u64) -> Result<u64> {
    Ok(((monto as u128) * (bps as u128) / BPS) as u64)
}

fn add(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).ok_or_else(|| error!(ErrorJuego::Overflow))
}

fn pagar<'info>(
    sys: &Program<'info, System>,
    from: AccountInfo<'info>,
    to: AccountInfo<'info>,
    monto: u64,
) -> Result<()> {
    transfer(CpiContext::new(sys.to_account_info(), Transfer { from, to }), monto)
}

/// Libera parte de la reserva hacia `liberado`, proporcional al tiempo pasado.
fn gotear(config: &mut Config, vault_lamports: u64) -> Result<()> {
    let ahora = Clock::get()?.unix_timestamp;
    let dt = ahora.saturating_sub(config.ultimo_goteo).max(0) as u128;
    config.ultimo_goteo = ahora;
    if dt == 0 {
        return Ok(());
    }
    let reserva = config.reserva(vault_lamports, Rent::get()?.minimum_balance(0)) as u128;
    let liberar = (reserva * (config.goteo_bps_hora as u128) * dt / (3_600 * BPS)).min(reserva);
    config.liberado = add(config.liberado, liberar as u64)?;
    Ok(())
}

// --- PARÁMETROS ---

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct ConfigParams {
    pub admin: Pubkey,
    pub game_authority: Pubkey,
    pub fee_wallet: Pubkey,
    pub fee_bps: u16,
    pub precio_bloque: u64,
    pub max_multiplicador_bps: u32,
    pub goteo_bps_hora: u16,
    pub jackpot_bps: u16,
    pub jackpot_pago_bps: u16,
    pub jackpot_puntaje: u64,
    pub temporada_bps: u16,
    pub temporada_duracion: i64,
    pub racha_puntaje_min: u64,
    pub racha_bono_bps: u16,
    pub racha_max: u8,
}

impl ConfigParams {
    fn validar(&self) -> Result<()> {
        let ok = self.fee_bps <= MAX_FEE_BPS
            && self.max_multiplicador_bps > 0
            && self.max_multiplicador_bps <= MAX_MULTIPLICADOR_BPS
            && self.precio_bloque > 0
            && self.goteo_bps_hora > 0
            && self.goteo_bps_hora <= MAX_GOTEO_BPS_HORA
            && (self.jackpot_bps as u32 + self.temporada_bps as u32) <= MAX_BOLSAS_BPS as u32
            && self.jackpot_pago_bps > 0
            && self.jackpot_pago_bps as u128 <= BPS
            && self.jackpot_puntaje > 0
            && self.temporada_duracion >= 3_600
            && (self.racha_bono_bps as u32) * (self.racha_max as u32) <= MAX_RACHA_TOTAL_BPS
            && self.game_authority != Pubkey::default()
            && self.admin != Pubkey::default();
        require!(ok, ErrorJuego::ParametroInvalido);
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace)]
pub struct Jugada {
    pub t: u16,
    pub x: u16,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct Puesto {
    pub jugador: Pubkey,
    pub puntaje: u64,
}

// --- CUENTAS ---

#[derive(Accounts)]
pub struct Inicializar<'info> {
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [SEED_CONFIG], bump)]
    pub config: Account<'info, Config>,
    #[account(init, payer = admin, space = 8 + Temporada::INIT_SPACE, seeds = [SEED_TEMPORADA], bump)]
    pub temporada: Account<'info, Temporada>,
    #[account(mut, seeds = [SEED_VAULT], bump)]
    pub vault: SystemAccount<'info>,
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, crate::program::CasinoSolana>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ ErrorJuego::NoAutorizado)]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminConfig<'info> {
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct AplicarConfig<'info> {
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
pub struct FondearPozo<'info> {
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEED_VAULT], bump = config.vault_bump)]
    pub vault: SystemAccount<'info>,
    #[account(mut)]
    pub donante: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InicializarJugador<'info> {
    #[account(
        init,
        payer = user,
        space = 8 + Jugador::INIT_SPACE,
        seeds = [SEED_JUGADOR, user.key().as_ref()],
        bump
    )]
    pub jugador: Account<'info, Jugador>,
    #[account(mut)]
    pub user: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ComprarBloques<'info> {
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = fee_wallet)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEED_VAULT], bump = config.vault_bump)]
    pub vault: SystemAccount<'info>,
    #[account(
        mut,
        seeds = [SEED_JUGADOR, user.key().as_ref()],
        bump = jugador.bump,
        constraint = jugador.authority == user.key() @ ErrorJuego::NoAutorizado
    )]
    pub jugador: Account<'info, Jugador>,
    #[account(mut)]
    pub user: Signer<'info>,
    /// CHECK: dirección validada con `has_one = fee_wallet` contra la config.
    #[account(mut)]
    pub fee_wallet: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct IniciarRonda<'info> {
    #[account(seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [SEED_JUGADOR, user.key().as_ref()],
        bump = jugador.bump,
        constraint = jugador.authority == user.key() @ ErrorJuego::NoAutorizado
    )]
    pub jugador: Account<'info, Jugador>,
    pub user: Signer<'info>,
}

#[derive(Accounts)]
pub struct LiquidarPartida<'info> {
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = game_authority)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEED_TEMPORADA], bump = temporada.bump)]
    pub temporada: Account<'info, Temporada>,
    #[account(seeds = [SEED_VAULT], bump = config.vault_bump)]
    pub vault: SystemAccount<'info>,
    #[account(mut, seeds = [SEED_JUGADOR, jugador.authority.as_ref()], bump = jugador.bump)]
    pub jugador: Account<'info, Jugador>,
    pub game_authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct CerrarTemporada<'info> {
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEED_TEMPORADA], bump = temporada.bump)]
    pub temporada: Account<'info, Temporada>,
}

#[derive(Accounts)]
pub struct Reclamar<'info> {
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEED_VAULT], bump = config.vault_bump)]
    pub vault: SystemAccount<'info>,
    #[account(
        mut,
        seeds = [SEED_JUGADOR, user.key().as_ref()],
        bump = jugador.bump,
        constraint = jugador.authority == user.key() @ ErrorJuego::NoAutorizado
    )]
    pub jugador: Account<'info, Jugador>,
    #[account(mut)]
    pub user: Signer<'info>,
    pub system_program: Program<'info, System>,
}

// --- ESTADO ---

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub game_authority: Pubkey,
    pub fee_wallet: Pubkey,
    pub fee_bps: u16,
    pub precio_bloque: u64,
    pub max_multiplicador_bps: u32,
    pub goteo_bps_hora: u16,
    pub jackpot_bps: u16,
    pub jackpot_pago_bps: u16,
    pub jackpot_puntaje: u64,
    pub temporada_bps: u16,
    pub temporada_duracion: i64,
    pub racha_puntaje_min: u64,
    pub racha_bono_bps: u16,
    pub racha_max: u8,
    pub pausado: bool,
    /// Fijo desde `inicializar`; no se puede cambiar.
    pub timelock_seg: i64,
    pub propuesta: Option<ConfigParams>,
    pub propuesta_eta: i64,
    // Bolsas contables del vault
    pub total_pendiente: u64,
    pub liberado: u64,
    pub jackpot: u64,
    pub bolsa_temporada: u64,
    pub ultimo_goteo: i64,
    pub bump: u8,
    pub vault_bump: u8,
}

impl Config {
    fn aplicar(&mut self, p: &ConfigParams) {
        self.admin = p.admin;
        self.game_authority = p.game_authority;
        self.fee_wallet = p.fee_wallet;
        self.fee_bps = p.fee_bps;
        self.precio_bloque = p.precio_bloque;
        self.max_multiplicador_bps = p.max_multiplicador_bps;
        self.goteo_bps_hora = p.goteo_bps_hora;
        self.jackpot_bps = p.jackpot_bps;
        self.jackpot_pago_bps = p.jackpot_pago_bps;
        self.jackpot_puntaje = p.jackpot_puntaje;
        self.temporada_bps = p.temporada_bps;
        self.temporada_duracion = p.temporada_duracion;
        self.racha_puntaje_min = p.racha_puntaje_min;
        self.racha_bono_bps = p.racha_bono_bps;
        self.racha_max = p.racha_max;
    }

    /// Parte del vault que todavía no está asignada a ninguna bolsa.
    fn reserva(&self, vault_lamports: u64, renta: u64) -> u64 {
        vault_lamports
            .saturating_sub(renta)
            .saturating_sub(self.total_pendiente)
            .saturating_sub(self.liberado)
            .saturating_sub(self.jackpot)
            .saturating_sub(self.bolsa_temporada)
    }
}

#[account]
#[derive(InitSpace)]
pub struct Temporada {
    pub id: u64,
    pub fin: i64,
    pub top: [Puesto; TOP_TEMPORADA],
    pub bump: u8,
}

impl Temporada {
    /// Guarda el mejor puntaje de cada jugador y mantiene el top ordenado.
    fn registrar(&mut self, jugador: Pubkey, puntaje: u64) {
        if puntaje == 0 {
            return;
        }
        if let Some(p) = self.top.iter_mut().find(|p| p.jugador == jugador) {
            if puntaje <= p.puntaje {
                return;
            }
            p.puntaje = puntaje;
        } else {
            let ultimo = &mut self.top[TOP_TEMPORADA - 1];
            if ultimo.jugador != Pubkey::default() && puntaje <= ultimo.puntaje {
                return;
            }
            *ultimo = Puesto { jugador, puntaje };
        }
        // Vacíos al final; el resto de mayor a menor.
        self.top.sort_by(|a, b| {
            let va = a.jugador == Pubkey::default();
            let vb = b.jugador == Pubkey::default();
            va.cmp(&vb).then(b.puntaje.cmp(&a.puntaje))
        });
    }
}

#[account]
#[derive(InitSpace)]
pub struct Jugador {
    pub authority: Pubkey,
    pub creditos: u64,
    pub pendiente: u64,
    pub total_invertido: u64,
    pub total_ganado: u64,
    pub record_puntaje: u64,
    pub partidas: u64,
    pub racha: u8,
    pub ronda_id: u64,
    pub ronda_bloques: u64,
    pub ronda_inicio: i64,
    pub ronda_clave: Pubkey,
    pub ronda_semilla: u32,
    pub ronda_activa: bool,
    pub bump: u8,
}

// --- EVENTOS ---

#[event]
pub struct ConfigPropuesta {
    pub params: ConfigParams,
    pub eta: i64,
}

#[event]
pub struct ConfigAplicada {
    pub admin: Pubkey,
    pub game_authority: Pubkey,
}

#[event]
pub struct BloquesComprados {
    pub jugador: Pubkey,
    pub cantidad: u64,
    pub costo: u64,
    pub comision: u64,
}

#[event]
pub struct RondaIniciada {
    pub jugador: Pubkey,
    pub ronda_id: u64,
    pub bloques: u64,
    pub semilla: u32,
}

#[event]
pub struct PartidaLiquidada {
    pub jugador: Pubkey,
    pub ronda_id: u64,
    pub semilla: u32,
    pub bloques: u64,
    pub precio_bloque: u64,
    pub puntaje: u64,
    pub premio_base: u64,
    pub racha: u8,
    pub premio: u64,
    pub premio_jackpot: u64,
    pub temporada: u64,
}

#[event]
pub struct PremioTemporada {
    pub temporada: u64,
    pub puesto: u8,
    pub jugador: Pubkey,
    pub monto: u64,
}

#[event]
pub struct PremioReclamado {
    pub jugador: Pubkey,
    pub monto: u64,
}

// --- ERRORES ---

#[error_code]
pub enum ErrorJuego {
    #[msg("Monto inválido")]
    MontoInvalido,
    #[msg("Cantidad de bloques inválida")]
    CantidadInvalida,
    #[msg("Parámetro de configuración inválido")]
    ParametroInvalido,
    #[msg("El juego está pausado")]
    JuegoPausado,
    #[msg("Desbordamiento aritmético")]
    Overflow,
    #[msg("La ronda no está activa o ya fue liquidada")]
    RondaInvalida,
    #[msg("Ya tienes una ronda en curso")]
    RondaEnCurso,
    #[msg("El jugador no tiene suficientes bloques")]
    CreditosInsuficientes,
    #[msg("No hay saldo para reclamar")]
    SinSaldo,
    #[msg("No autorizado")]
    NoAutorizado,
    #[msg("No hay una propuesta de configuración")]
    SinPropuesta,
    #[msg("El cambio todavía está en su período de espera")]
    TimelockActivo,
    #[msg("La temporada todavía no termina")]
    TemporadaEnCurso,
    #[msg("Cuentas del top de temporada incorrectas")]
    CuentasTemporada,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pk(n: u8) -> Pubkey {
        Pubkey::new_from_array([n; 32])
    }

    #[test]
    fn reparto_de_temporada_suma_100_por_ciento() {
        assert_eq!(PREMIOS_TEMPORADA_BPS.iter().sum::<u64>(), BPS as u64);
    }

    #[test]
    fn ranking_guarda_la_mejor_ronda_y_ordena() {
        let mut t = Temporada { id: 1, fin: 0, top: Default::default(), bump: 0 };
        t.registrar(pk(1), 500);
        t.registrar(pk(2), 900);
        t.registrar(pk(1), 300); // peor que su récord: se ignora
        t.registrar(pk(1), 1_000); // mejora: sube al primer puesto
        assert_eq!(t.top[0].jugador, pk(1));
        assert_eq!(t.top[0].puntaje, 1_000);
        assert_eq!(t.top[1].jugador, pk(2));
        assert_eq!(t.top[2].jugador, Pubkey::default());
    }

    #[test]
    fn ranking_lleno_solo_admite_mejores_puntajes() {
        let mut t = Temporada { id: 1, fin: 0, top: Default::default(), bump: 0 };
        for i in 1..=10u8 {
            t.registrar(pk(i), i as u64 * 100);
        }
        t.registrar(pk(50), 50); // no entra
        assert!(t.top.iter().all(|p| p.jugador != pk(50)));
        t.registrar(pk(60), 550); // entra y saca al último (100)
        assert!(t.top.iter().any(|p| p.jugador == pk(60)));
        assert!(t.top.iter().all(|p| p.jugador != pk(1)));
        assert!(t.top.windows(2).all(|w| w[0].puntaje >= w[1].puntaje));
    }
}
