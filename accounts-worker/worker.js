// Hammerfall Games accounts: username + password sign-in and saved progress, on Cloudflare Workers + D1.
// Passwords are never stored: the browser sends a 100k-round PBKDF2 of the password (salted with the username), and the server stores a salted PBKDF2 of that. Sessions are random tokens; only their SHA-256 is stored.
const ALLOWED = [/^https:\/\/phelypsam-del\.github\.io$/, /^https:\/\/([a-z0-9-]+\.)?kfal\.pages\.dev$/, /^https:\/\/([a-z0-9-]+\.)?gambits\.pages\.dev$/, /^http:\/\/localhost(:\d+)?$/];
const ITERS = 2000, SESSION_DAYS = 120, MAX_PROGRESS = 300_000;
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const rand = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function pbkdf2(password, salt, iters) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: iters }, key, 256));
}
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };

function cors(req) {
  const o = req.headers.get('Origin') || '';
  const ok = ALLOWED.some(r => r.test(o));
  return { 'Access-Control-Allow-Origin': ok ? o : 'https://phelypsam-del.github.io', 'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
}
const json = (req, data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...cors(req) } });
const err = (req, code, status = 400) => json(req, { error: code }, status);

async function newSession(env, userId) {
  const token = rand(32), now = Date.now();
  await env.DB.prepare('INSERT INTO sessions(token_hash,user_id,created,expires) VALUES(?,?,?,?)').bind(await sha(token), userId, now, now + SESSION_DAYS * 864e5).run();
  return token;
}
async function authed(req, env) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  return env.DB.prepare('SELECT u.id,u.display FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>?').bind(await sha(m[1]), Date.now()).first();
}
// Public leaderboard row for a username account, taken from its saved progress (name, rating, games, crowns only)
function lbRow(data) {
  const n = (v, lo, hi, d) => (Number.isFinite(+v) ? Math.max(lo, Math.min(hi, Math.round(+v))) : d);
  const cr = data.crowns && typeof data.crowns === 'object' ? Object.values(data.crowns).reduce((a, v) => a + n(v, 0, 3, 0), 0) : 0;
  const games = Array.isArray(data.history) ? data.history.length : 0;
  return { rating: n(data.rating, 100, 3500, 800), games: Math.max(n(data.ratedGames, 0, 1e6, 0), games), crowns: n(cr, 0, 1e4, 0), chuck: data.beatChuck ? 1 : 0 };
}
async function saveLb(env, userId, data) {
  const r = lbRow(data);
  await env.DB.prepare('INSERT INTO lb(user_id,rating,games,crowns,chuck,updated) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET rating=excluded.rating,games=excluded.games,crowns=excluded.crowns,chuck=excluded.chuck,updated=excluded.updated')
    .bind(userId, r.rating, r.games, r.crowns, r.chuck, Date.now()).run();
}
// Verify a Firebase sign-in token (RS256, signed by Google) for the hammerfall-games project
const FB_PROJECT = 'hammerfall-games';
let JWKS = null, JWKS_AT = 0;
const b64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
async function firebaseClaims(req) {
  const m = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  try {
    const head = JSON.parse(new TextDecoder().decode(b64u(m[1]))), body = JSON.parse(new TextDecoder().decode(b64u(m[2])));
    if (head.alg !== 'RS256') return null;
    if (!JWKS || Date.now() - JWKS_AT > 3600e3) { JWKS = (await (await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')).json()).keys; JWKS_AT = Date.now(); }
    const jwk = JWKS.find(k => k.kid === head.kid); if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(m[3]), new TextEncoder().encode(m[1] + '.' + m[2]));
    const now = Date.now() / 1000;
    if (!ok || body.aud !== FB_PROJECT || body.iss !== 'https://securetoken.google.com/' + FB_PROJECT || !(body.exp > now) || body.iat > now + 300 || !body.sub) return null;
    return body;
  } catch (e) { return null; }
}
const validName = n => typeof n === 'string' && /^[A-Za-z0-9_]{3,16}$/.test(n);
const validPass = p => typeof p === 'string' && p.length >= 6 && p.length <= 128;

// ---- Fair play (anti-cheat): finished online games are checked with real Stockfish by a GitHub Actions job ----
// The job proves who it is with GitHub's own sign-in token (OIDC), so no password or key is stored anywhere.
const GH_REPO = 'phelypsam-del/phelypsam-del.github.io', GH_AUD = 'knightfall-fairplay';
let GH_JWKS = null, GH_JWKS_AT = 0;
async function githubJob(req) {
  const m = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  try {
    const head = JSON.parse(new TextDecoder().decode(b64u(m[1]))), body = JSON.parse(new TextDecoder().decode(b64u(m[2])));
    if (head.alg !== 'RS256') return null;
    if (!GH_JWKS || Date.now() - GH_JWKS_AT > 3600e3) { GH_JWKS = (await (await fetch('https://token.actions.githubusercontent.com/.well-known/jwks')).json()).keys; GH_JWKS_AT = Date.now(); }
    const jwk = GH_JWKS.find(k => k.kid === head.kid); if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(m[3]), new TextEncoder().encode(m[1] + '.' + m[2]));
    const now = Date.now() / 1000;
    if (!ok || body.iss !== 'https://token.actions.githubusercontent.com' || body.aud !== GH_AUD || !(body.exp > now) || body.iat > now + 300) return null;
    if (body.repository !== GH_REPO || body.ref !== 'refs/heads/main' || !['schedule', 'workflow_dispatch'].includes(body.event_name)) return null;
    if (!String(body.workflow_ref || '').startsWith(GH_REPO + '/.github/workflows/fairplay.yml@refs/heads/main')) return null;
    return body;
  } catch (e) { return null; }
}
// Average centipawn loss a fair player of this rating usually has (lower = stronger). About 90 at 1000, 56 at 1500, 36 at 2000, 25 at 2500.
const expectedAcpl = r => 10 + 80 * Math.exp(-(Math.max(400, r || 800) - 1000) / 900);
// One game: 2 = engine-like (plays like Stockfish), 1 = possible (much stronger than the player's rating), 0 = normal.
// Checked against test games: Stockfish itself scores about 97-99 accuracy, 4-8 average loss and 60-76% top match at this depth.
// The new signals (think time, leaving the page during your turn, only-move positions, top-3 match) add to this:
// alone they make a game "possible" at most; together with engine-level play they make it "engine-like".
function gameLevel(g, rating, kind, ex) {
  const base = gameLevelBase(g, rating, kind), X = ex || {}, sig = [];
  const exp = expectedAcpl(rating), acpl = g.n >= 8 ? g.acpl : null, t1 = g.t1n >= 10 ? g.t1 : null, pct = v => Math.round(v * 100) + '%';
  const strong = acpl != null && acpl <= 0.55 * exp; // clearly better play than the rating
  if (X.awayTopN >= 3 && X.awayTop >= 0.75 && (t1 == null || X.awayTop >= t1 + 0.2)) sig.push({ k: 'away', w: 3, t: `left the page before ${X.awayTopN} moves, then played Stockfish's first choice ${pct(X.awayTop)} of the time` });
  else if (X.awayEvents >= 4) sig.push({ k: 'away', w: 1, t: `left the page ${X.awayEvents} times during their own turn` });
  if (X.tmN >= 15 && X.tmCV != null && X.tmCV < 0.33 && X.tmMean >= 15) sig.push({ k: 'time', w: strong ? 2 : 1, t: `very even move times (about ${Math.round(X.tmMean / 10)}s almost every move)` });
  if (X.hardN >= 4 && X.hardHit >= 0.85 && rating < 1700) sig.push({ k: 'hard', w: 2, t: `found ${Math.round(X.hardHit * X.hardN)} of ${X.hardN} only-move positions` });
  if (X.hardN >= 3 && X.hardHit >= 0.8 && X.hardTime != null && X.easyTime != null && X.hardTime <= X.easyTime * 1.1 && X.hardTime <= 60) sig.push({ k: 'hardfast', w: 1, t: `hard moves as fast as easy ones (${Math.round(X.hardTime / 10)}s vs ${Math.round(X.easyTime / 10)}s)` });
  if (X.t3n >= 15 && X.t3 >= 0.92 && strong) sig.push({ k: 't3', w: 1, t: `${pct(X.t3)} of moves in Stockfish's top 3` });
  const pts = sig.reduce((a, s) => a + s.w, 0);
  let level = base.level, why = base.why;
  if (level < 2 && pts >= 3 && strong && g.n >= 15) { level = 2; why = 'engine-like: ' + sig.map(s => s.t).join('; '); }
  else if (level < 1 && (pts >= 2 || (pts >= 1 && acpl != null && acpl <= 0.8 * exp))) { level = 1; why = 'possible: ' + sig.map(s => s.t).join('; '); }
  else if (sig.length) why = (why ? why + '. ' : '') + 'Also: ' + sig.map(s => s.t).join('; ');
  return { level, why, signals: sig };
}
function gameLevelBase(g, rating, kind) {
  const exp = expectedAcpl(rating), t1 = g.t1n >= 10 ? g.t1 : null, acc = g.na >= 15 ? g.acc : null, acpl = g.n >= 8 ? g.acpl : null;
  const pct = v => Math.round(v * 100) + '%', r = v => Math.round(v);
  // Every rule needs at least 8 moves from close positions: once a game is lopsided (a strong player crushing a weak bot),
  // accuracy is high for everyone, so it can't tell a person from an engine. Tested 2026-12-15 with Stockfish against weak bots.
  if (acpl == null) return { level: 0, why: 'too few close positions to judge' };
  const longEnough = g.n >= 15; // a short game (a quick mate against a weak opponent) can't show engine play: at most "possible"
  if (longEnough && acc != null && acc >= 97 && acpl <= 12) return { level: 2, why: `engine-like: ${r(acc)} accuracy, ${r(acpl)} average loss${t1 != null ? `, ${pct(t1)} Stockfish's first choice` : ''}` };
  if (longEnough && t1 != null && t1 >= 0.65 && acpl <= 15) return { level: 2, why: `engine-like: ${pct(t1)} Stockfish's first choice, ${r(acpl)} average loss` };
  if (acpl <= Math.max(15, 0.3 * exp) || (kind !== 'bot' && acc != null && acc >= 95 && rating < 2000) || (t1 != null && t1 >= 0.6 && acpl <= 25))
    return { level: 1, why: `very strong for ${rating}: ${acc != null ? r(acc) + ' accuracy, ' : ''}${r(acpl)} average loss (usual ${r(exp)})${t1 != null ? ', ' + pct(t1) + ' first choice' : ''}` };
  return { level: 0, why: '' };
}
// A player's verdict from their last 20 checked games. Only repeated, strong evidence makes "flagged".
async function fpUpdatePlayer(env, uid) {
  const { results } = await env.DB.prepare('SELECT name,my_r,n,t1n,t1,acpl,na,acc,level,t0,analyzed FROM fp_games WHERE uid=? AND analyzed IS NOT NULL ORDER BY t0 DESC LIMIT 20').bind(uid).all();
  const counted = results.filter(g => g.n >= 8 || g.na >= 15);
  const sus = counted.filter(g => g.level >= 2).length, watch = counted.filter(g => g.level === 1).length;
  const moves = counted.reduce((a, g) => a + (g.acpl != null ? g.n : 0), 0), t1moves = counted.reduce((a, g) => a + (g.t1 != null ? g.t1n : 0), 0);
  const acpl = moves ? counted.reduce((a, g) => a + (g.acpl != null ? g.acpl * g.n : 0), 0) / moves : null;
  const amoves = counted.reduce((a, g) => a + (g.acc != null ? g.na : 0), 0), acc = amoves ? counted.reduce((a, g) => a + (g.acc != null ? g.acc * g.na : 0), 0) / amoves : null;
  const t1 = t1moves ? counted.reduce((a, g) => a + (g.t1 || 0) * (g.t1n || 0), 0) / t1moves : null;
  const rating = results.length ? results[0].my_r : 800, exp = expectedAcpl(rating);
  // 2 = likely cheating: at least 3 engine-like games, making up a good part of their recent games
  // 1 = possible: any engine-like game, or play much stronger than their rating
  // Suspicion score 0-100: points from each kind of evidence, so a moderator can sort by who most needs a look.
  const now = Date.now(), sc = await fpScore(env, uid, counted, rating, exp, acpl, sus, watch, now);
  let level = 0;
  if ((sus >= 3 && sus >= 0.3 * counted.length) || (sc.score >= 75 && sus >= 2)) level = 2;
  else if (sus >= 1 || watch >= 1 || sc.score >= 35) level = 1;
  const name = results.length ? results[0].name : '';
  // Suspension from rated games until a moderator reviews the player (liam's rule): starts at "likely cheating" or a "cheating" mark,
  // stays until marked cleared. After "cleared", only 3 new engine-like games checked since that review suspend them again.
  const cur = await env.DB.prepare('SELECT review,reviewed,susp FROM fp_players WHERE uid=?').bind(uid).first();
  let review = cur ? cur.review : null, reviewed = cur ? cur.reviewed : null, susp = cur ? cur.susp : null;
  if (review === 'cheating') susp = susp || now;
  else if (review === 'cleared') { if (counted.filter(g => g.level >= 2 && g.analyzed > (reviewed || 0)).length >= 3) { review = null; reviewed = null; susp = now; } }
  else if (level === 2) susp = susp || now;
  await env.DB.prepare('INSERT INTO fp_players(uid,name,rating,games,sus,watch,acpl,t1,acc,level,updated,review,reviewed,susp,score,signals,reports) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET name=excluded.name,rating=excluded.rating,games=excluded.games,sus=excluded.sus,watch=excluded.watch,acpl=excluded.acpl,t1=excluded.t1,acc=excluded.acc,level=excluded.level,updated=excluded.updated,review=excluded.review,reviewed=excluded.reviewed,susp=excluded.susp,score=excluded.score,signals=excluded.signals,reports=excluded.reports')
    .bind(uid, name, rating, counted.length, sus, watch, acpl, t1, acc, level, now, review, reviewed, susp, sc.score, JSON.stringify(sc.signals), sc.reports).run();
}
async function fpScore(env, uid, counted, rating, exp, acpl, sus, watch, now) {
  const S = [], add = (k, w, t) => { if (w > 0) S.push({ k, w: Math.round(w * 10) / 10, t }); };
  add('engine', sus * 3, sus ? `${sus} engine-like game${sus > 1 ? 's' : ''}` : '');
  add('strong', Math.min(3, watch), watch ? `${watch} game${watch > 1 ? 's' : ''} much stronger than their rating` : '');
  if (counted.length >= 3 && acpl != null) { const d = (exp - acpl) / exp; if (d > 0.45) add('acpl', Math.min(4, (d - 0.45) * 12), `average loss ${Math.round(acpl)} over ${counted.length} games, a ${rating} player usually loses about ${Math.round(exp)}`); }
  // the new per-game signals, added up across recent games
  const { results: xs } = await env.DB.prepare('SELECT ex FROM fp_games WHERE uid=? AND ex IS NOT NULL ORDER BY t0 DESC LIMIT 20').bind(uid).all();
  const tot = {}, cnt = {}, eg = [];
  for (const r of xs) { let x; try { x = JSON.parse(r.ex); } catch (e) { continue; } eg.push(x); for (const s of x.signals || []) { tot[s.k] = (tot[s.k] || 0) + s.w; cnt[s.k] = (cnt[s.k] || 0) + 1; } }
  const sumK = (f) => eg.reduce((a, x) => a + (f(x) || 0), 0);
  const awayN = sumK(x => x.awayTopN), awayTop = awayN ? sumK(x => (x.awayTop || 0) * (x.awayTopN || 0)) / awayN : null;
  if (awayN >= 5 && awayTop >= 0.7) add('away', 4, `across ${eg.length} games: right after leaving the page they played Stockfish's first choice ${Math.round(awayTop * 100)}% of the time (${awayN} moves)`);
  else if (cnt.away) add('away', Math.min(3, tot.away), `left the page during their turn in ${cnt.away} game${cnt.away > 1 ? 's' : ''}`);
  const hardN = sumK(x => x.hardN), hardHit = hardN ? sumK(x => (x.hardHit || 0) * (x.hardN || 0)) / hardN : null;
  const hardExp = Math.min(0.75, 0.3 + Math.max(0, rating - 600) / 4000);
  if (hardN >= 8 && hardHit - hardExp > 0.25) add('hard', hardHit - hardExp > 0.4 ? 4 : 2, `found ${Math.round(hardHit * 100)}% of ${hardN} only-move positions (a ${rating} player finds about ${Math.round(hardExp * 100)}%)`);
  if (cnt.time >= 2) add('time', Math.min(3, cnt.time), `very even move times in ${cnt.time} games`);
  if (cnt.hardfast) add('hardfast', Math.min(2, cnt.hardfast), `hard moves as fast as easy ones in ${cnt.hardfast} game${cnt.hardfast > 1 ? 's' : ''}`);
  if (cnt.t3 >= 2) add('t3', Math.min(2, cnt.t3 * 0.7), `almost every move in Stockfish's top 3 in ${cnt.t3} games`);
  // a sudden climb in rated online games
  const { results: rs } = await env.DB.prepare("SELECT my_r FROM fp_games WHERE uid=? AND kind='online' ORDER BY t0 DESC LIMIT 15").bind(uid).all();
  if (rs.length >= 5) { const gain = rs[0].my_r - Math.min(...rs.map(r => r.my_r || 800)); if (gain >= 250) add('climb', gain >= 400 ? 3 : 2, `rating went up ${gain} in their last ${rs.length} online games`); }
  // reports from other players (one per reporter in the last 30 days)
  const rep = await env.DB.prepare('SELECT count(DISTINCT reporter) n FROM fp_reports WHERE target=? AND created>?').bind(uid, now - 30 * 864e5).first().catch(() => ({ n: 0 }));
  const reports = rep ? rep.n : 0;
  add('reports', Math.min(3, reports), reports ? `reported by ${reports} player${reports > 1 ? 's' : ''}` : '');
  const pts = S.reduce((a, s) => a + s.w, 0);
  S.sort((a, b) => b.w - a.w);
  return { score: Math.round(100 * (1 - Math.exp(-pts / 7))), signals: S, reports };
}
async function fpAdmin(env, me) { return !!(await env.DB.prepare('SELECT 1 FROM fp_admins WHERE uid=?').bind(me).first()); }
// bot mods (table fp_botmods) may only play as a bot from the mod menu: no bans, suspensions or fair play review
async function fpCtl(env, me) { return (await fpAdmin(env, me)) || !!(await env.DB.prepare('SELECT 1 FROM fp_botmods WHERE uid=?').bind(me).first()); }
// ---- Mod menu: an admin plays the computer bot in a signed-in player's game against the computer (table ctl, one row per player) ----
// The admin's page beats a heartbeat (ahb) about once a second. The player's own game reads the row with op ctlMe, reports the move its bot
// would have played (sug, for ply), plays the admin's move (mv for mply) and goes back to its own bot once the heartbeat is CTL_STALE old.
const CTL_STALE = 12000, UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
// players whose bot games can never be taken over from the mod menu (by username, any capitalisation)
const CTL_PROTECTED = ['jackbeatty'];
const ctlProtName = n => CTL_PROTECTED.includes(String(n || '').toLowerCase().replace(/\s+/g, ''));
async function ctlProtected(env, uid) {
  if (!uid) return false;
  const u = await env.DB.prepare('SELECT name FROM usernames WHERE uid=?').bind(uid).first().catch(() => null);
  return !!(u && ctlProtName(u.name));
}
const ctlChat = r => { try { return JSON.parse(r.chat || '[]'); } catch (e) { return []; } };
// ---- Suspensions and bans set by the admin (fp_admins accounts only, checked here on the server) ----
// A suspension ends at `until`; a permanent ban has until = NULL. Lifting one sets `lifted`. A ban can also take away all the player's crowns
// (through a resets row with remove ["*"], which the player's own game applies, like the other admin resets).
async function activeBan(env, uid, now) {
  if (!uid) return null;
  return env.DB.prepare('SELECT id,reason,created,until,crowns FROM bans WHERE uid=? AND lifted IS NULL AND (until IS NULL OR until>?) ORDER BY (until IS NULL) DESC, until DESC LIMIT 1').bind(uid, now).first().catch(() => null);
}
// ---- Online passes: proof, checked by the server, of who an online opponent is and that they aren't banned ----
// Online games run directly between the two players' browsers, so the server can't stop the moves themselves. Instead a signed-in player's game
// asks for a short-lived pass for this one game (refused while banned or suspended), sends it to the opponent, and the opponent's game asks
// the server to check it. An opponent with no valid pass is treated as a guest (unrated, no name, titles or account); a banned one is refused.
let PASS_KEY = null;
async function passKey(env) {
  if (PASS_KEY) return PASS_KEY;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS srv_keys(k TEXT PRIMARY KEY, v TEXT NOT NULL)').run();
  await env.DB.prepare("INSERT INTO srv_keys(k,v) VALUES('pass',?) ON CONFLICT(k) DO NOTHING").bind(rand(32)).run();
  const r = await env.DB.prepare("SELECT v FROM srv_keys WHERE k='pass'").first();
  PASS_KEY = await crypto.subtle.importKey('raw', enc.encode(r.v), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  return PASS_KEY;
}
const b64uEnc = s => btoa(String.fromCharCode(...enc.encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const PASS_MS = 20 * 60e3;
async function passMake(env, uid, match, now) {
  const body = b64uEnc(JSON.stringify({ u: uid, m: match, e: now + PASS_MS }));
  return body + '.' + hex(await crypto.subtle.sign('HMAC', await passKey(env), enc.encode(body)));
}
async function passRead(env, pass, match, now) { // the uid it vouches for, or null
  const m = /^([\w-]{10,600})\.([0-9a-f]{64})$/.exec(String(pass || ''));
  if (!m) return null;
  const sig = Uint8Array.from(m[2].match(/../g), h => parseInt(h, 16));
  if (!(await crypto.subtle.verify('HMAC', await passKey(env), sig, enc.encode(m[1])))) return null;
  try { const p = JSON.parse(new TextDecoder().decode(b64u(m[1]))); return p && p.u && p.m === match && p.e > now ? String(p.u) : null; } catch (e) { return null; }
}
// A player's crowns per bot, as their own game reports them ({botId: [crowns 1-3, bot name]}), so the admin can pick which to take away
function cleanCrowns(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
  const out = {}; let n = 0;
  for (const [id, v] of Object.entries(c)) {
    if (n >= 200 || !/^[A-Za-z0-9_-]{1,40}$/.test(id)) continue;
    const cr = Math.round(+(Array.isArray(v) ? v[0] : v)); if (!(cr >= 1 && cr <= 3)) continue;
    out[id] = [cr, String(Array.isArray(v) && v[1] != null ? v[1] : '').replace(/[<>]/g, '').slice(0, 40)]; n++;
  }
  return out;
}
// ---- The intro: one holder at a time, a real player or a player bot (table intro, one row k=1) ----
// A player holds it until they lose a ranked game to a player bot (that bot takes it) or go 4 days without a ranked game
// (then it goes to someone at random). A bot holds it until a player beats it. Bots are named by the game itself:
// id is a roster id, or "seed:<n>" which the game turns into one of its player bots.
const INTRO_IDLE = 4 * 864e5;
async function introSet(env, h, now) {
  await env.DB.prepare('INSERT INTO intro(k,kind,id,name,since,active) VALUES(1,?,?,?,?,?) ON CONFLICT(k) DO UPDATE SET kind=excluded.kind,id=excluded.id,name=excluded.name,since=excluded.since,active=excluded.active')
    .bind(h.kind, h.id, h.name || '', now, now).run();
  return { kind: h.kind, id: h.id, name: h.name || '', since: now, active: now };
}
async function introRandom(env, now, cur) {
  if (Math.random() < 0.5) { // a real player who has been on in the last week
    const { results } = await env.DB.prepare('SELECT p.uid, u.name FROM presence p JOIN usernames u ON u.uid=p.uid WHERE p.t>? ORDER BY RANDOM() LIMIT 5').bind(now - 7 * 864e5).all().catch(() => ({ results: [] }));
    const p = results.find(x => !cur || x.uid !== cur.id);
    if (p) return introSet(env, { kind: 'player', id: p.uid, name: p.name }, now);
  }
  return introSet(env, { kind: 'bot', id: 'seed:' + Math.floor(Math.random() * 1e9), name: '' }, now);
}
async function introGet(env, now) {
  const r = await env.DB.prepare('SELECT kind,id,name,since,active FROM intro WHERE k=1').first().catch(() => null);
  if (!r) return introRandom(env, now, null);
  if (r.kind === 'player' && now - (r.active || r.since) > INTRO_IDLE) return introRandom(env, now, r);
  return r;
}
// ---- World Champion: one holder (table champ, one row k=1). Since the weekday bracket (liam, 2026-12-19) the title is its prize:
// the winner of a bracket becomes World Champion, and keeps it by signing up for every bracket. A champion who isn't signed up when a
// bracket is drawn loses it (the title is empty until the next bracket's winner takes it). See brkDraw and brkAdvanceAll.
// It can no longer be claimed with every title or taken by beating the champion, and it no longer runs out after a week without games.
async function champGet(env, now) {
  const r = await env.DB.prepare('SELECT uid,name,since,active,lost_to,lost_at FROM champ WHERE k=1').first().catch(() => null);
  if (!r || !r.uid) return null;
  return r;
}
async function champSet(env, uid, name, now) {
  await env.DB.prepare('INSERT INTO champ(k,uid,name,since,active,lost_to,lost_at) VALUES(1,?,?,?,?,NULL,NULL) ON CONFLICT(k) DO UPDATE SET uid=excluded.uid,name=excluded.name,since=excluded.since,active=excluded.active,lost_to=NULL,lost_at=NULL')
    .bind(uid, name || '', now, now).run();
  return { uid, name: name || '', since: now, active: now };
}
const champOut = c => (c ? { uid: c.uid, name: c.name, since: c.since, active: c.active } : null);
const banOut = r => (r ? { id: r.id, reason: r.reason || '', created: r.created, until: r.until == null ? null : r.until, permanent: r.until == null, crowns: !!r.crowns } : null);

// ---- Weekday bracket (Knightfall Bracket): replaces the weekly points tournament (liam, 2026-12-19) ----
// Sign-ups are open every Tuesday (New York time), starting Tuesday January 5, 2027 (liam). Wednesday at midnight the players are drawn into a knockout
// bracket (by rating, top seeds get the byes). Games are one move a day: each player has 24 hours of weekday time (Monday to Friday, New York)
// for each move, starting when their turn starts. Miss it and the other player wins and goes through. A drawn game is replayed with colours
// swapped. Moves are checked here with the KC rules checker. Banned or suspended players can't join or move, and forfeit games in progress.
// The bracket's winner becomes World Champion (see champGet).
// Small chess rules checker (legal moves, check, mate, draws) shared by the bracket's server code and the game page.
// Board: 64 squares, 0 = a8 ... 63 = h1; pieces 'PNBRQK' white, 'pnbrqk' black, '' empty.
const KC = (() => {
  const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const sqName = i => 'abcdefgh'[i & 7] + (8 - (i >> 3)), sqIdx = s => (8 - +s[1]) * 8 + 'abcdefgh'.indexOf(s[0]);
  const isW = p => p && p === p.toUpperCase(), isB = p => p && p !== p.toUpperCase();
  const own = (p, w) => (w ? isW(p) : isB(p));
  function fromFEN(f) {
    const [pl, side, cr, ep, hm, fm] = String(f || START).trim().split(/\s+/), b = [];
    for (const ch of pl) { if (ch === '/') continue; if (/\d/.test(ch)) for (let k = 0; k < +ch; k++) b.push(''); else b.push(ch); }
    if (b.length !== 64) throw new Error('bad fen');
    return { b, w: side !== 'b', cr: cr && cr !== '-' ? cr : '', ep: ep && ep !== '-' ? sqIdx(ep) : -1, hm: +hm || 0, fm: +fm || 1 };
  }
  function toFEN(s, short) {
    let out = '';
    for (let r = 0; r < 8; r++) { let e = 0; for (let c = 0; c < 8; c++) { const p = s.b[r * 8 + c]; if (!p) e++; else { if (e) out += e; e = 0; out += p; } } if (e) out += e; if (r < 7) out += '/'; }
    out += ' ' + (s.w ? 'w' : 'b') + ' ' + (s.cr || '-') + ' ' + (s.ep >= 0 ? sqName(s.ep) : '-');
    return short ? out : out + ' ' + s.hm + ' ' + s.fm;
  }
  const N8 = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]], K8 = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
  const DIAG = [[-1, -1], [-1, 1], [1, -1], [1, 1]], ORTH = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  function attacked(b, sq, byW) { // is square sq attacked by the side byW?
    const r = sq >> 3, c = sq & 7, at = (rr, cc) => (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 ? b[rr * 8 + cc] : null);
    const P = byW ? 'P' : 'p', Nn = byW ? 'N' : 'n', B = byW ? 'B' : 'b', R = byW ? 'R' : 'r', Q = byW ? 'Q' : 'q', K = byW ? 'K' : 'k';
    const pr = byW ? r + 1 : r - 1; if (at(pr, c - 1) === P || at(pr, c + 1) === P) return true;
    for (const [dr, dc] of N8) if (at(r + dr, c + dc) === Nn) return true;
    for (const [dr, dc] of K8) if (at(r + dr, c + dc) === K) return true;
    for (const [dirs, a, q] of [[DIAG, B, Q], [ORTH, R, Q]]) for (const [dr, dc] of dirs) {
      let rr = r + dr, cc = c + dc;
      while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) { const p = b[rr * 8 + cc]; if (p) { if (p === a || p === q) return true; break; } rr += dr; cc += dc; }
    }
    return false;
  }
  const kingSq = (b, w) => b.indexOf(w ? 'K' : 'k');
  const inCheck = (s, w = s.w) => { const k = kingSq(s.b, w); return k >= 0 && attacked(s.b, k, !w); };
  function pseudo(s) {
    const b = s.b, w = s.w, out = [], add = (f, t, p) => out.push({ f, t, p: p || '' });
    for (let i = 0; i < 64; i++) {
      const pc = b[i]; if (!own(pc, w)) continue;
      const r = i >> 3, c = i & 7, t = pc.toLowerCase();
      if (t === 'p') {
        const d = w ? -1 : 1, r1 = r + d, last = w ? 0 : 7, home = w ? 6 : 1;
        const push = (f, to) => { if (r1 === last) for (const p of 'qrbn') add(f, to, p); else add(f, to); };
        if (r1 >= 0 && r1 < 8 && !b[r1 * 8 + c]) { push(i, r1 * 8 + c); if (r === home && !b[(r + 2 * d) * 8 + c]) add(i, (r + 2 * d) * 8 + c); }
        for (const dc of [-1, 1]) { const cc = c + dc; if (cc < 0 || cc > 7 || r1 < 0 || r1 > 7) continue; const to = r1 * 8 + cc;
          if (b[to] && !own(b[to], w)) push(i, to); else if (to === s.ep) add(i, to); }
      } else if (t === 'n' || t === 'k') {
        for (const [dr, dc] of t === 'n' ? N8 : K8) { const rr = r + dr, cc = c + dc; if (rr < 0 || rr > 7 || cc < 0 || cc > 7) continue; const to = rr * 8 + cc; if (!own(b[to], w)) add(i, to); }
        if (t === 'k' && i === (w ? 60 : 4) && !attacked(b, i, !w)) {
          const [ks, qs] = w ? ['K', 'Q'] : ['k', 'q'];
          if (s.cr.includes(ks) && !b[i + 1] && !b[i + 2] && b[i + 3] === (w ? 'R' : 'r') && !attacked(b, i + 1, !w) && !attacked(b, i + 2, !w)) add(i, i + 2);
          if (s.cr.includes(qs) && !b[i - 1] && !b[i - 2] && !b[i - 3] && b[i - 4] === (w ? 'R' : 'r') && !attacked(b, i - 1, !w) && !attacked(b, i - 2, !w)) add(i, i - 2);
        }
      } else {
        const dirs = t === 'b' ? DIAG : t === 'r' ? ORTH : DIAG.concat(ORTH);
        for (const [dr, dc] of dirs) { let rr = r + dr, cc = c + dc; while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) { const to = rr * 8 + cc; if (b[to]) { if (!own(b[to], w)) add(i, to); break; } add(i, to); rr += dr; cc += dc; } }
      }
    }
    return out;
  }
  function apply(s, m) { // returns the new position (s is not changed)
    const b = s.b.slice(), pc = b[m.f], t = pc.toLowerCase(), w = s.w, cap = b[m.t];
    let ep = -1, cr = s.cr;
    b[m.t] = m.p ? (w ? m.p.toUpperCase() : m.p) : pc; b[m.f] = '';
    if (t === 'p' && m.t === s.ep && !cap) b[m.t + (w ? 8 : -8)] = '';
    if (t === 'p' && Math.abs(m.t - m.f) === 16) ep = (m.t + m.f) / 2;
    if (t === 'k' && Math.abs(m.t - m.f) === 2) { if (m.t > m.f) { b[m.f + 1] = b[m.f + 3]; b[m.f + 3] = ''; } else { b[m.f - 1] = b[m.f - 4]; b[m.f - 4] = ''; } }
    if (t === 'k') cr = cr.replace(w ? /[KQ]/g : /[kq]/g, '');
    for (const [sq, ch] of [[63, 'K'], [56, 'Q'], [7, 'k'], [0, 'q']]) if (m.f === sq || m.t === sq) cr = cr.replace(ch, '');
    return { b, w: !w, cr, ep, hm: t === 'p' || cap ? 0 : s.hm + 1, fm: s.fm + (w ? 0 : 1) };
  }
  const legal = s => pseudo(s).filter(m => { const n = apply(s, m); return !attacked(n.b, kingSq(n.b, s.w), !s.w); });
  const uci = m => sqName(m.f) + sqName(m.t) + (m.p || '');
  function play(s, u) { const m = legal(s).find(x => uci(x) === u); return m ? apply(s, m) : null; }
  function insufficient(b) {
    const rest = b.filter(p => p && p.toLowerCase() !== 'k');
    if (!rest.length) return true;
    if (rest.length === 1 && /[nbNB]/.test(rest[0])) return true;
    if (rest.every(p => p.toLowerCase() === 'b')) { const col = new Set(); b.forEach((p, i) => { if (p && p.toLowerCase() === 'b') col.add(((i >> 3) + (i & 7)) % 2); }); return col.size === 1; }
    return false;
  }
  // replay a game from the start: { s (final position), ok, end: null | {result 'w'|'b'|'d', why} }
  function replay(moves, startFen) {
    let s = fromFEN(startFen || START); const seen = new Map([[toFEN(s, true), 1]]);
    const list = String(moves || '').split(' ').filter(Boolean);
    for (const u of list) { const n = play(s, u); if (!n) return { s, ok: false, plies: list.length }; s = n; const k = toFEN(s, true); seen.set(k, (seen.get(k) || 0) + 1); }
    let end = null;
    if (!legal(s).length) end = inCheck(s) ? { result: s.w ? 'b' : 'w', why: 'mate' } : { result: 'd', why: 'stalemate' };
    else if (insufficient(s.b)) end = { result: 'd', why: 'material' };
    else if (seen.get(toFEN(s, true)) >= 3) end = { result: 'd', why: 'repetition' };
    else if (s.hm >= 100) end = { result: 'd', why: 'fifty' };
    return { s, ok: true, end, plies: list.length };
  }
  function san(s, m) { // standard notation for a legal move m in position s
    const pc = s.b[m.f], t = pc.toLowerCase(), n = apply(s, m), cap = !!s.b[m.t] || (t === 'p' && m.t === s.ep);
    let out;
    if (t === 'k' && Math.abs(m.t - m.f) === 2) out = m.t > m.f ? 'O-O' : 'O-O-O';
    else if (t === 'p') out = (cap ? sqName(m.f)[0] + 'x' : '') + sqName(m.t) + (m.p ? '=' + m.p.toUpperCase() : '');
    else {
      const same = legal(s).filter(x => x.t === m.t && x.f !== m.f && s.b[x.f] === pc);
      let dis = '';
      if (same.length) { const f = sqName(m.f); dis = !same.some(x => sqName(x.f)[0] === f[0]) ? f[0] : !same.some(x => sqName(x.f)[1] === f[1]) ? f[1] : f; }
      out = t.toUpperCase() + dis + (cap ? 'x' : '') + sqName(m.t);
    }
    if (inCheck(n)) out += legal(n).length ? '+' : '#';
    return out;
  }
  return { START, san, fromFEN, toFEN, legal, play, uci, inCheck, replay, sqName, sqIdx, attacked };
})();

const BRK_TZ = 'America/New_York', BRK_FIRST = '2027-01-05', BRK_SIGNUP_DAY = 1 /* days after Monday: 1 = Tuesday */, BRK_MOVE = 24 * 3600e3, BRK_MAXGAMES = 3;
const NYF = new Intl.DateTimeFormat('en-US', { timeZone: BRK_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
function nyParts(t) {
  const o = {}; for (const p of NYF.formatToParts(new Date(t))) o[p.type] = p.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday) };
}
const nyOffset = t => { const p = nyParts(t); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - Math.floor(t / 60e3) * 60e3; };
const nyMidnight = (y, m, d) => { const g = Date.UTC(y, m - 1, d); return g - nyOffset(g + 6 * 3600e3); }; // 00:00 New York on that date
const ymd = t => new Date(t).toISOString().slice(0, 10);
function brkWeek(now) { // this New York week's bracket: sign-ups all day on the sign-up day (Tuesday), drawn at midnight after it
  const p = nyParts(now), mon = Date.UTC(p.y, p.m - 1, p.d - ((p.dow + 6) % 7)), md = new Date(mon);
  const y = md.getUTCFullYear(), m = md.getUTCMonth() + 1, d = md.getUTCDate() + BRK_SIGNUP_DAY;
  return { wk: ymd(Date.UTC(y, m - 1, d)), joinFrom: nyMidnight(y, m, d), drawAt: nyMidnight(y, m, d + 1) };
}
function brkNextOpen(now) { // the next (or current) sign-up window
  const first = brkWeek(Date.parse(BRK_FIRST + 'T12:00:00Z'));
  if (now < first.drawAt) return first;
  const W = brkWeek(now); return now < W.drawAt ? W : brkWeek(W.joinFrom + 8 * 864e5);
}
function weekdayAdd(start, ms) { // the moment `ms` of Monday-Friday (New York) time has passed after `start`
  let t = start, rem = ms;
  for (let i = 0; i < 400 && rem > 0; i++) {
    const next = Math.floor(t / 3600e3) * 3600e3 + 3600e3, dow = nyParts(t).dow;
    if (dow >= 1 && dow <= 5) { const use = Math.min(rem, next - t); rem -= use; if (rem <= 0) return t + use; }
    t = next;
  }
  return t;
}
const brkRoundName = (r, rounds) => (r === rounds ? 'Final' : r === rounds - 1 ? 'Semi-final' : r === rounds - 2 ? 'Quarter-final' : 'Round ' + r);
// ---- Ranked divisions: each player's weekly league record (division 0 Wood .. 7 Grandmaster, league points), sent by their own game ----
// The game works out the league tables and who moves up (top 10 each week); the server keeps each player's record so others see their division.
let LG_OK = false;
async function lgEnsure(env) {
  if (LG_OK) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS league(uid TEXT NOT NULL, wk TEXT NOT NULL, dv INTEGER NOT NULL, pts INTEGER NOT NULL DEFAULT 0, w INTEGER NOT NULL DEFAULT 0, d INTEGER NOT NULL DEFAULT 0, l INTEGER NOT NULL DEFAULT 0, nm TEXT, upd INTEGER NOT NULL, PRIMARY KEY(uid,wk))').run();
  // divisions a moderator set from the mod menu (Set division): the player's game takes it as its own record, so it sticks on every device
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS lg_set(uid TEXT PRIMARY KEY, dv INTEGER NOT NULL, at INTEGER NOT NULL, by TEXT)').run();
  for (const c of ['pts', 'w', 'd', 'l']) await env.DB.prepare(`ALTER TABLE lg_set ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`).run().catch(() => null); // this week's points (and games) they keep in the new division
  LG_OK = true;
}
const lgWeekKey = now => { const p = nyParts(now); return ymd(Date.UTC(p.y, p.m - 1, p.d - ((p.dow + 6) % 7))); }; // Monday of this New York week
async function lgMap(env, now) { // uid -> [division, points, week, name]: each player's latest record from the last 8 weeks
  await lgEnsure(env);
  const since = ymd(now - 56 * 864e5);
  const { results } = await env.DB.prepare('SELECT uid,wk,dv,pts,nm FROM league l WHERE wk>=? AND wk=(SELECT MAX(wk) FROM league x WHERE x.uid=l.uid)').bind(since).all();
  return Object.fromEntries(results.map(r => [r.uid, [r.dv, r.pts, r.wk, r.nm || 'Player']]));
}
async function lgSets(env, now) { // uid -> [division, when it was set, points, wins, draws, losses]: divisions moderators set in the last 60 days
  await lgEnsure(env);
  const { results } = await env.DB.prepare('SELECT uid,dv,at,pts,w,d,l FROM lg_set WHERE at>?').bind(now - 60 * 864e5).all();
  return Object.fromEntries(results.map(r => [r.uid, [r.dv, r.at, r.pts || 0, r.w || 0, r.d || 0, r.l || 0]]));
}
// ---- Boss Rush (liam, 2026-12-31): from Friday January 1 to Thursday January 7, 2027 (New York time), whoever beats Mira (the 1300 bot)
// the most times with all 3 crowns wins the star intro, theirs to keep. Ties go to whoever reached that number first.
// Bot games are played on the player's own device, so the server checks what it can: every counted game was started with brStart
// (one open game per player, a token that works once), the moves are replayed here (a legal game from the normal start, ending in
// checkmate by the player's side), the game took at least as long as it could really take, and the same game can't count twice.
// Banned or suspended players can't play it and don't show in the standings. Every counted game is kept (br_games) so a moderator can look.
const BR = { ev: 'br2027', start: nyMidnight(2027, 1, 1), end: nyMidnight(2027, 1, 8), bot: 'mira', grace: 3 * 3600e3, maxGame: 6 * 3600e3 };
const brMinMs = plies => 20e3 + plies * 400; // a real game: the bot alone thinks about a second for each of its moves
let BR_OK = false;
async function brEnsure(env) {
  if (BR_OK) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS br_runs(uid TEXT PRIMARY KEY, tok TEXT NOT NULL, started INTEGER NOT NULL)').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS br_wins(ev TEXT NOT NULL, uid TEXT NOT NULL, name TEXT, n INTEGER NOT NULL DEFAULT 0, last INTEGER, PRIMARY KEY(ev,uid))').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS br_games(id INTEGER PRIMARY KEY AUTOINCREMENT, ev TEXT NOT NULL, uid TEXT NOT NULL, name TEXT, side TEXT, mv TEXT NOT NULL, started INTEGER, ended INTEGER, UNIQUE(ev,uid,mv))').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS br_champs(ev TEXT PRIMARY KEY, uid TEXT NOT NULL, name TEXT, n INTEGER, at INTEGER)').run();
  BR_OK = true;
}
const BR_HIDDEN = "uid NOT IN (SELECT uid FROM bans WHERE lifted IS NULL AND (until IS NULL OR until>?)) AND uid NOT IN (SELECT uid FROM fp_players WHERE susp IS NOT NULL)";
async function brSettle(env, now) { // after the event: the champion (once)
  await brEnsure(env);
  if (now < BR.end) return null;
  const c = await env.DB.prepare('SELECT uid,name,n,at FROM br_champs WHERE ev=?').bind(BR.ev).first();
  if (c) return c;
  const w = await env.DB.prepare('SELECT uid,name,n,last FROM br_wins WHERE ev=? AND n>0 AND ' + BR_HIDDEN + ' ORDER BY n DESC, last ASC LIMIT 1').bind(BR.ev, now).first();
  if (!w) return null;
  await env.DB.prepare('INSERT OR IGNORE INTO br_champs(ev,uid,name,n,at) VALUES(?,?,?,?,?)').bind(BR.ev, w.uid, w.name || 'Player', w.n, now).run();
  return env.DB.prepare('SELECT uid,name,n,at FROM br_champs WHERE ev=?').bind(BR.ev).first();
}
async function brPublic(env, now) {
  const champ = await brSettle(env, now);
  const { results } = await env.DB.prepare('SELECT uid,name,n,last FROM br_wins WHERE ev=? AND n>0 AND ' + BR_HIDDEN + ' ORDER BY n DESC, last ASC LIMIT 10').bind(BR.ev, now).all();
  return { ev: BR.ev, start: BR.start, end: BR.end, bot: BR.bot, top: results.map(r => ({ uid: r.uid, name: r.name || 'Player', n: r.n })), champ: champ ? { uid: champ.uid, name: champ.name, n: champ.n } : null, now };
}
async function brChamps(env) { // everyone who has won a Boss Rush: uid -> name (they keep the star intro)
  await brEnsure(env);
  const { results } = await env.DB.prepare('SELECT uid,name FROM br_champs').all();
  return Object.fromEntries(results.map(r => [r.uid, r.name || 'Player']));
}
async function brMine(env, me, now) {
  const r = await env.DB.prepare('SELECT n,last FROM br_wins WHERE ev=? AND uid=?').bind(BR.ev, me).first();
  const n = r ? r.n : 0;
  const ahead = n ? await env.DB.prepare('SELECT COUNT(*) c FROM br_wins WHERE ev=? AND uid<>? AND (n>? OR (n=? AND last<?)) AND ' + BR_HIDDEN).bind(BR.ev, me, n, n, r.last, now).first() : null;
  return { n, rank: n ? (ahead ? ahead.c : 0) + 1 : 0 };
}
let BRK_OK = false;
async function brkEnsure(env) {
  if (BRK_OK) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS brk(wk TEXT PRIMARY KEY, join_from INTEGER, draw_at INTEGER, status TEXT NOT NULL, size INTEGER, players INTEGER, winner TEXT, winner_name TEXT, runner TEXT, runner_name TEXT, done_at INTEGER)').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS brk_entries(wk TEXT NOT NULL, uid TEXT NOT NULL, name TEXT, rating INTEGER, joined INTEGER NOT NULL, seed INTEGER, PRIMARY KEY(wk,uid))').run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS brk_games(id INTEGER PRIMARY KEY AUTOINCREMENT, wk TEXT NOT NULL, round INTEGER NOT NULL, slot INTEGER NOT NULL, game_no INTEGER NOT NULL DEFAULT 1, w_uid TEXT, b_uid TEXT, w_name TEXT, b_name TEXT, moves TEXT NOT NULL DEFAULT '', started INTEGER, deadline INTEGER, status TEXT NOT NULL, result TEXT, why TEXT, ended INTEGER, offer TEXT, updated INTEGER, UNIQUE(wk,round,slot,game_no))").run();
  BRK_OK = true;
}
async function brkBlocked(env, now) { // banned, suspended, or suspended by a fair play review
  const s = new Set();
  (await env.DB.prepare('SELECT uid FROM bans WHERE lifted IS NULL AND (until IS NULL OR until>?)').bind(now).all().then(x => x.results).catch(() => [])).forEach(r => s.add(r.uid));
  (await env.DB.prepare('SELECT uid FROM fp_players WHERE susp IS NOT NULL').all().then(x => x.results).catch(() => [])).forEach(r => s.add(r.uid));
  return s;
}
const brkGameOut = g => (g ? { id: g.id, wk: g.wk, round: g.round, slot: g.slot, gameNo: g.game_no, w: g.w_uid, b: g.b_uid, wName: g.w_name, bName: g.b_name, moves: g.moves, started: g.started, deadline: g.deadline, status: g.status, result: g.result, why: g.why, ended: g.ended, offer: g.offer } : null);
const brkWinner = g => (g.result === 'w' ? g.w_uid : g.result === 'b' ? g.b_uid : null);
async function brkNewGame(env, wk, round, slot, gameNo, w, b, started) {
  if (!w || !b) { // a bye: the player present goes straight through
    const p = w || b;
    await env.DB.prepare("INSERT INTO brk_games(wk,round,slot,game_no,w_uid,b_uid,w_name,b_name,started,status,result,why,ended,updated) VALUES(?,?,?,?,?,?,?,?,?,'done',?,'bye',?,?) ON CONFLICT DO NOTHING")
      .bind(wk, round, slot, gameNo, w ? w.uid : null, b ? b.uid : null, w ? w.name : null, b ? b.name : null, started, w ? 'w' : 'b', started, started).run();
    return;
  }
  await env.DB.prepare("INSERT INTO brk_games(wk,round,slot,game_no,w_uid,b_uid,w_name,b_name,started,deadline,status,updated) VALUES(?,?,?,?,?,?,?,?,?,?,'play',?) ON CONFLICT DO NOTHING")
    .bind(wk, round, slot, gameNo, w.uid, b.uid, w.name, b.name, started, weekdayAdd(started, BRK_MOVE), started).run();
}
async function brkDraw(env, B, now) { // Tuesday 00:00: the players are drawn into the bracket
  const { results: E } = await env.DB.prepare('SELECT uid,name,rating FROM brk_entries WHERE wk=? ORDER BY rating DESC, joined ASC').bind(B.wk).all();
  const blocked = await brkBlocked(env, now), P = E.filter(e => !blocked.has(e.uid));
  const ch = await champGet(env, now); // the World Champion keeps the title only by signing up for every bracket
  if (ch && !P.some(e => e.uid === ch.uid)) await env.DB.prepare('DELETE FROM champ WHERE k=1 AND uid=?').bind(ch.uid).run();
  if (P.length < 2) { await env.DB.prepare("UPDATE brk SET status='cancelled', players=?, done_at=? WHERE wk=? AND status='open'").bind(P.length, B.draw_at, B.wk).run(); return; }
  let size = 2; while (size < P.length) size *= 2;
  let order = [1, 2]; while (order.length < size) { const n = order.length * 2; order = order.flatMap(s => [s, n + 1 - s]); }
  const upd = await env.DB.prepare("UPDATE brk SET status='running', size=?, players=? WHERE wk=? AND status='open'").bind(size, P.length, B.wk).run();
  if (!upd.meta.changes) return; // another request drew it already
  for (let i = 0; i < P.length; i++) await env.DB.prepare('UPDATE brk_entries SET seed=? WHERE wk=? AND uid=?').bind(i + 1, B.wk, P[i].uid).run();
  for (let s = 0; s < size / 2; s++) {
    const a = P[order[2 * s] - 1] || null, b = P[order[2 * s + 1] - 1] || null, flip = !!(a && b) && Math.random() < 0.5; // a bye: the player is shown first
    await brkNewGame(env, B.wk, 1, s, 1, flip ? b : a, flip ? a : b, B.draw_at);
  }
  await brkAdvanceAll(env, B.wk, size);
}
async function brkLatest(env, wk) { // the latest game of every slot, as a map "round:slot"
  const { results } = await env.DB.prepare('SELECT * FROM brk_games WHERE wk=? ORDER BY round, slot, game_no').bind(wk).all();
  const m = new Map(); for (const g of results) m.set(g.round + ':' + g.slot, g); return { all: results, m };
}
async function brkAdvanceAll(env, wk, size) { // replay draws, fill the next round, finish the bracket
  const rounds = Math.log2(size);
  for (let guard = 0; guard < 64; guard++) {
    const { m } = await brkLatest(env, wk); let changed = false;
    for (const g of m.values()) {
      if (g.status !== 'done') continue;
      if (g.result === 'd') { // a draw: play again with colours swapped
        if (!m.has(g.round + ':' + g.slot) || m.get(g.round + ':' + g.slot).id !== g.id) continue;
        await brkNewGame(env, wk, g.round, g.slot, g.game_no + 1, { uid: g.b_uid, name: g.b_name }, { uid: g.w_uid, name: g.w_name }, g.ended); changed = true; continue;
      }
      if (g.round === rounds) { // the final is over
        const win = brkWinner(g), lose = win === g.w_uid ? g.b_uid : g.w_uid, nm = u => (u === g.w_uid ? g.w_name : g.b_name);
        const r = await env.DB.prepare("UPDATE brk SET status='done', winner=?, winner_name=?, runner=?, runner_name=?, done_at=? WHERE wk=? AND status='running'").bind(win, nm(win), lose, lose ? nm(lose) : null, g.ended, wk).run();
        if (r.meta.changes) { changed = true; if (win) await champSet(env, win, nm(win), g.ended); } // the winner becomes World Champion
        continue;
      }
      const mate = m.get(g.round + ':' + (g.slot ^ 1)), nextKey = (g.round + 1) + ':' + (g.slot >> 1);
      if (!mate || mate.status !== 'done' || mate.result === 'd' || m.has(nextKey)) continue;
      const top = g.slot % 2 ? mate : g, bot = g.slot % 2 ? g : mate, pl = x => { const u = brkWinner(x); return u ? { uid: u, name: u === x.w_uid ? x.w_name : x.b_name } : null; };
      const A = pl(top), Bp = pl(bot), flip = Math.random() < 0.5;
      await brkNewGame(env, wk, g.round + 1, g.slot >> 1, 1, flip ? Bp : A, flip ? A : Bp, Math.max(top.ended || 0, bot.ended || 0)); changed = true;
    }
    if (!changed) return;
  }
}
async function brkFinish(env, g, result, why, at) {
  const r = await env.DB.prepare("UPDATE brk_games SET status='done', result=?, why=?, ended=?, updated=?, offer=NULL WHERE id=? AND status='play'").bind(result, why, at, at, g.id).run();
  if (!r.meta.changes) return false;
  const plies = g.moves.split(' ').filter(Boolean).length;
  if (plies >= 20) for (const side of ['w', 'b']) { // finished bracket games go to the fair play check like other online games
    const uid = side === 'w' ? g.w_uid : g.b_uid, e = await env.DB.prepare('SELECT rating FROM brk_entries WHERE wk=? AND uid=?').bind(g.wk, uid).first().catch(() => null);
    await env.DB.prepare('INSERT INTO fp_games(uid,name,t0,side,my_r,opp_r,opp,mode,mv,result,created,kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(uid,t0) DO NOTHING')
      .bind(uid, side === 'w' ? g.w_name : g.b_name, g.started, side, (e && e.rating) || 800, null, side === 'w' ? g.b_name : g.w_name, 'bracket', g.moves, JSON.stringify({ winner: result === 'd' ? null : result, type: why }), at, 'online').run().catch(e => console.error('fp bracket', e));
  }
  return true;
}
async function brkTick(env, now) { // everything time-based happens when someone asks: new brackets, the draw, missed moves, forfeits
  await brkEnsure(env);
  const W = brkNextOpen(now);
  if (now >= W.joinFrom && now < W.drawAt) await env.DB.prepare("INSERT INTO brk(wk,join_from,draw_at,status) VALUES(?,?,?,'open') ON CONFLICT(wk) DO NOTHING").bind(W.wk, W.joinFrom, W.drawAt).run();
  const { results: due } = await env.DB.prepare("SELECT * FROM brk WHERE status='open' AND draw_at<=?").bind(now).all();
  for (const B of due) await brkDraw(env, B, now);
  const blocked = await brkBlocked(env, now), touched = new Set();
  for (let guard = 0; guard < 50; guard++) {
    const { results: late } = await env.DB.prepare("SELECT * FROM brk_games WHERE status='play' AND deadline<=? ORDER BY deadline LIMIT 20").bind(now).all();
    if (!late.length) break;
    for (const g of late) { // the player to move missed their day: the other one wins
      const turn = g.moves.split(' ').filter(Boolean).length % 2 ? 'b' : 'w';
      if (await brkFinish(env, g, turn === 'w' ? 'b' : 'w', 'timeout', g.deadline)) touched.add(g.wk);
    }
    for (const wk of touched) { const B = await env.DB.prepare('SELECT size FROM brk WHERE wk=?').bind(wk).first(); if (B && B.size) await brkAdvanceAll(env, wk, B.size); }
  }
  if (blocked.size) {
    const { results: live } = await env.DB.prepare("SELECT * FROM brk_games WHERE status='play'").all();
    for (const g of live) {
      const wb = blocked.has(g.w_uid), bb = blocked.has(g.b_uid); if (!wb && !bb) continue;
      if (await brkFinish(env, g, wb && bb ? 'd' : wb ? 'b' : 'w', 'forfeit', now)) touched.add(g.wk);
    }
    for (const wk of touched) { const B = await env.DB.prepare('SELECT size FROM brk WHERE wk=?').bind(wk).first(); if (B && B.size) await brkAdvanceAll(env, wk, B.size); }
  }
}
async function brkPublic(env, now) {
  const W = brkNextOpen(now), open = now >= W.joinFrom && now < W.drawAt;
  const signup = await env.DB.prepare('SELECT count(*) n FROM brk_entries WHERE wk=?').bind(W.wk).first();
  const { results: BR } = await env.DB.prepare("SELECT * FROM brk WHERE status IN ('running','done') ORDER BY wk DESC LIMIT 2").all();
  const brackets = [];
  for (const B of BR) {
    const { all } = await brkLatest(env, B.wk);
    const { results: E } = await env.DB.prepare('SELECT uid,name,rating,seed FROM brk_entries WHERE wk=? AND seed IS NOT NULL ORDER BY seed').bind(B.wk).all();
    brackets.push({ wk: B.wk, status: B.status, size: B.size, players: B.players, drawAt: B.draw_at, rounds: Math.log2(B.size), winner: B.winner, winnerName: B.winner_name, runner: B.runner, runnerName: B.runner_name, doneAt: B.done_at,
      seeds: E.map(e => ({ uid: e.uid, name: e.name, seed: e.seed, rating: e.rating })), games: all.map(g => ({ ...brkGameOut(g), plies: g.moves.split(' ').filter(Boolean).length, moves: undefined })) });
  }
  const last = await env.DB.prepare("SELECT wk,winner,winner_name,runner,runner_name,done_at FROM brk WHERE status='done' ORDER BY done_at DESC LIMIT 1").first();
  const wc = await champGet(env, now); // the World Champion: the last winner, as long as they keep signing up
  const wcIn = wc ? !!(await env.DB.prepare('SELECT 1 FROM brk_entries WHERE wk=? AND uid=?').bind(W.wk, wc.uid).first()) : false;
  return { now, first: BRK_FIRST, tz: BRK_TZ, moveMs: BRK_MOVE, signup: { wk: W.wk, joinFrom: W.joinFrom, drawAt: W.drawAt, open, players: signup ? signup.n : 0 }, brackets,
    champ: wc ? { uid: wc.uid, name: wc.name, since: wc.since, signedUp: wcIn } : null,
    last: last ? { wk: last.wk, uid: last.winner, name: last.winner_name, runner: last.runner, runnerName: last.runner_name, at: last.done_at } : null };
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    const path = new URL(req.url).pathname;
    try {
      if (req.method === 'POST' && (path === '/register' || path === '/login')) {
        const body = await req.json().catch(() => ({}));
        const name = String(body.username || '').trim(), pass = body.password;
        if (!validName(name)) return err(req, 'bad-name');
        if (!validPass(pass)) return err(req, 'short-pass');
        if (path === '/register') {
          if (await env.DB.prepare('SELECT 1 FROM users WHERE name=?').bind(name).first()) return err(req, 'name-taken', 409);
          const salt = rand(16), hash = await pbkdf2(pass, salt, ITERS);
          const r = await env.DB.prepare('INSERT INTO users(name,display,salt,hash,iters,created) VALUES(?,?,?,?,?,?)').bind(name, name, salt, hash, ITERS, Date.now()).run()
            .catch(e => (String(e).includes('UNIQUE') ? null : Promise.reject(e)));
          if (!r) return err(req, 'name-taken', 409);
          const id = r.meta.last_row_id;
          return json(req, { token: await newSession(env, id), user: { id, name }, progress: null });
        }
        const u = await env.DB.prepare('SELECT * FROM users WHERE name=?').bind(name).first();
        const now = Date.now();
        if (u && u.fails >= 8 && now - u.fail_at < 10 * 60e3) return err(req, 'too-many', 429);
        const okPass = u ? same(await pbkdf2(pass, u.salt, u.iters), u.hash) : (await pbkdf2(pass, 'x', ITERS), false);
        if (!okPass) {
          if (u) await env.DB.prepare('UPDATE users SET fails=CASE WHEN ?-fail_at>600000 THEN 1 ELSE fails+1 END, fail_at=? WHERE id=?').bind(now, now, u.id).run();
          return err(req, 'bad-login', 401);
        }
        if (u.fails) await env.DB.prepare('UPDATE users SET fails=0 WHERE id=?').bind(u.id).run();
        const p = await env.DB.prepare('SELECT data,updated FROM progress WHERE user_id=?').bind(u.id).first();
        return json(req, { token: await newSession(env, u.id), user: { id: u.id, name: u.display }, progress: p ? { data: JSON.parse(p.data), updated: p.updated } : null });
      }
      if (path === '/me' && req.method === 'GET') {
        const u = await authed(req, env); if (!u) return err(req, 'signed-out', 401);
        const p = await env.DB.prepare('SELECT data,updated FROM progress WHERE user_id=?').bind(u.id).first();
        return json(req, { user: { id: u.id, name: u.display }, progress: p ? { data: JSON.parse(p.data), updated: p.updated } : null });
      }
      if (path === '/progress' && req.method === 'PUT') {
        const u = await authed(req, env); if (!u) return err(req, 'signed-out', 401);
        const text = await req.text();
        if (text.length > MAX_PROGRESS) return err(req, 'too-big', 413);
        const data = JSON.parse(text).data; if (!data || typeof data !== 'object' || Array.isArray(data)) return err(req, 'bad-data');
        const now = Date.now();
        await env.DB.prepare('INSERT INTO progress(user_id,data,updated) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated=excluded.updated').bind(u.id, JSON.stringify(data), now).run();
        await saveLb(env, u.id, data).catch(e => console.error('lb', e));
        return json(req, { ok: true, updated: now });
      }
      if (path === '/leaderboard' && req.method === 'GET') {
        const n = Math.max(1, Math.min(200, parseInt(new URL(req.url).searchParams.get('n')) || 100));
        const { results } = await env.DB.prepare('SELECT l.user_id,u.display,l.rating,l.games,l.crowns,l.chuck,l.updated FROM lb l JOIN users u ON u.id=l.user_id ORDER BY l.rating DESC, l.updated ASC LIMIT ?').bind(n).all();
        return new Response(JSON.stringify({ rows: results.map(r => ({ uid: 'cf_' + r.user_id, name: r.display, photo: '', rating: r.rating, games: r.games, crowns: r.crowns, chuck: !!r.chuck, updated: r.updated })) }),
          { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=15', ...cors(req) } });
      }
      if (path === '/history' && req.method === 'GET') { // public match history of a username account (games only)
        const id = parseInt(new URL(req.url).searchParams.get('id'));
        if (!(id > 0)) return err(req, 'bad-id');
        const p = await env.DB.prepare('SELECT data FROM progress WHERE user_id=?').bind(id).first();
        const H = p ? (JSON.parse(p.data).history || []) : [];
        const keep = ['t', 'local', 'net', 'online', 'bot', 'score', 'winner', 'type', 'mode', 'rated', 'r0', 'r1', 'opening', 'moves', 'side', 'mv', 'st'];
        const games = (Array.isArray(H) ? H : []).filter(g => g && (g.net || !g.local)).slice(0, 30).map(g => Object.fromEntries(keep.filter(k => k in g).map(k => [k, g[k]])));
        return new Response(JSON.stringify({ games }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=15', ...cors(req) } });
      }
      if (path === '/legacy' && req.method === 'POST') { // a username account now on Firebase asks for its old progress (once)
        const claims = await firebaseClaims(req);
        if (!claims) return err(req, 'signed-out', 401);
        const m = /^([a-z0-9_]{3,16})@players\.hammerfall-games\.firebaseapp\.com$/.exec(String(claims.email || ''));
        if (!m || (claims.firebase || {}).sign_in_provider !== 'password') return json(req, { none: true });
        const u = await env.DB.prepare('SELECT id FROM users WHERE name=?').bind(m[1]).first();
        if (!u) return json(req, { none: true });
        const p = await env.DB.prepare('SELECT data FROM progress WHERE user_id=?').bind(u.id).first();
        await env.DB.prepare('DELETE FROM lb WHERE user_id=?').bind(u.id).run(); // it shows on the Firebase leaderboard now
        await env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(u.id).run();
        return json(req, { data: p ? JSON.parse(p.data) : null });
      }
      if (path === '/exists' && req.method === 'GET') { // is this username used by an account that hasn't moved to Firebase yet?
        const name = String(new URL(req.url).searchParams.get('name') || '');
        if (!validName(name)) return json(req, { exists: false });
        return json(req, { exists: !!(await env.DB.prepare('SELECT 1 FROM users WHERE name=?').bind(name).first()) });
      }
      if (path === '/moved' && req.method === 'POST') { // the account now lives on Firebase: take it off this leaderboard
        const u = await authed(req, env); if (!u) return err(req, 'signed-out', 401);
        await env.DB.prepare('DELETE FROM lb WHERE user_id=?').bind(u.id).run();
        await env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(u.id).run();
        return json(req, { ok: true });
      }
      if (path === '/logout' && req.method === 'POST') {
        const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get('Authorization') || '');
        if (m) await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha(m[1])).run();
        return json(req, { ok: true });
      }
      if (path === '/live' && req.method === 'POST') { // a signed-in player shares the game they're playing right now
        const claims = await firebaseClaims(req);
        if (!claims || !['google.com', 'password'].includes((claims.firebase || {}).sign_in_provider)) return err(req, 'signed-out', 401);
        if (await activeBan(env, claims.sub, Date.now())) return err(req, 'banned', 403); // suspended or banned from online play
        const b = await req.json().catch(() => null); if (!b || typeof b !== 'object') return err(req, 'bad-data');
        const str = (v, n) => String(v == null ? '' : v).slice(0, n), num = v => (Number.isFinite(+v) ? Math.max(0, Math.min(4000, Math.round(+v))) : null);
        const mv = str(b.mv, 4000); if (!/^[a-h1-8qrbn ]*$/.test(mv)) return err(req, 'bad-moves');
        let st = null; if (b.st && typeof b.st === 'object') { st = JSON.stringify(b.st); if (st.length > 500) return err(req, 'bad-start'); st = JSON.parse(st); }
        const over = b.over && typeof b.over === 'object' ? { winner: ['w', 'b'].includes(b.over.winner) ? b.over.winner : null, type: str(b.over.type, 16) } : null;
        const g = { uid: claims.sub, name: str(b.name, 24), opp: str(b.opp, 40), myR: num(b.myR), oppR: num(b.oppR), side: b.side === 'b' ? 'b' : 'w', mode: str(b.mode, 12), mv, st, over, t0: Number.isFinite(+b.t0) ? +b.t0 : null };
        const now = Date.now();
        await env.DB.prepare('INSERT INTO live(uid,data,updated) VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET data=excluded.data, updated=excluded.updated').bind(claims.sub, JSON.stringify(g), now).run();
        // a finished game from the normal start position goes in the fair-play queue: rated online games, and games against
        // a computer bot where the player used no takebacks or coach (the game reports help: false). Moves played after
        // a hint are listed in hp and left out of the check.
        const online = b.online === true || (b.online == null && !/ \(bot\)$/.test(g.opp)), vsBot = b.online === false && / \(bot\)$/.test(g.opp);
        const plies = mv.split(' ').filter(Boolean).length;
        if (over && !st && plies >= 20 && ((online && b.rated !== false) || (vsBot && b.help === false))) {
          const hp = Array.isArray(b.hp) ? [...new Set(b.hp.map(x => parseInt(x)).filter(x => x >= 0 && x < plies))].slice(0, 300).join(' ') : '';
          const t0 = Number.isFinite(+b.t0) ? Math.round(+b.t0) : now;
          // think time per ply in tenths of a second (-1 = the other side), and plies played right after leaving the page: "ply:ms"
          const tm = Array.isArray(b.tm) ? b.tm.slice(0, plies).map(x => (Number.isFinite(+x) ? Math.max(-1, Math.min(36000, Math.round(+x))) : -1)).join(' ') : '';
          const fl = Array.isArray(b.fl) ? b.fl.slice(0, 100).filter(x => Array.isArray(x) && x[0] >= 0 && x[0] < plies).map(x => (x[0] | 0) + ':' + Math.max(0, Math.min(600000, x[1] | 0))).join(' ') : '';
          await env.DB.prepare('INSERT INTO fp_games(uid,name,t0,side,my_r,opp_r,opp,mode,mv,result,created,kind,hp,tm,fl) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(uid,t0) DO UPDATE SET mv=excluded.mv,result=excluded.result,hp=excluded.hp,tm=excluded.tm,fl=excluded.fl WHERE fp_games.analyzed IS NULL')
            .bind(claims.sub, g.name, t0, g.side, g.myR || 800, g.oppR, g.opp, g.mode, mv, JSON.stringify(over), now, vsBot ? 'bot' : 'online', hp, tm, fl).run().catch(e => console.error('fp queue', e));
        }
        if (over && online && b.rated !== false && plies >= 10) { // a finished rated online game: counts as this week's activity
          await env.DB.prepare('INSERT INTO act(uid,last) VALUES(?,?) ON CONFLICT(uid) DO UPDATE SET last=excluded.last').bind(claims.sub, now).run().catch(() => {});
          const ch = await champGet(env, now).catch(() => null);
          if (ch && ch.uid === claims.sub) {
            const lost = b.real === true && over.winner && over.winner !== g.side && /^[A-Za-z0-9_-]{6,128}$/.test(str(b.oppUid, 128));
            await env.DB.prepare('UPDATE champ SET active=?, lost_to=?, lost_at=? WHERE k=1').bind(now, lost ? str(b.oppUid, 128) : ch.lost_to, lost ? now : ch.lost_at).run().catch(() => {});
          }
        }
        if (Math.random() < 0.05) await env.DB.prepare('DELETE FROM live WHERE updated<?').bind(now - 600e3).run();
        let ctl = false; // is an admin playing the bot in this game right now? (mod menu)
        if (!over && / \(bot\)$/.test(g.opp) && !(await ctlProtected(env, claims.sub))) ctl = !!(await env.DB.prepare('SELECT 1 FROM ctl WHERE uid=? AND t0=? AND ahb>?').bind(claims.sub, g.t0, now - CTL_STALE).first().catch(() => null));
        return json(req, { ok: true, ctl });
      }
      if (path === '/live' && req.method === 'GET') { // who's playing right now (or one player's game)
        const id = new URL(req.url).searchParams.get('id'), now = Date.now(), hdr = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(req) };
        if (id) {
          const r = await env.DB.prepare('SELECT data,updated FROM live WHERE uid=? AND updated>?').bind(String(id).slice(0, 128), now - 90e3).first();
          return new Response(JSON.stringify({ game: r ? { ...JSON.parse(r.data), updated: r.updated } : null, now }), { headers: hdr });
        }
        const { results } = await env.DB.prepare('SELECT data,updated FROM live WHERE updated>? ORDER BY updated DESC LIMIT 100').bind(now - 45e3).all();
        const games = results.map(r => { const g = JSON.parse(r.data); return { uid: g.uid, name: g.name, opp: g.opp, mode: g.mode, over: g.over, updated: r.updated }; }).filter(g => !g.over);
        return new Response(JSON.stringify({ games, now }), { headers: hdr });
      }
      if (path === '/countries' && req.method === 'GET') { // the country each signed-in player picked (shown as a flag next to their name)
        const { results } = await env.DB.prepare('SELECT uid,cc FROM countries').all();
        const tr = await env.DB.prepare('SELECT t.uid,t.t,t.m2k,t.updated FROM titles t LEFT JOIN fp_players p ON p.uid=t.uid WHERE p.susp IS NULL AND t.uid NOT IN (SELECT uid FROM bans WHERE lifted IS NULL AND (until IS NULL OR until>?))').bind(Date.now()).all().then(x => x.results).catch(() => []); // BM / SM titles players have earned
        // players hidden from the leaderboard while suspended or banned: uid -> when it ends (0 = until lifted, or until a fair play review clears them)
        const hide = {};
        const hb = await env.DB.prepare('SELECT uid, MIN(until IS NOT NULL) timed, MAX(until) until FROM bans WHERE lifted IS NULL AND (until IS NULL OR until>?) GROUP BY uid').bind(Date.now()).all().then(x => x.results).catch(() => []);
        hb.forEach(r => { hide[r.uid] = r.timed ? r.until : 0; });
        const hs = await env.DB.prepare('SELECT uid FROM fp_players WHERE susp IS NOT NULL').all().then(x => x.results).catch(() => []);
        hs.forEach(r => { hide[r.uid] = 0; });
        const on = await env.DB.prepare('SELECT uid FROM presence WHERE t>?').bind(Date.now() - 45e3).all().then(x => x.results.map(r => r.uid)).catch(() => []); // players whose game is open right now (green dot on the leaderboard)
        const intro = await introGet(env, Date.now()).catch(() => null); // who holds the intro right now
        const champ = champOut(await champGet(env, Date.now()).catch(() => null)); // the World Champion
        const act = Object.fromEntries((await env.DB.prepare('SELECT uid,last FROM act WHERE last>?').bind(Date.now() - 30 * 864e5).all().then(x => x.results).catch(() => [])).map(r => [r.uid, r.last]));
        const lg = await lgMap(env, Date.now()).catch(() => ({})); // ranked divisions: each player's division and league points (not banned or suspended players)
        Object.keys(hide).forEach(u => { delete lg[u]; });
        const lgs = await lgSets(env, Date.now()).catch(() => ({})); // divisions a moderator set: each player's game adopts its own
        // ratings the admin set (resets rows with a rating, last 90 days): uid -> [rating, when it was set]. Each player's own game applies its reset
        // on its next load; until then the leaderboard shows this rating instead of the older saved one (rows saved before it was set)
        const rset = {};
        (await env.DB.prepare('SELECT uid,rating,created FROM resets WHERE rating IS NOT NULL AND created>? ORDER BY id').bind(Date.now() - 90 * 864e5).all().then(x => x.results).catch(() => [])).forEach(r => { rset[r.uid] = [r.rating, r.created]; });
        await brSettle(env, Date.now()).catch(() => null); // Boss Rush: once it's over, pick the champion
        const brc = await brChamps(env).catch(() => ({})); // Boss Rush champions keep the star intro
        const bmRank = {}; // the Bot Masters with the most checkmates against 2000+ bots get #1, #2 and #3 next to BM
        tr.filter(r => String(r.t || '').split(',').includes('BM') && (r.m2k || 0) > 0).sort((a, b) => b.m2k - a.m2k || a.updated - b.updated).slice(0, 3).forEach((r, i) => { bmRank[r.uid] = i + 1; });
        return new Response(JSON.stringify({ map: Object.fromEntries(results.map(r => [r.uid, r.cc])), titles: Object.fromEntries(tr.map(r => [r.uid, r.t])), hide, on, intro, bmRank, champ, act, lg, lgs, rset, brc }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=20', ...cors(req) } });
      }
      if (path === '/bossrush' && req.method === 'GET') { // Boss Rush standings (top 10) and, once it's over, the champion
        return new Response(JSON.stringify(await brPublic(env, Date.now())), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=15', ...cors(req) } });
      }
      if (path === '/bracket' && req.method === 'GET') { // the weekday bracket: sign-ups, the brackets being played, the last champion; ?game=id for one game with its moves
        const now = Date.now(); await brkTick(env, now);
        const id = parseInt(new URL(req.url).searchParams.get('game'));
        const body = id > 0 ? { game: brkGameOut(await env.DB.prepare('SELECT * FROM brk_games WHERE id=?').bind(id).first()), now } : await brkPublic(env, now);
        return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(req) } });
      }
      if (path === '/pass-check' && req.method === 'POST') { // is the opponent's online pass real, for this game, and are they allowed to play?
        const b = await req.json().catch(() => ({})) || {}, now = Date.now();
        const match = String(b.match == null ? '' : b.match).slice(0, 120);
        const uid = match ? await passRead(env, b.pass, match, now) : null;
        if (!uid) return json(req, { ok: false });
        if (await activeBan(env, uid, now)) return json(req, { ok: false, uid, banned: true });
        const fp = await env.DB.prepare('SELECT susp FROM fp_players WHERE uid=?').bind(uid).first().catch(() => null);
        return json(req, { ok: true, uid, rated: !(fp && fp.susp) }); // suspended for a fair play review: their games don't count for rating
      }
      if (path === '/social' && req.method === 'POST') { // friends, friend requests and challenges between signed-in players
        const claims = await firebaseClaims(req);
        if (!claims || !['google.com', 'password'].includes((claims.firebase || {}).sign_in_provider)) return err(req, 'signed-out', 401);
        const me = claims.sub, b = await req.json().catch(() => ({})) || {}, now = Date.now();
        const str = (v, n) => String(v == null ? '' : v).slice(0, n), name = str(b.name, 24) || 'Player', to = str(b.to, 128);
        const op = b.op;
        // while suspended or banned, the server refuses everything that reaches other players or wins anything: online passes, live games,
        // friend requests, challenges, cheating reports, the intro and World Champion titles, and BM/SM title updates
        if (['pass', 'request', 'challenge', 'fpReport', 'introWin', 'introActive', 'champClaim', 'titles', 'brkJoin', 'brkMove', 'brkDrawOffer', 'league', 'brStart', 'brWin'].includes(op) && await activeBan(env, me, now)) {
          if (op === 'champClaim') return json(req, { champ: champOut(await champGet(env, now)), ok: false, why: 'banned' });
          return err(req, 'banned', 403);
        }
        if (op.startsWith && op.startsWith('brk')) { // the weekday bracket (see brkTick)
          await brkTick(env, now);
          const W = brkNextOpen(now), open = now >= W.joinFrom && now < W.drawAt;
          const susp = await env.DB.prepare('SELECT susp FROM fp_players WHERE uid=?').bind(me).first().catch(() => null), why = (await activeBan(env, me, now)) ? 'banned' : susp && susp.susp ? 'suspended' : null;
          const mine = async () => {
            const { results } = await env.DB.prepare("SELECT * FROM brk_games WHERE (w_uid=? OR b_uid=?) AND (status='play' OR ended>?) ORDER BY status='play' DESC, id DESC LIMIT 12").bind(me, me, now - 7 * 864e5).all();
            const e = await env.DB.prepare('SELECT wk,joined FROM brk_entries WHERE wk=? AND uid=?').bind(W.wk, me).first();
            return { ok: true, why, signedUp: !!e, signupWk: W.wk, open, games: results.map(brkGameOut), now };
          };
          if (op === 'brkJoin' || op === 'brkLeave') {
            if (!open) return json(req, { ok: false, why: 'closed' }, 409);
            if (op === 'brkJoin') {
              if (why) return json(req, { ok: false, why }, 403);
              const u = await env.DB.prepare('SELECT name FROM usernames WHERE uid=?').bind(me).first().catch(() => null);
              const r = Number.isFinite(+b.r) ? Math.max(100, Math.min(3500, Math.round(+b.r))) : 800;
              await env.DB.prepare('INSERT INTO brk_entries(wk,uid,name,rating,joined) VALUES(?,?,?,?,?) ON CONFLICT(wk,uid) DO UPDATE SET name=excluded.name, rating=excluded.rating').bind(W.wk, me, u ? u.name : name, r, now).run();
            } else await env.DB.prepare('DELETE FROM brk_entries WHERE wk=? AND uid=?').bind(W.wk, me).run();
            return json(req, await mine());
          }
          if (op === 'brkMe') return json(req, await mine());
          if (op === 'brkMove' || op === 'brkResign' || op === 'brkDrawOffer') {
            const g = await env.DB.prepare('SELECT * FROM brk_games WHERE id=?').bind(parseInt(b.id) || 0).first();
            if (!g || (g.w_uid !== me && g.b_uid !== me)) return err(req, 'not-yours', 404);
            if (g.status !== 'play') return json(req, { ok: false, why: 'over', game: brkGameOut(g), now }, 409);
            if (why) return json(req, { ok: false, why }, 403);
            const side = g.w_uid === me ? 'w' : 'b', B = await env.DB.prepare('SELECT size FROM brk WHERE wk=?').bind(g.wk).first();
            const list = g.moves.split(' ').filter(Boolean), turn = list.length % 2 ? 'b' : 'w';
            if (op === 'brkResign') await brkFinish(env, g, side === 'w' ? 'b' : 'w', 'resign', now);
            else if (op === 'brkDrawOffer') {
              if (g.offer && g.offer !== me) await brkFinish(env, g, 'd', 'agreed', now); // they offered first: agreed
              else await env.DB.prepare("UPDATE brk_games SET offer=?, updated=? WHERE id=? AND status='play'").bind(me, now, g.id).run();
            } else {
              const mv = str(b.mv, 5);
              if (turn !== side) return json(req, { ok: false, why: 'not-your-turn', game: brkGameOut(g), now }, 409);
              if (parseInt(b.ply) !== list.length) return json(req, { ok: false, why: 'stale', game: brkGameOut(g), now }, 409);
              const R = KC.replay(list.concat(mv).join(' '));
              if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(mv) || !R.ok) return json(req, { ok: false, why: 'illegal', game: brkGameOut(g), now }, 400);
              const moves = list.concat(mv).join(' ');
              const u = await env.DB.prepare("UPDATE brk_games SET moves=?, deadline=?, updated=?, offer=CASE WHEN offer=? THEN offer ELSE NULL END WHERE id=? AND status='play' AND moves=?")
                .bind(moves, weekdayAdd(now, BRK_MOVE), now, me, g.id, g.moves).run();
              if (!u.meta.changes) return json(req, { ok: false, why: 'stale', now }, 409);
              if (R.end) await brkFinish(env, { ...g, moves }, R.end.result, R.end.why, now);
            }
            if (B && B.size) await brkAdvanceAll(env, g.wk, B.size);
            return json(req, { ok: true, game: brkGameOut(await env.DB.prepare('SELECT * FROM brk_games WHERE id=?').bind(g.id).first()), now });
          }
          return err(req, 'bad-op');
        }
        if (op === 'pass') { // a pass for one online game (see passMake)
          const match = str(b.match, 120); if (!match) return err(req, 'bad-match');
          return json(req, { pass: await passMake(env, me, match, now) });
        }
        if (op === 'request') {
          if (!to || to === me) return err(req, 'bad-user');
          const back = await env.DB.prepare('SELECT status FROM friends WHERE a=? AND b=?').bind(to, me).first();
          if (back) { await env.DB.prepare("UPDATE friends SET status='friends', b_name=?, t=? WHERE a=? AND b=?").bind(name, now, to, me).run(); return json(req, { ok: true, friends: true }); }
          await env.DB.prepare("INSERT INTO friends(a,b,a_name,b_name,status,t) VALUES(?,?,?,?,'pending',?) ON CONFLICT(a,b) DO NOTHING").bind(me, to, name, str(b.toName, 24), now).run();
          return json(req, { ok: true });
        }
        if (op === 'respond') {
          const from = str(b.from, 128);
          if (b.accept) await env.DB.prepare("UPDATE friends SET status='friends', b_name=?, t=? WHERE a=? AND b=? AND status='pending'").bind(name, now, from, me).run();
          else await env.DB.prepare("DELETE FROM friends WHERE a=? AND b=? AND status='pending'").bind(from, me).run();
          return json(req, { ok: true });
        }
        if (op === 'remove') { await env.DB.prepare('DELETE FROM friends WHERE (a=? AND b=?) OR (a=? AND b=?)').bind(me, to, to, me).run(); return json(req, { ok: true }); }
        if (op === 'challenge') {
          const ok = await env.DB.prepare("SELECT 1 FROM friends WHERE status='friends' AND ((a=? AND b=?) OR (a=? AND b=?))").bind(me, to, to, me).first();
          if (!ok) return err(req, 'not-friends', 403);
          if (await activeBan(env, me, now)) return err(req, 'banned', 403);
          if (await activeBan(env, to, now)) return err(req, 'they-banned', 403);
          const code = str(b.code, 8); if (!/^[A-Z0-9]{6}$/.test(code)) return err(req, 'bad-code');
          await env.DB.prepare('DELETE FROM challenges WHERE (frm=? AND to_uid=?) OR t<?').bind(me, to, now - 600e3).run();
          await env.DB.prepare('INSERT INTO challenges(frm,frm_name,to_uid,code,mode,t) VALUES(?,?,?,?,?,?)').bind(me, name, to, code, str(b.mode, 12), now).run();
          return json(req, { ok: true });
        }
        if (op === 'resets') { // admin resets the game's owner set for this account (rating and/or crowns); the game applies them
          const { results } = await env.DB.prepare('SELECT id,rating,rating_from,remove,warning,notify,note,created,seen,img FROM resets WHERE uid=? ORDER BY id').bind(me).all();
          return json(req, { resets: results.map(r => ({ id: r.id, rating: r.rating, ratingFrom: r.rating_from, remove: JSON.parse(r.remove || '[]'), warning: r.warning, notify: !!r.notify, note: r.note || '', img: r.img || '', created: r.created, seen: !!r.seen })) });
        }
        if (op === 'resetSeen') { await env.DB.prepare('UPDATE resets SET seen=1 WHERE id=? AND uid=?').bind(parseInt(b.id) || 0, me).run(); return json(req, { ok: true }); }
        if (op === 'crowns' || (op === 'fpMe' && b.crowns)) { // the player's game reports its crowns per bot
          const c = cleanCrowns(b.crowns);
          if (c) await env.DB.prepare('INSERT INTO crowns(uid,data,updated) VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET data=excluded.data, updated=excluded.updated').bind(me, JSON.stringify(c), now).run().catch(e => console.error('crowns', e));
          if (op === 'crowns') return json(req, { ok: true });
        }
        if (op === 'fpReport') { // any signed-in player reports someone for cheating (by uid, or by username after an online game)
          let target = to;
          if (!target && b.rname) { const u = await env.DB.prepare('SELECT uid FROM usernames WHERE lower=?').bind(str(b.rname, 24).toLowerCase()).first(); target = u ? u.uid : ''; }
          if (!target || target === me) return err(req, 'not-found', 404);
          await env.DB.prepare('INSERT INTO fp_reports(reporter,target,t0,reason,created,day) VALUES(?,?,?,?,?,?) ON CONFLICT(reporter,target,day) DO NOTHING').bind(me, target, Number.isFinite(+b.t0) ? Math.round(+b.t0) : null, str(b.reason, 200), now, Math.floor(now / 864e5)).run();
          if (await env.DB.prepare('SELECT 1 FROM fp_players WHERE uid=?').bind(target).first()) await fpUpdatePlayer(env, target);
          else await env.DB.prepare('INSERT INTO fp_players(uid,name,rating,games,sus,watch,level,updated,score,signals,reports) VALUES(?,?,800,0,0,0,1,?,?,?,1) ON CONFLICT(uid) DO NOTHING').bind(target, str(b.rname, 24) || null, now, 13, JSON.stringify([{ k: 'reports', w: 1, t: 'reported by 1 player' }])).run();
          return json(req, { ok: true });
        }
        if (op === 'mgBot') { // the Miguel Sanchez bot: his play model and every saved game of his, only for the admin (fp_admins), checked here on the server
          if (!(await fpAdmin(env, me))) return err(req, 'not-admin', 403);
          await env.DB.prepare('CREATE TABLE IF NOT EXISTS bot_brains(id TEXT PRIMARY KEY, uid TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER)').run();
          const br = await env.DB.prepare("SELECT uid,data,updated FROM bot_brains WHERE id='miguel'").first();
          if (!br) return err(req, 'not-ready', 404);
          const { results } = await env.DB.prepare('SELECT t0,side,mv,result,my_r FROM fp_games WHERE uid=? ORDER BY t0').bind(br.uid).all();
          const games = results.filter(g => g.mv && /^[wb]$/.test(g.side)).map(g => ({ t0: g.t0, side: g.side, mv: g.mv }));
          const lv = await env.DB.prepare('SELECT data FROM live WHERE uid=?').bind(br.uid).first(); // his newest game, if it isn't in the saved games yet
          if (lv) { try { const d = JSON.parse(lv.data); if (d && d.over && d.mv && !d.st && /^[wb]$/.test(d.side) && !games.some(g => Math.abs(g.t0 - d.t0) < 120e3)) games.push({ t0: d.t0, side: d.side, mv: String(d.mv) }); } catch (e) { } }
          const fp = await env.DB.prepare('SELECT rating FROM fp_players WHERE uid=?').bind(br.uid).first();
          const last = results.length ? results[results.length - 1].my_r : null;
          const cc = await env.DB.prepare('SELECT cc FROM countries WHERE uid=?').bind(br.uid).first();
          return json(req, { brain: JSON.parse(br.data), games, rating: (fp && fp.rating) || last || null, cc: cc ? cc.cc : '', updated: br.updated });
        }
        if (op === 'fpMe') { // is this player suspended from rated games while a moderator reviews them?
          const r = await env.DB.prepare('SELECT susp FROM fp_players WHERE uid=?').bind(me).first();
          const admin = await fpAdmin(env, me);
          return json(req, { susp: r && r.susp ? r.susp : null, admin, ctl: admin || await fpCtl(env, me), fake: !!(await env.DB.prepare('SELECT 1 FROM fp_fakemods WHERE uid=?').bind(me).first()), ban: banOut(await activeBan(env, me, now)) });
        }
        if (op === 'banSet' || op === 'banLift' || op === 'banList' || op === 'banFind' || op === 'banCrowns') { // suspensions and bans: only the admin (fp_admins), checked here on the server
          if (!(await fpAdmin(env, me))) return err(req, 'not-admin', 403);
          if (op === 'banCrowns') { // one player's crowns per bot (as their game last reported them)
            const r = await env.DB.prepare('SELECT data,updated FROM crowns WHERE uid=?').bind(to).first();
            return json(req, { crowns: r ? JSON.parse(r.data) : null, updated: r ? r.updated : null });
          }
          if (op === 'banFind') { // find players by username so the admin can suspend anyone, not only players on the leaderboard
            const q = String(b.q == null ? '' : b.q).toLowerCase().replace(/[%_\\]/g, '').trim().slice(0, 24);
            if (!q) return json(req, { players: [] });
            const { results } = await env.DB.prepare("SELECT u.uid, u.name, (SELECT COUNT(*) FROM bans x WHERE x.uid=u.uid AND x.lifted IS NULL AND (x.until IS NULL OR x.until>?)) banned FROM usernames u WHERE u.lower LIKE ? ORDER BY (u.lower=?) DESC, u.lower LIMIT 12").bind(now, q + '%', q).all();
            return json(req, { players: results.map(r => ({ uid: r.uid, name: r.name, banned: !!r.banned, admin: false })) });
          }
          if (op === 'banList') { // every ban, or one player's (to)
            const { results } = await env.DB.prepare("SELECT b.*, (SELECT name FROM usernames WHERE uid=b.uid) uname FROM bans b WHERE ?='' OR b.uid=? ORDER BY b.id DESC LIMIT 200").bind(to, to).all();
            return json(req, { bans: results.map(r => ({ ...banOut(r), uid: r.uid, name: r.uname || r.name || 'Player', lifted: r.lifted || null, active: !r.lifted && (r.until == null || r.until > now) })), now });
          }
          if (op === 'banLift') { // ends a ban early (crowns taken with it don't come back)
            const id = parseInt(b.id) || 0;
            const r = await env.DB.prepare('UPDATE bans SET lifted=?, lifted_by=? WHERE lifted IS NULL AND (id=? OR (?<>\'\' AND uid=?))').bind(now, me, id, to, to).run();
            return json(req, { ok: true, lifted: r.meta.changes || 0 });
          }
          // banSet: suspend for a number of days, or ban for good, with a reason; optionally take away all their crowns
          if (!to || to === me || /^cf_/.test(to)) return err(req, 'bad-user');
          if (await fpAdmin(env, to)) return err(req, 'is-admin', 403);
          const permanent = b.permanent === true, days = parseInt(b.days);
          if (!permanent && !(days >= 1 && days <= 3650)) return err(req, 'bad-days');
          const reason = String(b.reason == null ? '' : b.reason).replace(/\s+/g, ' ').trim().slice(0, 300);
          if (!reason) return err(req, 'no-reason');
          const until = permanent ? null : now + days * 864e5;
          const u = await env.DB.prepare('SELECT name FROM usernames WHERE uid=?').bind(to).first();
          const pname = (u && u.name) || str(b.toName, 24) || 'Player';
          await env.DB.prepare('UPDATE bans SET lifted=?, lifted_by=? WHERE uid=? AND lifted IS NULL').bind(now, me, to).run(); // the new one replaces any earlier one
          // crowns: true takes away every crown; a list of bot ids takes away only those bots' crowns
          const remove = b.crowns === true ? ['*'] : Array.isArray(b.crowns) ? [...new Set(b.crowns.map(x => String(x)).filter(x => /^[A-Za-z0-9_-]{1,40}$/.test(x)))].slice(0, 200) : [];
          let resetId = null;
          if (remove.length) {
            resetId = (await env.DB.prepare('INSERT INTO resets(uid,rating,rating_from,remove,warning,notify,note,created) VALUES(?,NULL,NULL,?,NULL,0,?,?)').bind(to, JSON.stringify(remove), 'Crowns taken away with a suspension or ban', now).run()).meta.last_row_id;
            const cr = await env.DB.prepare('SELECT data FROM crowns WHERE uid=?').bind(to).first(); // keep the admin's list of their crowns up to date
            if (cr) { const c = JSON.parse(cr.data); for (const id of remove[0] === '*' ? Object.keys(c) : remove) delete c[id]; await env.DB.prepare('UPDATE crowns SET data=? WHERE uid=?').bind(JSON.stringify(c), to).run(); }
          }
          const ins = await env.DB.prepare('INSERT INTO bans(uid,name,reason,created,until,crowns,reset_id,by_uid) VALUES(?,?,?,?,?,?,?,?)').bind(to, pname, reason, now, until, remove.length ? 1 : 0, resetId, me).run();
          await env.DB.prepare('DELETE FROM live WHERE uid=?').bind(to).run().catch(() => {});
          await env.DB.prepare('DELETE FROM challenges WHERE frm=?').bind(to).run().catch(() => {});
          return json(req, { ok: true, ban: { ...banOut({ id: ins.meta.last_row_id, reason, created: now, until, crowns: remove.length ? 1 : 0 }), uid: to, name: pname, removed: remove } });
        }
        if (op === 'ctlMe') { // the player's own game: is an admin playing my bot? Report the bot's own move, get the admin's move and messages
          if (await ctlProtected(env, me)) { await env.DB.prepare('DELETE FROM ctl WHERE uid=?').bind(me).run().catch(() => {}); return json(req, { on: false }); }
          const r = await env.DB.prepare('SELECT * FROM ctl WHERE uid=?').bind(me).first();
          if (!r || r.ahb <= now - CTL_STALE || (b.t0 != null && r.t0 !== +b.t0)) return json(req, { on: false });
          const ply = Number.isInteger(b.ply) && b.ply >= 0 && b.ply < 2000 ? b.ply : null, sug = ply != null && UCI.test(String(b.sug || '')) ? String(b.sug) : null;
          if (ply != null) await env.DB.prepare('UPDATE ctl SET phb=?, ply=?, sug=? WHERE uid=?').bind(now, ply, sug, me).run();
          else await env.DB.prepare('UPDATE ctl SET phb=? WHERE uid=?').bind(now, me).run();
          return json(req, { on: true, started: r.started, mply: r.mply, mv: r.mv, chat: ctlChat(r) });
        }
        if (op === 'modLive' || op === 'ctlStart' || op === 'ctlPoll' || op === 'ctlMove' || op === 'ctlSay' || op === 'ctlEnd') { // mod menu, play as a bot: admins (fp_admins) and bot mods (fp_botmods), checked here
          if (!(await fpCtl(env, me))) return err(req, 'not-admin', 403);
          if (op === 'modLive') { // signed-in players in a game against a computer bot right now (not online games)
            const { results } = await env.DB.prepare('SELECT data,updated FROM live WHERE updated>? ORDER BY updated DESC LIMIT 100').bind(now - 45e3).all();
            const { results: cs } = await env.DB.prepare('SELECT uid,admin,aname,t0 FROM ctl WHERE ahb>?').bind(now - CTL_STALE).all();
            const games = results.map(r => ({ g: JSON.parse(r.data), updated: r.updated })).filter(x => !x.g.over && / \(bot\)$/.test(x.g.opp || '') && x.g.uid !== me && !ctlProtName(x.g.name))
              .map(({ g, updated }) => { const c = cs.find(c => c.uid === g.uid && c.t0 === g.t0);
                return { uid: g.uid, name: g.name, bot: String(g.opp).replace(/ \(bot\)$/, ''), botR: g.oppR, myR: g.myR, side: g.side, mode: g.mode, plies: String(g.mv || '').split(' ').filter(Boolean).length, updated, by: c ? (c.admin === me ? 'you' : c.aname || 'another admin') : null }; });
            return json(req, { games, now });
          }
          if (!to) return err(req, 'bad-user');
          if (await ctlProtected(env, to)) { // protected player: no takeover, and any old one is cleared
            await env.DB.prepare('DELETE FROM ctl WHERE uid=?').bind(to).run().catch(() => {});
            return op === 'ctlEnd' ? json(req, { ok: true }) : op === 'ctlPoll' ? json(req, { ended: 'gone', now }) : err(req, 'protected', 403);
          }
          const row = await env.DB.prepare('SELECT * FROM ctl WHERE uid=?').bind(to).first(), mine = !!row && row.admin === me;
          if (op === 'ctlStart') { // take over the bot in this player's current game
            const lv = await env.DB.prepare('SELECT data FROM live WHERE uid=? AND updated>?').bind(to, now - 45e3).first(), g = lv && JSON.parse(lv.data);
            if (!g || g.over || !/ \(bot\)$/.test(g.opp || '')) return err(req, 'no-game', 404);
            if (row && !mine && row.ahb > now - CTL_STALE && row.t0 === g.t0) return err(req, 'taken', 409);
            await env.DB.prepare('DELETE FROM ctl WHERE uid=?').bind(to).run();
            await env.DB.prepare("INSERT INTO ctl(uid,admin,aname,t0,started,ahb,chat) VALUES(?,?,?,?,?,?,'[]')").bind(to, me, name, g.t0, now, now).run();
            return json(req, { ok: true, game: g, now });
          }
          if (op === 'ctlEnd') { if (mine) await env.DB.prepare('DELETE FROM ctl WHERE uid=? AND admin=?').bind(to, me).run(); return json(req, { ok: true }); }
          if (!mine) return op === 'ctlPoll' ? json(req, { ended: row ? 'taken' : 'gone', now }) : err(req, 'not-yours', 409);
          if (op === 'ctlPoll') { // the admin's heartbeat; returns the game as the player's game last shared it, and what their game reported
            await env.DB.prepare('UPDATE ctl SET ahb=? WHERE uid=?').bind(now, to).run();
            const lv = await env.DB.prepare('SELECT data,updated FROM live WHERE uid=?').bind(to).first(), g = lv ? { ...JSON.parse(lv.data), updated: lv.updated } : null;
            if (g && g.t0 !== row.t0) { await env.DB.prepare('DELETE FROM ctl WHERE uid=?').bind(to).run(); return json(req, { ended: 'new-game', now }); }
            return json(req, { game: g, now, ctl: { ply: row.ply, sug: row.sug, mply: row.mply, mv: row.mv, phb: row.phb, started: row.started, chat: ctlChat(row) } });
          }
          if (op === 'ctlMove') {
            const ply = Number.isInteger(b.ply) && b.ply >= 0 && b.ply < 2000 ? b.ply : null, mv = String(b.mv || '');
            if (ply == null || !UCI.test(mv)) return err(req, 'bad-move');
            await env.DB.prepare('UPDATE ctl SET mply=?, mv=?, ahb=? WHERE uid=? AND admin=?').bind(ply, mv, now, to, me).run();
            return json(req, { ok: true });
          }
          if (op === 'ctlSay') { // the admin talks as the bot; the player's game shows it in the bot's speech bubble
            const text = str(b.text, 200).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
            if (!text) return err(req, 'empty');
            const chat = ctlChat(row), i = (chat.length ? chat[chat.length - 1].i : 0) + 1;
            chat.push({ i, text, t: now });
            await env.DB.prepare('UPDATE ctl SET chat=?, ahb=? WHERE uid=? AND admin=?').bind(JSON.stringify(chat.slice(-20)), now, to, me).run();
            return json(req, { ok: true, i });
          }
        }
        if (op === 'fpList' || op === 'fpGames' || op === 'fpGame' || op === 'fpMark' || op === 'fpEvidence') { // fair play review: only for moderator accounts (fp_admins), checked here on the server
          if (!(await fpAdmin(env, me))) return err(req, 'not-admin', 403);
          if (op === 'fpList') {
            const { results } = await env.DB.prepare('SELECT p.*, (SELECT name FROM usernames WHERE uid=p.uid) uname FROM fp_players p ORDER BY COALESCE(p.score,0) DESC, p.level DESC, p.sus DESC, p.updated DESC LIMIT 300').all();
            const q = await env.DB.prepare('SELECT count(*) n FROM fp_games WHERE analyzed IS NULL').first();
            const last = await env.DB.prepare('SELECT max(analyzed) t FROM fp_games').first();
            return json(req, { players: results.map(p => ({ ...p, signals: (() => { try { return JSON.parse(p.signals || '[]'); } catch (e) { return []; } })(), name: p.uname || p.name, expected: Math.round(expectedAcpl(p.rating)) })), pending: q.n, lastCheck: last.t, now });
          }
          if (op === 'fpGames') {
            const { results } = await env.DB.prepare('SELECT id,name,t0,side,my_r,opp_r,opp,mode,result,n,t1n,t1,acpl,na,acc,level,why,analyzed,kind,ex FROM fp_games WHERE uid=? ORDER BY t0 DESC LIMIT 40').bind(to).all();
            const { results: reps } = await env.DB.prepare('SELECT r.created,r.t0,r.reason,(SELECT name FROM usernames WHERE uid=r.reporter) who FROM fp_reports r WHERE r.target=? ORDER BY r.created DESC LIMIT 30').bind(to).all();
            return json(req, { games: results.map(g => ({ ...g, result: JSON.parse(g.result || 'null'), ex: (() => { try { return JSON.parse(g.ex || 'null'); } catch (e) { return null; } })() })), reports: reps });
          }
          if (op === 'fpEvidence') { // one player's evidence page: every saved game with its moves, move times and tab switches (fl), so a moderator can replay them
            const p = await env.DB.prepare('SELECT p.*, (SELECT name FROM usernames WHERE uid=p.uid) uname FROM fp_players p WHERE p.uid=?').bind(to).first();
            const u = p ? null : await env.DB.prepare('SELECT name FROM usernames WHERE uid=?').bind(to).first().catch(() => null);
            const { results } = await env.DB.prepare('SELECT id,name,t0,side,my_r,opp_r,opp,mode,mv,result,kind,hp,tm,fl,n,t1n,t1,acpl,na,acc,level,why,analyzed,ex FROM fp_games WHERE uid=? ORDER BY t0 DESC LIMIT 80').bind(to).all();
            const { results: reps } = await env.DB.prepare('SELECT r.created,r.t0,r.reason,(SELECT name FROM usernames WHERE uid=r.reporter) who FROM fp_reports r WHERE r.target=? ORDER BY r.created DESC LIMIT 30').bind(to).all();
            const pj = v => { try { return JSON.parse(v || 'null'); } catch (e) { return null; } };
            return json(req, { player: p ? { ...p, name: p.uname || p.name, signals: pj(p.signals) || [], expected: Math.round(expectedAcpl(p.rating)) } : { uid: to, name: (u && u.name) || (results[0] && results[0].name) || 'Player', level: 0, score: null, signals: [] },
              games: results.map(g => ({ ...g, result: pj(g.result), ex: pj(g.ex) })), reports: reps, now });
          }
          if (op === 'fpGame') {
            const g = await env.DB.prepare('SELECT * FROM fp_games WHERE id=?').bind(parseInt(b.id) || 0).first();
            return json(req, { game: g ? { ...g, result: JSON.parse(g.result || 'null'), detail: JSON.parse(g.detail || 'null'), ex: (() => { try { return JSON.parse(g.ex || 'null'); } catch (e) { return null; } })() } : null });
          }
          const status = ['cleared', 'cheating', ''].includes(b.status) ? b.status : '';
          // cleared lifts a suspension, cheating keeps (or starts) it, undo goes back to what the checks alone say
          await env.DB.prepare('UPDATE fp_players SET review=?, reviewed=?, susp=CASE WHEN ?=\'cheating\' THEN COALESCE(susp,?) ELSE NULL END WHERE uid=?').bind(status || null, status ? now : null, status, now, to).run();
          if (!status) await fpUpdatePlayer(env, to);
          return json(req, { ok: true });
        }
        if (op === 'country') { // the player's own country, or '' to remove their flag
          const cc = String(b.cc || '').toUpperCase().slice(0, 6);
          if (cc && !/^([A-Z]{2}|GB-(ENG|SCT|WLS))$/.test(cc)) return err(req, 'bad-country');
          if (cc) await env.DB.prepare('INSERT INTO countries(uid,cc,updated) VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET cc=excluded.cc, updated=excluded.updated').bind(me, cc, now).run();
          else await env.DB.prepare('DELETE FROM countries WHERE uid=?').bind(me).run();
          return json(req, { ok: true });
        }
        if (op === 'suggest') { // a signed-in player sends a suggestion (at most 5 a day)
          const text = str(b.text, 1000).trim(), kind = ['bot', 'feature', 'bug', 'other'].includes(b.kind) ? b.kind : 'other';
          if (text.length < 3) return err(req, 'too-short');
          const day = await env.DB.prepare('SELECT count(*) n FROM suggestions WHERE uid=? AND created>?').bind(me, now - 864e5).first();
          if (day && day.n >= 5) return err(req, 'too-many', 429);
          const u = await env.DB.prepare('SELECT name FROM usernames WHERE uid=?').bind(me).first();
          await env.DB.prepare("INSERT INTO suggestions(uid,name,kind,text,created,status) VALUES(?,?,?,?,?,'new')").bind(me, u ? u.name : name, kind, text, now).run();
          return json(req, { ok: true });
        }
        if (op === 'suggMine') { // your own suggestions and what happened to them
          const { results } = await env.DB.prepare('SELECT id,kind,text,created,status FROM suggestions WHERE uid=? ORDER BY created DESC LIMIT 20').bind(me).all();
          return json(req, { list: results });
        }
        if (op === 'suggList' || op === 'suggSet') { // admins read and sort the suggestions
          if (!(await fpAdmin(env, me))) return err(req, 'not-admin', 403);
          if (op === 'suggSet') {
            const id = parseInt(b.id) || 0, st = String(b.status || '');
            if (st === 'delete') await env.DB.prepare('DELETE FROM suggestions WHERE id=?').bind(id).run();
            else if (['new', 'seen', 'done', 'no'].includes(st)) await env.DB.prepare('UPDATE suggestions SET status=? WHERE id=?').bind(st, id).run();
          }
          const { results } = await env.DB.prepare("SELECT id,uid,name,kind,text,created,status FROM suggestions ORDER BY (status='new') DESC, created DESC LIMIT 200").all();
          return json(req, { list: results });
        }
        if (op === 'introWin' || op === 'introLose' || op === 'introActive') { // the intro changes hands (see introGet)
          const cur = await introGet(env, now);
          if (op === 'introWin' && cur.kind === 'bot' && str(b.hid, 64) === cur.id) { // you beat the bot holding it
            const u = await env.DB.prepare('SELECT name FROM usernames WHERE uid=?').bind(me).first();
            return json(req, { intro: await introSet(env, { kind: 'player', id: me, name: u ? u.name : name }, now), won: true });
          }
          if (op === 'introLose' && cur.kind === 'player' && cur.id === me && /^[A-Za-z0-9_-]{1,40}$/.test(str(b.bot, 40))) // you lost a ranked game to a player bot
            return json(req, { intro: await introSet(env, { kind: 'bot', id: str(b.bot, 40), name: str(b.botName, 24) }, now), lost: true });
          if (op === 'introActive' && cur.kind === 'player' && cur.id === me) { await env.DB.prepare('UPDATE intro SET active=? WHERE k=1').bind(now).run(); cur.active = now; }
          return json(req, { intro: cur });
        }
        if (op === 'champClaim') { // the World Champion title is won in the weekday bracket now: games that are still on old pages get told so
          const cur = await champGet(env, now);
          if (!(cur && cur.uid === me)) return json(req, { champ: champOut(cur), ok: false, why: 'bracket' });
          if (cur && cur.uid === me) return json(req, { champ: champOut(cur), ok: true });
          if (await activeBan(env, me, now)) return json(req, { champ: champOut(cur), ok: false, why: 'banned' });
          const tr = await env.DB.prepare('SELECT t FROM titles WHERE uid=?').bind(me).first().catch(() => null);
          const has = String((tr && tr.t) || '').split(','), cl = String(b.t || '').split(','); // BM / SM from the server, GM / GL as the game checked them on the leaderboard
          if (!has.includes('BM') || !has.includes('SM') || !cl.includes('GM')) return json(req, { champ: champOut(cur), ok: false, why: 'titles' });
          const u = await env.DB.prepare('SELECT name FROM usernames WHERE uid=?').bind(me).first();
          if (!cur) { if (!cl.includes('GL')) return json(req, { champ: null, ok: false, why: 'gl' }); return json(req, { champ: champOut(await champSet(env, me, u ? u.name : name, now)), ok: true, claimed: true }); }
          if (cur.lost_to === me && now - (cur.lost_at || 0) < 3600e3) return json(req, { champ: champOut(await champSet(env, me, u ? u.name : name, now)), ok: true, took: true });
          return json(req, { champ: champOut(cur), ok: false, why: 'beat' });
        }
        if (op === 'brStart' || op === 'brWin' || op === 'brMe') { // Boss Rush (see BR): a game against Mira starts, or ends in a 3-crown checkmate win
          await brEnsure(env);
          const live = now >= BR.start && now < BR.end;
          if (op === 'brMe') return json(req, { ok: true, live, ...(await brMine(env, me, now)), ...(await brPublic(env, now)) });
          const susp = await env.DB.prepare('SELECT susp FROM fp_players WHERE uid=?').bind(me).first().catch(() => null);
          if (susp && susp.susp) return json(req, { ok: false, why: 'suspended' }, 403);
          if (op === 'brStart') {
            if (!live) return json(req, { ok: false, why: now < BR.start ? 'not-yet' : 'over', start: BR.start, end: BR.end });
            if (str(b.bot, 20) !== BR.bot) return json(req, { ok: false, why: 'bot' }, 400);
            const tok = [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, '0')).join('');
            await env.DB.prepare('INSERT INTO br_runs(uid,tok,started) VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET tok=excluded.tok,started=excluded.started').bind(me, tok, now).run(); // a new game ends any open one
            return json(req, { ok: true, tok, ...(await brMine(env, me, now)) });
          }
          // brWin: the token works once
          const run = await env.DB.prepare('SELECT tok,started FROM br_runs WHERE uid=?').bind(me).first();
          if (!run || run.tok !== str(b.tok, 40)) return json(req, { ok: false, why: 'no-game', ...(await brMine(env, me, now)) }, 409);
          await env.DB.prepare('DELETE FROM br_runs WHERE uid=? AND tok=?').bind(me, run.tok).run();
          const fail = async why => json(req, { ok: false, why, ...(await brMine(env, me, now)) }, 400);
          if (run.started < BR.start || run.started >= BR.end || now > BR.end + BR.grace) return fail('over');
          const side = b.side === 'w' || b.side === 'b' ? b.side : '', mv = str(b.mv, 4000).trim().replace(/\s+/g, ' ');
          if (!side || +b.crowns !== 3) return fail('crowns');
          if (!/^([a-h][1-8][a-h][1-8][qrbn]?)( [a-h][1-8][a-h][1-8][qrbn]?)*$/.test(mv)) return fail('moves');
          const R = KC.replay(mv);
          if (!R.ok || !R.end || R.end.why !== 'mate' || R.end.result !== side) return fail('not-mate');
          if (now - run.started < brMinMs(R.plies) || now - run.started > BR.maxGame) return fail('time');
          const u = await env.DB.prepare('SELECT name FROM usernames WHERE uid=?').bind(me).first().catch(() => null), nm = (u && u.name) || name;
          const ins = await env.DB.prepare('INSERT OR IGNORE INTO br_games(ev,uid,name,side,mv,started,ended) VALUES(?,?,?,?,?,?,?)').bind(BR.ev, me, nm, side, mv, run.started, now).run();
          if (!ins.meta.changes) return fail('same-game');
          await env.DB.prepare('INSERT INTO br_wins(ev,uid,name,n,last) VALUES(?,?,?,1,?) ON CONFLICT(ev,uid) DO UPDATE SET n=n+1,name=excluded.name,last=excluded.last').bind(BR.ev, me, nm, now).run();
          return json(req, { ok: true, counted: true, ...(await brMine(env, me, now)) });
        }
        if (op === 'league') { // ranked divisions: this player's league record for this week (their own game keeps it; same trust as their rating)
          const wk = String(b.wk || ''), cur = lgWeekKey(now), int = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(+v || 0)));
          if (wk !== cur) return json(req, { ok: false, why: 'week', wk: cur });
          let w = int(b.w, 0, 500), d = int(b.d, 0, 500), l = int(b.l, 0, 500), dv = int(b.dv, 0, 7), pts = int(b.pts, 0, 3 * w + d);
          await lgEnsure(env);
          // a moderator set this player's division and their game hasn't taken it yet (it sends back when the one it took was set):
          // keep the moderator's division (with the points they kept, if any), and tell the game so it takes it
          const set = await env.DB.prepare('SELECT dv,at,pts,w,d,l FROM lg_set WHERE uid=?').bind(me).first();
          const take = set && !(+b.ovr >= set.at);
          if (take) { dv = set.dv; pts = set.pts || 0; w = set.w || 0; d = set.d || 0; l = set.l || 0; }
          await env.DB.prepare('INSERT INTO league(uid,wk,dv,pts,w,d,l,nm,upd) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(uid,wk) DO UPDATE SET dv=excluded.dv,pts=excluded.pts,w=excluded.w,d=excluded.d,l=excluded.l,nm=excluded.nm,upd=excluded.upd')
            .bind(me, wk, dv, pts, w, d, l, str(b.nm, 24) || name, now).run();
          return json(req, { ok: true, wk, dv, pts, ...(take ? { set: { dv: set.dv, at: set.at, pts, w, d, l } } : {}) });
        }
        if (op === 'lgFind' || op === 'lgSet') { // Set division (mod menu): only the admin (fp_admins), checked here on the server
          if (!(await fpAdmin(env, me))) return err(req, 'not-admin', 403);
          await lgEnsure(env);
          const wk = lgWeekKey(now);
          const divOf = async uid => { // the division the server has for them now: [division, set by a moderator?]
            const r = await env.DB.prepare('SELECT dv,wk,pts FROM league WHERE uid=? ORDER BY wk DESC LIMIT 1').bind(uid).first();
            const s = await env.DB.prepare('SELECT dv,at FROM lg_set WHERE uid=?').bind(uid).first();
            return { dv: r ? r.dv : s ? s.dv : null, pts: r && r.wk === wk ? r.pts : 0, setDv: s ? s.dv : null, setAt: s ? s.at : null };
          };
          if (op === 'lgFind') { // find players by username, with the division each one is in
            const q = String(b.q == null ? '' : b.q).toLowerCase().replace(/[%_\\]/g, '').trim().slice(0, 24);
            if (!q) return json(req, { players: [] });
            const { results } = await env.DB.prepare('SELECT uid, name FROM usernames WHERE lower LIKE ? ORDER BY (lower=?) DESC, lower LIMIT 12').bind(q + '%', q).all();
            const players = [];
            for (const r of results) players.push({ uid: r.uid, name: r.name, ...(await divOf(r.uid)) });
            return json(req, { players, wk });
          }
          // lgSet: put one player in a division (0 Wood .. 7 Mythic). keep: true keeps this week's points and games (their record as the server
          // has it now); otherwise they start this week over in it with 0 points
          const dv = parseInt(b.dv);
          if (!to || /^cf_/.test(to) || !(dv >= 0 && dv <= 7)) return err(req, 'bad-input');
          const u = await env.DB.prepare('SELECT name FROM usernames WHERE uid=?').bind(to).first();
          if (!u) return err(req, 'no-user', 404);
          const cur = b.keep === true ? await env.DB.prepare('SELECT pts,w,d,l FROM league WHERE uid=? AND wk=?').bind(to, wk).first() : null;
          const K = { pts: cur ? cur.pts : 0, w: cur ? cur.w : 0, d: cur ? cur.d : 0, l: cur ? cur.l : 0 };
          await env.DB.prepare('INSERT INTO lg_set(uid,dv,at,by,pts,w,d,l) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET dv=excluded.dv,at=excluded.at,by=excluded.by,pts=excluded.pts,w=excluded.w,d=excluded.d,l=excluded.l').bind(to, dv, now, me, K.pts, K.w, K.d, K.l).run();
          await env.DB.prepare('INSERT INTO league(uid,wk,dv,pts,w,d,l,nm,upd) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(uid,wk) DO UPDATE SET dv=excluded.dv,pts=excluded.pts,w=excluded.w,d=excluded.d,l=excluded.l,upd=excluded.upd')
            .bind(to, wk, dv, K.pts, K.w, K.d, K.l, u.name, now).run();
          return json(req, { ok: true, uid: to, name: u.name, wk, dv, at: now, ...K });
        }
        if (op === 'titles') { // the titles only the player's own game can check (BM: beat every default bot, SM: beat every special bot rated 2000 or below)
          const t = String(b.t || '').split(',').filter((x, i, a) => (x === 'BM' || x === 'SM') && a.indexOf(x) === i).join(',');
          const m2k = Number.isFinite(+b.m) ? Math.max(0, Math.min(100000, Math.round(+b.m))) : 0; // checkmates against bots rated 2000+ (ranks the BMs: #1, #2, #3)
          if (t) await env.DB.prepare('INSERT INTO titles(uid,t,updated,m2k) VALUES(?,?,?,?) ON CONFLICT(uid) DO UPDATE SET t=excluded.t, updated=excluded.updated, m2k=excluded.m2k').bind(me, t, now, m2k).run();
          else await env.DB.prepare('DELETE FROM titles WHERE uid=?').bind(me).run();
          return json(req, { ok: true });
        }
        if (op === 'seen') { // when another player's game last checked in (read-only, shown as online / offline on their profile)
          if (!to) return err(req, 'bad-user');
          const r = await env.DB.prepare('SELECT t FROM presence WHERE uid=?').bind(to).first();
          return json(req, { seen: r && r.t ? r.t : null, now });
        }
        if (op === 'dismiss') { await env.DB.prepare('DELETE FROM challenges WHERE id=? AND to_uid=?').bind(parseInt(b.id) || 0, me).run(); return json(req, { ok: true }); }
        if (op === 'get') {
          // the game asks for this every 10 s while it's open, so it doubles as "I'm online"
          await env.DB.prepare('INSERT INTO presence(uid,t) VALUES(?,?) ON CONFLICT(uid) DO UPDATE SET t=excluded.t').bind(me, now).run().catch(() => {});
          const { results: fr } = await env.DB.prepare('SELECT f.a,f.b,f.a_name,f.b_name,f.status,f.t,p.t seen FROM friends f LEFT JOIN presence p ON p.uid=CASE WHEN f.a=? THEN f.b ELSE f.a END WHERE f.a=? OR f.b=? LIMIT 400').bind(me, me, me).all();
          const { results: ch } = await env.DB.prepare('SELECT id,frm,frm_name,code,mode,t FROM challenges WHERE to_uid=? AND t>? ORDER BY t DESC LIMIT 5').bind(me, now - 600e3).all();
          const other = r => (r.a === me ? { uid: r.b, name: r.b_name } : { uid: r.a, name: r.a_name });
          return json(req, {
            friends: fr.filter(r => r.status === 'friends').map(r => ({ ...other(r), t: r.t, seen: r.seen || null })),
            incoming: fr.filter(r => r.status === 'pending' && r.b === me).map(r => ({ uid: r.a, name: r.a_name, t: r.t })),
            outgoing: fr.filter(r => r.status === 'pending' && r.a === me).map(r => ({ uid: r.b, name: r.b_name, t: r.t })),
            challenges: ch.map(c => ({ id: c.id, uid: c.frm, name: c.frm_name, code: c.code, mode: c.mode, t: c.t })), ban: banOut(await activeBan(env, me, now)), now });
        }
        return err(req, 'bad-op');
      }
      if (path.startsWith('/fairplay/')) { // the Stockfish job on GitHub Actions: fetch games to check, send back results
        const job = await githubJob(req);
        if (!job) return err(req, 'not-allowed', 401);
        if (path === '/fairplay/pending' && req.method === 'GET') {
          const n = Math.max(1, Math.min(50, parseInt(new URL(req.url).searchParams.get('n')) || 20));
          const { results } = await env.DB.prepare('SELECT id,side,my_r,mv,hp,tm,fl,mode FROM fp_games WHERE analyzed IS NULL ORDER BY created LIMIT ?').bind(n).all();
          return json(req, { games: results });
        }
        if (path === '/fairplay/result' && req.method === 'POST') {
          const b = await req.json().catch(() => null); if (!b || typeof b !== 'object') return err(req, 'bad-data');
          const g = await env.DB.prepare('SELECT id,uid,my_r,opp_r,kind FROM fp_games WHERE id=?').bind(parseInt(b.id) || 0).first();
          if (!g) return err(req, 'not-found', 404);
          const num = (v, lo, hi) => (Number.isFinite(+v) ? Math.max(lo, Math.min(hi, +v)) : null);
          const st = { n: num(b.n, 0, 1000) || 0, t1n: num(b.t1n, 0, 1000) || 0, t1: num(b.t1, 0, 1), acpl: num(b.acpl, 0, 2000), na: num(b.na, 0, 1000) || 0, acc: num(b.acc, 0, 100) };
          const X = b.ex && typeof b.ex === 'object' ? b.ex : {}, ex = {};
          for (const [k, lo, hi] of [['t3n', 0, 1000], ['t3', 0, 1], ['hardN', 0, 1000], ['hardHit', 0, 1], ['fastHard', 0, 1000], ['tmN', 0, 1000], ['tmMean', 0, 36000], ['tmCV', 0, 20], ['hardTime', 0, 36000], ['easyTime', 0, 36000], ['awayEvents', 0, 1000], ['awayMoves', 0, 1000], ['awayMs', 0, 1e9], ['awayTopN', 0, 1000], ['awayTop', 0, 1], ['awayAcc', 0, 100]]) ex[k] = num(X[k], lo, hi);
          const lv = st.acpl == null && st.acc == null ? { level: 0, why: 'could not check' } : gameLevel(st, g.kind === 'bot' ? Math.max(g.my_r || 800, g.opp_r || 0) : g.my_r, g.kind, ex); // against a bot, beating a strong bot shows real strength
          const detail = JSON.stringify({ depth: num(b.depth, 0, 99), engine: String(b.engine || '').slice(0, 40), moves: Array.isArray(b.moves) ? b.moves.slice(0, 400) : [] });
          await env.DB.prepare('UPDATE fp_games SET n=?,t1n=?,t1=?,acpl=?,na=?,acc=?,level=?,why=?,detail=?,analyzed=?,ex=? WHERE id=?')
            .bind(st.n, st.t1n, st.t1, st.acpl, st.na, st.acc, lv.level, lv.why, detail.length < 60000 ? detail : null, Date.now(), JSON.stringify({ ...ex, signals: lv.signals || [] }), g.id).run();
          await fpUpdatePlayer(env, g.uid);
          return json(req, { ok: true, level: lv.level });
        }
        return err(req, 'not-found', 404);
      }
      if (path === '/username' && req.method === 'GET') { // is this username taken? (by any account, old or new)
        const name = String(new URL(req.url).searchParams.get('name') || '').trim();
        if (!validName(name)) return json(req, { taken: false, valid: false });
        const a = await env.DB.prepare('SELECT 1 FROM usernames WHERE lower=?').bind(name.toLowerCase()).first();
        const b = a ? null : await env.DB.prepare('SELECT 1 FROM users WHERE lower(name)=?').bind(name.toLowerCase()).first();
        return json(req, { taken: !!(a || b), valid: true });
      }
      if (path === '/username' && req.method === 'POST') { // claim this account's one-of-a-kind username
        const claims = await firebaseClaims(req);
        const prov = claims && (claims.firebase || {}).sign_in_provider;
        if (!claims || !['google.com', 'password'].includes(prov)) return err(req, 'signed-out', 401);
        const me = claims.sub, now = Date.now(), body = await req.json().catch(() => ({})) || {};
        if (prov === 'password') { // a username account's name is its identity: it always owns it
          const own = /^([a-z0-9_]{3,16})@players\.hammerfall-games\.firebaseapp\.com$/.exec(String(claims.email || ''));
          if (!own) return err(req, 'bad-user');
          const want = String(body.want || '');
          const name = want.toLowerCase() === own[1] && validName(want) ? want : own[1];
          await env.DB.prepare('DELETE FROM usernames WHERE uid=? OR lower=?').bind(me, own[1]).run();
          await env.DB.prepare('INSERT INTO usernames(lower,name,uid,t) VALUES(?,?,?,?)').bind(own[1], name, me, now).run();
          return json(req, { name });
        }
        const mine = await env.DB.prepare('SELECT name FROM usernames WHERE uid=?').bind(me).first();
        if (mine) return json(req, { name: mine.name });
        let base = String(body.want || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 16);
        if (base.length < 3) base = 'Player';
        const free = async n => !(await env.DB.prepare('SELECT 1 FROM usernames WHERE lower=?').bind(n.toLowerCase()).first()) && !(await env.DB.prepare('SELECT 1 FROM users WHERE lower(name)=?').bind(n.toLowerCase()).first());
        let name = base;
        for (let i = 0; i < 40 && !(await free(name)); i++) { const d = String(Math.floor(Math.random() * (i < 10 ? 100 : 10000))); name = base.slice(0, 16 - d.length) + d; }
        const ok = await env.DB.prepare('INSERT INTO usernames(lower,name,uid,t) VALUES(?,?,?,?) ON CONFLICT(lower) DO NOTHING').bind(name.toLowerCase(), name, me, now).run();
        if (!ok.meta.changes) return err(req, 'busy', 409);
        return json(req, { name });
      }
      if (path === '/players' && req.method === 'GET') { // how many player accounts exist (Knightfall Online widget): Firebase usernames + username accounts that haven't moved
        const a = await env.DB.prepare('SELECT COUNT(*) n FROM usernames').first();
        const b = await env.DB.prepare('SELECT COUNT(*) n FROM users WHERE lower(name) NOT IN (SELECT lower FROM usernames)').first();
        return new Response(JSON.stringify({ accounts: (a?.n || 0) + (b?.n || 0), now: Date.now() }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', ...cors(req) } });
      }
      if (path === '/' ) return json(req, { ok: true, service: 'Hammerfall Games accounts' });
      return err(req, 'not-found', 404);
    } catch (e) {
      console.error(e);
      return err(req, 'server', 500);
    }
  }
};
