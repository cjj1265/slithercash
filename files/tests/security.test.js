// One test for every hole found in the January 2027 security review. Simulated chain, throwaway keys, local servers only.
// Run from the files/ folder:  npm run test:security   (about half a minute)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const FILES = path.join(__dirname, '..');
const SP = path.join(require('os').tmpdir(), 'slithercash-tests');
fs.mkdirSync(SP, { recursive: true });
process.env.FAKE_CHAIN_FILE = path.join(SP, 'sec-chain.json');
fs.rmSync(process.env.FAKE_CHAIN_FILE, { force: true });
const web3 = require('@solana/web3.js');
const { Keypair } = web3;
const fake = require('./fake-chain-lib.js');
const conn = new fake.FakeConnection();

let pass = 0, fail = 0;
const check = (name, cond, extra) => { if (cond) { pass++; console.log('  PASS  ' + name); } else { fail++; console.log('  FAIL  ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); } };
const near = (a, b, eps) => Math.abs(a - b) < (eps || 1e-9);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) { const v = await fn(); if (v) return v; } return null; };
function sign(kp, msg) {
  const key = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(kp.secretKey.slice(0, 32))]), format: 'der', type: 'pkcs8' });
  return crypto.sign(null, Buffer.from(msg), key).toString('base64');
}

/* ---------- a server of its own for each group of checks ---------- */
const ADMIN = 'sec-admin-token-0123456789abcdef';
const game = Keypair.generate();
const children = new Set();
process.on('exit', () => { for (const c of children) c.kill(); });
function makeServer(name, port, env) {
  const data = path.join(SP, 'sec-' + name + '.json');
  for (const f of [data, data + '.tmp', data + '.ledger.jsonl']) fs.rmSync(f, { force: true });
  const S = { data, exited: null, child: null };
  S.start = () => new Promise((resolve, reject) => {
    S.exited = null;
    const c = S.child = spawn(process.execPath, ['-r', path.join(__dirname, 'fake-preload.js'), 'index.js'], { cwd: FILES, env: Object.assign({}, process.env, {
      PORT: String(port), GAME_WALLET_SECRET: JSON.stringify(Array.from(game.secretKey)), DEPOSIT_MASTER_SEED: 'sec-master-seed-0123456789abcdef', WALLET_DATA_FILE: data,
      DEPOSIT_POLL_MS: '2000', ADMIN_TOKEN: ADMIN, CASHOUT_HOLD_SECONDS: '0.5', MIN_PLAY_SECONDS: '0', WITHDRAW_RATE_MAX: '100' }, env || {}) });
    children.add(c);
    S.out = '';
    c.stdout.on('data', (d) => { S.out += d; if (/game wallet balance/.test(S.out)) resolve(); });
    c.stderr.on('data', (d) => { S.out += d; });
    c.on('exit', (code) => { children.delete(c); S.exited = code === null ? 'killed' : code; });
    setTimeout(() => reject(new Error('server start timeout\n' + S.out)), 30000).unref();
  });
  S.stop = async () => { S.child.kill(); await until(() => S.exited !== null, 5000); };
  S.api = async (method, p, body, headers) => {
    const res = await fetch('http://localhost:' + port + p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000) });
    return { status: res.status, headers: res.headers, json: await res.json().catch(() => ({})) };
  };
  S.admin = async () => (await S.api('GET', '/admin/api/status', null, { Authorization: 'Bearer ' + ADMIN })).json;
  S.alive = async () => { try { return S.exited === null && (await S.api('GET', '/health')).json.ok === true; } catch (e) { return false; } };
  S.login = async (kp) => {
    const publicKey = kp.publicKey.toBase58(), ch = (await S.api('GET', '/api/login-challenge?publicKey=' + publicKey)).json;
    return Object.assign((await S.api('POST', '/api/login', { publicKey, message: ch.message, signature: sign(kp, ch.message) })).json, { message: ch.message });
  };
  S.balance = async (token) => (await S.api('GET', '/api/player-balance', null, { 'X-Player-Id': token })).json.sol;
  /** Edit the data file while the server is down: the quick way to give test players a balance. */
  S.edit = async (fn) => { await S.stop(); const s = JSON.parse(fs.readFileSync(data, 'utf8')); fn(s); fs.writeFileSync(data, JSON.stringify(s)); await S.start(); };
  S.ws = (join, cookie) => new Promise((resolve) => {
    const ws = new WebSocket('ws://localhost:' + port, cookie ? { headers: { Cookie: cookie } } : undefined);
    ws.onerror = () => {}; ws.msgs = [];
    ws.onopen = () => { if (join) ws.send(JSON.stringify(Object.assign({ t: 'join', name: 'p', skinIndex: 0 }, join))); else resolve(ws); };
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.t === 'snapshot') { ws.snap = m; if (m.o) ws.orbs = m.o; return; } ws.msgs.push(m); if (m.t === 'welcome' || m.t === 'error') { ws.first = m; resolve(ws); } };
  });
  return S;
}
const idOf = (token) => token.slice(0, 64);

async function crashAndFreeze() {
  const S = makeServer('crash', 8821); await S.start();
  const stranger = await S.ws();
  for (const bad of ['{"toString":1,"valueOf":1}', '[[[]]]', 'null', '"x"', '1e999', '{"valueOf":{}}']) stranger.send('{"t":"ping","ts":' + bad + '}');
  await sleep(500);
  check('a stranger cannot crash the server with a bad ping', await S.alive(), S.out.slice(-300));
  const unlock = await S.api('POST', '/api/demo-login', { password: '111' });
  const player = await S.ws({ demo: true, buyin: 5 }, String(unlock.headers.get('set-cookie')).split(';')[0]);
  check('(joined the demo)', player.first.t === 'welcome', player.first);
  for (const a of ['1e300', '-1e300', '1e15', '{"toString":1,"valueOf":1}', '"1e300"']) player.send('{"t":"input","angle":' + a + ',"boosting":{"valueOf":1}}');
  await sleep(700);
  check('a huge or broken steering angle does not freeze or crash it', await S.alive());
  const badJoin = await S.ws({ demo: true, buyin: { toString: 1, valueOf: 1 }, name: { a: 1 }, skinIndex: 1e300 }, String(unlock.headers.get('set-cookie')).split(';')[0]);
  check('a broken join is handled too', badJoin.first.t === 'welcome' && await S.alive());
  const closed = new Promise((r) => { const sock = require('net').connect(8821, '127.0.0.1'); const t = setTimeout(() => { sock.destroy(); r(false); }, 4000);
    sock.on('error', () => {}); sock.on('close', () => { clearTimeout(t); r(true); }); sock.on('data', () => {});
    sock.on('connect', () => { sock.write('GET / HTTP/1.1\r\nHost: localhost:8821\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ' + crypto.randomBytes(16).toString('base64') + '\r\n\r\n');
      setTimeout(() => sock.write(Buffer.concat(Array(500).fill(Buffer.from([0x89, 0x80, 1, 2, 3, 4])))), 200); }); });
  check('a flood of WebSocket pings gets the connection closed', await closed);
  const page = await S.api('GET', '/');
  check('other sites cannot put the page in a frame', page.headers.get('x-frame-options') === 'DENY' && /frame-ancestors 'none'/.test(page.headers.get('content-security-policy')));
  const names = [];
  for (const name of ['Adm1n', 'Snake Pay', 'АDMIN support']) { names.push((await S.api('POST', '/api/chat', { name, text: 'hi' })).json.message.name); await sleep(5050); }
  check('nobody can chat as Admin, SnakePay or Support', names.every((n) => n === 'Player'), names);
  check('an ordinary name still works', (await S.api('POST', '/api/chat', { name: 'Lucky_Fox', text: 'hi' })).json.message.name === 'Lucky_Fox');
  await S.stop();
}

async function stakes() {
  const S = makeServer('stakes', 8822); await S.start();
  const A = await S.login(Keypair.generate()), B = await S.login(Keypair.generate());
  const a = A.playerId, b = B.playerId;
  await S.edit((s) => { for (const t of [a, b]) s.players[idOf(t)].lamports = 1e8; });
  check('a sign-in survives a restart', near(await S.balance(a), 0.1));
  const wa = await S.ws({ walletId: a, buyin: 5 });
  check('(a stake is open)', wa.first.t === 'welcome' && near(await S.balance(a), 0.05));
  S.child.kill('SIGKILL'); await until(() => S.exited !== null, 5000); // the worst case: no goodbye at all
  await S.start();
  check('a stake that was open when the server died is back on the balance', near(await S.balance(a), 0.1), await S.balance(a));
  await S.stop(); await S.start();
  check('and is not paid back a second time', near(await S.balance(a), 0.1), await S.balance(a));

  const w1 = await S.ws({ walletId: a, buyin: 5 }), w2 = await S.ws({ walletId: b, buyin: 5 });
  await sleep(500);
  const s0 = await S.admin();
  w1.close(); await sleep(700);
  const s1 = await S.admin();
  check('a player who drops out leaves their SOL on the map, not with the house', near(s1.solvency.inPlaySol, 0.1, 1e-6) && near(s1.solvency.surplusSol, s0.solvency.surplusSol, 1e-6), [s0.solvency, s1.solvency]);
  w2.send('{"t":"cashout"}');
  const co = await until(() => w2.msgs.find((m) => m.t === 'cashout_result'), 4000);
  check('a normal cash-out is still credited once', co && near(await S.balance(b), 0.1), co);
  await sleep(3200);
  await S.stop(); await S.start();
  check('after all that a restart gives nobody anything extra', near(await S.balance(a), 0.05) && near(await S.balance(b), 0.1), [await S.balance(a), await S.balance(b)]);

  // what is written down or shown must not open an account
  const text = fs.readFileSync(S.data + '.ledger.jsonl', 'utf8') + S.out;
  check('no player id in the log', !text.includes(idOf(a)) && !text.includes(idOf(b)) && text.includes('"walletId":"p_'));
  check('no player id in what the admin page is sent', !JSON.stringify(await S.admin()).includes(idOf(a)));
  const status = async (t) => (await S.api('GET', '/api/player-balance', null, { 'X-Player-Id': t })).status;
  const [id, , mac] = a.split('.');
  check('a bare player id opens nothing', (await status(id)) === 401 && (await S.ws({ walletId: id, buyin: 1 })).first.t === 'error');
  check('a pass with a later end date is refused', (await status(id + '.' + (Date.now() + 9e12).toString(36) + '.' + mac)) === 401);
  check('a pass for another player is refused', (await status(idOf(b) + a.slice(64))) === 401);
  check('a pass in the address is not accepted', (await S.api('GET', '/api/player-balance?playerId=' + a)).status === 401);
  check('the message to sign names the site', A.message.includes('Only sign this on localhost:8822'), A.message);
  await S.stop();
}

async function dailyCap() {
  const S = makeServer('cap', 8823, { MAX_WITHDRAW_SOL: '0.1', MAX_PLAYER_DAILY_WITHDRAW_SOL: '0.1', MAX_DAILY_WITHDRAW_SOL: '0.1' }); await S.start();
  const ks = Array.from({ length: 7 }, () => Keypair.generate()), ts = [];
  for (const k of ks) ts.push((await S.login(k)).playerId);
  // five players with deposits of their own, two with winnings only
  await S.edit((s) => ts.forEach((t, i) => Object.assign(s.players[idOf(t)], { lamports: 1e8, ownLamports: i < 5 ? 1e8 : 0 })));
  const take = (i, sol, key) => S.api('POST', '/api/withdraw', { playerAddress: ks[i].publicKey.toBase58(), solAmount: sol, idempotencyKey: 'sec-cap-' + i + (key || '') }, { 'X-Player-Id': ts[i] });
  check('people taking their own deposits out do not use up the shared daily limit', (await take(0, 0.1)).status === 200 && (await take(1, 0.1)).status === 200 && (await take(2, 0.1)).status === 200);
  check('so a winner can still withdraw', (await take(5, 0.1)).status === 200);
  const over = await take(6, 0.05);
  check('winnings past the shared limit are still refused', over.status === 503 && over.json.code === 'over_limit' && near(await S.balance(ts[6]), 0.1), over);
  check('own deposits still go out after that', (await take(3, 0.1)).status === 200);
  const ceiling = await take(4, 0.05);
  check('and everything together stops at the higher ceiling', ceiling.status === 503, ceiling);
  await S.stop();
}

async function payments() {
  const data = path.join(SP, 'sec-module.json');
  for (const f of [data, data + '.ledger.jsonl']) fs.rmSync(f, { force: true });
  const house = Keypair.generate(), owner = Keypair.generate();
  Object.assign(process.env, { OWNER_ADDRESS: owner.publicKey.toBase58(), GAME_WALLET_SECRET: JSON.stringify(Array.from(house.secretKey)), DEPOSIT_MASTER_SEED: 'sec-module-seed-0123456789abcdef', WALLET_DATA_FILE: data, DEPOSIT_POLL_MS: '300' });
  process.env.MAX_PLAYER_DAILY_WITHDRAW_SOL = '2';
  fake.airdrop(house.publicKey.toBase58(), 1e9);
  fake.install();
  const P = fake.FakeConnection.prototype, real = { send: P.sendRawTransaction, height: P.getBlockHeight };
  const wallet = require('../solanaWallet.js');
  wallet.init();
  await until(() => wallet.isEnabled(), 5000);
  const kp = Keypair.generate(), pk = kp.publicKey.toBase58();
  const ch = wallet.createLoginChallenge(pk), { playerId, token } = wallet.completeLogin(pk, ch.message, sign(kp, ch.message));
  wallet.creditPlayer(playerId, 0.5);
  const paid = () => conn.getBalance(kp.publicKey), bal = () => wallet.getPlayerBalance(playerId).sol;

  check('a fresh pass works, and runs out after a day', wallet.playerFromToken(token) === playerId && (() => { const now = Date.now; Date.now = () => now() + 25 * 3600e3; try { return wallet.playerFromToken(token) === null; } finally { Date.now = now; } })());

  // 1. it goes through, but the answer is "already processed"
  P.sendRawTransaction = async function (b) { await real.send.call(this, b); const e = Object.create(web3.SendTransactionError.prototype); e.message = 'Simulation failed: This transaction has already been processed'; throw e; };
  const r1 = await wallet.withdraw(pk, 0.1, { playerId, idempotencyKey: 'sec-already-01' });
  check('"already processed" is not refunded on top of being paid', r1.status === 'completed' && (await paid()) === 1e8 && near(bal(), 0.4), [r1.status, await paid(), bal()]);

  // 2. it lands at the last moment, between our two questions to the chain
  let held = null;
  P.sendRawTransaction = async (b) => { held = b; throw new Error('timeout'); };
  P.getBlockHeight = async function () { if (held) { const b = held; held = null; await real.send.call(this, b); } return 1e9; };
  const r2 = await wallet.withdraw(pk, 0.1, { playerId, idempotencyKey: 'sec-late-0001' });
  check('a payment that lands at the last moment is not refunded as well', r2.status === 'completed' && (await paid()) === 2e8 && near(bal(), 0.3), [r2.status, await paid(), bal()]);

  // 3. it never lands: held until it is certain, then refunded once
  let height = 0;
  P.sendRawTransaction = async () => { const e = Object.create(web3.SendTransactionError.prototype); e.message = 'Simulation failed: no'; throw e; };
  P.getBlockHeight = async () => height;
  const r3 = await wallet.withdraw(pk, 0.1, { playerId, idempotencyKey: 'sec-never-0001' });
  check('a payment that failed to go out waits until it is certain', r3.status === 'sending' && near(bal(), 0.2), [r3.status, bal()]);
  height = 1e9;
  check('and is then refunded', !!(await until(() => near(bal(), 0.3), 4000)), bal());
  Object.assign(P, { sendRawTransaction: real.send, getBlockHeight: real.height });

  // house earnings: network fees already spent are not there to take
  wallet.settleCashout(playerId, 1000, 5);
  const s = await wallet.getAdminStatus();
  const want = s.solvency.owesSol + 0.02; // the wallet holds 0.02 SOL more than it owes
  fake.airdrop(house.publicKey.toBase58(), Math.round((want - s.solvency.holdsSol) * 1e9));
  const t = await wallet.getAdminStatus();
  check('the most the owner can take leaves players covered, network fees included', t.solvency.feesPaidSol > 0 && near(t.earnings.maxNowSol, 0.02 - t.earnings.reserveSol, 1e-8), t.earnings);
  const e = await wallet.withdrawEarnings(0.02 - t.earnings.reserveSol + 0.000005, 'sec-earn-00001').catch((x) => x);
  check('asking for more is refused', e.code === 'over_surplus', e);
  wallet.shutdown();
}

/* The deposit QR code, read back by a separate, deliberately plain reader. */
function qr() {
  const html = fs.readFileSync(path.join(FILES, 'slithercash.html'), 'utf8');
  check('the page asks no other website to draw the QR code', !/qrserver|chart\.googleapis/.test(html));
  const src = /function qrMatrix\(text\)\{[\s\S]*?\n\}/.exec(html)[0];
  const qrMatrix = new Function(src + '; return qrMatrix;')();
  const EXP = [], LOG = []; for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x *= 2; if (x > 255) x ^= 0x11D; }
  let ok = 0, sums = 0;
  for (let n = 0; n < 50; n++) {
    const text = Keypair.generate().publicKey.toBase58(), m = qrMatrix(text), N = 33;
    const reserved = (x, y) => (x < 9 && y < 9) || (x > N - 9 && y < 9) || (x < 9 && y > N - 9) || x === 6 || y === 6 || (x > 23 && x < 29 && y > 23 && y < 29);
    const bits = [];
    let up = true;
    for (let col = N - 1; col > 0; col -= 2) { if (col === 6) col--; for (let i = 0; i < N; i++) { const y = up ? N - 1 - i : i; for (const x of [col, col - 1]) if (!reserved(x, y)) bits.push(m[y][x] !== ((x + y) % 2 === 0) ? 1 : 0); } up = !up; }
    const words = []; for (let i = 0; i < 800; i += 8) words.push(parseInt(bits.slice(i, i + 8).join(''), 2));
    let bad = 0; for (let r = 0; r < 20; r++) { let sum = 0; for (const w of words) sum = (sum ? EXP[(LOG[sum] + r) % 255] : 0) ^ w; bad |= sum; }
    if (!bad) sums++;
    const stream = bits.join(''), len = parseInt(stream.slice(4, 12), 2);
    let out = ''; for (let i = 0; i < len; i++) out += String.fromCharCode(parseInt(stream.slice(12 + i * 8, 20 + i * 8), 2));
    if (stream.slice(0, 4) === '0100' && out === text && bits.length === 807) ok++;
  }
  check('the QR code reads back as exactly the address (50 random ones)', ok === 50, ok);
  check('and its error correction adds up', sums === 50, sums);
}

(async () => {
  fake.airdrop(game.publicKey.toBase58(), 20e9);
  qr();
  await Promise.all([crashAndFreeze(), stakes(), dailyCap()]); // three servers, side by side
  await payments();
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('SECURITY TEST CRASH:', e); process.exit(3); });
