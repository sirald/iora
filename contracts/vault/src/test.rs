//! Local tests. Blend and Soroswap are replaced by mock contracts that imitate their behaviour;
//! authorization rules are the same as the real ones. The mock pool holds several reserves.
extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Env, Map, Vec,
};

const U: i128 = 10_000_000; // 1 token (7 decimals)
const NOW: u64 = 1_000_000;
const DAY: u64 = 86_400;
const IMPACT: u32 = 300; // 3%
const FEE: i128 = U / 10; // at most 0.1 token per fill

/// Converts a contract error code into the generic error type the client returns.
fn ce(e: Error) -> soroban_sdk::Error {
    e.into()
}

// ---------------------------------------------------------------------------
// Mock Blend pool: several reserves, b_tokens and b_rate per reserve
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone)]
pub struct MockPoolConfig {
    pub bstop_rate: u32,
    pub max_positions: u32,
    pub oracle: Address,
    pub status: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct MockPositions {
    pub collateral: Map<u32, i128>,
    pub liabilities: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[contracttype]
#[derive(Clone)]
pub struct MockReserveConfig {
    pub decimals: u32,
    pub index: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct MockReserveData {
    pub b_rate: i128,
    pub d_rate: i128,
}

#[contracttype]
#[derive(Clone)]
pub struct MockReserve {
    pub asset: Address,
    pub config: MockReserveConfig,
    pub data: MockReserveData,
    pub scalar: i128,
}

#[contract]
pub struct MockPool;

fn reserves(env: &Env) -> Vec<Address> {
    env.storage().instance().get(&symbol_short!("res")).unwrap_or(Vec::new(env))
}

fn index_of(env: &Env, token: &Address) -> Option<u32> {
    reserves(env).first_index_of(token)
}

fn rate_of(env: &Env, token: &Address) -> i128 {
    env.storage().instance().get(&(symbol_short!("rate"), token.clone())).unwrap_or(B_RATE_SCALE)
}

fn bt_of(env: &Env, token: &Address, who: &Address) -> i128 {
    env.storage().instance().get(&(symbol_short!("bt"), token.clone(), who.clone())).unwrap_or(0)
}

#[contractimpl]
impl MockPool {
    pub fn add_reserve(env: Env, token: Address) {
        let mut r = reserves(&env);
        r.push_back(token);
        env.storage().instance().set(&symbol_short!("res"), &r);
    }

    pub fn submit(env: Env, from: Address, spender: Address, to: Address, requests: Vec<Request>) {
        from.require_auth();
        if spender != from {
            spender.require_auth();
        }
        let me = env.current_contract_address();
        for r in requests.iter() {
            assert!(index_of(&env, &r.address).is_some(), "unknown asset");
            let tc = TokenClient::new(&env, &r.address);
            let rate = rate_of(&env, &r.address);
            let key = (symbol_short!("bt"), r.address.clone(), from.clone());
            let bal = bt_of(&env, &r.address, &from);
            if r.request_type == 0 {
                tc.transfer(&spender, &me, &r.amount);
                let minted = r.amount * B_RATE_SCALE / rate;
                env.storage().instance().set(&key, &(bal + minted));
            } else if r.request_type == 1 {
                let mut amt = r.amount;
                let mut burn = (r.amount * B_RATE_SCALE + rate - 1) / rate;
                if burn > bal {
                    burn = bal;
                    amt = bal * rate / B_RATE_SCALE;
                }
                // With no cash in the pool this transfer fails (not enough liquidity).
                tc.transfer(&me, &to, &amt);
                env.storage().instance().set(&key, &(bal - burn));
            } else {
                panic!("unsupported request");
            }
        }
    }

    pub fn get_positions(env: Env, address: Address) -> MockPositions {
        let reads: u32 = env.storage().instance().get(&symbol_short!("posreads")).unwrap_or(0);
        env.storage().instance().set(&symbol_short!("posreads"), &(reads + 1));
        let mut supply = Map::new(&env);
        let mut i = 0u32;
        for t in reserves(&env).iter() {
            let b = bt_of(&env, &t, &address);
            if b > 0 {
                supply.set(i, b);
            }
            i += 1;
        }
        MockPositions { collateral: Map::new(&env), liabilities: Map::new(&env), supply }
    }

    /// Like the real Blend: fails for an asset that is not a reserve.
    pub fn get_reserve(env: Env, asset: Address) -> MockReserve {
        let index = index_of(&env, &asset).expect("not a reserve");
        let b_rate = rate_of(&env, &asset);
        MockReserve {
            asset,
            config: MockReserveConfig { decimals: 7, index },
            data: MockReserveData { b_rate, d_rate: B_RATE_SCALE },
            scalar: SCALE,
        }
    }

    pub fn get_config(env: Env) -> MockPoolConfig {
        let oracle: Address = env.storage().instance().get(&symbol_short!("oracle")).unwrap();
        MockPoolConfig { bstop_rate: 0, max_positions: 4, oracle, status: 0 }
    }

    pub fn set_oracle(env: Env, oracle: Address) {
        env.storage().instance().set(&symbol_short!("oracle"), &oracle);
    }

    pub fn claim(_env: Env, from: Address, _reserve_token_ids: Vec<u32>, _to: Address) -> i128 {
        from.require_auth();
        0
    }

    /// Imitates interest accruing.
    pub fn set_b_rate(env: Env, token: Address, rate: i128) {
        env.storage().instance().set(&(symbol_short!("rate"), token), &rate);
    }

    /// How many times get_positions was called.
    pub fn position_reads(env: Env) -> u32 {
        env.storage().instance().get(&symbol_short!("posreads")).unwrap_or(0)
    }

    pub fn b_tokens(env: Env, token: Address, who: Address) -> i128 {
        bt_of(&env, &token, &who)
    }

    /// Imitates borrowers taking a reserve's cash out of the pool (withdrawals then fail for want of liquidity).
    pub fn lend_out(env: Env, token: Address, to: Address, amount: i128) {
        TokenClient::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
    }
}

// ---------------------------------------------------------------------------
// Mock Soroswap router: a fixed price per pair (output token per 1 input token, 7 decimals)
// ---------------------------------------------------------------------------

#[contract]
pub struct MockRouter;

fn quote(env: &Env, path: &Vec<Address>, amount_in: i128) -> i128 {
    // Multi-hop route: each hop at its own pair's price.
    let mut amount = amount_in;
    let mut i = 0;
    while i + 1 < path.len() {
        let a = path.get(i).unwrap();
        let b = path.get(i + 1).unwrap();
        let price: i128 = env.storage().instance().get(&(symbol_short!("px"), a, b)).expect("no pair");
        amount = amount * price / SCALE;
        i += 1;
    }
    amount
}

#[contractimpl]
impl MockRouter {
    pub fn set_price(env: Env, token_in: Address, token_out: Address, price: i128) {
        env.storage().instance().set(&(symbol_short!("px"), token_in, token_out), &price);
    }

    pub fn router_pair_for(env: Env, _token_a: Address, _token_b: Address) -> Address {
        env.current_contract_address()
    }

    pub fn router_get_amounts_out(env: Env, amount_in: i128, path: Vec<Address>) -> Vec<i128> {
        vec![&env, amount_in, quote(&env, &path, amount_in)]
    }

    pub fn swap_exact_tokens_for_tokens(
        env: Env,
        amount_in: i128,
        amount_out_min: i128,
        path: Vec<Address>,
        to: Address,
        deadline: u64,
    ) -> Vec<i128> {
        to.require_auth();
        assert!(env.ledger().timestamp() < deadline, "deadline");
        let out = quote(&env, &path, amount_in);
        if out < amount_out_min {
            panic!("INSUFFICIENT_OUTPUT_AMOUNT");
        }
        let me = env.current_contract_address();
        TokenClient::new(&env, &path.get(0).unwrap()).transfer(&to, &me, &amount_in);
        TokenClient::new(&env, &path.last().unwrap()).transfer(&me, &to, &out);
        vec![&env, amount_in, out]
    }
}

// ---------------------------------------------------------------------------
// Mock price oracle (Blend/Reflector interface)
// ---------------------------------------------------------------------------

#[contract]
pub struct MockOracle;

#[contractimpl]
impl MockOracle {
    pub fn set_price(env: Env, asset: Address, price: i128) {
        env.storage().instance().set(&(symbol_short!("op"), asset), &price);
    }

    /// The time the price of `asset` was published (default: now). An old one is stale; a future one is invalid.
    pub fn set_time(env: Env, asset: Address, timestamp: u64) {
        env.storage().instance().set(&(symbol_short!("ot"), asset), &timestamp);
    }

    /// No price for `asset` at all.
    pub fn remove(env: Env, asset: Address) {
        env.storage().instance().remove(&(symbol_short!("op"), asset));
    }

    pub fn lastprice(env: Env, asset: OracleAsset) -> Option<PriceData> {
        let OracleAsset::Stellar(a) = asset else { return None };
        let price: Option<i128> = env.storage().instance().get(&(symbol_short!("op"), a.clone()));
        let at: u64 = env.storage().instance().get(&(symbol_short!("ot"), a)).unwrap_or(env.ledger().timestamp());
        price.map(|p| PriceData { price: p, timestamp: at })
    }
}

// ---------------------------------------------------------------------------
// Mock guard contract (stands in for the factory)
// ---------------------------------------------------------------------------

#[contract]
pub struct MockGuard;

#[contractimpl]
impl MockGuard {
    pub fn is_paused(env: Env) -> bool {
        env.storage().instance().get(&symbol_short!("p")).unwrap_or(false)
    }

    pub fn set_paused(env: Env, paused: bool) {
        env.storage().instance().set(&symbol_short!("p"), &paused);
    }

    /// Default: every token is allowed. `set_denied` blocks them one by one.
    pub fn is_allowed(env: Env, token: Address) -> bool {
        !env.storage().instance().get(&(symbol_short!("deny"), token)).unwrap_or(false)
    }

    pub fn set_denied(env: Env, token: Address, denied: bool) {
        env.storage().instance().set(&(symbol_short!("deny"), token), &denied);
    }
}

// ---------------------------------------------------------------------------
// Mock token: can refuse transfers to a given address (imitates a wallet without a trustline)
// ---------------------------------------------------------------------------

#[contract]
pub struct MockToken;

#[contractimpl]
impl MockToken {
    pub fn decimals(_env: Env) -> u32 {
        7
    }

    pub fn balance(env: Env, id: Address) -> i128 {
        env.storage().instance().get(&(symbol_short!("bal"), id)).unwrap_or(0)
    }

    pub fn mint(env: Env, to: Address, amount: i128) {
        let key = (symbol_short!("bal"), to);
        let bal: i128 = env.storage().instance().get(&key).unwrap_or(0);
        env.storage().instance().set(&key, &(bal + amount));
    }

    pub fn set_blocked(env: Env, who: Address, blocked: bool) {
        env.storage().instance().set(&(symbol_short!("blk"), who), &blocked);
    }

    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
        from.require_auth();
        let blocked: bool = env.storage().instance().get(&(symbol_short!("blk"), to.clone())).unwrap_or(false);
        assert!(!blocked, "recipient cannot hold this token");
        let fk = (symbol_short!("bal"), from);
        let tk = (symbol_short!("bal"), to);
        let fb: i128 = env.storage().instance().get(&fk).unwrap_or(0);
        assert!(fb >= amount, "balance");
        env.storage().instance().set(&fk, &(fb - amount));
        let tb: i128 = env.storage().instance().get(&tk).unwrap_or(0);
        env.storage().instance().set(&tk, &(tb + amount));
    }
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

struct S {
    env: Env,
    owner: Address,
    filler: Address,
    usdc: TokenClient<'static>,
    xlm: TokenClient<'static>,
    pool: MockPoolClient<'static>,
    router: MockRouterClient<'static>,
    oracle: MockOracleClient<'static>,
    guard: MockGuardClient<'static>,
    v: VaultClient<'static>,
}

/// USDC and XLM are reserves of the pool. Price: 1 USDC = 5 XLM (XLM = 0.20 USDC). The owner's wallet holds
/// 10,000 of each. `fee_xlm` / `fee_usdc`: fill fee cap when that token is bought (0 = none).
fn setup_with(fee_xlm: i128, fee_usdc: i128) -> S {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let admin = Address::generate(&env);
    let owner = Address::generate(&env);
    let filler = Address::generate(&env);

    let usdc_id = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let xlm_id = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let usdc = TokenClient::new(&env, &usdc_id);
    let xlm = TokenClient::new(&env, &xlm_id);
    let usdc_admin = StellarAssetClient::new(&env, &usdc_id);
    let xlm_admin = StellarAssetClient::new(&env, &xlm_id);

    let pool_id = env.register(MockPool, ());
    let pool = MockPoolClient::new(&env, &pool_id);
    pool.add_reserve(&usdc_id);
    pool.add_reserve(&xlm_id);
    let oracle_id = env.register(MockOracle, ());
    let oracle = MockOracleClient::new(&env, &oracle_id);
    pool.set_oracle(&oracle_id);

    let router_id = env.register(MockRouter, ());
    let router = MockRouterClient::new(&env, &router_id);
    router.set_price(&usdc_id, &xlm_id, &(5 * U));
    router.set_price(&xlm_id, &usdc_id, &2_000_000);

    let guard_id = env.register(MockGuard, ());
    let guard = MockGuardClient::new(&env, &guard_id);

    let mut fees: Map<Address, i128> = Map::new(&env);
    if fee_xlm > 0 {
        fees.set(xlm_id.clone(), fee_xlm);
    }
    if fee_usdc > 0 {
        fees.set(usdc_id.clone(), fee_usdc);
    }
    let vid = env.register(Vault, (owner.clone(), pool_id.clone(), router_id.clone(), guard_id.clone(), fees));
    let v = VaultClient::new(&env, &vid);

    usdc_admin.mint(&owner, &(10_000 * U));
    xlm_admin.mint(&owner, &(10_000 * U));
    usdc_admin.mint(&router_id, &(1_000_000 * U));
    xlm_admin.mint(&router_id, &(1_000_000 * U));
    // Some extra cash so the pool can pay interest.
    usdc_admin.mint(&pool_id, &(1_000 * U));

    S { env, owner, filler, usdc, xlm, pool, router, oracle, guard, v }
}

fn setup() -> S {
    setup_with(0, 0)
}

// ---------------------------------------------------------------------------
// Deposits and withdrawals
// ---------------------------------------------------------------------------

#[test]
fn deposit_and_withdraw_per_token() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    s.v.deposit(&s.xlm.address, &(500 * U));

    // A reserve token goes to Blend at once; nothing stays idle in the vault.
    assert_eq!(s.v.balance(&s.usdc.address), 1_000 * U);
    assert_eq!(s.pool.b_tokens(&s.usdc.address, &s.v.address), 1_000 * U);
    assert_eq!(s.usdc.balance(&s.v.address), 0);
    assert_eq!(s.v.balance(&s.xlm.address), 500 * U);
    assert_eq!(s.v.tokens().len(), 2);

    let p = s.v.position(&s.usdc.address);
    assert!(p.pooled);
    assert_eq!(p.balance, 1_000 * U);
    assert_eq!(p.idle, 0);
    assert_eq!(p.reserved, 0);
    assert_eq!(p.free, 1_000 * U);
    assert_eq!(p.deposited, 1_000 * U);
    assert_eq!(s.v.positions().len(), 2);

    s.v.withdraw(&s.usdc.address, &(400 * U));
    assert_eq!(s.usdc.balance(&s.owner), 10_000 * U - 600 * U);
    assert_eq!(s.v.balance(&s.usdc.address), 600 * U);
    // The XLM side is not affected.
    assert_eq!(s.v.balance(&s.xlm.address), 500 * U);

    s.v.withdraw(&s.usdc.address, &WITHDRAW_ALL);
    assert_eq!(s.usdc.balance(&s.owner), 10_000 * U);
    assert_eq!(s.v.balance(&s.usdc.address), 0);
    let st = s.v.stats(&s.usdc.address);
    assert_eq!(st.total_deposited, 1_000 * U);
    assert_eq!(st.total_withdrawn, 1_000 * U);
}

#[test]
fn interest_is_withdrawable() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // 10% interest accrued.
    s.pool.set_b_rate(&s.usdc.address, &(B_RATE_SCALE * 11 / 10));
    assert_eq!(s.v.balance(&s.usdc.address), 1_100 * U);
    assert_eq!(s.v.deposited(&s.usdc.address), 1_000 * U);
    s.v.withdraw(&s.usdc.address, &WITHDRAW_ALL);
    assert_eq!(s.usdc.balance(&s.owner), 10_000 * U + 100 * U);
    assert_eq!(s.pool.b_tokens(&s.usdc.address, &s.v.address), 0);
}

#[test]
fn only_owner_moves_funds() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    let id = s.v.place_order(&s.usdc.address, &s.xlm.address, &(400 * U), &2_000_000, &(400 * U), &IMPACT, &(NOW + DAY), &true);
    s.env.set_auths(&[]);
    assert!(s.v.try_withdraw(&s.usdc.address, &(100 * U)).is_err());
    assert!(s.v.try_deposit(&s.usdc.address, &(100 * U)).is_err());
    assert!(s.v.try_place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &true).is_err());
    // Only the owner can cancel an order that has not expired.
    assert!(s.v.try_cancel_order(&id).is_err());
    // Once it has expired anyone can close it; no funds move.
    s.env.ledger().set_timestamp(NOW + DAY + 1);
    s.v.cancel_order(&id);
    assert_eq!(s.v.reserved(&s.usdc.address), 0);
    assert_eq!(s.v.balance(&s.usdc.address), 1_000 * U);
    assert_eq!(s.v.get_order(&id).status, OrderStatus::Cancelled);
}

// ---------------------------------------------------------------------------
// Orders: both directions from the same vault
// ---------------------------------------------------------------------------

#[test]
fn buy_order_keeps_output_in_vault_earning() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // 400 USDC at no more than 0.20 USDC per XLM: at least 2,000 XLM.
    let id = s.v.place_order(&s.usdc.address, &s.xlm.address, &(400 * U), &2_000_000, &(400 * U), &IMPACT, &(NOW + DAY), &true);
    assert_eq!(s.v.reserved(&s.usdc.address), 400 * U);

    // Real authorization checks are on: the executor signs nothing.
    s.env.set_auths(&[]);
    let out = s.v.execute(&s.filler, &id, &(400 * U), &None);
    assert_eq!(out, 2_000 * U);

    // The output did not go to the wallet; it is in the vault, on Blend.
    assert_eq!(s.xlm.balance(&s.owner), 10_000 * U);
    assert_eq!(s.v.balance(&s.xlm.address), 2_000 * U);
    assert_eq!(s.pool.b_tokens(&s.xlm.address, &s.v.address), 2_000 * U);
    assert_eq!(s.xlm.balance(&s.v.address), 0);
    assert_eq!(s.v.deposited(&s.xlm.address), 2_000 * U);

    assert_eq!(s.v.balance(&s.usdc.address), 600 * U);
    assert_eq!(s.v.deposited(&s.usdc.address), 600 * U);
    assert_eq!(s.v.reserved(&s.usdc.address), 0);
    let o = s.v.get_order(&id);
    assert_eq!(o.status, OrderStatus::Filled);
    assert_eq!(o.filled_out, 2_000 * U);
    assert_eq!(s.v.stats(&s.usdc.address).total_spent, 400 * U);
    assert_eq!(s.v.stats(&s.xlm.address).total_received, 2_000 * U);
}

#[test]
fn order_can_send_output_to_wallet() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    let id = s.v.place_order(&s.usdc.address, &s.xlm.address, &(400 * U), &2_000_000, &(400 * U), &IMPACT, &(NOW + DAY), &false);
    let out = s.v.execute(&s.filler, &id, &(400 * U), &None);
    assert_eq!(out, 2_000 * U);
    assert_eq!(s.xlm.balance(&s.owner), 10_000 * U + 2_000 * U);
    assert_eq!(s.v.balance(&s.xlm.address), 0);
    assert_eq!(s.v.deposited(&s.xlm.address), 0);
}

#[test]
fn sell_order_from_the_same_vault() {
    let s = setup();
    s.v.deposit(&s.xlm.address, &(1_000 * U));
    // Sell 500 XLM, paying at most 5 XLM per USDC (XLM = 0.20 USDC): at least 100 USDC.
    let id = s.v.place_order(&s.xlm.address, &s.usdc.address, &(500 * U), &(5 * U), &(500 * U), &IMPACT, &(NOW + DAY), &true);
    let out = s.v.execute(&s.filler, &id, &(500 * U), &None);
    assert_eq!(out, 100 * U);
    assert_eq!(s.v.balance(&s.usdc.address), 100 * U);
    assert_eq!(s.pool.b_tokens(&s.usdc.address, &s.v.address), 100 * U);
    assert_eq!(s.v.balance(&s.xlm.address), 500 * U);
}

#[test]
fn reserves_are_tracked_per_token() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    s.v.deposit(&s.xlm.address, &(1_000 * U));
    let a = s.v.place_order(&s.usdc.address, &s.xlm.address, &(900 * U), &2_000_000, &(900 * U), &IMPACT, &(NOW + DAY), &true);

    // A USDC order does not tie up the XLM balance.
    assert_eq!(s.v.free_balance(&s.xlm.address), 1_000 * U);
    assert_eq!(s.v.free_balance(&s.usdc.address), 100 * U - ROUNDING_BUFFER);
    // The same USDC cannot be spent by two orders.
    assert_eq!(
        s.v.try_place_order(&s.usdc.address, &s.xlm.address, &(200 * U), &2_000_000, &(200 * U), &IMPACT, &(NOW + DAY), &true),
        Err(Ok(ce(Error::InsufficientFree)))
    );
    // An order can still be placed on the XLM side.
    s.v.place_order(&s.xlm.address, &s.usdc.address, &(900 * U), &(5 * U), &(900 * U), &IMPACT, &(NOW + DAY), &true);
    assert_eq!(s.v.reserved(&s.xlm.address), 900 * U);
    // The reserved amount cannot be withdrawn.
    assert_eq!(s.v.try_withdraw(&s.usdc.address, &(200 * U)), Err(Ok(ce(Error::InsufficientFree))));

    s.v.cancel_order(&a);
    assert_eq!(s.v.reserved(&s.usdc.address), 0);
    assert_eq!(s.v.free_balance(&s.usdc.address), 1_000 * U);
}

#[test]
fn order_rules() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    assert_eq!(
        s.v.try_place_order(&s.usdc.address, &s.usdc.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &true),
        Err(Ok(ce(Error::SameToken)))
    );
    assert_eq!(
        s.v.try_place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &0, &(100 * U), &IMPACT, &(NOW + DAY), &true),
        Err(Ok(ce(Error::InvalidPrice)))
    );
    // At most 20 pieces.
    assert_eq!(
        s.v.try_place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &U, &IMPACT, &(NOW + DAY), &true),
        Err(Ok(ce(Error::InvalidAmount)))
    );
    let id = s.v.place_order(&s.usdc.address, &s.xlm.address, &(400 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &true);
    // Partial fill: it may not leave a remainder below the minimum fill.
    assert_eq!(s.v.try_execute(&s.filler, &id, &(350 * U), &None), Err(Ok(ce(Error::FillTooSmall))));
    assert_eq!(s.v.try_execute(&s.filler, &id, &(500 * U), &None), Err(Ok(ce(Error::FillTooLarge))));
    assert_eq!(s.v.execute(&s.filler, &id, &(200 * U), &None), 1_000 * U);
    assert_eq!(s.v.execute(&s.filler, &id, &(200 * U), &None), 1_000 * U);
    assert_eq!(s.v.try_execute(&s.filler, &id, &(100 * U), &None), Err(Ok(ce(Error::OrderNotOpen))));
    // No fill if the limit is not met: XLM got more expensive (1 USDC = 4 XLM).
    let id2 = s.v.place_order(&s.usdc.address, &s.xlm.address, &(400 * U), &2_000_000, &(400 * U), &IMPACT, &(NOW + DAY), &true);
    s.router.set_price(&s.usdc.address, &s.xlm.address, &(4 * U));
    assert!(s.v.try_execute(&s.filler, &id2, &(400 * U), &None).is_err());
    assert_eq!(s.v.balance(&s.usdc.address), 600 * U);
}

// ---------------------------------------------------------------------------
// Follow-up order: buy, then sell in the same vault
// ---------------------------------------------------------------------------

#[test]
fn buy_then_sell_inside_one_vault() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // Buy at 0.20; sell the XLM bought at 0.25 (4 XLM per USDC).
    let id = s.v.place_order_then(
        &s.usdc.address,
        &s.xlm.address,
        &(400 * U),
        &2_000_000,
        &(400 * U),
        &IMPACT,
        &(NOW + DAY),
        &(4 * U),
        &IMPACT,
        &DAY,
    );
    assert_eq!(s.v.execute(&s.filler, &id, &(400 * U), &None), 2_000 * U);

    // The reverse order opened in the same vault; all the XLM except the buffer is reserved for it.
    assert_eq!(s.v.order_count(), 2);
    let size = 2_000 * U - ROUNDING_BUFFER;
    let o = s.v.get_order(&1);
    assert_eq!(o.sell, s.xlm.address);
    assert_eq!(o.buy, s.usdc.address);
    assert_eq!(o.amount_in, size);
    assert_eq!(o.limit_price, 4 * U);
    assert_eq!(o.min_fill, (size - 1) / MAX_FILLS + 1);
    assert_eq!(o.expiry, NOW + DAY);
    assert!(o.keep);
    assert_eq!(o.status, OrderStatus::Open);
    assert_eq!(s.v.reserved(&s.xlm.address), size);
    assert_eq!(s.v.balance(&s.xlm.address), 2_000 * U);

    // XLM rose to 0.25: the reverse order fills and the USDC returns to the vault.
    s.router.set_price(&s.xlm.address, &s.usdc.address, &2_500_000);
    let back = s.v.execute(&s.filler, &1, &size, &None);
    assert_eq!(back, 500 * U - 2_500);
    assert_eq!(s.v.balance(&s.usdc.address), 600 * U + 500 * U - 2_500);
    assert_eq!(s.v.balance(&s.xlm.address), ROUNDING_BUFFER);
    assert_eq!(s.v.reserved(&s.xlm.address), 0);
    assert_eq!(s.xlm.balance(&s.owner), 10_000 * U);
}

#[test]
fn follow_up_cannot_sell_below_buy_price() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // Buying at 0.20 and selling at 0.1667 (6 XLM per USDC) is a loss: rejected.
    assert_eq!(
        s.v.try_place_order_then(
            &s.usdc.address,
            &s.xlm.address,
            &(400 * U),
            &2_000_000,
            &(400 * U),
            &IMPACT,
            &(NOW + DAY),
            &(6 * U),
            &IMPACT,
            &DAY
        ),
        Err(Ok(ce(Error::InvalidFollowUp)))
    );
}

#[test]
fn pause_blocks_new_orders_but_not_fills_or_withdrawals() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    let id = s.v.place_order_then(
        &s.usdc.address,
        &s.xlm.address,
        &(400 * U),
        &2_000_000,
        &(400 * U),
        &IMPACT,
        &(NOW + DAY),
        &(4 * U),
        &IMPACT,
        &DAY,
    );
    s.guard.set_paused(&true);
    assert_eq!(
        s.v.try_place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &true),
        Err(Ok(ce(Error::Paused)))
    );
    // The existing order fills; the reverse order does not open, but the output stays free in the vault.
    assert_eq!(s.v.execute(&s.filler, &id, &(400 * U), &None), 2_000 * U);
    assert_eq!(s.v.order_count(), 1);
    assert_eq!(s.v.reserved(&s.xlm.address), 0);
    assert_eq!(s.v.free_balance(&s.xlm.address), 2_000 * U);
    s.v.withdraw(&s.xlm.address, &WITHDRAW_ALL);
    assert_eq!(s.xlm.balance(&s.owner), 10_000 * U + 2_000 * U);
    s.v.withdraw(&s.usdc.address, &WITHDRAW_ALL);
    assert_eq!(s.usdc.balance(&s.owner), 10_000 * U - 400 * U);
}

// ---------------------------------------------------------------------------
// Fill fee
// ---------------------------------------------------------------------------

#[test]
fn exec_fee_comes_only_from_price_improvement() {
    let s = setup_with(FEE, 0);
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // Limit 0.25, market 0.20: the owner must get at least 1,600 XLM, the swap returns 2,000.
    let a = s.v.place_order(&s.usdc.address, &s.xlm.address, &(400 * U), &2_500_000, &(400 * U), &IMPACT, &(NOW + DAY), &true);
    s.env.set_auths(&[]);
    assert_eq!(s.v.execute(&s.filler, &a, &(400 * U), &None), 2_000 * U - FEE);
    assert_eq!(s.xlm.balance(&s.filler), FEE);
    assert_eq!(s.v.balance(&s.xlm.address), 2_000 * U - FEE);
    assert_eq!(s.v.get_order(&a).filled_out, 2_000 * U - FEE);
}

#[test]
fn exec_fee_is_zero_at_the_limit() {
    let s = setup_with(FEE, 0);
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // Limit 0.20, market 0.20: no improvement, no fee.
    let a = s.v.place_order(&s.usdc.address, &s.xlm.address, &(400 * U), &2_000_000, &(400 * U), &IMPACT, &(NOW + DAY), &true);
    assert_eq!(s.v.execute(&s.filler, &a, &(400 * U), &None), 2_000 * U);
    assert_eq!(s.xlm.balance(&s.filler), 0);
    assert_eq!(s.v.balance(&s.xlm.address), 2_000 * U);
}

#[test]
fn exec_fee_on_stop_order_respects_oracle_band() {
    // Stop loss: oracle 0.15, pool 0.148, band 3%. Against the oracle the owner must get at least 130.95 USDC; the swap
    // returns 133.2. Even with a 5 USDC fee cap the executor only gets the 2.25 in between.
    let s = setup_with(0, 5 * U);
    s.v.deposit(&s.xlm.address, &(1_000 * U));
    s.oracle.set_price(&s.usdc.address, &10_000_000);
    s.oracle.set_price(&s.xlm.address, &2_000_000);
    let trigger = 10_000_000 * SCALE / 1_500_000;
    let limit = 10_000_000 * SCALE / 1_400_000;
    let id = s.v.place_stop_order(&s.xlm.address, &s.usdc.address, &(900 * U), &trigger, &limit, &(100 * U), &IMPACT, &(NOW + DAY), &300, &false);
    // The price has not reached the trigger yet.
    assert_eq!(s.v.try_execute(&s.filler, &id, &(900 * U), &None), Err(Ok(ce(Error::TriggerNotMet))));
    s.oracle.set_price(&s.xlm.address, &1_500_000);
    s.router.set_price(&s.xlm.address, &s.usdc.address, &1_480_000);
    let before = s.usdc.balance(&s.owner);
    let out = s.v.execute(&s.filler, &id, &(900 * U), &None);
    assert_eq!(out, 1_309_500_000);
    assert_eq!(s.usdc.balance(&s.owner) - before, 1_309_500_000);
    assert_eq!(s.usdc.balance(&s.filler), 900 * 1_480_000 - 1_309_500_000);
}

// ---------------------------------------------------------------------------
// A token that is not a reserve, and output the wallet cannot receive
// ---------------------------------------------------------------------------

#[test]
fn non_reserve_token_waits_idle_and_can_be_traded() {
    let s = setup();
    let admin = Address::generate(&s.env);
    let btc_id = s.env.register_stellar_asset_contract_v2(admin).address();
    let btc = TokenClient::new(&s.env, &btc_id);
    StellarAssetClient::new(&s.env, &btc_id).mint(&s.owner, &(10 * U));
    // 1 BTC = 50,000 USDC.
    s.router.set_price(&btc_id, &s.usdc.address, &(50_000 * U));

    s.v.deposit(&btc_id, &(2 * U));
    let p = s.v.position(&btc_id);
    assert!(!p.pooled);
    assert_eq!(p.idle, 2 * U);
    assert_eq!(p.balance, 2 * U);
    assert_eq!(btc.balance(&s.v.address), 2 * U);
    // A token that is not on Blend has no rounding buffer: all of it can go into an order.
    assert_eq!(s.v.orderable_balance(&btc_id), 2 * U);

    // Sell 1 BTC, paying at most 0.00002 BTC per USDC: at least 50,000 USDC.
    let id = s.v.place_order(&btc_id, &s.usdc.address, &U, &200, &U, &IMPACT, &(NOW + DAY), &true);
    assert_eq!(s.v.execute(&s.filler, &id, &U, &None), 50_000 * U);
    // The USDC bought is a reserve, so it was supplied to Blend.
    assert_eq!(s.v.balance(&s.usdc.address), 50_000 * U);
    assert_eq!(s.pool.b_tokens(&s.usdc.address, &s.v.address), 50_000 * U);
    assert_eq!(s.v.balance(&btc_id), U);

    // No buffer is held back while an order is open either: with half of the remaining 1 BTC in an order, the other half can be withdrawn.
    let half = U / 2;
    let open = s.v.place_order(&btc_id, &s.usdc.address, &half, &200, &half, &IMPACT, &(NOW + DAY), &true);
    assert_eq!(s.v.free_balance(&btc_id), half);
    assert_eq!(s.v.position(&btc_id).free, half);
    s.v.cancel_order(&open);

    s.v.withdraw(&btc_id, &WITHDRAW_ALL);
    assert_eq!(btc.balance(&s.owner), 9 * U);
    assert_eq!(s.v.balance(&btc_id), 0);
}

#[test]
fn output_stays_in_vault_when_wallet_cannot_receive() {
    let s = setup();
    let tok_id = s.env.register(MockToken, ());
    let tok = MockTokenClient::new(&s.env, &tok_id);
    tok.mint(&s.router.address, &(1_000_000 * U));
    s.router.set_price(&s.usdc.address, &tok_id, &(5 * U));
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // The output was meant for the wallet, but the wallet cannot receive this token (no trustline).
    let id = s.v.place_order(&s.usdc.address, &tok_id, &(400 * U), &2_000_000, &(400 * U), &IMPACT, &(NOW + DAY), &false);
    tok.set_blocked(&s.owner, &true);
    assert_eq!(s.v.execute(&s.filler, &id, &(400 * U), &None), 2_000 * U);
    // The fill did not stop; the token waits in the vault as part of the owner's balance.
    assert_eq!(tok.balance(&s.owner), 0);
    assert_eq!(s.v.balance(&tok_id), 2_000 * U);
    assert_eq!(s.v.position(&tok_id).idle, 2_000 * U);

    tok.set_blocked(&s.owner, &false);
    s.v.withdraw(&tok_id, &WITHDRAW_ALL);
    assert_eq!(tok.balance(&s.owner), 2_000 * U);
}

#[test]
#[should_panic]
fn negative_fee_is_rejected() {
    let env = Env::default();
    let a = Address::generate(&env);
    let mut fees: Map<Address, i128> = Map::new(&env);
    fees.set(a.clone(), -1);
    env.register(Vault, (a.clone(), a.clone(), a.clone(), a, fees));
}

// ---------------------------------------------------------------------------
// Version 8: allowed tokens and fills through an intermediate token
// ---------------------------------------------------------------------------

#[test]
fn orders_only_between_allowed_tokens() {
    let s = setup();
    let admin = Address::generate(&s.env);
    let fake = s.env.register_stellar_asset_contract_v2(admin).address();
    StellarAssetClient::new(&s.env, &fake).mint(&s.owner, &(10 * U));
    s.guard.set_denied(&fake, &true);
    s.v.deposit(&s.usdc.address, &(1_000 * U));

    // A token that is not on the list cannot be bought ...
    assert_eq!(
        s.v.try_place_order(&s.usdc.address, &fake, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &true),
        Err(Ok(ce(Error::TokenNotAllowed)))
    );
    // ... or sold; but it can be deposited and can always be withdrawn.
    s.v.deposit(&fake, &(5 * U));
    assert_eq!(
        s.v.try_place_order(&fake, &s.usdc.address, &U, &2_000_000, &U, &IMPACT, &(NOW + DAY), &true),
        Err(Ok(ce(Error::TokenNotAllowed)))
    );
    s.v.withdraw(&fake, &WITHDRAW_ALL);
    assert_eq!(TokenClient::new(&s.env, &fake).balance(&s.owner), 10 * U);

    // If a token is removed from the list later, an open order keeps filling and can still be cancelled.
    let id = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &true);
    s.guard.set_denied(&s.xlm.address, &true);
    assert_eq!(s.v.execute(&s.filler, &id, &(100 * U), &None), 500 * U);
}

#[test]
fn fill_through_an_intermediate_token() {
    let s = setup();
    let admin = Address::generate(&s.env);
    let btc_id = s.env.register_stellar_asset_contract_v2(admin).address();
    StellarAssetClient::new(&s.env, &btc_id).mint(&s.router.address, &(100 * U));
    // There is no USDC/BTC pair; the route is USDC -> XLM -> BTC. 1 XLM = 0.000004 BTC (1 BTC = 250,000 XLM = 50,000 USDC).
    s.router.set_price(&s.xlm.address, &btc_id, &40);
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // Buy BTC with 100 USDC at no more than 50,000 USDC per BTC: at least 0.002 BTC.
    let id = s.v.place_order(&s.usdc.address, &btc_id, &(100 * U), &(50_000 * U), &(100 * U), &IMPACT, &(NOW + DAY), &true);

    // The intermediate token cannot be the token sold or bought, and it must be on the allowed list.
    assert_eq!(
        s.v.try_execute(&s.filler, &id, &(100 * U), &Some(s.usdc.address.clone())),
        Err(Ok(ce(Error::InvalidPath)))
    );
    s.guard.set_denied(&s.xlm.address, &true);
    assert_eq!(
        s.v.try_execute(&s.filler, &id, &(100 * U), &Some(s.xlm.address.clone())),
        Err(Ok(ce(Error::TokenNotAllowed)))
    );
    s.guard.set_denied(&s.xlm.address, &false);

    let out = s.v.execute(&s.filler, &id, &(100 * U), &Some(s.xlm.address.clone()));
    assert_eq!(out, 20_000);
    assert_eq!(s.v.balance(&btc_id), 20_000);
    assert_eq!(s.v.balance(&s.usdc.address), 900 * U);
    // The intermediate token does not stay in the vault.
    assert_eq!(s.v.balance(&s.xlm.address), 0);
    assert_eq!(s.v.get_order(&id).status, OrderStatus::Filled);
}

#[test]
fn version_is_reported() {
    let s = setup();
    assert_eq!(s.v.version(), 14);
}

#[test]
fn forget_frees_a_place_on_the_token_list() {
    let s = setup();
    let admin = Address::generate(&s.env);
    let btc_id = s.env.register_stellar_asset_contract_v2(admin).address();
    let btc_admin = StellarAssetClient::new(&s.env, &btc_id);
    btc_admin.mint(&s.owner, &(10 * U));
    btc_admin.mint(&s.router.address, &(100 * U));
    // 1 USDC = 0.00002 BTC (1 BTC = 50,000 USDC).
    s.router.set_price(&s.usdc.address, &btc_id, &200);

    s.v.deposit(&btc_id, &U);
    assert!(s.v.tokens().contains(&btc_id));
    // While the vault holds the token it stays on the list.
    assert_eq!(s.v.try_forget(&btc_id), Err(Ok(ce(Error::TokenInUse))));
    s.v.withdraw(&btc_id, &WITHDRAW_ALL);
    s.v.forget(&btc_id);
    assert!(!s.v.tokens().contains(&btc_id));
    // Removing a token that is not on the list does nothing.
    s.v.forget(&btc_id);

    // A token reserved for an open order cannot be removed either.
    s.v.deposit(&s.usdc.address, &(100 * U));
    let id = s.v.place_order(&s.usdc.address, &btc_id, &(50 * U), &(50_000 * U), &(50 * U), &IMPACT, &(NOW + DAY), &true);
    assert_eq!(s.v.try_forget(&s.usdc.address), Err(Ok(ce(Error::TokenInUse))));

    // The order put BTC back on the list (it will receive it). Since version 14 the owner cannot remove it while
    // the order is open: the token keeps its place for the order's output.
    assert!(s.v.tokens().contains(&btc_id));
    assert_eq!(s.v.awaited(&btc_id), 1);
    assert_eq!(s.v.try_forget(&btc_id), Err(Ok(ce(Error::TokenAwaited))));
    assert!(s.v.tokens().contains(&btc_id));
    let got = s.v.execute(&s.filler, &id, &(50 * U), &None);
    assert!(got > 0);
    assert!(s.v.tokens().contains(&btc_id));
    assert_eq!(s.v.balance(&btc_id), got);
    assert_eq!(s.v.awaited(&btc_id), 0);
    // Filled: nothing awaits BTC any more; once the balance is gone it can be removed.
    s.v.withdraw(&btc_id, &WITHDRAW_ALL);
    s.v.forget(&btc_id);
    assert!(!s.v.tokens().contains(&btc_id));

    // Only the owner can remove a token.
    s.env.set_auths(&[]);
    assert!(s.v.try_forget(&btc_id).is_err());
}

// ---------------------------------------------------------------------------
// Fills without a pool: `take` (a payer) and `cross` (two vaults)
// ---------------------------------------------------------------------------

/// A second user's vault on the same pool, router and guard, with 10,000 of each token in that user's wallet.
fn second_vault(s: &S, fee_xlm: i128, fee_usdc: i128) -> (VaultClient<'static>, Address) {
    let owner2 = Address::generate(&s.env);
    let mut fees: Map<Address, i128> = Map::new(&s.env);
    if fee_xlm > 0 {
        fees.set(s.xlm.address.clone(), fee_xlm);
    }
    if fee_usdc > 0 {
        fees.set(s.usdc.address.clone(), fee_usdc);
    }
    let id = s.env.register(Vault, (owner2.clone(), s.pool.address.clone(), s.router.address.clone(), s.guard.address.clone(), fees));
    StellarAssetClient::new(&s.env, &s.usdc.address).mint(&owner2, &(10_000 * U));
    StellarAssetClient::new(&s.env, &s.xlm.address).mint(&owner2, &(10_000 * U));
    (VaultClient::new(&s.env, &id), owner2)
}

#[test]
fn take_fills_an_order_without_a_pool() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // Sells 100 USDC for XLM at 0.20: the owner must receive at least 500 XLM.
    let id = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &true);
    let taker = Address::generate(&s.env);
    StellarAssetClient::new(&s.env, &s.xlm.address).mint(&taker, &(600 * U));
    let router_usdc = s.usdc.balance(&s.router.address);
    let router_xlm = s.xlm.balance(&s.router.address);

    // One stroop under the limit is refused and nothing moves.
    assert_eq!(s.v.try_take(&taker, &id, &(100 * U), &(500 * U - 1), &s.filler), Err(Ok(ce(Error::LimitNotMet))));
    assert_eq!(s.xlm.balance(&taker), 600 * U);
    assert_eq!(s.v.get_order(&id).status, OrderStatus::Open);

    let got = s.v.take(&taker, &id, &(100 * U), &(500 * U), &s.filler);
    assert_eq!(got, 500 * U);
    assert_eq!(s.usdc.balance(&taker), 100 * U);
    assert_eq!(s.xlm.balance(&taker), 100 * U);
    let o = s.v.get_order(&id);
    assert_eq!(o.status, OrderStatus::Filled);
    assert_eq!(o.filled_out, 500 * U);
    // The XLM stays in the vault and earns; the USDC left the vault's balance.
    assert_eq!(s.v.balance(&s.xlm.address), 500 * U);
    assert_eq!(s.v.balance(&s.usdc.address), 900 * U);
    assert_eq!(s.v.reserved(&s.usdc.address), 0);
    // The pool was not touched.
    assert_eq!(s.usdc.balance(&s.router.address), router_usdc);
    assert_eq!(s.xlm.balance(&s.router.address), router_xlm);

    // A vault cannot be its own payer, and a payer must authorize the payment.
    let id2 = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &true);
    assert_eq!(s.v.try_take(&s.v.address, &id2, &(100 * U), &(500 * U), &s.filler), Err(Ok(ce(Error::SelfFill))));
    s.env.set_auths(&[]);
    assert!(s.v.try_take(&taker, &id2, &(100 * U), &(500 * U), &s.filler).is_err());
}

#[test]
fn two_vaults_cross_without_a_pool() {
    let s = setup();
    let (b, owner2) = second_vault(&s, 0, 0);
    // A sells 100 USDC for XLM at 0.20 (wants at least 500 XLM); the XLM stays in A's vault.
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    let ida = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &true);
    // B sells 500 XLM for USDC at 5 XLM per USDC (wants at least 100 USDC); the USDC goes to B's wallet.
    b.deposit(&s.xlm.address, &(1_000 * U));
    let idb = b.place_order(&s.xlm.address, &s.usdc.address, &(500 * U), &(5 * U), &(500 * U), &IMPACT, &(NOW + DAY), &false);
    let router_usdc = s.usdc.balance(&s.router.address);
    let router_xlm = s.xlm.balance(&s.router.address);
    let b_wallet = s.usdc.balance(&owner2);

    let got = s.v.cross(&s.filler, &ida, &(100 * U), &b.address, &idb, &(500 * U));
    assert_eq!(got, 500 * U);
    assert_eq!(s.v.get_order(&ida).status, OrderStatus::Filled);
    assert_eq!(b.get_order(&idb).status, OrderStatus::Filled);
    assert_eq!(b.get_order(&idb).filled_out, 100 * U);
    // A: 100 USDC less, 500 XLM more, still earning on Blend.
    assert_eq!(s.v.balance(&s.usdc.address), 900 * U);
    assert_eq!(s.v.balance(&s.xlm.address), 500 * U);
    assert_eq!(s.xlm.balance(&s.v.address), 0);
    // B: 500 XLM less, 100 USDC in the owner's wallet.
    assert_eq!(b.balance(&s.xlm.address), 500 * U);
    assert_eq!(s.usdc.balance(&owner2), b_wallet + 100 * U);
    assert_eq!(s.v.reserved(&s.usdc.address), 0);
    assert_eq!(b.reserved(&s.xlm.address), 0);
    // No pool took part and nobody was paid a fee.
    assert_eq!(s.usdc.balance(&s.router.address), router_usdc);
    assert_eq!(s.xlm.balance(&s.router.address), router_xlm);
    assert_eq!(s.xlm.balance(&s.filler), 0);
    assert_eq!(s.usdc.balance(&s.filler), 0);
}

#[test]
fn cross_shares_the_overlap_and_pays_the_fee_from_it() {
    let s = setup_with(FEE, FEE);
    let (b, _owner2) = second_vault(&s, FEE, FEE);
    // A pays up to 0.20 USDC per XLM: 100 USDC must bring at least 500 XLM.
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    let ida = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &true);
    // B gives up to 5.2 XLM per USDC: 510 XLM must bring at least 98.0769231 USDC.
    b.deposit(&s.xlm.address, &(1_000 * U));
    let idb = b.place_order(&s.xlm.address, &s.usdc.address, &(510 * U), &52_000_000, &(510 * U), &IMPACT, &(NOW + DAY), &true);

    // The caller settles inside the overlap: 100 USDC against 510 XLM. Both sides do better than their limits.
    let got = s.v.cross(&s.filler, &ida, &(100 * U), &b.address, &idb, &(510 * U));
    // A: 10 XLM above the limit, of which the fee cap (0.1 XLM) goes to the filler.
    assert_eq!(got, 510 * U - FEE);
    assert_eq!(s.xlm.balance(&s.filler), FEE);
    // B: 100 USDC against a limit of 98.0769231, of which the fee cap (0.1 USDC) goes to the filler.
    assert_eq!(b.get_order(&idb).filled_out, 100 * U - FEE);
    assert_eq!(s.usdc.balance(&s.filler), FEE);
    assert_eq!(s.v.balance(&s.xlm.address), 510 * U - FEE);
    assert_eq!(b.balance(&s.usdc.address), 100 * U - FEE);
}

#[test]
fn cross_cannot_break_either_limit() {
    let s = setup();
    let (b, owner2) = second_vault(&s, 0, 0);
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // A may fill in pieces of 10 USDC or more.
    let ida = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(10 * U), &IMPACT, &(NOW + DAY), &true);
    b.deposit(&s.xlm.address, &(1_000 * U));
    let idb = b.place_order(&s.xlm.address, &s.usdc.address, &(500 * U), &(5 * U), &(500 * U), &IMPACT, &(NOW + DAY), &false);
    let b_wallet = s.usdc.balance(&owner2);

    // A would receive less than its limit promises: refused by A before anything moves.
    assert_eq!(s.v.try_cross(&s.filler, &ida, &(100 * U), &b.address, &idb, &(500 * U - 1)), Err(Ok(ce(Error::LimitNotMet))));
    // B would receive less than its limit promises (90 USDC for 500 XLM): refused by B, and A's side is undone with it.
    assert!(s.v.try_cross(&s.filler, &ida, &(90 * U), &b.address, &idb, &(500 * U)).is_err());
    // A vault cannot cross with itself.
    assert_eq!(s.v.try_cross(&s.filler, &ida, &(100 * U), &s.v.address, &ida, &(500 * U)), Err(Ok(ce(Error::SelfFill))));

    // Nothing moved and both orders are still open, with their full amounts reserved.
    assert_eq!(s.v.get_order(&ida).status, OrderStatus::Open);
    assert_eq!(s.v.get_order(&ida).filled_in, 0);
    assert_eq!(b.get_order(&idb).status, OrderStatus::Open);
    assert_eq!(s.v.balance(&s.usdc.address), 1_000 * U);
    assert_eq!(s.v.balance(&s.xlm.address), 0);
    assert_eq!(b.balance(&s.xlm.address), 1_000 * U);
    assert_eq!(s.usdc.balance(&owner2), b_wallet);
    assert_eq!(s.v.reserved(&s.usdc.address), 100 * U);
    assert_eq!(b.reserved(&s.xlm.address), 500 * U);

    // An expired order cannot be crossed.
    s.env.ledger().set_timestamp(NOW + DAY + 1);
    assert_eq!(s.v.try_cross(&s.filler, &ida, &(100 * U), &b.address, &idb, &(500 * U)), Err(Ok(ce(Error::OrderExpired))));
}

// ---------------------------------------------------------------------------
// Scheduled orders (DCA)
// ---------------------------------------------------------------------------

const HOUR: u64 = 3_600;

#[test]
fn dca_buys_one_part_at_a_time_until_the_vault_runs_out() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(250 * U));
    // 100 USDC into XLM every day, with no end, paying at most 0.21 USDC per XLM.
    let id = s.v.place_dca(&s.usdc.address, &s.xlm.address, &(100 * U), &0, &DAY, &2_100_000, &IMPACT, &0, &(NOW + 300 * DAY), &true);
    // Only one part is reserved; the rest stays free.
    assert_eq!(s.v.reserved(&s.usdc.address), 100 * U);
    let sch = s.v.get_schedule(&id).unwrap();
    assert_eq!((sch.part, sch.fills, sch.done, sch.every, sch.next), (100 * U, 0, 0, DAY, NOW));

    // Anyone may fill, but only the whole part.
    s.env.set_auths(&[]);
    assert_eq!(s.v.try_execute(&s.filler, &id, &(50 * U), &None), Err(Ok(ce(Error::FillTooSmall))));
    assert_eq!(s.v.try_execute(&s.filler, &id, &(200 * U), &None), Err(Ok(ce(Error::FillTooLarge))));
    // The first part is due at once.
    assert_eq!(s.v.execute(&s.filler, &id, &(100 * U), &None), 500 * U);
    // The next part was reserved straight away, and it is not due until a day has passed.
    assert_eq!(s.v.reserved(&s.usdc.address), 100 * U);
    assert_eq!(s.v.get_order(&id).status, OrderStatus::Open);
    assert_eq!(s.v.try_execute(&s.filler, &id, &(100 * U), &None), Err(Ok(ce(Error::TooEarly))));
    s.env.ledger().set_timestamp(NOW + DAY - 1);
    assert_eq!(s.v.try_execute(&s.filler, &id, &(100 * U), &None), Err(Ok(ce(Error::TooEarly))));
    s.env.ledger().set_timestamp(NOW + DAY);
    assert_eq!(s.v.execute(&s.filler, &id, &(100 * U), &None), 500 * U);

    // 50 USDC are left: not enough for another part, so the plan ended by itself and nothing is reserved.
    let o = s.v.get_order(&id);
    assert_eq!(o.status, OrderStatus::Filled);
    assert_eq!(o.filled_in, 200 * U);
    assert_eq!(o.filled_out, 1_000 * U);
    assert_eq!(s.v.reserved(&s.usdc.address), 0);
    assert_eq!(s.v.balance(&s.usdc.address), 50 * U);
    assert_eq!(s.v.balance(&s.xlm.address), 1_000 * U);
    assert_eq!(s.v.get_schedule(&id).unwrap().done, 2);
    s.env.ledger().set_timestamp(NOW + 2 * DAY);
    assert_eq!(s.v.try_execute(&s.filler, &id, &(100 * U), &None), Err(Ok(ce(Error::OrderNotOpen))));

    // An ordinary order has no schedule.
    s.env.mock_all_auths();
    let plain = s.v.place_order(&s.usdc.address, &s.xlm.address, &(50 * U - ROUNDING_BUFFER), &2_000_000, &(50 * U - ROUNDING_BUFFER), &IMPACT, &(NOW + 3 * DAY), &true);
    assert_eq!(s.v.get_schedule(&plain), None);
}

#[test]
fn dca_with_a_fixed_number_of_parts_and_a_late_fill() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // 3 parts of 100 USDC, one a day.
    let id = s.v.place_dca(&s.usdc.address, &s.xlm.address, &(100 * U), &3, &DAY, &2_100_000, &IMPACT, &0, &(NOW + 30 * DAY), &true);
    s.v.execute(&s.filler, &id, &(100 * U), &None);

    // The rest of the balance is free: the owner can withdraw it while the plan runs.
    s.v.withdraw(&s.usdc.address, &(300 * U));
    assert_eq!(s.v.balance(&s.usdc.address), 600 * U);

    // Nobody filled for five days. The second part fills now, and the third still waits a full interval.
    s.env.ledger().set_timestamp(NOW + 5 * DAY);
    s.v.execute(&s.filler, &id, &(100 * U), &None);
    assert_eq!(s.v.get_schedule(&id).unwrap().next, NOW + 6 * DAY);
    assert_eq!(s.v.try_execute(&s.filler, &id, &(100 * U), &None), Err(Ok(ce(Error::TooEarly))));

    s.env.ledger().set_timestamp(NOW + 6 * DAY);
    s.v.execute(&s.filler, &id, &(100 * U), &None);
    // Three parts were asked for: the plan is over although the vault could cover more.
    let o = s.v.get_order(&id);
    assert_eq!(o.status, OrderStatus::Filled);
    assert_eq!(o.filled_in, 300 * U);
    assert_eq!(s.v.reserved(&s.usdc.address), 0);
    assert_eq!(s.v.balance(&s.usdc.address), 400 * U);
}

#[test]
fn dca_sell_waits_while_the_price_is_below_the_floor() {
    let s = setup();
    s.v.deposit(&s.xlm.address, &(1_000 * U));
    // Sell 100 XLM an hour for at least 0.20 USDC per XLM (limit: at most 5 XLM per USDC).
    let id = s.v.place_dca(&s.xlm.address, &s.usdc.address, &(100 * U), &0, &HOUR, &(5 * U), &IMPACT, &0, &(NOW + DAY), &false);
    // The market falls to 0.19: the plan waits, the schedule does not move.
    s.router.set_price(&s.xlm.address, &s.usdc.address, &1_900_000);
    assert!(s.v.try_execute(&s.filler, &id, &(100 * U), &None).is_err());
    let sch = s.v.get_schedule(&id).unwrap();
    assert_eq!((sch.done, sch.next), (0, NOW));
    assert_eq!(s.v.reserved(&s.xlm.address), 100 * U);

    // Two hours later the price is back: the part that was due fills, and the output goes to the wallet.
    s.env.ledger().set_timestamp(NOW + 2 * HOUR);
    s.router.set_price(&s.xlm.address, &s.usdc.address, &2_000_000);
    let before = s.usdc.balance(&s.owner);
    assert_eq!(s.v.execute(&s.filler, &id, &(100 * U), &None), 20 * U);
    assert_eq!(s.usdc.balance(&s.owner) - before, 20 * U);
    assert_eq!(s.v.get_schedule(&id).unwrap().next, NOW + 3 * HOUR);

    // The owner stops the plan: the part that was waiting is free again.
    s.v.cancel_order(&id);
    assert_eq!(s.v.get_order(&id).status, OrderStatus::Cancelled);
    assert_eq!(s.v.reserved(&s.xlm.address), 0);
    assert_eq!(s.v.balance(&s.xlm.address), 900 * U);
    s.env.ledger().set_timestamp(NOW + 3 * HOUR);
    assert_eq!(s.v.try_execute(&s.filler, &id, &(100 * U), &None), Err(Ok(ce(Error::OrderNotOpen))));
}

#[test]
fn dca_without_a_price_limit_is_held_to_the_oracle_band() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // No limit and no band: refused.
    assert_eq!(
        s.v.try_place_dca(&s.usdc.address, &s.xlm.address, &(100 * U), &0, &HOUR, &MAX_PRICE, &IMPACT, &0, &(NOW + DAY), &true),
        Err(Ok(ce(Error::InvalidPrice)))
    );
    // A band needs an oracle price for both tokens.
    assert_eq!(
        s.v.try_place_dca(&s.usdc.address, &s.xlm.address, &(100 * U), &0, &HOUR, &MAX_PRICE, &IMPACT, &300, &(NOW + DAY), &true),
        Err(Ok(ce(Error::OracleUnavailable)))
    );
    s.oracle.set_price(&s.usdc.address, &10_000_000);
    s.oracle.set_price(&s.xlm.address, &2_000_000);
    let id = s.v.place_dca(&s.usdc.address, &s.xlm.address, &(100 * U), &0, &HOUR, &MAX_PRICE, &IMPACT, &300, &(NOW + DAY), &true);

    // The pool is 20% off the oracle price (someone moved it): the part does not fill.
    s.router.set_price(&s.usdc.address, &s.xlm.address, &(4 * U));
    assert_eq!(s.v.try_execute(&s.filler, &id, &(100 * U), &None), Err(Ok(ce(Error::PriceDeviation))));
    assert_eq!(s.v.get_schedule(&id).unwrap().done, 0);
    // 2% off is inside the 3% band.
    s.router.set_price(&s.usdc.address, &s.xlm.address, &49_000_000);
    assert_eq!(s.v.execute(&s.filler, &id, &(100 * U), &None), 490 * U);
    assert_eq!(s.v.get_schedule(&id).unwrap().done, 1);
}

#[test]
fn dca_rules() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    let a = &s.usdc.address;
    let b = &s.xlm.address;
    let end = NOW + 30 * DAY;
    let bad = |part: i128, every: u64, expiry: u64| s.v.try_place_dca(a, b, &part, &0, &every, &2_000_000, &IMPACT, &0, &expiry, &true);
    assert_eq!(bad(100 * U, 59, end), Err(Ok(ce(Error::InvalidSchedule))));
    assert_eq!(bad(100 * U, 29 * DAY, end), Err(Ok(ce(Error::InvalidSchedule))));
    // An expiry must lie in the future; how far is up to the owner.
    assert_eq!(bad(100 * U, DAY, NOW), Err(Ok(ce(Error::InvalidExpiry))));
    assert_eq!(bad(0, DAY, end), Err(Ok(ce(Error::InvalidAmount))));
    // The vault must cover the first part.
    assert_eq!(bad(1_001 * U, DAY, end), Err(Ok(ce(Error::InsufficientFree))));
    assert_eq!(
        s.v.try_place_dca(a, b, &(100 * U), &0, &DAY, &2_000_000, &IMPACT, &10, &end, &true),
        Err(Ok(ce(Error::InvalidBand)))
    );
    // New plans stop while orders are paused, like any new order.
    s.guard.set_paused(&true);
    assert_eq!(bad(100 * U, DAY, end), Err(Ok(ce(Error::Paused))));
    s.guard.set_paused(&false);

    // The schedule also binds a direct fill (`take`): the whole part, and not early.
    let id = s.v.place_dca(a, b, &(100 * U), &0, &DAY, &2_000_000, &IMPACT, &0, &end, &true);
    let payer = Address::generate(&s.env);
    StellarAssetClient::new(&s.env, b).mint(&payer, &(5_000 * U));
    assert_eq!(s.v.try_take(&payer, &id, &(50 * U), &(250 * U), &s.filler), Err(Ok(ce(Error::FillTooSmall))));
    assert_eq!(s.v.take(&payer, &id, &(100 * U), &(500 * U), &s.filler), 500 * U);
    assert_eq!(s.v.try_take(&payer, &id, &(100 * U), &(500 * U), &s.filler), Err(Ok(ce(Error::TooEarly))));
}

#[test]
fn an_order_can_stay_open_for_as_long_as_the_owner_wants() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // Ten years, and "until I cancel it" (the far end of time).
    let ten = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + 3_660 * DAY), &true);
    let never = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &u64::MAX, &true);
    // An expiry in the past or right now is still refused.
    assert_eq!(
        s.v.try_place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &NOW, &true),
        Err(Ok(ce(Error::InvalidExpiry)))
    );
    // Nine years later both are still open and fill like any order.
    s.env.ledger().set_timestamp(NOW + 3_300 * DAY);
    assert_eq!(s.v.execute(&s.filler, &ten, &(100 * U), &None), 500 * U);
    assert_eq!(s.v.execute(&s.filler, &never, &(100 * U), &None), 500 * U);
    // Nobody but the owner can close an order that has not expired, however old it is.
    let third = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &u64::MAX, &true);
    s.env.set_auths(&[]);
    assert!(s.v.try_cancel_order(&third).is_err());
}

// ---------------------------------------------------------------------------
// Fills through a filler contract (any venue)
// ---------------------------------------------------------------------------

/// A stand-in filler: pays `rate` of the bought token per token sold (7 decimals) out of its own stock and keeps
/// what it was sent. The real filler trades on venues; the vault cannot tell the difference and does not need to.
#[contract]
pub struct MockFiller;

#[contractimpl]
impl MockFiller {
    pub fn set_rate(env: Env, rate: i128) {
        env.storage().instance().set(&symbol_short!("rate"), &rate);
    }

    pub fn swap(env: Env, sell: Address, buy: Address, amount: i128, to: Address, route: Vec<Val>) -> i128 {
        let _ = (sell, route);
        let rate: i128 = env.storage().instance().get(&symbol_short!("rate")).unwrap_or(0);
        let out = amount * rate / U;
        token::Client::new(&env, &buy).transfer(&env.current_contract_address(), &to, &out);
        out
    }
}

#[test]
fn fill_through_a_filler_contract() {
    let s = setup();
    let fid = s.env.register(MockFiller, ());
    let f = MockFillerClient::new(&s.env, &fid);
    StellarAssetClient::new(&s.env, &s.xlm.address).mint(&fid, &(100_000 * U));
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // Two orders: 400 and 100 USDC at no more than 0.20 USDC per XLM.
    let a = s.v.place_order(&s.usdc.address, &s.xlm.address, &(400 * U), &2_000_000, &(400 * U), &IMPACT, &(NOW + DAY), &true);
    let b = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &true);
    let route: Vec<Val> = Vec::new(&s.env);

    // Nobody signs anything from here on.
    s.env.set_auths(&[]);
    // The filler found 5.2 XLM per USDC somewhere (the pool gives 5): the owner gets all of it.
    f.set_rate(&52_000_000);
    assert_eq!(s.v.fill_via(&s.filler, &a, &(400 * U), &fid, &route), 2_080 * U);
    assert_eq!(s.v.balance(&s.xlm.address), 2_080 * U);
    assert_eq!(s.v.balance(&s.usdc.address), 600 * U);
    assert_eq!(s.usdc.balance(&fid), 400 * U);
    assert_eq!(s.v.get_order(&a).status, OrderStatus::Filled);
    assert_eq!(s.v.reserved(&s.usdc.address), 100 * U);

    // A filler that returns less than the limit promises (4.9 per USDC): refused, and nothing moves.
    f.set_rate(&49_000_000);
    assert_eq!(s.v.try_fill_via(&s.filler, &b, &(100 * U), &fid, &route), Err(Ok(ce(Error::LimitNotMet))));
    assert_eq!(s.usdc.balance(&fid), 400 * U);
    assert_eq!(s.v.balance(&s.usdc.address), 600 * U);
    assert_eq!(s.v.get_order(&b).status, OrderStatus::Open);
    // The usual fill rules hold: not more than is left, and the vault cannot be its own filler.
    assert_eq!(s.v.try_fill_via(&s.filler, &b, &(200 * U), &fid, &route), Err(Ok(ce(Error::FillTooLarge))));
    assert_eq!(s.v.try_fill_via(&s.filler, &b, &(100 * U), &s.v.address, &route), Err(Ok(ce(Error::SelfFill))));
}

#[test]
fn filler_fill_pays_the_fee_only_from_what_beats_the_limit() {
    // Fee cap 0.1 XLM when XLM is bought.
    let s = setup_with(FEE, 0);
    let fid = s.env.register(MockFiller, ());
    let f = MockFillerClient::new(&s.env, &fid);
    StellarAssetClient::new(&s.env, &s.xlm.address).mint(&fid, &(100_000 * U));
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    let id = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &true);
    let route: Vec<Val> = Vec::new(&s.env);
    f.set_rate(&52_000_000);
    // 520 XLM arrive, the limit promises 500: the executor gets the capped fee, the owner the rest.
    assert_eq!(s.v.fill_via(&s.filler, &id, &(100 * U), &fid, &route), 520 * U - FEE);
    assert_eq!(s.xlm.balance(&s.filler), FEE);
}

// ---------------------------------------------------------------------------
// Version 14: a token an open order buys keeps its place on the list
// ---------------------------------------------------------------------------

/// A new 7-decimal token with `amount` in the owner's wallet.
fn new_token(s: &S, amount: i128) -> Address {
    let admin = Address::generate(&s.env);
    let id = s.env.register_stellar_asset_contract_v2(admin).address();
    StellarAssetClient::new(&s.env, &id).mint(&s.owner, &amount);
    id
}

/// The audit's scenario: deposit USDC, open an order that buys XLM, forget XLM, fill the list with other
/// tokens, fill the old order. In version 13 the list ended with 13 tokens; now `forget` is refused, the list
/// stops at 12 and the old order still fills.
#[test]
fn audit_forget_cannot_free_the_place_of_a_token_an_order_buys() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(100 * U));
    let id = s.v.place_order(&s.usdc.address, &s.xlm.address, &(50 * U), &2_000_000, &(50 * U), &IMPACT, &(NOW + DAY), &true);
    assert_eq!(s.v.tokens().len(), 2);
    assert_eq!(s.v.awaited(&s.xlm.address), 1);

    // XLM has no balance and is only the bought side, yet it cannot be removed.
    assert_eq!(s.v.try_forget(&s.xlm.address), Err(Ok(ce(Error::TokenAwaited))));
    assert_eq!(s.v.tokens().len(), 2);

    // The other places fill up; the 13th token is refused.
    for _ in 0..(MAX_TOKENS - 2) {
        let t = new_token(&s, U);
        s.v.deposit(&t, &U);
        assert!(s.v.tokens().len() <= MAX_TOKENS);
    }
    assert_eq!(s.v.tokens().len(), MAX_TOKENS);
    let extra = new_token(&s, U);
    assert_eq!(s.v.try_deposit(&extra, &U), Err(Ok(ce(Error::TooManyTokens))));

    // The order that was valid when placed still fills, and the list stays at 12.
    assert_eq!(s.v.execute(&s.filler, &id, &(50 * U), &None), 250 * U);
    assert_eq!(s.v.tokens().len(), MAX_TOKENS);
    assert!(s.v.tokens().contains(&s.xlm.address));
    assert_eq!(s.v.awaited(&s.xlm.address), 0);
}

#[test]
fn awaited_counts_every_open_order_that_buys_a_token() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // Two orders buy XLM; the output goes to the wallet, so the vault never holds XLM.
    let a = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &false);
    let b = s.v.place_order(&s.usdc.address, &s.xlm.address, &(200 * U), &2_000_000, &(50 * U), &IMPACT, &(NOW + DAY), &false);
    // An order that sells XLM does not count for XLM, but counts for USDC.
    s.v.deposit(&s.xlm.address, &(100 * U));
    let c = s.v.place_order(&s.xlm.address, &s.usdc.address, &(50 * U), &(5 * U), &(50 * U), &IMPACT, &(NOW + DAY), &true);
    assert_eq!(s.v.awaited(&s.xlm.address), 2);
    assert_eq!(s.v.awaited(&s.usdc.address), 1);
    s.v.cancel_order(&c);
    assert_eq!(s.v.awaited(&s.usdc.address), 0);
    s.v.withdraw(&s.xlm.address, &WITHDRAW_ALL);
    assert_eq!(s.v.balance(&s.xlm.address), 0);

    // One closes: the other still holds the place.
    s.v.cancel_order(&a);
    assert_eq!(s.v.awaited(&s.xlm.address), 1);
    assert_eq!(s.v.try_forget(&s.xlm.address), Err(Ok(ce(Error::TokenAwaited))));
    // A partial fill leaves the order open and counted.
    s.v.execute(&s.filler, &b, &(50 * U), &None);
    assert_eq!(s.v.get_order(&b).status, OrderStatus::Open);
    assert_eq!(s.v.awaited(&s.xlm.address), 1);
    assert_eq!(s.v.try_forget(&s.xlm.address), Err(Ok(ce(Error::TokenAwaited))));
    // Cancelling the partly filled order releases the token.
    s.v.cancel_order(&b);
    assert_eq!(s.v.awaited(&s.xlm.address), 0);
    // A closed order cannot be cancelled again (the count cannot drop twice).
    assert_eq!(s.v.try_cancel_order(&b), Err(Ok(ce(Error::OrderNotOpen))));
    assert_eq!(s.v.awaited(&s.xlm.address), 0);
    s.v.forget(&s.xlm.address);
    assert!(!s.v.tokens().contains(&s.xlm.address));
}

#[test]
fn awaited_drops_to_zero_when_an_order_fills_by_take_or_filler() {
    // take
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    let id = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &false);
    let taker = Address::generate(&s.env);
    StellarAssetClient::new(&s.env, &s.xlm.address).mint(&taker, &(500 * U));
    assert_eq!(s.v.awaited(&s.xlm.address), 1);
    s.v.take(&taker, &id, &(100 * U), &(500 * U), &s.filler);
    assert_eq!(s.v.awaited(&s.xlm.address), 0);
    s.v.forget(&s.xlm.address);

    // fill_via, in two pieces
    let s = setup();
    let fid = s.env.register(MockFiller, ());
    let f = MockFillerClient::new(&s.env, &fid);
    StellarAssetClient::new(&s.env, &s.xlm.address).mint(&fid, &(100_000 * U));
    f.set_rate(&(5 * U));
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    let id = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(50 * U), &IMPACT, &(NOW + DAY), &false);
    let route: Vec<Val> = Vec::new(&s.env);
    s.v.fill_via(&s.filler, &id, &(50 * U), &fid, &route);
    assert_eq!(s.v.awaited(&s.xlm.address), 1);
    s.v.fill_via(&s.filler, &id, &(50 * U), &fid, &route);
    assert_eq!(s.v.get_order(&id).status, OrderStatus::Filled);
    assert_eq!(s.v.awaited(&s.xlm.address), 0);
    s.v.forget(&s.xlm.address);
}

#[test]
fn awaited_drops_to_zero_on_both_sides_of_a_cross() {
    let s = setup();
    let (b, _owner2) = second_vault(&s, 0, 0);
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    let ida = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &false);
    b.deposit(&s.xlm.address, &(1_000 * U));
    let idb = b.place_order(&s.xlm.address, &s.usdc.address, &(500 * U), &(5 * U), &(500 * U), &IMPACT, &(NOW + DAY), &false);
    assert_eq!(s.v.awaited(&s.xlm.address), 1);
    assert_eq!(b.awaited(&s.usdc.address), 1);
    s.v.cross(&s.filler, &ida, &(100 * U), &b.address, &idb, &(500 * U));
    assert_eq!(s.v.awaited(&s.xlm.address), 0);
    assert_eq!(b.awaited(&s.usdc.address), 0);
    s.v.forget(&s.xlm.address);
    b.forget(&s.usdc.address);
}

#[test]
fn awaited_drops_to_zero_when_a_stop_order_fills() {
    let s = setup();
    s.v.deposit(&s.xlm.address, &(1_000 * U));
    s.oracle.set_price(&s.usdc.address, &10_000_000);
    s.oracle.set_price(&s.xlm.address, &2_000_000);
    let trigger = 10_000_000 * SCALE / 1_500_000;
    let limit = 10_000_000 * SCALE / 1_400_000;
    let id = s.v.place_stop_order(&s.xlm.address, &s.usdc.address, &(900 * U), &trigger, &limit, &(900 * U), &IMPACT, &(NOW + DAY), &300, &false);
    assert_eq!(s.v.awaited(&s.usdc.address), 1);
    // Not triggered yet: still waiting.
    assert_eq!(s.v.try_execute(&s.filler, &id, &(900 * U), &None), Err(Ok(ce(Error::TriggerNotMet))));
    assert_eq!(s.v.awaited(&s.usdc.address), 1);
    s.oracle.set_price(&s.xlm.address, &1_500_000);
    s.router.set_price(&s.xlm.address, &s.usdc.address, &1_480_000);
    s.v.execute(&s.filler, &id, &(900 * U), &None);
    assert_eq!(s.v.get_order(&id).status, OrderStatus::Filled);
    assert_eq!(s.v.awaited(&s.usdc.address), 0);
}

#[test]
fn awaited_follows_a_scheduled_plan_until_it_ends() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // Two parts: after the first the plan stays open (still counted once), after the second it ends.
    let id = s.v.place_dca(&s.usdc.address, &s.xlm.address, &(100 * U), &2, &DAY, &2_100_000, &IMPACT, &0, &(NOW + 30 * DAY), &false);
    assert_eq!(s.v.awaited(&s.xlm.address), 1);
    s.v.execute(&s.filler, &id, &(100 * U), &None);
    assert_eq!(s.v.get_order(&id).status, OrderStatus::Open);
    assert_eq!(s.v.awaited(&s.xlm.address), 1);
    s.env.ledger().set_timestamp(NOW + DAY);
    s.v.execute(&s.filler, &id, &(100 * U), &None);
    assert_eq!(s.v.get_order(&id).status, OrderStatus::Filled);
    assert_eq!(s.v.awaited(&s.xlm.address), 0);

    // A plan that runs out of funds ends by itself and releases the token too: 800 USDC left, parts of 400;
    // after the first part the 400 left minus the rounding buffer cannot cover the next one.
    let id = s.v.place_dca(&s.usdc.address, &s.xlm.address, &(400 * U), &0, &DAY, &2_100_000, &IMPACT, &0, &(NOW + 30 * DAY), &false);
    assert_eq!(s.v.awaited(&s.xlm.address), 1);
    s.v.execute(&s.filler, &id, &(400 * U), &None);
    assert_eq!(s.v.get_order(&id).status, OrderStatus::Filled);
    assert_eq!(s.v.awaited(&s.xlm.address), 0);

    // A plan the owner cancels mid-way.
    s.v.deposit(&s.usdc.address, &(100 * U));
    let id = s.v.place_dca(&s.usdc.address, &s.xlm.address, &(40 * U), &0, &DAY, &2_100_000, &IMPACT, &0, &(NOW + 30 * DAY), &false);
    s.v.execute(&s.filler, &id, &(40 * U), &None);
    assert_eq!(s.v.get_order(&id).status, OrderStatus::Open);
    assert_eq!(s.v.awaited(&s.xlm.address), 1);
    s.v.cancel_order(&id);
    assert_eq!(s.v.awaited(&s.xlm.address), 0);
    s.v.forget(&s.xlm.address);
}

#[test]
fn an_expired_order_holds_the_place_until_anyone_closes_it() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    let id = s.v.place_order(&s.usdc.address, &s.xlm.address, &(100 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &false);
    s.env.ledger().set_timestamp(NOW + DAY + 1);
    // Expired but not closed: it still counts.
    assert_eq!(s.v.awaited(&s.xlm.address), 1);
    assert_eq!(s.v.try_forget(&s.xlm.address), Err(Ok(ce(Error::TokenAwaited))));
    // Anyone may close an expired order; that releases the token.
    s.env.set_auths(&[]);
    s.v.cancel_order(&id);
    assert_eq!(s.v.awaited(&s.xlm.address), 0);
    s.env.mock_all_auths();
    s.v.forget(&s.xlm.address);
}

#[test]
fn awaited_counts_the_reverse_leg_of_a_follow_up_order() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    let id = s.v.place_order_then(&s.usdc.address, &s.xlm.address, &(400 * U), &2_000_000, &(400 * U), &IMPACT, &(NOW + DAY), &(4 * U), &IMPACT, &DAY);
    assert_eq!(s.v.awaited(&s.xlm.address), 1);
    assert_eq!(s.v.awaited(&s.usdc.address), 0);
    s.v.execute(&s.filler, &id, &(400 * U), &None);
    // The buying leg closed; the reverse leg (sells XLM, buys USDC) is open.
    assert_eq!(s.v.awaited(&s.xlm.address), 0);
    assert_eq!(s.v.awaited(&s.usdc.address), 1);
    s.router.set_price(&s.xlm.address, &s.usdc.address, &2_500_000);
    let size = s.v.get_order(&1).amount_in;
    s.v.execute(&s.filler, &1, &size, &None);
    assert_eq!(s.v.get_order(&1).status, OrderStatus::Filled);
    assert_eq!(s.v.awaited(&s.usdc.address), 0);
}

// ---------------------------------------------------------------------------
// Pre-launch review (18 Dec 2026): liquidity and oracle data on v14
// ---------------------------------------------------------------------------

/// The vault's view of an order and its funds, to show that a failed fill changed nothing.
fn snapshot(s: &S, id: u32) -> (i128, i128, i128, i128, i128, i128, OrderStatus) {
    let o = s.v.get_order(&id);
    (
        s.v.balance(&s.usdc.address),
        s.v.reserved(&s.usdc.address),
        s.pool.b_tokens(&s.usdc.address, &s.v.address),
        s.v.balance(&s.xlm.address),
        o.filled_in,
        o.filled_out,
        o.status,
    )
}

#[test]
fn review_low_pool_liquidity_fails_whole_then_a_smaller_fill_goes_and_the_rest_cancels() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    // 400 USDC for XLM at no more than 0.20 USDC per XLM, in parts of at least 100.
    let id = s.v.place_order(&s.usdc.address, &s.xlm.address, &(400 * U), &2_000_000, &(100 * U), &IMPACT, &(NOW + DAY), &true);
    // Borrowers took the pool's USDC: 200 is left (the pool held the vault's 1,000 and 1,000 of its own).
    s.pool.lend_out(&s.usdc.address, &s.filler, &(1_800 * U));
    let before = snapshot(&s, id);
    assert_eq!(before, (1_000 * U, 400 * U, 1_000 * U, 0, 0, 0, OrderStatus::Open));

    // The full fill needs 400 from the pool: it fails as a whole, nothing moves.
    assert!(s.v.try_execute(&s.filler, &id, &(400 * U), &None).is_err());
    assert_eq!(snapshot(&s, id), before);
    assert_eq!(s.usdc.balance(&s.v.address), 0);
    assert_eq!(s.xlm.balance(&s.v.address), 0);

    // A fill the pool can pay goes through.
    assert_eq!(s.v.execute(&s.filler, &id, &(150 * U), &None), 750 * U);
    let o = s.v.get_order(&id);
    assert_eq!((o.filled_in, o.filled_out, o.status), (150 * U, 750 * U, OrderStatus::Open));
    // What is left of the order and what the owner can take back agree.
    assert_eq!(s.v.reserved(&s.usdc.address), 250 * U);
    assert_eq!(s.v.balance(&s.usdc.address), 850 * U);
    assert_eq!(s.v.balance(&s.xlm.address), 750 * U);
    s.v.cancel_order(&id);
    assert_eq!(s.v.reserved(&s.usdc.address), 0);
    assert_eq!(s.v.balance(&s.usdc.address), 850 * U);
    assert_eq!(s.v.get_order(&id).filled_in, 150 * U);
    // A cancelled order does not fill.
    assert!(s.v.try_execute(&s.filler, &id, &(100 * U), &None).is_err());
}

/// A banded DCA plan (no price limit: the oracle band is its only protection), USDC -> XLM, 100 per part, band 3%.
fn banded_dca(s: &S) -> u32 {
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    s.oracle.set_price(&s.usdc.address, &10_000_000);
    s.oracle.set_price(&s.xlm.address, &2_000_000);
    s.v.place_dca(&s.usdc.address, &s.xlm.address, &(100 * U), &0, &HOUR, &MAX_PRICE, &IMPACT, &300, &(NOW + DAY), &true)
}

#[test]
fn review_banded_dca_does_not_fill_on_a_stale_future_missing_or_zero_oracle_price() {
    let s = setup();
    let id = banded_dca(&s);
    let before = snapshot(&s, id);
    let no = Err(Ok(ce(Error::OracleUnavailable)));

    // Older than ORACLE_MAX_AGE_SECS (600 s).
    s.oracle.set_time(&s.xlm.address, &(NOW - ORACLE_MAX_AGE_SECS - 1));
    assert_eq!(s.v.try_execute(&s.filler, &id, &(100 * U), &None), no);
    // From the future.
    s.oracle.set_time(&s.xlm.address, &(NOW + 1));
    assert_eq!(s.v.try_execute(&s.filler, &id, &(100 * U), &None), no);
    // The other token's price stale.
    s.oracle.set_time(&s.xlm.address, &NOW);
    s.oracle.set_time(&s.usdc.address, &(NOW - ORACLE_MAX_AGE_SECS - 1));
    assert_eq!(s.v.try_execute(&s.filler, &id, &(100 * U), &None), no);
    s.oracle.set_time(&s.usdc.address, &NOW);
    // No price at all, and a zero price.
    s.oracle.remove(&s.xlm.address);
    assert_eq!(s.v.try_execute(&s.filler, &id, &(100 * U), &None), no);
    s.oracle.set_price(&s.xlm.address, &0);
    assert_eq!(s.v.try_execute(&s.filler, &id, &(100 * U), &None), no);
    // Nothing moved, and no part was counted.
    assert_eq!(snapshot(&s, id), before);
    assert_eq!(s.v.get_schedule(&id).unwrap().done, 0);

    // Exactly ORACLE_MAX_AGE_SECS old is still valid.
    s.oracle.set_price(&s.xlm.address, &2_000_000);
    s.oracle.set_time(&s.xlm.address, &(NOW - ORACLE_MAX_AGE_SECS));
    assert_eq!(s.v.execute(&s.filler, &id, &(100 * U), &None), 500 * U);
    assert_eq!(s.v.get_schedule(&id).unwrap().done, 1);
}

#[test]
fn review_banded_dca_band_edge() {
    let s = setup();
    let id = banded_dca(&s);
    // Oracle-fair for 100 USDC is 500 XLM; a 3% band accepts 485 at the least.
    s.router.set_price(&s.usdc.address, &s.xlm.address, &48_499_999); // 484.99999 XLM
    assert_eq!(s.v.try_execute(&s.filler, &id, &(100 * U), &None), Err(Ok(ce(Error::PriceDeviation))));
    assert_eq!(s.v.get_schedule(&id).unwrap().done, 0);
    s.router.set_price(&s.usdc.address, &s.xlm.address, &48_500_000); // exactly 485
    assert_eq!(s.v.execute(&s.filler, &id, &(100 * U), &None), 485 * U);
    assert_eq!(s.v.get_schedule(&id).unwrap().done, 1);
}

#[test]
fn review_stop_order_does_not_trigger_or_fill_without_a_valid_oracle_price() {
    let s = setup();
    s.v.deposit(&s.xlm.address, &(1_000 * U));
    s.oracle.set_price(&s.usdc.address, &10_000_000);
    s.oracle.set_price(&s.xlm.address, &1_500_000); // at the trigger
    let trigger = 10_000_000 * SCALE / 1_500_000;
    let limit = 10_000_000 * SCALE / 1_400_000;
    let id = s.v.place_stop_order(&s.xlm.address, &s.usdc.address, &(900 * U), &trigger, &limit, &(100 * U), &IMPACT, &(NOW + DAY), &300, &false);
    s.router.set_price(&s.xlm.address, &s.usdc.address, &1_480_000);
    let no = Err(Ok(ce(Error::OracleUnavailable)));

    s.oracle.set_time(&s.xlm.address, &(NOW - ORACLE_MAX_AGE_SECS - 1));
    assert_eq!(s.v.try_execute(&s.filler, &id, &(900 * U), &None), no);
    s.oracle.set_time(&s.xlm.address, &(NOW + 60));
    assert_eq!(s.v.try_execute(&s.filler, &id, &(900 * U), &None), no);
    s.oracle.set_time(&s.xlm.address, &NOW);
    s.oracle.remove(&s.usdc.address);
    assert_eq!(s.v.try_execute(&s.filler, &id, &(900 * U), &None), no);
    let o = s.v.get_order(&id);
    assert_eq!((o.filled_in, o.status), (0, OrderStatus::Open));
    assert_eq!(s.v.reserved(&s.xlm.address), 900 * U);

    // With a valid price again it fills (within the 3% band: 133.2 USDC, oracle-fair 135).
    s.oracle.set_price(&s.usdc.address, &10_000_000);
    assert_eq!(s.v.execute(&s.filler, &id, &(900 * U), &None), 1_332_000_000);
}

#[test]
fn review_positions_reads_blend_once_for_every_asset() {
    let s = setup();
    s.v.deposit(&s.usdc.address, &(1_000 * U));
    s.v.deposit(&s.xlm.address, &(500 * U));
    let before = s.pool.position_reads();
    let all = s.v.positions();
    assert_eq!(s.pool.position_reads() - before, 1);
    assert_eq!(all.len(), 2);
    for p in all.iter() {
        assert_eq!(p, s.v.position(&p.token));
    }
    assert_eq!(s.v.position(&s.usdc.address).balance, 1_000 * U);
    assert_eq!(s.v.position(&s.xlm.address).balance, 500 * U);
}
