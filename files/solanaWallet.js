// solanaWallet.js
//
// Deposit / withdraw plumbing for SnakePay.
//
// Money model
//   * 1 SOL = 100 game credits ("$" in the UI), so a $5 buy-in is 0.05 SOL.
//   * Balances are stored server-side as integer lamports (never floats) in a
//     JSON file on disk. The server is the only authority on them — nothing
//     in here ever takes an amount from a client except for withdrawals,
//     which are checked against the stored balance.
//
// Deposits
//   * Every player gets their own deposit address, derived from a master seed
//     plus their playerId, so a transfer can be attributed with no memo.
//   * Because deposits land on those per-player addresses (not on the game
//     wallet itself), the poller watches the per-player addresses, reads the
//     real amount from the on-chain transaction, credits it once (processed
//     signatures are persisted), then sweeps the funds into the game wallet
//     so withdrawals can be paid from one place.
//
// Identity
//   * A playerId is only handed out after the caller proves they own a Solana
//     wallet by signing a one-time challenge (createLoginChallenge /
//     completeLogin). It is derived from the wallet's public key with a server
//     secret, so it is unguessable and the same wallet always gets the same
//     balance back. Withdrawals can only go to that same wallet.
//
// Env (secrets only ever come from here):
//   GAME_WALLET_SECRET   JSON array of the game wallet's 64-byte secret key (required)
//   DEPOSIT_MASTER_SEED  long random string used to derive deposit addresses
//                        (strongly recommended; falls back to a key derived from
//                        GAME_WALLET_SECRET, in which case rotating the game
//                        wallet changes every deposit address)
//   SOLANA_RPC_URL       default https://api.devnet.solana.com. The network is read from the RPC itself;
//                        on mainnet the wallet refuses to start unless ALLOW_MAINNET=1, a dedicated
//                        DEPOSIT_MASTER_SEED and ALERT_WEBHOOK_URL are all set.
//   WALLET_DATA_FILE     where balances live. On Render this MUST point at a
//                        persistent disk mount (e.g. /var/data/wallet-data.json) —
//                        the default folder is wiped on every deploy.
//   DEPOSIT_POLL_MS      default 30000

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, LAMPORTS_PER_SOL,
} = require('@solana/web3.js');

const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';
const DATA_FILE = process.env.WALLET_DATA_FILE || path.join(__dirname, 'wallet-data.json');
const LEDGER_FILE = DATA_FILE + '.ledger.jsonl';
const POLL_MS = Number(process.env.DEPOSIT_POLL_MS) || 30000;

const CREDITS_PER_SOL = 100;
const MIN_DEPOSIT_LAMPORTS = 10000000;   // 0.01 SOL — anything smaller is logged and not credited
const MIN_WITHDRAW_LAMPORTS = 1000000;   // 0.001 SOL — also keeps a brand-new destination above rent-exemption
const TX_FEE_LAMPORTS = 5000;            // base fee for a one-signature transfer
const HOUSE_RESERVE_LAMPORTS = 1000000;  // the game wallet must keep this much after a payout
const HISTORY_GRACE_SEC = 30;            // clock-skew allowance when comparing block time to registration time
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const STUCK_WITHDRAWAL_MS = 10 * 60 * 1000;
const WITHDRAWAL_KEEP_MS = 30 * DAY_MS;  // finished withdrawal records (idempotency keys) are pruned after this

// Safety limits. They bound what a bug, an exploit or a leaked key can take, so keep them small
// until the system has earned trust. All are env-configurable.
const envNum = (name, fallback) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : fallback; };
const LIMITS = {
  maxWithdrawLamports: Math.round(envNum('MAX_WITHDRAW_SOL', 0.2) * LAMPORTS_PER_SOL),               // per request
  maxPlayerDailyLamports: Math.round(envNum('MAX_PLAYER_DAILY_WITHDRAW_SOL', 0.5) * LAMPORTS_PER_SOL), // per player, rolling 24h
  maxGlobalDailyLamports: Math.round(envNum('MAX_DAILY_WITHDRAW_SOL', 2) * LAMPORTS_PER_SOL),        // everyone together, rolling 24h
  maxBuyinCredits: envNum('MAX_BUYIN_CREDITS', 20),                                                    // per game, in $
  lowWalletLamports: Math.round(envNum('LOW_WALLET_SOL', 0.2) * LAMPORTS_PER_SOL),                    // alert when the game wallet drops below
  insolvencyToleranceLamports: Math.round(envNum('INSOLVENCY_TOLERANCE_SOL', 0.02) * LAMPORTS_PER_SOL),
};
const ALERT_URL = process.env.ALERT_WEBHOOK_URL || '';

// The house fee: this percent of a cash-out's PROFIT (what it is worth above the buy-in). Cashing out
// at or below the buy-in costs nothing, and the stake itself is never touched. 0 turns it off.
let RAKE_PERCENT = (() => { const n = Number(process.env.RAKE_PERCENT); return Number.isFinite(n) && n >= 0 && n <= 50 ? n : 5; })();
// How long a cash-out must be held (seconds). index.js copies it onto the game; the admin page can change it.
const envSeconds = (name, fallback) => (process.env[name] !== undefined && Number.isFinite(Number(process.env[name])) ? Number(process.env[name]) : fallback);
let cashoutHoldSec = envSeconds('CASHOUT_HOLD_SECONDS', 5);
let minPlaySec = envSeconds('MIN_PLAY_SECONDS', 10);          // a snake must have played this long before it can start a cash-out
let spawnProtectSec = envSeconds('SPAWN_PROTECT_SECONDS', 3); // a new snake cannot be killed (or kill) for this long

// Skins. The index is what the game sends around; it must match the client's SKINS list and SKIN_COUNT in
// gameServer.js. Common skins are free for everyone; the others are bought once, with balance, and kept per wallet.
const SKIN_TIERS = ['common', 'common', 'common', 'rare', 'rare', 'epic', 'epic', 'legendary', 'legendary', 'legendary',
  'rare', 'rare', 'rare', 'rare', 'epic', 'epic', 'epic', 'epic', 'epic',
  'legendary', 'legendary', 'legendary', 'legendary', 'legendary', 'legendary', 'legendary', 'legendary', 'legendary'];
const skinPriceSol = { rare: 0.03, epic: 0.08, legendary: 0.25 }; // admin settings change these
let winPostMinSol = -5; // the lowest profit (SOL) that may be posted to the #wins channel; -5 means every cash-out, even at a loss

// The only address house earnings can ever be sent to. It comes from the environment, never from a request,
// so someone who got hold of the admin token still cannot redirect the money anywhere else.
const OWNER_ADDRESS = (() => {
  const v = process.env.OWNER_ADDRESS;
  if (!v) return null;
  try { return new PublicKey(v).toBase58(); }
  catch (e) { console.error('[wallet] OWNER_ADDRESS is not a valid address: earnings withdrawals are disabled'); return null; }
})();
// After taking earnings the game wallet must still hold this much more than it owes players.
const EARNINGS_RESERVE_LAMPORTS = Math.round(envNum('EARNINGS_RESERVE_SOL', 0.005) * LAMPORTS_PER_SOL);
const MAX_CHALLENGES = 20000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;  // how long a sign-in lasts
const EXPIRY_MARGIN_BLOCKS = 20;             // waited past a transaction's last valid block before calling it dead
const HARD_DAILY_MULTIPLE = 5;               // all withdrawals together, players' own deposits included, stop at this many times the daily cap

class WalletError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status || 400;
  }
}

/* ============================== state ============================== */

let enabled = false;
let connection = null;
let game = null;          // Keypair of the game wallet
let masterKey = null;     // Buffer used to derive deposit keypairs and playerIds
let pollTimer = null;
let polling = false;
let pollDue = false;      // a full poll found the lock taken: it goes next, ahead of any more single checks

// Persisted. players[playerId] = { owner, address, lamports, lastSig, needsSweep, createdAt }
// withdrawals[`${playerId}:${idempotencyKey}`] = { ..., status: pending|sending|completed|refunded }
let store = { version: 1, players: {}, processedSignatures: [], withdrawals: {}, paused: null, feesLamports: 0, rakeLamports: 0, earningsTakenLamports: 0, settings: {}, banned: {}, skinSalesLamports: 0, referrals: {}, referralHalf: true, earnedCounted: true, ownCounted: true, stakes: [] };
let earningsBusy = false;               // one earnings withdrawal at a time
const GENESIS_NETWORKS = {
  'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG': 'devnet',
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d': 'mainnet-beta',
  '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY': 'testnet',
};
let network = null;                     // 'devnet' | 'mainnet-beta' | 'testnet' | 'unknown', once verified
let shuttingDown = false;
let inPlayProvider = () => 0;           // () => credits currently in play in the real-money world (set by index.js)
let stakesProvider = () => [];          // () => [{ playerId, credits }]: what every open game is worth right now (set by index.js)
let lastSolvency = null;
let solvencyFailures = 0;
let rpcFailures = 0;
const alertLast = new Map();
const processed = new Set();            // every signature already credited or deliberately skipped
const inflight = new Set();             // withdrawal keys currently being driven by withdraw()
const challenges = new Map();           // nonce -> { publicKey, message, expires }

/* ============================== persistence / logging ============================== */

function loadStore() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  if (!fs.existsSync(DATA_FILE)) return;
  // A parse failure throws on purpose: carrying on with an empty store and then
  // saving would overwrite every player's balance.
  const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  store = {
    version: 1,
    players: parsed.players || {},
    processedSignatures: parsed.processedSignatures || [],
    withdrawals: parsed.withdrawals || {},
    paused: parsed.paused || null,
    feesLamports: parsed.feesLamports || 0,
    rakeLamports: parsed.rakeLamports || 0,
    earningsTakenLamports: parsed.earningsTakenLamports || 0,
    settings: parsed.settings || {},
    banned: parsed.banned || {},
    skinSalesLamports: parsed.skinSalesLamports || 0,
    referrals: parsed.referrals || {},
    referralHalf: true,
    earnedCounted: true,
    ownCounted: true,
    stakes: [],
  };
  if (!parsed.earnedCounted) countEarningsFromLedger();
  if (!parsed.referralHalf) for (const r of Object.values(store.referrals)) if (r.sharePercent === 25) r.sharePercent = 50;
  for (const sig of store.processedSignatures) processed.add(sig);
  applyStoredSettings();
  if (!parsed.ownCounted) countOwnDepositsFromLedger();
  returnStakes(parsed.stakes);
}

/**
 * Games that were still open when the server last stopped. They cannot be carried on, so each snake's worth goes back to
 * its player's balance. `stakes` was written in the same file write as the balances, so nothing is ever in both.
 */
function returnStakes(stakes) {
  if (!Array.isArray(stakes) || !stakes.length) return;
  const back = [];
  for (const s of stakes) {
    const p = store.players[s.playerId];
    if (!p || !Number.isSafeInteger(s.lamports) || s.lamports <= 0) continue;
    p.lamports += s.lamports;
    back.push(s);
  }
  save(); // on disk without the stakes before anything else happens, so a second restart cannot return them again
  for (const s of back) ledger('stake_returned', { playerId: s.playerId, lamports: s.lamports, sol: lamportsToSol(s.lamports) });
}

/* How much of each player's own deposits they have not taken out yet (see withdraw). The first start with it reads the log. */
function countOwnDepositsFromLedger() {
  let lines = [];
  try { lines = fs.readFileSync(LEDGER_FILE, 'utf8').split('\n'); } catch (e) { return; }
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch (x) { continue; }
    const p = e && store.players[e.playerId];
    if (!p || !(e.lamports > 0)) continue;
    if (e.type === 'deposit') p.ownLamports = (p.ownLamports || 0) + e.lamports;
    else if (e.type === 'withdraw_ok') p.ownLamports = Math.max(0, (p.ownLamports || 0) - e.lamports);
  }
}

/* The top earners list is all time, so the first start with it adds up the cash-outs already in the log. */
function countEarningsFromLedger() {
  let lines = [];
  try { lines = fs.readFileSync(LEDGER_FILE, 'utf8').split('\n'); } catch (e) { return; }
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch (x) { continue; }
    if (!e || e.type !== 'cashout' || !store.players[e.walletId]) continue;
    const won = Math.round((e.netCredits - e.buyin) / CREDITS_PER_SOL * LAMPORTS_PER_SOL);
    if (won > 0) store.players[e.walletId].earnedLamports = (store.players[e.walletId].earnedLamports || 0) + won;
  }
}

function save() {
  store.processedSignatures = Array.from(processed);
  // Open games go to disk with the balances every time, so the file always adds up (see returnStakes).
  store.stakes = stakesProvider().map((s) => ({ playerId: s.playerId, lamports: Math.floor(s.credits / CREDITS_PER_SOL * LAMPORTS_PER_SOL) }));
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store));
  fs.renameSync(tmp, DATA_FILE); // atomic swap, so a crash never leaves a half-written file
}

/** Save the open games' current worth. Called when one starts, every few seconds while any is open, and on the way out. */
function saveStakes() { if (enabled) save(); }

/** A stand-in for a player id that is safe to write down: the same player always gets the same one, and it opens nothing. */
function idTag(id) { return 'p_' + crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 16); }
function hideIds(entry) {
  const out = Object.assign({}, entry);
  for (const k of ['playerId', 'walletId']) if (typeof out[k] === 'string' && !out[k].startsWith('p_')) out[k] = idTag(out[k]);
  return out;
}

function ledger(type, fields) {
  const line = JSON.stringify(hideIds(Object.assign({ ts: new Date().toISOString(), type }, fields)));
  console.log('[ledger] ' + line);
  try { fs.appendFileSync(LEDGER_FILE, line + '\n'); }
  catch (e) { console.error('[wallet] could not append to ledger file:', e.message); }
}

/* ============================== alerts / pause switch ============================== */

/** Post to ALERT_WEBHOOK_URL (Discord and Slack style). Repeats of the same key are muted for `minGapMs`. */
function sendAlert(key, message, minGapMs) {
  console.warn('[ALERT] ' + message);
  if (!ALERT_URL) return;
  const now = Date.now();
  if ((alertLast.get(key) || 0) + (minGapMs === undefined ? 10 * 60 * 1000 : minGapMs) > now) return;
  alertLast.set(key, now);
  const text = 'SnakePay: ' + message;
  fetch(ALERT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: text, text }),
    signal: AbortSignal.timeout(8000),
  }).catch((e) => console.error('[wallet] alert webhook failed:', e.message));
}

const envPaused = () => process.env.WALLET_PAUSED === '1';
function isPaused() { return envPaused() || !!store.paused; }
function getPauseInfo() {
  if (envPaused()) return { paused: true, reason: 'Forced by the WALLET_PAUSED environment variable', forcedByEnv: true };
  return store.paused ? { paused: true, forcedByEnv: false, at: store.paused.at, reason: store.paused.reason, by: store.paused.by } : { paused: false };
}

/**
 * Pausing stops new buy-ins and withdrawals. It never stops crediting: deposits and cash-outs
 * still land in balances, because that money belongs to players whatever state the site is in.
 */
function setPaused(paused, reason, by) {
  requireEnabled();
  store.paused = paused ? { at: Date.now(), reason: String(reason || 'manual').slice(0, 200), by: by || 'admin' } : null;
  save();
  ledger(paused ? 'paused' : 'resumed', { reason: store.paused ? store.paused.reason : null, by: by || 'admin' });
  sendAlert('pause-toggle:' + paused, paused ? 'PAUSED (' + (reason || 'manual') + ')' : 'Resumed', 0);
  return getPauseInfo();
}

/* ============================== admin settings / bans ============================== */

// What the admin page may change while the game runs. Each setting has hard bounds, so even a stolen admin
// token cannot raise a limit past them (the environment variables set the starting values, not these bounds).
const SETTING_DEFS = {
  maxBuyinCredits:   { label: 'Max buy-in ($ credits)',       min: 1,     max: 500, get: () => LIMITS.maxBuyinCredits,                            set: (v) => { LIMITS.maxBuyinCredits = v; } },
  maxWithdrawSol:    { label: 'Per withdrawal (SOL)',          min: 0.001, max: 5,   get: () => lamportsToSol(LIMITS.maxWithdrawLamports),          set: (v) => { LIMITS.maxWithdrawLamports = solToLamports(v); } },
  maxPlayerDailySol: { label: 'Per player per day (SOL)',      min: 0.001, max: 10,  get: () => lamportsToSol(LIMITS.maxPlayerDailyLamports),       set: (v) => { LIMITS.maxPlayerDailyLamports = solToLamports(v); } },
  maxGlobalDailySol: { label: 'All players per day (SOL)',     min: 0.001, max: 50,  get: () => lamportsToSol(LIMITS.maxGlobalDailyLamports),       set: (v) => { LIMITS.maxGlobalDailyLamports = solToLamports(v); } },
  lowWalletSol:      { label: 'Low-wallet alert at (SOL)',     min: 0.001, max: 100, get: () => lamportsToSol(LIMITS.lowWalletLamports),            set: (v) => { LIMITS.lowWalletLamports = solToLamports(v); } },
  rakePercent:       { label: 'House fee (% of profit)',       min: 0,     max: 20,  get: () => RAKE_PERCENT,                                       set: (v) => { RAKE_PERCENT = v; } },
  cashoutHoldSec:    { label: 'Cash-out hold (seconds)',       min: 0,     max: 30,  get: () => cashoutHoldSec,                                     set: (v) => { cashoutHoldSec = v; } },
  minPlaySec:        { label: 'Play before cash-out (seconds)', min: 0,    max: 120, get: () => minPlaySec,                                         set: (v) => { minPlaySec = v; } },
  spawnProtectSec:   { label: 'Spawn protection (seconds)',    min: 0,     max: 10,  get: () => spawnProtectSec,                                    set: (v) => { spawnProtectSec = v; } },
  winPostMinSol:      { label: 'Post cash-outs with profit of at least (SOL, -5 = all)', min: -5, max: 5,   get: () => winPostMinSol,                                      set: (v) => { winPostMinSol = v; } },
  skinPriceRare:      { label: 'Rare skin price (SOL)',         min: 0.001, max: 5,   get: () => skinPriceSol.rare,                                  set: (v) => { skinPriceSol.rare = v; } },
  skinPriceEpic:      { label: 'Epic skin price (SOL)',         min: 0.001, max: 5,   get: () => skinPriceSol.epic,                                  set: (v) => { skinPriceSol.epic = v; } },
  skinPriceLegendary: { label: 'Legendary skin price (SOL)',    min: 0.001, max: 10,  get: () => skinPriceSol.legendary,                             set: (v) => { skinPriceSol.legendary = v; } },
};

function currentSettings() {
  const out = {};
  for (const [k, d] of Object.entries(SETTING_DEFS)) out[k] = d.get();
  return out;
}
/** Current values with their labels and bounds, for the admin page. */
function getSettings() {
  const out = {};
  for (const [k, d] of Object.entries(SETTING_DEFS)) out[k] = { value: d.get(), min: d.min, max: d.max, label: d.label };
  return out;
}
function limitsConsistent(s) { return s.maxWithdrawSol <= s.maxPlayerDailySol && s.maxPlayerDailySol <= s.maxGlobalDailySol; }

/** Re-apply the saved settings on start-up. A saved value that no longer fits its bounds is ignored. */
function applyStoredSettings() {
  const saved = store.settings || {};
  const next = Object.assign(currentSettings(), {});
  for (const [k, v] of Object.entries(saved)) {
    const d = SETTING_DEFS[k];
    if (d && Number.isFinite(v) && v >= d.min && v <= d.max) next[k] = v;
  }
  if (!limitsConsistent(next)) return;
  for (const [k, d] of Object.entries(SETTING_DEFS)) if (next[k] !== d.get()) d.set(next[k]);
}

/** Change one or more settings. All or nothing; every change is logged and announced on the alert channel. */
function updateSettings(changes, by) {
  requireEnabled();
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length) throw new WalletError('bad_setting', 'No settings given');
  const before = currentSettings();
  const next = Object.assign({}, before);
  for (const [k, raw] of Object.entries(changes)) {
    const d = SETTING_DEFS[k];
    if (!d) throw new WalletError('bad_setting', 'Unknown setting: ' + k);
    const v = Number(raw);
    if (raw === '' || raw === null || !Number.isFinite(v) || v < d.min || v > d.max) throw new WalletError('bad_setting', d.label + ' must be between ' + d.min + ' and ' + d.max);
    next[k] = v;
  }
  if (!limitsConsistent(next)) throw new WalletError('bad_setting', 'Per withdrawal must not exceed per player per day, which must not exceed all players per day');
  const diff = {};
  for (const k of Object.keys(changes)) {
    if (next[k] === before[k]) continue;
    diff[k] = { from: before[k], to: next[k] };
    SETTING_DEFS[k].set(next[k]);
    store.settings[k] = next[k];
  }
  if (!Object.keys(diff).length) return getSettings();
  save();
  ledger('settings_changed', { changes: diff, by: by || 'admin' });
  sendAlert('settings-changed', 'Settings changed from the admin page: ' + Object.entries(diff).map(([k, c]) => SETTING_DEFS[k].label + ' ' + c.from + ' -> ' + c.to).join('; '), 0);
  return getSettings();
}

/* ---- skins ---- */
const skinIndexOk = (i) => Number.isInteger(i) && i >= 0 && i < SKIN_TIERS.length;
function getSkinPrices() { return { rare: skinPriceSol.rare, epic: skinPriceSol.epic, legendary: skinPriceSol.legendary }; }
function skinTier(i) { return skinIndexOk(i) ? SKIN_TIERS[i] : null; }
/** Paid skins this wallet owns (indexes). Common skins are free and not listed. */
function ownedSkins(playerId) { const p = requirePlayer(playerId); return (p.skins || []).slice().sort((a, b) => a - b); }
/** Free skins can be used by anyone; paid ones only by the wallet that bought them. */
function canUseSkin(playerId, i) {
  if (!skinIndexOk(i)) return false;
  if (SKIN_TIERS[i] === 'common') return true;
  const p = store.players[playerId];
  return !!(p && (p.skins || []).includes(i));
}
/** Buy a skin from the player's balance. The price stays in the game wallet as house income (and counts as earnings). */
function buySkin(playerId, i) {
  const player = requirePlayer(playerId);
  if (isPaused()) throw new WalletError('paused', 'Purchases are paused right now. Your balance is safe.', 503);
  if (!skinIndexOk(i)) throw new WalletError('bad_skin', 'Unknown skin', 400);
  const tier = SKIN_TIERS[i];
  if (i === 17) throw new WalletError('bad_skin', 'That skin is no longer sold', 400); // retired: see SKINS in the page
  if (tier === 'common') throw new WalletError('free_skin', 'That skin is free', 400);
  player.skins = player.skins || [];
  if (player.skins.includes(i)) throw new WalletError('already_owned', 'You already own this skin', 409);
  const lamports = solToLamports(skinPriceSol[tier]);
  if (lamports > player.lamports) throw new WalletError('insufficient_balance', 'Not enough balance for this skin. Deposit more SOL first.', 402);
  player.lamports -= lamports;
  store.rakeLamports += lamports;        // house income, withdrawable with the other earnings
  store.skinSalesLamports += lamports;   // and counted on its own for the admin page
  player.skins.push(i);
  save();
  ledger('skin_purchase', { walletId: playerId, skin: i, tier, lamports, sol: lamportsToSol(lamports) });
  return { owned: ownedSkins(playerId), balance: balanceOf(player) };
}

function ownerOf(playerId) { const p = store.players[playerId]; return p ? p.owner : null; }
/** A banned wallet can still sign in, see its balance and withdraw; it just cannot buy in. */
function isBanned(playerId) { const o = ownerOf(playerId); return !!(o && store.banned[o]); }
function banWallet(owner, reason, by) {
  requireEnabled();
  if (!Object.values(store.players).some((p) => p.owner === owner)) throw new WalletError('unknown_wallet', 'No player has that wallet address', 404);
  store.banned[owner] = { at: Date.now(), reason: String(reason || 'no reason given').slice(0, 200), by: by || 'admin' };
  save();
  ledger('wallet_banned', { owner, reason: store.banned[owner].reason, by: by || 'admin' });
  sendAlert('wallet-banned:' + owner, 'Wallet banned from playing: ' + owner.slice(0, 4) + '…' + owner.slice(-4) + ' (' + store.banned[owner].reason + ')', 0);
  return store.banned[owner];
}
function unbanWallet(owner, by) {
  requireEnabled();
  if (!store.banned[owner]) throw new WalletError('not_banned', 'That wallet is not banned', 404);
  delete store.banned[owner];
  save();
  ledger('wallet_unbanned', { owner, by: by || 'admin' });
  return true;
}
function listBans() {
  return Object.entries(store.banned).map(([owner, b]) => ({ owner, at: b.at, reason: b.reason, by: b.by })).sort((a, b) => b.at - a.at);
}

/** Parsed ledger lines. Only the last MAX bytes are read, so a very old, large file cannot slow the admin page down. */
function readLedgerEntries() {
  const MAX = 20 * 1024 * 1024;
  let text = '';
  try {
    const fd = fs.openSync(LEDGER_FILE, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, MAX);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
      if (size > MAX) text = text.slice(text.indexOf('\n') + 1); // drop the line cut in half
    } finally { fs.closeSync(fd); }
  } catch (e) { return []; }
  const out = [];
  for (const l of text.split('\n')) { if (!l) continue; try { out.push(JSON.parse(l)); } catch (e) { out.push({ raw: l }); } }
  return out;
}

/** Activity per day (UTC) for the last `days` days, and all-time counts, from the ledger. */
function dailyStats(entries, days) {
  const byDay = new Map();
  const dayKey = (ts) => String(ts).slice(0, 10);
  const get = (k) => { if (!byDay.has(k)) byDay.set(k, { date: k, games: 0, volumeSol: 0, cashouts: 0, feesSol: 0, depositsSol: 0, withdrawnSol: 0, newPlayers: 0, skinsSol: 0, players: new Set() }); return byDay.get(k); };
  let games = 0, volumeSol = 0;
  for (const e of entries) {
    if (!e.ts || !e.type) continue;
    const d = get(dayKey(e.ts));
    if (e.type === 'buyin') { d.games++; d.volumeSol += (e.credits || 0) / CREDITS_PER_SOL; if (e.walletId) d.players.add(e.walletId); games++; volumeSol += (e.credits || 0) / CREDITS_PER_SOL; }
    else if (e.type === 'cashout') { d.cashouts++; d.feesSol += (e.feeCredits || 0) / CREDITS_PER_SOL; }
    else if (e.type === 'deposit') d.depositsSol += e.sol || 0;
    else if (e.type === 'withdraw_ok') d.withdrawnSol += (e.lamports || 0) / LAMPORTS_PER_SOL;
    else if (e.type === 'player_registered') d.newPlayers++;
    else if (e.type === 'skin_purchase') d.skinsSol += e.sol || 0;
  }
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const k = new Date(Date.now() - i * DAY_MS).toISOString().slice(0, 10);
    const d = byDay.get(k) || get(k);
    out.push({ date: k, games: d.games, volumeSol: d.volumeSol, cashouts: d.cashouts, feesSol: d.feesSol, depositsSol: d.depositsSol, withdrawnSol: d.withdrawnSol, newPlayers: d.newPlayers, skinsSol: d.skinsSol, activePlayers: d.players.size });
  }
  return { days: out, totalGames: games, totalVolumeSol: volumeSol };
}

/* ============================== conversions / helpers ============================== */

function solToLamports(sol) {
  const n = Number(sol);
  if (!Number.isFinite(n) || n < 0) throw new WalletError('bad_amount', 'Invalid amount');
  const lamports = Math.round(n * LAMPORTS_PER_SOL);
  if (!Number.isSafeInteger(lamports)) throw new WalletError('bad_amount', 'Invalid amount');
  return lamports;
}
function lamportsToSol(lamports) { return lamports / LAMPORTS_PER_SOL; }
function lamportsToCredits(lamports) { return lamportsToSol(lamports) * CREDITS_PER_SOL; }

const PLAYER_ID_RE = /^[a-f0-9]{64}$/;

function requireEnabled() {
  if (!enabled) throw new WalletError('wallet_disabled', 'Solana wallet is not configured on this server', 503);
}
function requirePlayer(playerId) {
  requireEnabled();
  const p = typeof playerId === 'string' && PLAYER_ID_RE.test(playerId) ? store.players[playerId] : null;
  if (!p) throw new WalletError('unknown_player', 'Unknown player — connect your wallet first', 401);
  return p;
}

/**
 * What a signed-in page holds: the player, when the sign-in runs out, and a signature over both that only this server can
 * make. The player id alone opens nothing, a token found later is useless, and a restart does not sign anyone out.
 */
function sessionToken(playerId) {
  const body = playerId + '.' + (Date.now() + SESSION_TTL_MS).toString(36);
  return body + '.' + hmac('session', body).toString('hex');
}
/** The player a session token belongs to, or null if it is made up, changed or out of date. */
function playerFromToken(token) {
  if (!enabled || typeof token !== 'string') return null;
  const m = /^(([a-f0-9]{64})\.([a-z0-9]{1,12}))\.([a-f0-9]{64})$/.exec(token);
  if (!m || !crypto.timingSafeEqual(Buffer.from(m[4], 'hex'), hmac('session', m[1]))) return null;
  return parseInt(m[3], 36) > Date.now() && store.players[m[2]] ? m[2] : null;
}

function hmac(label, value) {
  return crypto.createHmac('sha256', masterKey).update(label + ':' + value).digest();
}
function deriveDepositKeypair(playerId) {
  return Keypair.fromSeed(hmac('deposit', playerId));
}
function playerIdForWallet(publicKeyBase58) {
  return hmac('player', publicKeyBase58).toString('hex');
}
function balanceOf(player) {
  return { lamports: player.lamports, sol: lamportsToSol(player.lamports), credits: lamportsToCredits(player.lamports) };
}

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  const digits = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let out = '';
  for (const byte of bytes) { if (byte === 0) out += '1'; else break; }
  for (let i = digits.length - 1; i >= 0; i--) out += B58_ALPHABET[digits[i]];
  return out;
}

/* ============================== login (proof of wallet ownership) ============================== */

function createLoginChallenge(publicKeyBase58, site) {
  requireEnabled();
  let pk;
  try { pk = new PublicKey(String(publicKeyBase58)).toBase58(); }
  catch (e) { throw new WalletError('bad_address', 'Invalid wallet address'); }

  const now = Date.now();
  if (challenges.size >= MAX_CHALLENGES) {
    for (const [nonce, c] of challenges) if (c.expires < now) challenges.delete(nonce);
    // Still full: the oldest goes, so that a flood of unfinished sign-ins cannot shut everybody else out.
    if (challenges.size >= MAX_CHALLENGES) challenges.delete(challenges.keys().next().value);
  }
  const nonce = crypto.randomBytes(16).toString('hex');
  // This is what the wallet shows when asking the player to sign, so it must say the truth about the network.
  const message = 'SnakePay login (' + (network === 'mainnet-beta' ? 'mainnet' : (network || 'devnet')) + ')\n' + (site ? 'Only sign this on ' + site + '\n' : '') + 'Wallet: ' + pk + '\nNonce: ' + nonce + '\nIssued: ' + new Date(now).toISOString();
  challenges.set(nonce, { publicKey: pk, message, expires: now + CHALLENGE_TTL_MS });
  return { message, nonce };
}

// ed25519 public key (32 raw bytes) wrapped in the fixed SPKI header Node expects.
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** `mayRegister` (optional) is asked before a wallet never seen before gets a record. */
function completeLogin(publicKeyBase58, message, signatureBase64, mayRegister) {
  requireEnabled();
  const badLogin = () => new WalletError('bad_signature', 'Wallet signature could not be verified', 401);
  if (typeof message !== 'string' || typeof signatureBase64 !== 'string') throw badLogin();

  const m = /Nonce: ([a-f0-9]{32})/.exec(message);
  const challenge = m ? challenges.get(m[1]) : null;
  if (!challenge) throw badLogin();
  challenges.delete(m[1]); // single use, whatever happens next
  if (challenge.expires < Date.now() || challenge.message !== message) throw badLogin();

  let pk;
  try { pk = new PublicKey(String(publicKeyBase58)); } catch (e) { throw badLogin(); }
  if (pk.toBase58() !== challenge.publicKey) throw badLogin();

  const sig = Buffer.from(signatureBase64, 'base64');
  if (sig.length !== 64) throw badLogin();
  let ok = false;
  try {
    const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(pk.toBytes())]), format: 'der', type: 'spki' });
    ok = crypto.verify(null, Buffer.from(message, 'utf8'), key, sig);
  } catch (e) { ok = false; }
  if (!ok) throw badLogin();

  const owner = pk.toBase58();
  const playerId = playerIdForWallet(owner);
  if (!store.players[playerId] && mayRegister && !mayRegister()) throw new WalletError('rate_limited', 'Too many new wallets from your connection. Try again later.', 429);
  ensurePlayer(playerId, owner);
  return { playerId, token: sessionToken(playerId), owner, address: store.players[playerId].address };
}

function ensurePlayer(playerId, owner) {
  if (store.players[playerId]) return store.players[playerId];
  store.players[playerId] = {
    owner,
    address: deriveDepositKeypair(playerId).publicKey.toBase58(),
    lamports: 0,
    lastSig: null,
    needsSweep: false,
    createdAt: Date.now(),
  };
  save();
  ledger('player_registered', { owner, address: store.players[playerId].address });
  return store.players[playerId];
}

/* ============================== referral codes ============================== */
/* Codes are added by the admin. A player may enter one, once, at any time. From then on a share of every house fee
   that player pays goes to the code holder's game balance instead of to the house. The money is only ever a part of a fee
   just collected, so referrals can never cost more than they brought in. */
const REFERRAL_CODE_RE = /^[A-Z0-9_]{3,16}$/;
const REFERRAL_DEFAULT_SHARE = 50, REFERRAL_MAX_SHARE = 50; // percent of the house fee: half each
const cleanCode = (code) => String(code || '').trim().toUpperCase();
const findCode = (code) => (Object.prototype.hasOwnProperty.call(store.referrals, code) ? store.referrals[code] : null);
const invitesFor = (code) => Object.values(store.players).filter((p) => p.referredBy === code).length;

function referralView(code, r) {
  return { code, sharePercent: r.sharePercent, active: r.active, invites: invitesFor(code), earnedSol: lamportsToSol(r.earnedLamports || 0) };
}

/** What a signed-in player sees: the code they used (or whether they still can), and any codes of their own. */
function getReferral(playerId) {
  const player = requirePlayer(playerId);
  return {
    used: player.referredBy || null,
    canEnter: !player.referredBy,
    mine: Object.entries(store.referrals).filter(([, r]) => r.owner === player.owner).map(([c, r]) => referralView(c, r)),
  };
}

function useReferralCode(playerId, input) {
  const player = requirePlayer(playerId);
  const code = cleanCode(input);
  if (player.referredBy) throw new WalletError('referral_used', 'You already used a code', 409);
  const r = findCode(code);
  if (!r || !r.active) throw new WalletError('referral_unknown', 'That code does not exist', 404);
  if (r.owner === player.owner) throw new WalletError('referral_own', 'You cannot use your own code', 400);
  player.referredBy = code;
  save();
  ledger('referral_joined', { code, owner: player.owner });
  return getReferral(playerId);
}

/** Admin: add a code for a wallet, or change the holder's share or switch an existing code on or off. */
function setReferralCode({ owner, code, sharePercent, active }) {
  const c = cleanCode(code);
  if (!REFERRAL_CODE_RE.test(c)) throw new WalletError('bad_code', 'A code is 3 to 16 letters, numbers or _', 400);
  let r = findCode(c);
  const share = sharePercent === undefined || sharePercent === '' ? (r ? r.sharePercent : REFERRAL_DEFAULT_SHARE) : Number(sharePercent);
  if (!Number.isFinite(share) || share < 0 || share > REFERRAL_MAX_SHARE) throw new WalletError('bad_share', 'The share is 0 to ' + REFERRAL_MAX_SHARE + ' percent of the house fee', 400);
  if (!r) {
    let wallet58;
    try { wallet58 = new PublicKey(String(owner || '').trim()).toBase58(); } catch (e) { throw new WalletError('bad_wallet', 'That is not a Solana wallet address', 400); }
    ensurePlayer(playerIdForWallet(wallet58), wallet58); // so there is a balance to pay into before they first sign in
    r = store.referrals[c] = { owner: wallet58, sharePercent: share, active: true, createdAt: Date.now(), earnedLamports: 0 };
  } else if (owner && String(owner).trim() !== r.owner) {
    throw new WalletError('code_taken', 'That code already belongs to another wallet', 409);
  }
  r.sharePercent = share;
  if (active !== undefined) r.active = !!active;
  save();
  ledger('referral_code_set', { code: c, owner: r.owner, sharePercent: r.sharePercent, active: r.active });
  return referralView(c, r);
}

const listReferralCodes = () => Object.entries(store.referrals).map(([c, r]) => Object.assign({ owner: r.owner }, referralView(c, r)));

/** Pays the code holder their part of one house fee, and returns how much that was. */
function payReferral(player, feeLamports) {
  const r = player.referredBy && findCode(player.referredBy);
  if (!r || !r.active || store.banned[r.owner]) return 0;
  const share = Math.floor(feeLamports * r.sharePercent / 100);
  if (share <= 0) return 0;
  ensurePlayer(playerIdForWallet(r.owner), r.owner).lamports += share;
  r.earnedLamports = (r.earnedLamports || 0) + share;
  ledger('referral_paid', { code: player.referredBy, owner: r.owner, from: player.owner, sol: lamportsToSol(share) });
  return share;
}

/* ============================== usernames and top earners ============================== */
/* One username for each wallet, not shared with anyone else, and changeable once a day. */
const USERNAME_RE = /^[A-Za-z0-9_]{3,15}$/;
const USERNAME_WAIT_MS = 24 * 60 * 60 * 1000;
const RESERVED_NAMES = ['admin', 'administrator', 'mod', 'moderator', 'snakepay', 'player', 'support', 'system'];
// Names that would pass for the people running the site, however they are spelled: "Adm1n", "SnakePay_Support", a Cyrillic "А".
const OFFICIAL_WORDS = ['admin', 'moderator', 'snakepay', 'support', 'staff', 'official', 'helpdesk'];
const LOOKALIKES = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i', '|': 'i', l: 'i',
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', к: 'k', м: 'm', т: 't', н: 'n', і: 'i', ѕ: 's', ԁ: 'd', α: 'a', ο: 'o', ι: 'i', ε: 'e', ρ: 'p', κ: 'k' };
const plainLetters = (s) => Array.from(String(s).normalize('NFKD').toLowerCase()).map((c) => LOOKALIKES[c] || c).join('').replace(/[^a-z]/g, '');
const OFFICIAL_PLAIN = OFFICIAL_WORDS.map(plainLetters);
function looksOfficial(name) { const n = plainLetters(name); return n === 'mod' || n === 'system' || OFFICIAL_PLAIN.some((w) => n.includes(w)); }
const nameTaken = (name, except) => { const n = name.toLowerCase(); return Object.values(store.players).some((p) => p !== except && p.username && p.username.toLowerCase() === n); };

function getUsername(playerId) {
  const p = requirePlayer(playerId);
  const next = p.username ? p.usernameAt + USERNAME_WAIT_MS : 0;
  return { username: p.username || null, canChangeAt: next > Date.now() ? next : 0 };
}

function setUsername(playerId, input) {
  const p = requirePlayer(playerId);
  const name = String(input || '').trim();
  if (!USERNAME_RE.test(name)) throw new WalletError('bad_username', 'Use 3 to 15 letters, numbers or _', 400);
  if (name === p.username) return getUsername(playerId);
  if (p.username && Date.now() - p.usernameAt < USERNAME_WAIT_MS) throw new WalletError('username_wait', 'You can change your username once a day', 429);
  if (RESERVED_NAMES.includes(name.toLowerCase()) || looksOfficial(name) || nameTaken(name, p)) throw new WalletError('username_taken', 'That username is taken', 409);
  ledger('username_set', { owner: p.owner, from: p.username || null, to: name });
  p.username = name;
  p.usernameAt = Date.now();
  save();
  return getUsername(playerId);
}

/** The name to show for someone: their username if they have one, else what they typed, unless that is someone else's username. */
function displayName(playerId, typed) {
  if (!enabled) return looksOfficial(typed) ? 'Player' : typed;
  const p = isKnownPlayer(playerId) ? store.players[playerId] : null;
  if (p && p.username) return p.username;
  return nameTaken(typed, p) || looksOfficial(typed) ? 'Player' : typed;
}

/** The ten wallets that have won the most from cash-outs, all time. */
function topEarners() {
  if (!enabled) return [];
  return Object.values(store.players)
    .filter((p) => p.earnedLamports > 0 && !store.banned[p.owner])
    .sort((a, b) => b.earnedLamports - a.earnedLamports)
    .slice(0, 10)
    .map((p) => ({ name: p.username || p.owner.slice(0, 4) + '…' + p.owner.slice(-4), earned: lamportsToCredits(p.earnedLamports) }));
}

function isKnownPlayer(playerId) {
  return enabled && typeof playerId === 'string' && PLAYER_ID_RE.test(playerId) && !!store.players[playerId];
}

/* ============================== balances ============================== */

function getPlayerDepositAddress(playerId) {
  return requirePlayer(playerId).address;
}

function getPlayerBalance(playerId) {
  return balanceOf(requirePlayer(playerId));
}

/** Add SOL to a player's stored balance (game winnings, etc). Deposits go through the poller. */
function creditPlayer(playerId, sol) {
  const player = requirePlayer(playerId);
  const lamports = solToLamports(sol);
  if (lamports === 0) return balanceOf(player);
  player.lamports += lamports;
  save();
  return balanceOf(player);
}

/**
 * Credit a cash-out, keeping the house fee: RAKE_PERCENT of the profit (the amount above the buy-in).
 * Fee-free when the player cashes out at or below what they paid in. The fee simply stays in the
 * game wallet, so it shows up as surplus; rakeLamports is the running total for the admin page.
 */
function settleCashout(playerId, amountCredits, buyinCredits) {
  const player = requirePlayer(playerId);
  const grossLamports = Math.round(amountCredits / CREDITS_PER_SOL * LAMPORTS_PER_SOL);
  const buyinLamports = solToLamports(buyinCredits / CREDITS_PER_SOL);
  const profit = Math.max(0, grossLamports - buyinLamports);
  const feeLamports = Math.floor(profit * RAKE_PERCENT / 100);
  const netLamports = grossLamports - feeLamports;
  player.lamports += netLamports;
  player.earnedLamports = (player.earnedLamports || 0) + Math.max(0, netLamports - buyinLamports); // for the top earners list
  store.rakeLamports += feeLamports - payReferral(player, feeLamports);
  save();
  const result = {
    grossCredits: lamportsToCredits(grossLamports),
    feeCredits: lamportsToCredits(feeLamports),
    netCredits: lamportsToCredits(netLamports),
    feeLamports, balance: balanceOf(player),
  };
  ledger('cashout', { walletId: playerId, buyin: buyinCredits, credits: amountCredits, feeCredits: result.feeCredits, netCredits: result.netCredits });
  return result;
}

/** Remove SOL from a player's stored balance. Throws insufficient_balance rather than going negative. */
function deductPlayer(playerId, sol) {
  const player = requirePlayer(playerId);
  const lamports = solToLamports(sol);
  if (lamports > player.lamports) throw new WalletError('insufficient_balance', 'Not enough balance', 402);
  if (lamports === 0) return balanceOf(player);
  player.lamports -= lamports;
  save();
  return balanceOf(player);
}

async function getGameBalance() {
  requireEnabled();
  const lamports = await connection.getBalance(game.publicKey, 'confirmed');
  return { address: game.publicKey.toBase58(), lamports, sol: lamportsToSol(lamports) };
}

/** What clients may be told about the limits, so the UI can steer players before the server refuses them. */
function getPublicLimits() {
  return { maxWithdrawSol: lamportsToSol(LIMITS.maxWithdrawLamports), maxBuyin: LIMITS.maxBuyinCredits, rakePercent: RAKE_PERCENT };
}

/** Called before a wallet-backed buy-in. Throws if the site is paused or the stake is above the limit. */
function assertCanBuyIn(credits) {
  requireEnabled();
  if (isPaused()) throw new WalletError('paused', 'Play with real balance is temporarily paused. Your balance is safe.', 503);
  if (credits > LIMITS.maxBuyinCredits) throw new WalletError('over_limit', 'The maximum buy-in is ' + formatCredits(LIMITS.maxBuyinCredits), 403);
}

/**
 * Credits are an internal unit (1 SOL = CREDITS_PER_SOL). Players only ever see SOL, never a dollar
 * figure the server cannot know.
 */
function formatCredits(credits) {
  return '◎' + (credits / CREDITS_PER_SOL).toFixed(3);
}

function setInPlayProvider(fn) { inPlayProvider = fn; }
function setStakesProvider(fn) { stakesProvider = fn; }

/**
 * Can the game wallet cover everything it owes?
 *   owed   = player balances + value in play in the real-money world + withdrawals already deducted but not yet sent
 *   holds  = game wallet + deposits that are credited but not yet swept
 * Value that leaves the world (dead snakes' orbs trimmed by the orb cap) only ever shrinks what is owed,
 * so a healthy system sits at or above zero surplus.
 */
async function computeSolvency() {
  const houseLamports = await connection.getBalance(game.publicKey, 'confirmed');
  const unswept = Object.keys(store.players).filter((id) => store.players[id].needsSweep);
  let unsweptLamports = 0;
  for (let i = 0; i < unswept.length; i += 100) {
    const infos = await connection.getMultipleAccountsInfo(
      unswept.slice(i, i + 100).map((id) => new PublicKey(store.players[id].address)), 'confirmed');
    for (const info of infos) if (info) unsweptLamports += info.lamports;
  }
  // Everything below is read synchronously, together, so it describes one moment.
  let balances = 0;
  for (const p of Object.values(store.players)) balances += p.lamports;
  let inflightLamports = 0;
  // Earnings leaving the wallet are the house's own money, not owed to a player, so they are not counted here.
  for (const rec of Object.values(store.withdrawals)) {
    if (rec.kind !== 'earnings' && (rec.status === 'pending' || rec.status === 'sending')) inflightLamports += rec.lamports;
  }
  const inPlayLamports = Math.ceil(inPlayProvider() / CREDITS_PER_SOL * LAMPORTS_PER_SOL);

  const assets = houseLamports + unsweptLamports;
  const owed = balances + inPlayLamports + inflightLamports;
  // Network fees the game wallet has absorbed (sweeps and withdrawals) are an operating cost, not a
  // shortfall, so they are added back; otherwise thousands of small transactions would look like insolvency.
  const surplus = assets - owed + store.feesLamports;
  return {
    assetsLamports: assets, houseLamports, unsweptLamports,
    owedLamports: owed, balancesLamports: balances, inPlayLamports, inflightLamports,
    feesLamports: store.feesLamports,
    surplusLamports: surplus,
    ok: surplus >= -LIMITS.insolvencyToleranceLamports,
    checkedAt: Date.now(),
  };
}

/** What the house could take without touching players' money. The network fees added back above are really gone, so they come off again here. */
const spareLamports = (s) => s.surplusLamports - s.feesLamports;

/** Runs every poll. Two failures in a row pause the site, which filters out a single in-flight-withdrawal blip. */
async function checkSolvency() {
  const s = await computeSolvency();
  lastSolvency = s;
  if (s.houseLamports < LIMITS.lowWalletLamports) {
    sendAlert('low-wallet', 'Game wallet is low: ' + lamportsToSol(s.houseLamports) + ' SOL (alert threshold ' + lamportsToSol(LIMITS.lowWalletLamports) + ')', 60 * 60 * 1000);
  }
  if (s.ok) { solvencyFailures = 0; return s; }
  solvencyFailures++;
  if (solvencyFailures >= 2 && !isPaused()) {
    setPaused(true, 'Auto-pause: the game wallet is short by ' + lamportsToSol(-s.surplusLamports) + ' SOL against what it owes', 'auto');
    sendAlert('insolvent', 'INSOLVENT — auto-paused. Holds ' + lamportsToSol(s.assetsLamports) + ' SOL, owes ' + lamportsToSol(s.owedLamports) + ' SOL', 0);
  }
  return s;
}

/** Everything the admin page shows. Player ids are bearer secrets, so they are deliberately left out. */
async function getAdminStatus() {
  requireEnabled();
  const solvency = await computeSolvency();
  const out = withdrawnSince(Date.now() - DAY_MS);
  const players = Object.values(store.players)
    .map((p) => ({ owner: p.owner, address: p.address, sol: lamportsToSol(p.lamports), createdAt: p.createdAt, needsSweep: p.needsSweep }))
    .sort((a, b) => b.sol - a.sol)
    .slice(0, 200);
  const unsettled = Object.values(store.withdrawals)
    .filter((r) => r.status === 'pending' || r.status === 'sending')
    .map((r) => ({ kind: r.kind || 'player', to: r.to, sol: lamportsToSol(r.lamports), status: r.status, signature: r.signature, ageSec: Math.round((Date.now() - r.createdAt) / 1000) }));

  const entries = readLedgerEntries();
  const recent = entries.slice(-60).reverse().map(hideIds); // lines from before ids were hidden still hold them
  const audit = entries.filter((e) => e.type === 'admin_action').slice(-100).reverse();
  const activity = dailyStats(entries, 14);

  return {
    network,
    pause: getPauseInfo(),
    rpc: RPC_URL.replace(/\/\/([^/@]*@)?([^/?]+).*/, '//$2/…'), // host only: RPC URLs often embed an API key
    gameWallet: { address: game.publicKey.toBase58(), sol: lamportsToSol(solvency.houseLamports) },
    solvency: {
      ok: solvency.ok,
      holdsSol: lamportsToSol(solvency.assetsLamports),
      owesSol: lamportsToSol(solvency.owedLamports),
      surplusSol: lamportsToSol(solvency.surplusLamports),
      balancesSol: lamportsToSol(solvency.balancesLamports),
      inPlaySol: lamportsToSol(solvency.inPlayLamports),
      inflightSol: lamportsToSol(solvency.inflightLamports),
      unsweptSol: lamportsToSol(solvency.unsweptLamports),
      feesPaidSol: lamportsToSol(solvency.feesLamports),
    },
    limits: {
      maxWithdrawSol: lamportsToSol(LIMITS.maxWithdrawLamports),
      maxPlayerDailySol: lamportsToSol(LIMITS.maxPlayerDailyLamports),
      maxGlobalDailySol: lamportsToSol(LIMITS.maxGlobalDailyLamports),
      maxBuyinCredits: LIMITS.maxBuyinCredits,
      maxBuyinSol: LIMITS.maxBuyinCredits / CREDITS_PER_SOL,
      lowWalletSol: lamportsToSol(LIMITS.lowWalletLamports),
      toleranceSol: lamportsToSol(LIMITS.insolvencyToleranceLamports),
    },
    earnings: {
      feesCollectedSol: lamportsToSol(store.rakeLamports),
      takenSol: lamportsToSol(store.earningsTakenLamports),
      availableSol: lamportsToSol(store.rakeLamports - store.earningsTakenLamports),
      // what could be taken this minute: the lesser of the fees available and the wallet's room above what it owes
      maxNowSol: lamportsToSol(Math.max(0, Math.min(store.rakeLamports - store.earningsTakenLamports, spareLamports(solvency) - EARNINGS_RESERVE_LAMPORTS))),
      reserveSol: lamportsToSol(EARNINGS_RESERVE_LAMPORTS),
      ownerAddress: OWNER_ADDRESS,
      rakePercent: RAKE_PERCENT,
      skinSalesSol: lamportsToSol(store.skinSalesLamports || 0), // included in "fees collected"
      networkCostsSol: lamportsToSol(store.feesLamports),
    },
    withdrawnLast24hSol: lamportsToSol(out.total),
    playerCount: Object.keys(store.players).length,
    alertsConfigured: !!ALERT_URL,
    unsettledWithdrawals: unsettled,
    players,
    recent,
    audit,
    activity,
    settings: getSettings(),
    bans: listBans(),
    referrals: listReferralCodes(),
  };
}

/* ============================== withdrawals ============================== */

function withdrawalResult(rec, player) {
  return {
    status: rec.status,
    signature: rec.signature || null,
    lamports: rec.lamports,
    sol: lamportsToSol(rec.lamports),
    error: rec.error || null,
    balance: balanceOf(player),
  };
}

function completeWithdrawal(rec) {
  if (rec.status !== 'sending') return;
  rec.status = 'completed';
  rec.updatedAt = Date.now();
  store.feesLamports += TX_FEE_LAMPORTS; // the game wallet pays this on top of the amount
  save();
  if (rec.kind === 'earnings') {
    ledger('earnings_ok', { to: rec.to, lamports: rec.lamports, sol: lamportsToSol(rec.lamports), signature: rec.signature });
    sendAlert('earnings-ok:' + rec.signature, 'House earnings withdrawn: ' + lamportsToSol(rec.lamports) + ' SOL sent to the owner address (' + rec.signature + ')', 0);
    return;
  }
  ledger('withdraw_ok', { playerId: rec.playerId, to: rec.to, lamports: rec.lamports, signature: rec.signature });
}

function refundWithdrawal(rec, reason) {
  if (rec.status !== 'pending' && rec.status !== 'sending') return;
  if (rec.kind === 'earnings') store.earningsTakenLamports -= rec.lamports; // the earnings are available again
  else {
    const p = store.players[rec.playerId];
    p.lamports += rec.lamports;
    p.ownLamports = (p.ownLamports || 0) + (rec.own || 0);
  }
  rec.status = 'refunded';
  rec.error = String(reason).slice(0, 200);
  rec.updatedAt = Date.now();
  save();
  ledger(rec.kind === 'earnings' ? 'earnings_refund' : 'withdraw_refund',
    { playerId: rec.playerId, to: rec.to, lamports: rec.lamports, signature: rec.signature, reason: rec.error });
}

/**
 * Decide what really happened to a signed withdrawal by asking the chain.
 * Only refunds once the transaction is known to have failed, or its blockhash
 * has expired so it can never land — otherwise the player could be paid twice.
 * The block height is read FIRST: looked up the other way round, a payment landing between the two
 * questions would be "not found" and "expired" at once, and be refunded as well as paid.
 */
async function settleWithdrawal(rec) {
  try {
    const height = await connection.getBlockHeight('finalized');
    const res = await connection.getSignatureStatuses([rec.signature], { searchTransactionHistory: true });
    const st = res.value[0];
    if (st) {
      if (st.confirmationStatus !== 'confirmed' && st.confirmationStatus !== 'finalized') return; // seen but not confirmed yet
      if (st.err) refundWithdrawal(rec, 'Transaction failed on-chain');
      else completeWithdrawal(rec);
      return;
    }
    if (height > rec.lastValidBlockHeight + EXPIRY_MARGIN_BLOCKS) refundWithdrawal(rec, 'Transaction expired before landing');
  } catch (e) {
    console.error('[wallet] could not settle withdrawal ' + rec.signature + ':', e.message);
  }
}

async function sendWithdrawal(rec) {
  let tx;
  try {
    const houseLamports = await connection.getBalance(game.publicKey, 'confirmed');
    if (houseLamports < rec.lamports + TX_FEE_LAMPORTS + HOUSE_RESERVE_LAMPORTS) {
      refundWithdrawal(rec, 'The game wallet is low on funds right now, try again later');
      return;
    }
    const latest = await connection.getLatestBlockhash('confirmed');
    tx = new Transaction({ feePayer: game.publicKey, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight })
      .add(SystemProgram.transfer({ fromPubkey: game.publicKey, toPubkey: new PublicKey(rec.to), lamports: rec.lamports }));
    tx.sign(game);
    // Persist the signature BEFORE broadcasting so a crash mid-send can be
    // reconciled against the chain instead of guessed at.
    rec.signature = base58(tx.signature);
    rec.lastValidBlockHeight = latest.lastValidBlockHeight;
    rec.status = 'sending';
    save();
  } catch (e) {
    refundWithdrawal(rec, 'Could not prepare the withdrawal: ' + e.message); // nothing was broadcast
    return;
  }

  try {
    await connection.sendRawTransaction(tx.serialize(), { preflightCommitment: 'confirmed' });
  } catch (e) {
    // Not even a clear "rejected" proves it never went out: a provider that retries for us answers "already processed"
    // for a payment that went through. So every failure here is settled by asking the chain, now and on each later poll.
    console.error('[wallet] sending withdrawal ' + rec.signature + ' failed:', e.message);
    await settleWithdrawal(rec);
    return;
  }

  try {
    const res = await connection.confirmTransaction(
      { signature: rec.signature, blockhash: tx.recentBlockhash, lastValidBlockHeight: rec.lastValidBlockHeight }, 'confirmed');
    if (res.value.err) refundWithdrawal(rec, 'Transaction failed on-chain');
    else completeWithdrawal(rec);
  } catch (e) {
    await settleWithdrawal(rec);
  }
}

/**
 * Pay `solAmount` from the game wallet to `playerAddress`.
 * opts: { playerId, idempotencyKey } — both required. The balance is deducted
 * first and refunded if the send fails; repeating an idempotencyKey returns the
 * original outcome instead of paying again.
 */
async function withdraw(playerAddress, solAmount, opts) {
  requireEnabled();
  const { playerId, idempotencyKey } = opts || {};
  const player = requirePlayer(playerId);
  if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(idempotencyKey)) {
    throw new WalletError('bad_idempotency_key', 'Missing or invalid idempotencyKey');
  }
  let to;
  try { to = new PublicKey(String(playerAddress)).toBase58(); }
  catch (e) { throw new WalletError('bad_address', 'Invalid wallet address'); }
  if (to !== player.owner) throw new WalletError('address_mismatch', 'Funds can only be withdrawn to the wallet you connected with', 403);

  const lamports = solToLamports(solAmount);
  if (lamports < MIN_WITHDRAW_LAMPORTS) {
    throw new WalletError('below_minimum', 'Minimum withdrawal is ' + lamportsToSol(MIN_WITHDRAW_LAMPORTS) + ' SOL');
  }

  // Everything up to and including the deduction is synchronous, so two
  // simultaneous requests can neither overspend the balance nor reuse a key.
  const wkey = playerId + ':' + idempotencyKey;
  const existing = store.withdrawals[wkey];
  if (existing) {
    if (existing.lamports !== lamports || existing.to !== to) {
      throw new WalletError('idempotency_conflict', 'That idempotencyKey was already used for a different withdrawal', 409);
    }
    return withdrawalResult(existing, player);
  }
  if (player.lamports < lamports) throw new WalletError('insufficient_balance', 'Not enough balance', 402);

  if (isPaused()) throw new WalletError('paused', 'Withdrawals are temporarily paused. Your balance is safe.', 503);
  if (lamports > LIMITS.maxWithdrawLamports) {
    throw new WalletError('over_limit', 'The maximum per withdrawal is ' + lamportsToSol(LIMITS.maxWithdrawLamports) + ' SOL', 403);
  }
  const out = withdrawnSince(Date.now() - DAY_MS);
  if ((out.byPlayer[playerId] || 0) + lamports > LIMITS.maxPlayerDailyLamports) {
    throw new WalletError('over_limit', 'Daily withdrawal limit reached (' + lamportsToSol(LIMITS.maxPlayerDailyLamports) + ' SOL per 24 hours). Try again later.', 403);
  }
  // The cap for everyone together is there to bound what a bug or a thief could take. Someone taking their own deposit back
  // is neither, and must not use it up for everybody else, so only what goes beyond their own deposits counts towards it.
  // A higher ceiling still covers every withdrawal.
  const own = Math.min(lamports, player.ownLamports || 0);
  if (out.won + (lamports - own) > LIMITS.maxGlobalDailyLamports || out.total + lamports > LIMITS.maxGlobalDailyLamports * HARD_DAILY_MULTIPLE) {
    sendAlert('global-daily-cap', 'Global daily withdrawal cap (' + lamportsToSol(LIMITS.maxGlobalDailyLamports) + ' SOL) reached — withdrawals are being refused until it rolls over');
    throw new WalletError('over_limit', 'Withdrawals are at their daily limit. Please try again later.', 503);
  }

  player.lamports -= lamports;
  player.ownLamports = (player.ownLamports || 0) - own;
  const rec = store.withdrawals[wkey] = {
    playerId, key: idempotencyKey, to, lamports, own,
    status: 'pending', signature: null, lastValidBlockHeight: null, error: null, createdAt: Date.now(),
  };
  save();
  ledger('withdraw_start', { playerId, to, lamports, sol: lamportsToSol(lamports) });

  inflight.add(wkey);
  try { await sendWithdrawal(rec); }
  finally { inflight.delete(wkey); }
  return withdrawalResult(rec, player);
}

function earningsResult(rec) {
  return { status: rec.status, signature: rec.signature || null, to: rec.to, lamports: rec.lamports, sol: lamportsToSol(rec.lamports), error: rec.error || null };
}

/**
 * Send house earnings to OWNER_ADDRESS, and nowhere else. The rules, in order:
 *   - only fees actually collected (rakeLamports) that have not been taken yet are available;
 *   - the wallet must be solvent right now, judged from a fresh look at the chain;
 *   - afterwards it must still hold at least EARNINGS_RESERVE more than it owes players;
 *   - the site must not be paused (resume first), and one earnings withdrawal runs at a time.
 * It then uses the same crash-safe flow as player withdrawals (signature persisted before broadcast, refund
 * only when the chain proves failure) and is idempotent per key.
 */
async function withdrawEarnings(solAmount, idempotencyKey) {
  requireEnabled();
  if (!OWNER_ADDRESS) throw new WalletError('owner_not_configured', 'OWNER_ADDRESS is not set on the server, so earnings cannot be withdrawn', 400);
  if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(idempotencyKey)) {
    throw new WalletError('bad_idempotency_key', 'Missing or invalid idempotencyKey');
  }
  const lamports = solToLamports(solAmount);
  if (lamports < MIN_WITHDRAW_LAMPORTS) {
    throw new WalletError('below_minimum', 'Minimum is ' + lamportsToSol(MIN_WITHDRAW_LAMPORTS) + ' SOL');
  }

  const wkey = 'earnings:' + idempotencyKey;
  const existing = store.withdrawals[wkey];
  if (existing) {
    if (existing.lamports !== lamports) throw new WalletError('idempotency_conflict', 'That idempotencyKey was already used for a different amount', 409);
    return earningsResult(existing);
  }
  if (isPaused()) throw new WalletError('paused', 'The site is paused. Resume it before withdrawing earnings.', 503);
  if (earningsBusy) throw new WalletError('busy', 'Another earnings withdrawal is in progress', 409);

  earningsBusy = true;
  try {
    const available = () => store.rakeLamports - store.earningsTakenLamports;
    if (lamports > available()) {
      throw new WalletError('over_earnings', 'Only ' + lamportsToSol(available()) + ' SOL of fees is available to take', 400);
    }
    const s = await computeSolvency();
    if (!s.ok) throw new WalletError('insolvent', 'The game wallet is short of what it owes players. Earnings cannot be taken.', 409);
    if (spareLamports(s) - lamports < EARNINGS_RESERVE_LAMPORTS) {
      const room = Math.max(0, spareLamports(s) - EARNINGS_RESERVE_LAMPORTS);
      throw new WalletError('over_surplus', 'That would leave the game wallet too close to what it owes players. At most ' + lamportsToSol(room) + ' SOL can be taken right now.', 400);
    }
    // The RPC calls above took time: re-check anything that could have changed meanwhile.
    if (store.withdrawals[wkey] || isPaused() || lamports > available()) {
      throw new WalletError('state_changed', 'Something changed while checking, please try again', 409);
    }

    store.earningsTakenLamports += lamports; // reserved now; given back if the send fails
    const rec = store.withdrawals[wkey] = {
      kind: 'earnings', playerId: null, key: idempotencyKey, to: OWNER_ADDRESS, lamports,
      status: 'pending', signature: null, lastValidBlockHeight: null, error: null, createdAt: Date.now(),
    };
    save();
    ledger('earnings_start', { to: OWNER_ADDRESS, lamports, sol: lamportsToSol(lamports) });

    inflight.add(wkey);
    try { await sendWithdrawal(rec); }
    finally { inflight.delete(wkey); }
    return earningsResult(rec);
  } finally {
    earningsBusy = false;
  }
}

/** Lamports sent (or being sent) since `since`: refunded withdrawals don't count. `won` leaves out players' own deposits. */
function withdrawnSince(since) {
  const byPlayer = {};
  let total = 0, won = 0;
  for (const rec of Object.values(store.withdrawals)) {
    if (rec.createdAt < since || rec.status === 'refunded' || rec.kind === 'earnings') continue; // the daily caps are about players' money
    byPlayer[rec.playerId] = (byPlayer[rec.playerId] || 0) + rec.lamports;
    total += rec.lamports;
    won += rec.lamports - (rec.own || 0);
  }
  return { byPlayer, total, won };
}

/** Settle withdrawals left half-done by a crash or a slow confirmation. */
async function reconcileWithdrawals() {
  for (const [wkey, rec] of Object.entries(store.withdrawals)) {
    if (inflight.has(wkey)) continue;
    if (rec.status === 'pending') refundWithdrawal(rec, 'Interrupted before it was sent'); // signature was never persisted, so nothing went out
    else if (rec.status === 'sending') {
      await settleWithdrawal(rec);
      if (rec.status === 'sending' && Date.now() - rec.createdAt > STUCK_WITHDRAWAL_MS) {
        sendAlert('stuck:' + rec.signature, 'Withdrawal ' + rec.signature + ' (' + lamportsToSol(rec.lamports) + ' SOL) has been unconfirmed for over 10 minutes', 60 * 60 * 1000);
      }
    }
  }
  // Finished records only exist to answer repeated idempotency keys, so they can age out.
  let pruned = 0;
  for (const [wkey, rec] of Object.entries(store.withdrawals)) {
    if ((rec.status === 'completed' || rec.status === 'refunded') && Date.now() - rec.createdAt > WITHDRAWAL_KEEP_MS) { delete store.withdrawals[wkey]; pruned++; }
  }
  if (pruned) save();
}

/* ============================== deposits ============================== */

async function sweepToGameWallet(playerId) {
  const player = store.players[playerId];
  const kp = deriveDepositKeypair(playerId);
  const balance = await connection.getBalance(kp.publicKey, 'confirmed');
  if (balance <= TX_FEE_LAMPORTS) { player.needsSweep = false; save(); return; }

  const lamports = balance - TX_FEE_LAMPORTS;
  const latest = await connection.getLatestBlockhash('confirmed');
  const tx = new Transaction({ feePayer: kp.publicKey, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight })
    .add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: game.publicKey, lamports }));
  tx.sign(kp);
  const signature = await connection.sendRawTransaction(tx.serialize(), { preflightCommitment: 'confirmed' });
  const res = await connection.confirmTransaction(
    { signature, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight }, 'confirmed');
  if (res.value.err) throw new Error('sweep failed on-chain: ' + JSON.stringify(res.value.err));

  player.needsSweep = false;
  store.feesLamports += TX_FEE_LAMPORTS; // paid out of the deposit, so the game wallet receives 5000 less than was credited
  save();
  ledger('sweep', { playerId, from: kp.publicKey.toBase58(), lamports, signature });
}

/** Net lamports received by `address` in a transaction, read from the chain (never from a request). */
function lamportsReceived(tx, address) {
  const keys = tx.transaction.message.accountKeys;
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].pubkey.toBase58() === address) return tx.meta.postBalances[i] - tx.meta.preBalances[i];
  }
  return 0;
}

async function scanPlayerDeposits(playerId) {
  const player = store.players[playerId];
  const address = new PublicKey(player.address);

  // Newest-first pages of signatures newer than the last one we handled.
  const found = [];
  let before;
  for (;;) {
    const page = await connection.getSignaturesForAddress(
      address, { until: player.lastSig || undefined, before, limit: 100 }, 'finalized');
    found.push(...page);
    if (page.length < 100) break;
    before = page[page.length - 1].signature;
  }

  // Oldest first, so lastSig only ever advances over a fully handled prefix.
  for (const info of found.reverse()) {
    if (processed.has(info.signature)) { player.lastSig = info.signature; continue; }
    if (info.err) { processed.add(info.signature); player.lastSig = info.signature; save(); continue; }

    const tx = await connection.getParsedTransaction(info.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
    if (!tx || !tx.meta) return; // RPC hasn't indexed it yet — pick it up next poll

    const lamports = lamportsReceived(tx, player.address);
    processed.add(info.signature);
    player.lastSig = info.signature;

    // An address's chain history outlives our records. If the store was ever lost, the
    // player re-registers with a fresh createdAt, and anything that landed before then
    // was already credited (and usually withdrawn) under the old records — crediting it
    // again would pay it out twice.
    if (tx.blockTime && tx.blockTime < Math.floor(player.createdAt / 1000) - HISTORY_GRACE_SEC) {
      save();
      if (lamports > 0) {
        ledger('deposit_ignored_before_registration', { playerId, address: player.address, signature: info.signature, lamports });
      }
      continue;
    }

    if (lamports >= MIN_DEPOSIT_LAMPORTS) {
      player.lamports += lamports;
      player.ownLamports = (player.ownLamports || 0) + lamports;
      player.needsSweep = true;
      save(); // balance and processed-signature set go to disk together
      ledger('deposit', {
        playerId, address: player.address, signature: info.signature,
        lamports, sol: lamportsToSol(lamports), credits: lamportsToCredits(lamports),
      });
    } else {
      save();
      if (lamports > 0) {
        ledger('deposit_rejected_dust', { playerId, address: player.address, signature: info.signature, lamports });
      }
    }
  }
}

/**
 * Look for ONE player's deposit right now, instead of waiting for the next 30s poll. The page calls this
 * while the deposit window is open. It takes the same lock as the poller (`polling`), so a deposit can
 * never be scanned by both at once; if the poller is busy the caller simply gets the current balance.
 */
async function checkPlayerDepositNow(playerId) {
  const player = requirePlayer(playerId);
  if (polling || pollDue) return balanceOf(player);
  polling = true;
  try {
    const info = await connection.getAccountInfo(new PublicKey(player.address), 'finalized');
    if ((info && info.lamports > 0) || player.needsSweep) {
      await scanPlayerDeposits(playerId);
      if (player.needsSweep) await sweepToGameWallet(playerId);
    }
  } catch (e) {
    console.error('[wallet] on-demand deposit check failed for ' + player.address + ':', e.message);
  } finally {
    polling = false;
  }
  if (pollDue) pollDeposits();
  return balanceOf(player);
}

async function pollDeposits() {
  if (!enabled) return;
  if (polling) { pollDue = true; return; }
  polling = true;
  pollDue = false;
  try {
    await reconcileWithdrawals();

    const ids = Object.keys(store.players);
    const active = new Set();
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const infos = await connection.getMultipleAccountsInfo(
        chunk.map((id) => new PublicKey(store.players[id].address)), 'finalized');
      infos.forEach((info, j) => { if (info && info.lamports > 0) active.add(chunk[j]); });
    }
    for (const id of ids) if (store.players[id].needsSweep) active.add(id);

    for (const id of active) {
      try {
        await scanPlayerDeposits(id);
        if (store.players[id].needsSweep) await sweepToGameWallet(id);
      } catch (e) {
        console.error('[wallet] deposit scan failed for ' + store.players[id].address + ':', e.message);
      }
    }

    await checkSolvency();
    rpcFailures = 0;
  } catch (e) {
    console.error('[wallet] deposit poll failed:', e.message);
    rpcFailures++;
    if (rpcFailures >= 3) sendAlert('rpc-down', 'The deposit poller has failed ' + rpcFailures + ' times in a row (' + e.message.slice(0, 120) + ') — deposits are not being credited', 30 * 60 * 1000);
  } finally {
    polling = false;
  }
}

/* ============================== lifecycle ============================== */

function init() {
  const raw = process.env.GAME_WALLET_SECRET;
  if (!raw) {
    console.log('[wallet] GAME_WALLET_SECRET not set — Solana wallet disabled, practice mode only');
    return false;
  }
  try {
    const secret = JSON.parse(raw);
    if (!Array.isArray(secret) || secret.length !== 64) throw new Error('expected a JSON array of 64 numbers');
    game = Keypair.fromSecretKey(Uint8Array.from(secret));

    const seed = process.env.DEPOSIT_MASTER_SEED;
    if (!seed || seed.length < 16) {
      console.warn('[wallet] DEPOSIT_MASTER_SEED not set (or too short) — deriving it from GAME_WALLET_SECRET. Set a dedicated one before real use.');
    }
    // This label is part of how every deposit address and player id is derived. It keeps the project's
    // ORIGINAL name on purpose and must never change, or every address and balance key would change with it.
    masterKey = crypto.createHash('sha256').update('slithercash/master/v1\0' + (seed && seed.length >= 16 ? seed : Buffer.from(game.secretKey).toString('base64'))).digest();

    loadStore();
    connection = new Connection(RPC_URL, 'confirmed');
  } catch (e) {
    console.error('[wallet] startup failed, wallet disabled:', e.message);
    return false;
  }

  // The wallet stays disabled until the RPC proves which network it is actually on.
  verifyNetworkThenStart();
  return true;
}

/**
 * Which network is this? Asked of the RPC itself (its genesis hash), never guessed from the URL: paid
 * providers' URLs don't reliably say "mainnet", and pointing a real wallet at the wrong network
 * (or play money at the real one) is exactly the kind of mistake worth refusing to start over.
 */
async function verifyNetworkThenStart() {
  while (!shuttingDown) {
    try {
      network = GENESIS_NETWORKS[await connection.getGenesisHash()] || 'unknown';
      break;
    } catch (e) {
      console.error('[wallet] could not identify the network (retrying in 10s):', e.message);
      await new Promise((r) => setTimeout(r, 10000));
    }
  }
  if (shuttingDown) return;

  let refusal = null;
  if (network === 'unknown') refusal = 'the RPC reports a network this build does not recognise';
  else if (network === 'mainnet-beta') {
    const seed = process.env.DEPOSIT_MASTER_SEED;
    if (process.env.ALLOW_MAINNET !== '1') refusal = 'this is MAINNET (real money) and ALLOW_MAINNET=1 is not set';
    else if (!seed || seed.length < 16) refusal = 'mainnet requires a dedicated DEPOSIT_MASTER_SEED (16+ characters)';
    else if (!ALERT_URL) refusal = 'mainnet requires ALERT_WEBHOOK_URL so someone hears about problems';
  }
  if (refusal) {
    console.error('[wallet] REFUSING TO START on ' + network + ': ' + refusal + '. Wallet disabled.');
    enabled = false;
    return;
  }
  enabled = true;
  if (network === 'mainnet-beta') {
    console.warn('[wallet] *** MAINNET: real money. ***');
    sendAlert('mainnet-start', 'Server started on MAINNET (real money). Limits: ' + lamportsToSol(LIMITS.maxWithdrawLamports) + ' SOL per withdrawal, ' +
      lamportsToSol(LIMITS.maxGlobalDailyLamports) + ' SOL per day in total', 60 * 1000);
  }

  // Paid RPC URLs usually carry an API key, so only ever log the host.
  console.log('[wallet] enabled on ' + network + ' via ' + RPC_URL.replace(/\/\/([^/@]*@)?([^/?]+).*/, '//$2/…'));
  console.log('[wallet] game wallet: ' + game.publicKey.toBase58());
  console.log('[wallet] data file: ' + DATA_FILE);
  console.log('[wallet] house fee: ' + RAKE_PERCENT + '% of cash-out profit; earnings can be withdrawn to ' +
    (OWNER_ADDRESS ? OWNER_ADDRESS.slice(0, 4) + '…' + OWNER_ADDRESS.slice(-4) : 'nowhere (OWNER_ADDRESS not set)'));
  console.log('[wallet] limits: withdraw ' + lamportsToSol(LIMITS.maxWithdrawLamports) + ' SOL each, ' +
    lamportsToSol(LIMITS.maxPlayerDailyLamports) + '/player/day, ' + lamportsToSol(LIMITS.maxGlobalDailyLamports) + '/day total; buy-in max $' + LIMITS.maxBuyinCredits);
  if (isPaused()) console.warn('[wallet] PAUSED: ' + getPauseInfo().reason);
  if (!ALERT_URL) console.warn('[wallet] ALERT_WEBHOOK_URL not set — nobody will be told if something goes wrong');
  getGameBalance().then((b) => console.log('[wallet] game wallet balance: ' + b.sol + ' SOL'))
    .catch((e) => console.error('[wallet] could not read game wallet balance:', e.message));

  setTimeout(pollDeposits, 2000);
  pollTimer = setInterval(pollDeposits, POLL_MS);
}

function shutdown() {
  shuttingDown = true;
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

module.exports = {
  init,
  shutdown,
  isEnabled: () => enabled,
  getNetwork: () => network,
  WalletError,
  CREDITS_PER_SOL,
  MIN_DEPOSIT_SOL: lamportsToSol(MIN_DEPOSIT_LAMPORTS),
  MIN_WITHDRAW_SOL: lamportsToSol(MIN_WITHDRAW_LAMPORTS),
  createLoginChallenge,
  completeLogin,
  playerFromToken,
  idTag,
  setStakesProvider,
  saveStakes,
  isKnownPlayer,
  getPlayerDepositAddress,
  getPlayerBalance,
  creditPlayer,
  settleCashout,
  getReferral,
  getUsername,
  setUsername,
  displayName,
  topEarners,
  useReferralCode,
  setReferralCode,
  deductPlayer,
  withdraw,
  withdrawEarnings,
  getGameBalance,
  getPublicLimits,
  assertCanBuyIn,
  setInPlayProvider,
  getAdminStatus,
  getSettings,
  updateSettings,
  getSkinPrices,
  ownedSkins,
  canUseSkin,
  buySkin,
  ownerOf,
  isBanned,
  banWallet,
  unbanWallet,
  isPaused,
  getPauseInfo,
  setPaused,
  sendAlert,
  logLedger: ledger,
  checkPlayerDepositNow,
  pollDeposits, // exposed for tests
};
