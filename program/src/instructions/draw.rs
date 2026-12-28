use crate::{
    assert_keys_equal, constants::AUTHORITY_SEED, events::DrawItemEvent, JellybeanError,
    JellybeanMachine, JellybeanState, MaxItemCharge, Prize, UnclaimedPrizes,
    LOADED_ITEM_ESCROW_AMOUNT_OFFSET, LOADED_ITEM_SIZE, LOADED_ITEM_SUPPLY_LOADED_OFFSET,
    LOADED_ITEM_SUPPLY_REDEMED_OFFSET,
};
use anchor_lang::{
    prelude::*,
    system_program::{transfer, Transfer},
};
use arrayref::array_ref;
use solana_program::sysvar;

/// Draws an item from the jellybean machine.
#[event_cpi]
#[derive(Accounts)]
pub struct Draw<'info> {
    /// Jellybean machine account.
    #[account(
        mut,
        has_one = mint_authority,
        constraint = jellybean_machine.state == JellybeanState::SaleLive @ JellybeanError::InvalidState
    )]
    jellybean_machine: Box<Account<'info, JellybeanMachine>>,

    /// CHECK: Safe due to seeds constraint
    #[account(
        mut,
        seeds = [
            AUTHORITY_SEED.as_bytes(),
            jellybean_machine.key().as_ref()
        ],
        bump
    )]
    authority_pda: UncheckedAccount<'info>,

    /// Jellybean machine mint authority (mint only allowed for the mint_authority).
    mint_authority: Signer<'info>,

    /// Payer for the transaction and account allocation (rent).
    #[account(mut)]
    payer: Signer<'info>,

    /// NFT account owner.
    ///
    /// CHECK: account not written or read from
    buyer: UncheckedAccount<'info>,

    /// Buyer unclaimed draws account.
    #[account(
        init_if_needed,
        seeds = [
            UnclaimedPrizes::SEED_PREFIX.as_bytes(),
            jellybean_machine.key().as_ref(),
            buyer.key().as_ref(),
        ],
        bump,
        space = if unclaimed_prizes.data_is_empty() {UnclaimedPrizes::space(0)} else {unclaimed_prizes.data_len()},
        payer = payer,
    )]
    unclaimed_prizes: Box<Account<'info, UnclaimedPrizes>>,

    /// Print fee account. Required if the jellybean machine has a print fee config.
    #[account(mut)]
    print_fee_account: Option<UncheckedAccount<'info>>,

    /// System program.
    system_program: Program<'info, System>,

    /// Rent.
    /// CHECK: account constraints checked in account trait
    #[account(address = sysvar::rent::id())]
    rent: UncheckedAccount<'info>,

    /// SlotHashes sysvar cluster data.
    ///
    /// CHECK: account constraints checked in account trait
    #[account(address = sysvar::slot_hashes::id())]
    recent_slothashes: UncheckedAccount<'info>,
}

/// Accounts to mint an NFT.
pub(crate) struct DrawAccounts<'info> {
    pub recent_slothashes: AccountInfo<'info>,
    pub payer: AccountInfo<'info>,
    pub authority_pda: AccountInfo<'info>,
    pub print_fee_account: Option<AccountInfo<'info>>,
    pub system_program: AccountInfo<'info>,
}

pub fn draw<'info>(ctx: Context<'info, Draw<'info>>) -> Result<()> {
    let jellybean_machine = &mut ctx.accounts.jellybean_machine;
    let unclaimed_prizes = &mut ctx.accounts.unclaimed_prizes;

    if unclaimed_prizes.jellybean_machine == Pubkey::default() {
        unclaimed_prizes.version = UnclaimedPrizes::CURRENT_VERSION;
        unclaimed_prizes.jellybean_machine = jellybean_machine.key();
        unclaimed_prizes.buyer = ctx.accounts.buyer.key();
    }

    // Calculate space needed for one more prize
    let current_len = unclaimed_prizes.prizes.len();
    let new_space = UnclaimedPrizes::space(current_len + 1);

    let rent = Rent::get()?;
    let new_rent_minimum = rent.minimum_balance(new_space);
    let current_lamports = unclaimed_prizes.to_account_info().lamports();

    let additional_lamports = new_rent_minimum.saturating_sub(current_lamports);
    if additional_lamports > 0 {
        // Transfer additional lamports from payer
        anchor_lang::system_program::transfer(
            anchor_lang::context::CpiContext::new(
                ctx.accounts.system_program.key(),
                anchor_lang::system_program::Transfer {
                    from: ctx.accounts.payer.to_account_info(),
                    to: unclaimed_prizes.to_account_info(),
                },
            ),
            additional_lamports,
        )?;
    }

    // Reallocate the account
    unclaimed_prizes.to_account_info().resize(new_space)?;

    let accounts = DrawAccounts {
        recent_slothashes: ctx.accounts.recent_slothashes.to_account_info(),
        payer: ctx.accounts.payer.to_account_info(),
        authority_pda: ctx.accounts.authority_pda.to_account_info(),
        print_fee_account: ctx
            .accounts
            .print_fee_account
            .as_ref()
            .map(|a| a.to_account_info()),
        system_program: ctx.accounts.system_program.to_account_info(),
    };

    let prize = process_draw(jellybean_machine, accounts)?;

    // Append prize to unclaimed_prizes - this should now have enough space
    unclaimed_prizes.prizes.push(prize);

    emit_cpi!(DrawItemEvent {
        authority: ctx.accounts.jellybean_machine.authority.key(),
        index: prize.item_index as u32,
        edition_number: prize.edition_number,
    });

    Ok(())
}

/// Mint a new NFT.
///
/// The index minted depends on the configuration of the jellybean machine: it could be
/// a psuedo-randomly selected one or sequential. In both cases, after minted a
/// specific index, the jellybean machine does not allow to mint the same index again.
pub(crate) fn process_draw<'a>(
    jellybean_machine: &mut Box<Account<'a, JellybeanMachine>>,
    accounts: DrawAccounts<'a>,
) -> Result<Prize> {
    let supply_loaded = jellybean_machine.supply_loaded;

    // are there items to be minted?
    if jellybean_machine.supply_redeemed >= supply_loaded {
        return err!(JellybeanError::JellybeanMachineEmpty);
    }

    // What the payer is charged depends on the item drawn below, and a buyer sets
    // the payer's balance and accounts. Anything that can fail on one item alone
    // would let a buyer revert the outcomes they do not want, so it has to fail
    // here, before the item is known, on every outcome alike.
    let MaxItemCharge {
        max_charge: max_item_charge,
        has_escrow,
        print_fee_due,
    } = {
        let account_info = jellybean_machine.to_account_info();
        let account_data = account_info.data.borrow();
        jellybean_machine.get_max_item_charge(&account_data)?
    };

    if print_fee_due {
        let print_fee_config = jellybean_machine
            .print_fee_config
            .as_ref()
            .ok_or(JellybeanError::PublicKeyMismatch)?;
        let fee_account = accounts
            .print_fee_account
            .as_ref()
            .ok_or(JellybeanError::PublicKeyMismatch)?;
        assert_keys_equal(
            fee_account.key(),
            print_fee_config.address,
            "Invalid print fee account",
        )?;
        // An executable account, or one the fee leaves below its rent floor, fails the
        // transaction, and only when the fee is charged.
        require!(
            !fee_account.executable,
            JellybeanError::InvalidPrintFeeAccount
        );
        let balance_after_fee = fee_account
            .lamports()
            .checked_add(print_fee_config.amount)
            .ok_or(JellybeanError::NumericalOverflowError)?;
        require_gte!(
            balance_after_fee,
            Rent::get()?.minimum_balance(fee_account.data_len()),
            JellybeanError::InvalidPrintFeeAccount
        );
    }

    if max_item_charge > 0 {
        // The system program debits only a wallet it owns that carries no data. A nonce
        // account can sign and pay fees, and with its prize account funded up front a
        // one-of-one never debits it, so only the items that charge would fail.
        require!(
            accounts.payer.owner == accounts.system_program.key && accounts.payer.data_is_empty(),
            JellybeanError::InvalidPayer
        );

        // Left below its rent floor by the charge, the payer fails the transaction too.
        let required_lamports = max_item_charge
            .checked_add(Rent::get()?.minimum_balance(accounts.payer.data_len()))
            .ok_or(JellybeanError::NumericalOverflowError)?;
        require_gte!(
            accounts.payer.lamports(),
            required_lamports,
            JellybeanError::InsufficientFunds
        );
    }

    // (2) selecting an item to mint
    let most_recent = {
        let data = accounts.recent_slothashes.data.borrow();
        *array_ref![data, 12, 8]
    };

    let clock = Clock::get()?;
    // seed for the random number is a combination of the slot_hash - timestamp
    let seed = u64::from_le_bytes(most_recent).saturating_sub(clock.unix_timestamp as u64);

    let target_supply_index: u64 = seed
        .checked_rem(supply_loaded - jellybean_machine.supply_redeemed)
        .ok_or(JellybeanError::NumericalOverflowError)?;

    let drawn = get_prize_and_update_supply_redeemed(
        jellybean_machine,
        jellybean_machine.items_loaded,
        target_supply_index,
    )?;

    jellybean_machine.supply_redeemed = jellybean_machine
        .supply_redeemed
        .checked_add(1)
        .ok_or(JellybeanError::NumericalOverflowError)?;

    // Sale has ended if this is the last item to be redeemed
    if jellybean_machine.supply_redeemed == supply_loaded {
        jellybean_machine.state = JellybeanState::SaleEnded;
    }

    // Always invoke the escrow transfer CPI when any remaining item has an
    // escrow deposit (with 0 lamports for items without escrow) so every
    // outcome consumes the same compute.
    if has_escrow {
        transfer(
            CpiContext::new(
                *accounts.system_program.key,
                Transfer {
                    from: accounts.payer.to_account_info(),
                    to: accounts.authority_pda,
                },
            ),
            drawn.escrow_amount,
        )?;
    }

    // Always invoke the print fee transfer CPI when any remaining item can pay
    // the print fee (with 0 lamports for 1/1s) so every outcome consumes the
    // same compute. Pre-selection checks already verified print_fee_config and
    // print_fee_account.
    if print_fee_due {
        let print_fee_config = jellybean_machine.print_fee_config.as_ref().unwrap();
        let fee_account = accounts.print_fee_account.as_ref().unwrap();
        // Is master edition (supply_loaded > 1)? Compute branchlessly; barrier
        // the subtraction result so LLVM cannot recognize and fold `(1 - x) >> 63`
        // back into a conditional jump.
        let is_master_mask = ((core::hint::black_box(1u64.wrapping_sub(drawn.supply_loaded as u64))
            as i64)
            >> 63) as u64;
        let fee_amount = print_fee_config.amount & is_master_mask;
        transfer(
            CpiContext::new(
                *accounts.system_program.key,
                Transfer {
                    from: accounts.payer.to_account_info(),
                    to: fee_account.to_account_info(),
                },
            ),
            fee_amount,
        )?;
    }

    Ok(drawn.prize)
}

struct DrawnItem {
    prize: Prize,
    supply_loaded: u32,
    escrow_amount: u64,
}

/// Get the prize for a given target supply index.
/// The target supply index is the index of the item in the remaining supply across all items.
/// Scans every loaded item branchlessly without early return so every outcome uses identical compute.
fn get_prize_and_update_supply_redeemed(
    jellybean_machine: &mut Box<Account<'_, JellybeanMachine>>,
    items_loaded: u8,
    target_supply_index: u64,
) -> Result<DrawnItem> {
    let account_info = jellybean_machine.to_account_info();
    let mut account_data = account_info.data.borrow_mut();

    let base_size = jellybean_machine.get_base_size();
    let mut remaining_supply_covered: u64 = core::hint::black_box(0);
    let mut found: u64 = 0;
    let mut chosen_index: u64 = 0;
    let mut chosen_position: u64 = 0;
    let mut chosen_supply_loaded: u64 = 0;
    let mut chosen_supply_redeemed: u64 = 0;

    for i in 0..items_loaded as usize {
        let position = base_size + i * LOADED_ITEM_SIZE;
        let supply_loaded = u32::from_le_bytes(*array_ref![
            account_data,
            position + LOADED_ITEM_SUPPLY_LOADED_OFFSET,
            4
        ]);
        let supply_redeemed = u32::from_le_bytes(*array_ref![
            account_data,
            position + LOADED_ITEM_SUPPLY_REDEMED_OFFSET,
            4
        ]);
        let remaining_supply = supply_loaded.saturating_sub(supply_redeemed) as u64;
        let next_covered = remaining_supply_covered.wrapping_add(remaining_supply);

        // Branchless range mask: u64::MAX iff
        // `remaining_supply_covered <= target_supply_index < next_covered`, else 0.
        // All operands are bounded by `MAX_ITEMS * u32::MAX < 2^40 < 2^63`, so
        // signed differences never overflow and the sign bit gives exact comparisons.
        // Barrier both masks before combining with `&` so LLVM cannot rewrite
        // `ge_start & lt_end` into a short-circuit branch (`if target < covered`).
        let ge_start = core::hint::black_box(
            !((target_supply_index.wrapping_sub(remaining_supply_covered) as i64) >> 63),
        );
        let lt_end =
            core::hint::black_box((target_supply_index.wrapping_sub(next_covered) as i64) >> 63);
        let mask = (ge_start & lt_end) as u64;

        found |= mask;
        chosen_index |= (i as u64) & mask;
        chosen_position |= (position as u64) & mask;
        chosen_supply_loaded |= (supply_loaded as u64) & mask;
        chosen_supply_redeemed |= (supply_redeemed as u64) & mask;

        remaining_supply_covered = next_covered;
    }

    if found == 0 {
        return err!(JellybeanError::IndexGreaterThanLength);
    }

    let chosen_position = chosen_position as usize;
    let chosen_escrow_amount = u64::from_le_bytes(*array_ref![
        account_data,
        chosen_position + LOADED_ITEM_ESCROW_AMOUNT_OFFSET,
        8
    ]);
    let new_supply_redeemed = (chosen_supply_redeemed as u32)
        .checked_add(1)
        .ok_or(JellybeanError::NumericalOverflowError)?;

    let supply_redeemed_slice = &mut account_data[chosen_position
        + LOADED_ITEM_SUPPLY_REDEMED_OFFSET
        ..chosen_position + LOADED_ITEM_SUPPLY_REDEMED_OFFSET + 4];
    supply_redeemed_slice.copy_from_slice(&u32::to_le_bytes(new_supply_redeemed));

    Ok(DrawnItem {
        prize: Prize {
            item_index: chosen_index as u8,
            edition_number: new_supply_redeemed,
        },
        supply_loaded: chosen_supply_loaded as u32,
        escrow_amount: chosen_escrow_amount,
    })
}
