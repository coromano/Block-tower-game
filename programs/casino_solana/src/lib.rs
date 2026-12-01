use anchor_lang::prelude::*;
use anchor_lang::system_program::{transfer, Transfer};

// Después de `anchor keys sync` este ID se reemplaza por el del programa desplegado.
declare_id!("9bygE6GBpYoj6Yz77VEJEy1Rpf59uaWHcdNdzFwbg6Yu");

// --- SEEDS ---
pub const SEED_CONFIG: &[u8] = b"config";
pub const SEED_VAULT: &[u8] = b"vault";
pub const SEED_JUGADOR: &[u8] = b"player";

// --- LÍMITES DE SEGURIDAD (no configurables) ---
/// Comisión máxima para la billetera de comisiones: 10 %.
pub const MAX_FEE_BPS: u16 = 1_000;
/// Una sola liquidación nunca puede llevarse más del 20 % del pozo libre.
pub const MAX_PAYOUT_BPS: u16 = 2_000;
/// Un premio nunca supera 5x lo que costaron los bloques usados.
pub const MAX_MULTIPLICADOR_BPS: u32 = 50_000;
pub const MAX_BLOQUES_POR_COMPRA: u64 = 100;
/// Bloques máximos por ronda (igual que SIM.MAX_DROPS_PER_ROUND en el frontend).
pub const MAX_BLOQUES_POR_RONDA: u64 = 40;
/// Una ronda sin liquidar vence a los 3 minutos y sus bloques se pierden.
pub const RONDA_EXPIRA_SEG: i64 = 180;
pub const BPS: u128 = 10_000;

/// Programa de Block Tower.
///
/// Flujo del dinero:
/// 1. El jugador compra bloques: el SOL va al `vault` (PDA del programa) y una
///    comisión opcional a `fee_wallet`.
/// 2. Para jugar, el jugador compromete N bloques con `iniciar_ronda`: se
///    descuentan en ese momento, así no se puede abandonar una ronda mala y
///    reintentar gratis. La semilla de la ronda depende de `ronda_id`.
/// 3. Al terminar, el servidor del juego (`game_authority`) repite la partida,
///    calcula el puntaje de habilidad y llama a `liquidar_partida`, que acredita
///    el premio como saldo pendiente del jugador.
/// 4. El jugador retira su saldo pendiente con `reclamar`. Solo el propio
///    jugador puede retirar; el servidor nunca mueve SOL fuera del vault.
#[program]
pub mod casino_solana {
    use super::*;

    /// Crea la configuración global y el vault. Quien firma queda como admin.
    pub fn inicializar(ctx: Context<Inicializar>, params: ConfigParams) -> Result<()> {
        params.validar()?;

        let config = &mut ctx.accounts.config;
        config.admin = ctx.accounts.admin.key();
        config.bump = ctx.bumps.config;
        config.vault_bump = ctx.bumps.vault;
        config.total_pendiente = 0;
        config.aplicar(&params);

        // El vault es una cuenta del System Program sin datos: necesita el mínimo
        // de renta para existir. Lo pone el admin una única vez.
        let renta = Rent::get()?.minimum_balance(0);
        let faltante = renta.saturating_sub(ctx.accounts.vault.lamports());
        if faltante > 0 {
            transfer(
                CpiContext::new(
                    ctx.accounts.system_program.to_account_info(),
                    Transfer {
                        from: ctx.accounts.admin.to_account_info(),
                        to: ctx.accounts.vault.to_account_info(),
                    },
                ),
                faltante,
            )?;
        }

        emit!(ConfigActualizada {
            admin: config.admin,
            game_authority: config.game_authority,
            fee_wallet: config.fee_wallet,
        });
        Ok(())
    }

    /// El admin cambia parámetros (autoridad del juego, comisión, precio, pausa...).
    pub fn actualizar_config(ctx: Context<AdminConfig>, params: ConfigParams) -> Result<()> {
        params.validar()?;
        let config = &mut ctx.accounts.config;
        config.aplicar(&params);
        emit!(ConfigActualizada {
            admin: config.admin,
            game_authority: config.game_authority,
            fee_wallet: config.fee_wallet,
        });
        Ok(())
    }

    /// Cualquiera puede agregar SOL al pozo (por ejemplo, el admin para sembrarlo).
    pub fn fondear_pozo(ctx: Context<FondearPozo>, monto: u64) -> Result<()> {
        require!(monto > 0, ErrorJuego::MontoInvalido);
        transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.donante.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                },
            ),
            monto,
        )?;
        Ok(())
    }

    pub fn inicializar_jugador(ctx: Context<InicializarJugador>) -> Result<()> {
        let jugador = &mut ctx.accounts.jugador;
        jugador.authority = ctx.accounts.user.key();
        jugador.bump = ctx.bumps.jugador;
        Ok(())
    }

    /// Compra `cantidad` bloques al precio fijo de la configuración.
    pub fn comprar_bloques(ctx: Context<ComprarBloques>, cantidad: u64) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(!config.pausado, ErrorJuego::JuegoPausado);
        require!(
            cantidad > 0 && cantidad <= MAX_BLOQUES_POR_COMPRA,
            ErrorJuego::CantidadInvalida
        );

        let costo = config
            .precio_bloque
            .checked_mul(cantidad)
            .ok_or(ErrorJuego::Overflow)?;
        let comision = bps(costo, config.fee_bps as u128)?;
        let al_pozo = costo.checked_sub(comision).ok_or(ErrorJuego::Overflow)?;

        let sys = ctx.accounts.system_program.to_account_info();
        let user = ctx.accounts.user.to_account_info();
        transfer(
            CpiContext::new(
                sys.clone(),
                Transfer {
                    from: user.clone(),
                    to: ctx.accounts.vault.to_account_info(),
                },
            ),
            al_pozo,
        )?;
        if comision > 0 {
            transfer(
                CpiContext::new(
                    sys,
                    Transfer {
                        from: user,
                        to: ctx.accounts.fee_wallet.to_account_info(),
                    },
                ),
                comision,
            )?;
        }

        let jugador = &mut ctx.accounts.jugador;
        jugador.creditos = jugador
            .creditos
            .checked_add(cantidad)
            .ok_or(ErrorJuego::Overflow)?;
        jugador.total_invertido = jugador
            .total_invertido
            .checked_add(costo)
            .ok_or(ErrorJuego::Overflow)?;

        emit!(BloquesComprados {
            jugador: jugador.authority,
            cantidad,
            costo,
            comision,
        });
        Ok(())
    }

    /// El jugador compromete `bloques` para una ronda. Se descuentan ya.
    /// `clave_sesion` es una llave efímera generada en el navegador: con ella el
    /// cliente firma sus jugadas al final sin pedir otra aprobación a la billetera.
    pub fn iniciar_ronda(
        ctx: Context<IniciarRonda>,
        bloques: u64,
        clave_sesion: Pubkey,
    ) -> Result<()> {
        require!(!ctx.accounts.config.pausado, ErrorJuego::JuegoPausado);
        require!(
            bloques > 0 && bloques <= MAX_BLOQUES_POR_RONDA,
            ErrorJuego::CantidadInvalida
        );
        let ahora = Clock::get()?.unix_timestamp;
        let jugador = &mut ctx.accounts.jugador;
        require!(
            !jugador.ronda_activa || ahora > jugador.ronda_inicio + RONDA_EXPIRA_SEG,
            ErrorJuego::RondaEnCurso
        );
        require!(
            bloques <= jugador.creditos,
            ErrorJuego::CreditosInsuficientes
        );

        jugador.creditos -= bloques;
        jugador.ronda_id = jugador.ronda_id.checked_add(1).ok_or(ErrorJuego::Overflow)?;
        jugador.ronda_activa = true;
        jugador.ronda_bloques = bloques;
        jugador.ronda_inicio = ahora;
        jugador.ronda_clave = clave_sesion;

        emit!(RondaIniciada {
            jugador: jugador.authority,
            ronda_id: jugador.ronda_id,
            bloques,
        });
        Ok(())
    }

    /// Solo la `game_authority` (servidor del juego) puede liquidar una ronda.
    /// El premio queda como saldo pendiente; nunca sale SOL en esta instrucción.
    pub fn liquidar_partida(
        ctx: Context<LiquidarPartida>,
        ronda_id: u64,
        puntaje: u64,
        premio: u64,
    ) -> Result<()> {
        let config = &mut ctx.accounts.config;
        let jugador = &mut ctx.accounts.jugador;

        require!(
            jugador.ronda_activa && jugador.ronda_id == ronda_id,
            ErrorJuego::RondaInvalida
        );
        let bloques_usados = jugador.ronda_bloques;

        // Tope 1: multiplicador máximo sobre lo que costaron los bloques de la ronda.
        let costo_bloques = (config.precio_bloque as u128)
            .checked_mul(bloques_usados as u128)
            .ok_or(ErrorJuego::Overflow)?;
        let tope_mult = costo_bloques
            .checked_mul(config.max_multiplicador_bps as u128)
            .ok_or(ErrorJuego::Overflow)?
            / BPS;
        require!((premio as u128) <= tope_mult, ErrorJuego::PremioExcesivo);

        // Tope 2: porcentaje máximo del pozo libre (lo que no se le debe a nadie).
        let libre = pozo_libre(&ctx.accounts.vault.to_account_info(), config)?;
        let tope_pozo = bps(libre, config.max_payout_bps as u128)?;
        require!(premio <= tope_pozo, ErrorJuego::PremioExcesivo);

        jugador.ronda_activa = false;
        jugador.partidas = jugador.partidas.saturating_add(1);
        jugador.pendiente = jugador
            .pendiente
            .checked_add(premio)
            .ok_or(ErrorJuego::Overflow)?;
        jugador.total_ganado = jugador
            .total_ganado
            .checked_add(premio)
            .ok_or(ErrorJuego::Overflow)?;
        if puntaje > jugador.record_puntaje {
            jugador.record_puntaje = puntaje;
        }
        config.total_pendiente = config
            .total_pendiente
            .checked_add(premio)
            .ok_or(ErrorJuego::Overflow)?;

        emit!(PartidaLiquidada {
            jugador: jugador.authority,
            ronda_id,
            bloques_usados,
            puntaje,
            premio,
        });
        Ok(())
    }

    /// El jugador retira todo su saldo pendiente desde el vault.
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

        emit!(PremioReclamado {
            jugador: ctx.accounts.user.key(),
            monto,
        });
        Ok(())
    }

    /// El admin retira ganancias de la casa. Nunca puede tocar lo que se les
    /// debe a los jugadores (`total_pendiente`) ni la renta del vault.
    pub fn retirar_casa(ctx: Context<RetirarCasa>, monto: u64) -> Result<()> {
        require!(monto > 0, ErrorJuego::MontoInvalido);
        let libre = pozo_libre(&ctx.accounts.vault.to_account_info(), &ctx.accounts.config)?;
        require!(monto <= libre, ErrorJuego::FondosInsuficientes);

        let seeds: &[&[u8]] = &[SEED_VAULT, &[ctx.accounts.config.vault_bump]];
        transfer(
            CpiContext::new_with_signer(
                ctx.accounts.system_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.admin.to_account_info(),
                },
                &[seeds],
            ),
            monto,
        )?;
        Ok(())
    }
}

// --- HELPERS ---

fn bps(monto: u64, bps: u128) -> Result<u64> {
    let r = (monto as u128)
        .checked_mul(bps)
        .ok_or(ErrorJuego::Overflow)?
        / BPS;
    Ok(r as u64)
}

/// Saldo del vault que no pertenece a nadie: balance - renta - premios pendientes.
fn pozo_libre(vault: &AccountInfo, config: &Config) -> Result<u64> {
    let renta = Rent::get()?.minimum_balance(0);
    Ok(vault
        .lamports()
        .saturating_sub(renta)
        .saturating_sub(config.total_pendiente))
}

// --- PARÁMETROS ---

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct ConfigParams {
    pub game_authority: Pubkey,
    pub fee_wallet: Pubkey,
    pub fee_bps: u16,
    pub precio_bloque: u64,
    pub max_payout_bps: u16,
    pub max_multiplicador_bps: u32,
    pub pausado: bool,
}

impl ConfigParams {
    fn validar(&self) -> Result<()> {
        require!(self.fee_bps <= MAX_FEE_BPS, ErrorJuego::ParametroInvalido);
        require!(
            self.max_payout_bps > 0 && self.max_payout_bps <= MAX_PAYOUT_BPS,
            ErrorJuego::ParametroInvalido
        );
        require!(
            self.max_multiplicador_bps > 0 && self.max_multiplicador_bps <= MAX_MULTIPLICADOR_BPS,
            ErrorJuego::ParametroInvalido
        );
        require!(self.precio_bloque > 0, ErrorJuego::ParametroInvalido);
        require!(
            self.game_authority != Pubkey::default(),
            ErrorJuego::ParametroInvalido
        );
        Ok(())
    }
}

impl Config {
    fn aplicar(&mut self, p: &ConfigParams) {
        self.game_authority = p.game_authority;
        self.fee_wallet = p.fee_wallet;
        self.fee_bps = p.fee_bps;
        self.precio_bloque = p.precio_bloque;
        self.max_payout_bps = p.max_payout_bps;
        self.max_multiplicador_bps = p.max_multiplicador_bps;
        self.pausado = p.pausado;
    }
}

// --- CUENTAS ---

#[derive(Accounts)]
pub struct Inicializar<'info> {
    #[account(
        init,
        payer = admin,
        space = 8 + Config::INIT_SPACE,
        seeds = [SEED_CONFIG],
        bump
    )]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEED_VAULT], bump)]
    pub vault: SystemAccount<'info>,
    #[account(mut)]
    pub admin: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminConfig<'info> {
    #[account(mut, seeds = [SEED_CONFIG], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct FondearPozo<'info> {
    #[account(seeds = [SEED_CONFIG], bump = config.bump)]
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
    #[account(seeds = [SEED_CONFIG], bump = config.bump, has_one = fee_wallet)]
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
    #[account(seeds = [SEED_VAULT], bump = config.vault_bump)]
    pub vault: SystemAccount<'info>,
    #[account(
        mut,
        seeds = [SEED_JUGADOR, jugador.authority.as_ref()],
        bump = jugador.bump
    )]
    pub jugador: Account<'info, Jugador>,
    pub game_authority: Signer<'info>,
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

#[derive(Accounts)]
pub struct RetirarCasa<'info> {
    #[account(seeds = [SEED_CONFIG], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEED_VAULT], bump = config.vault_bump)]
    pub vault: SystemAccount<'info>,
    #[account(mut)]
    pub admin: Signer<'info>,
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
    pub max_payout_bps: u16,
    pub max_multiplicador_bps: u32,
    pub total_pendiente: u64,
    pub pausado: bool,
    pub bump: u8,
    pub vault_bump: u8,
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
    pub ronda_id: u64,
    pub ronda_bloques: u64,
    pub ronda_inicio: i64,
    pub ronda_clave: Pubkey,
    pub ronda_activa: bool,
    pub bump: u8,
}

// --- EVENTOS ---

#[event]
pub struct ConfigActualizada {
    pub admin: Pubkey,
    pub game_authority: Pubkey,
    pub fee_wallet: Pubkey,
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
}

#[event]
pub struct PartidaLiquidada {
    pub jugador: Pubkey,
    pub ronda_id: u64,
    pub bloques_usados: u64,
    pub puntaje: u64,
    pub premio: u64,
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
    #[msg("El premio supera los topes permitidos")]
    PremioExcesivo,
    #[msg("No hay saldo para reclamar")]
    SinSaldo,
    #[msg("Fondos insuficientes en el pozo")]
    FondosInsuficientes,
    #[msg("No autorizado")]
    NoAutorizado,
}
