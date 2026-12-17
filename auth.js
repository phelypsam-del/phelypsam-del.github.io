// Hammerfall Games: Google sign-in (Firebase Authentication) + per-player save data (Cloud Firestore).
// Shared by the games homepage and every game. Each player's data lives in players/{their uid}.
import { firebaseConfig } from './firebase-config.js';

const SDK = 'https://www.gstatic.com/firebasejs/10.14.1/';
// Sign in with Apple needs a paid Apple Developer membership. Set to true once it's set up in Firebase.
export const APPLE_SIGNIN = false;
export const state = { ready: false, configured: !!firebaseConfig, user: null, error: null };
const listeners = new Set();
let auth = null, db = null, fb = {};

// Username + password accounts live on our own server (Cloudflare Worker + D1), not Firebase.
// The browser scrambles the password (100k rounds of PBKDF2, salted with the username) before sending it.
const ACCT_API = 'https://knightfall-accounts.phelypsam.workers.dev';
let cfUser = null, fbUser = null;
// players who picked their own picture for the game (by account id)
const PHOTO_FOR = { Kar3kVVyuGSpkSsn09AijAJsglw2: new URL('avatars/chesschess.webp', import.meta.url).href };
const cfMake = u => ({ uid: 'cf_' + u.id, name: u.name, username: u.name, photo: '', email: '@' + u.name, anon: false, cf: true });
function setUser(u) {
  const g = u && ((u.providerData || []).find(p => p.providerId === 'google.com') || (u.providerData || []).find(p => p.providerId === 'apple.com'));
  const pw = u && (u.providerData || []).some(p => p.providerId === 'password');
  const uname = pw ? (u.displayName || String(u.email || '').split('@')[0]) : null;
  let claimed = null; try { claimed = u ? localStorage.getItem('hf_uname_' + u.uid) : null; } catch (e) {}
  fbUser = u ? { uid: u.uid, name: claimed || uname || u.displayName || (g && g.displayName) || 'Player', photo: PHOTO_FOR[u.uid] || u.photoURL || (g && g.photoURL) || '',
    email: pw ? '@' + uname : (u.email || (g && g.email) || ''), anon: !!u.isAnonymous, username: uname || undefined } : null;
  state.user = cfUser || fbUser;
  if (u && !u.isAnonymous) claimUsername(u, uname || (g && g.displayName) || u.displayName || '');
}
// Every account has its own username: nobody else can have it (Google players get one made from their name)
let claiming = null;
async function claimUsername(u, want) {
  if (claiming === u.uid) return; claiming = u.uid;
  try {
    const t = await u.getIdToken();
    const r = await fetch(`${ACCT_API}/username`, { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ want }) });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.name) {
      try { localStorage.setItem('hf_uname_' + u.uid, d.name); } catch (e) {}
      if (fbUser && fbUser.uid === u.uid && fbUser.name !== d.name) { fbUser.name = d.name; fbUser.username = d.name; state.user = cfUser || fbUser; emit(); }
    }
  } catch (e) {} finally { claiming = null; }
}
export async function usernameTaken(name) {
  try { const d = await fetch(`${ACCT_API}/username?name=${encodeURIComponent(name)}`, { cache: 'no-store' }).then(r => r.json()); return !!d.taken; } catch (e) { return null; }
}
const tok = () => { try { return localStorage.getItem('hf_tok'); } catch (e) { return null; } };
async function api(path, method = 'GET', body) {
  const t = tok();
  const r = await fetch(ACCT_API + path, { method, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: body == null ? undefined : JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || 'error'), { code: d.error || 'error', status: r.status });
  return d;
}
function cfSet(u, progress) {
  cfUser = u ? cfMake(u) : null; state.cfProgress = progress || null;
  try { if (u) localStorage.setItem('hf_cfuser', JSON.stringify(u)); else { localStorage.removeItem('hf_cfuser'); localStorage.removeItem('hf_tok'); } } catch (e) {}
  state.user = cfUser || fbUser;
}
async function cfRestore() { // old username sessions (Cloudflare): sign in again once to move the account to Firebase
  if (!tok()) return;
  api('/logout', 'POST').catch(() => {}); cfSet(null); state.needResignin = true; emit();
  setTimeout(() => note('Accounts got an upgrade! Sign in again with your username and password. Your progress comes with you.'), 1200);
  return;
  let cached = null; try { cached = JSON.parse(localStorage.getItem('hf_cfuser') || 'null'); } catch (e) {}
  if (cached) { cfSet(cached, null); emit(); } // show the account right away (also works offline)
  try { const d = await api('/me'); cfSet(d.user, d.progress); state.cfOnline = true; emit(); }
  catch (e) { if (e.status === 401) { cfSet(null); emit(); } }
}
async function prehash(username, password) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('hammerfall:' + username.toLowerCase()), iterations: 100000 }, key, 256);
  return [...new Uint8Array(bits)].map(x => x.toString(16).padStart(2, '0')).join('');
}
// Create an account or sign in with just a username and password.
export async function signInUser(username, password, create) {
  username = String(username || '').trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) return 'bad-name';
  if (String(password || '').length < 6) return 'short-pass';
  if (!auth) return state.error || (state.ready ? 'unavailable' : 'offline');
  const ph = await prehash(username, password), email = nameEmail(username);
  const done = async (u, extra) => { // display name = username; first save carries any moved-over progress
    if (u.displayName !== username) await fb.updateProfile(u, { displayName: username }).catch(() => {});
    if (extra) await fb.setDoc(fb.doc(db, 'players', u.uid), { name: username, ...extra, updatedAt: fb.serverTimestamp() }, { merge: true });
    setUser(auth.currentUser); emit(); return 'ok'; };
  try {
    if (create) {
      // a username still waiting to move over from the old system is taken too
      if (await usernameTaken(username)) return 'name-taken';
      const r = await fb.createUserWithEmailAndPassword(auth, email, ph);
      return await done(r.user, { chess: { rating: 800, games: 0 } });
    }
    try { return await done((await fb.signInWithEmailAndPassword(auth, email, ph)).user); }
    catch (e) {
      if (!['auth/invalid-credential', 'auth/user-not-found', 'auth/wrong-password', 'auth/invalid-login-credentials'].includes(e.code)) throw e;
      // not on Firebase yet? an account from the old system moves over now, with all its progress
      let old;
      try { old = await api('/login', 'POST', { username, password: ph }); }
      catch (e2) { if (e2.code === 'too-many') return 'too-many'; return (await usernameTaken(username)) ? 'taken-login' : 'bad-login'; }
      let r;
      try { r = await fb.createUserWithEmailAndPassword(auth, email, ph); }
      catch (e3) { if (e3.code === 'auth/email-already-in-use') return 'taken-login'; throw e3; }
      const P = old.progress && old.progress.data;
      await done(r.user, { movedFrom: 'cf_' + old.user.id }); // the progress itself is pulled in right after sign-in (fetchOldProgress)
      return 'ok';
    }
  } catch (e) {
    if (e.code === 'auth/email-already-in-use') return 'name-taken';
    if (e.code === 'auth/too-many-requests') return 'too-many';
    if (e.code === 'auth/network-request-failed' || !navigator.onLine) return 'offline';
    if (e.code === 'auth/operation-not-allowed') return 'error';
    console.error(e); return 'error';
  }
}
const nameEmail = n => n.toLowerCase() + '@players.hammerfall-games.firebaseapp.com'; // usernames are stored as a made-up email
// Full progress (rating, history, crowns…) for a signed-in account: players/{uid}.progress
export async function loadProgress() {
  if (!state.user || state.user.anon || state.user.cf || !db) return null;
  const snap = await fb.getDoc(ref());
  return snap.exists() ? snap.data().progress || null : null;
}
// progress is stored as one JSON string: Firestore can't hold some of its shapes (lists inside lists)
export async function saveProgress(data) {
  if (!state.user || state.user.anon || state.user.cf || !db) return;
  const updated = Date.now();
  await fb.setDoc(ref(), { progress: { json: JSON.stringify(data), updated }, name: state.user.name, updatedAt: fb.serverTimestamp() }, { merge: true });
  return updated;
}
export const progressOf = P => { try { return P ? (P.json ? JSON.parse(P.json) : P.data || null) : null; } catch (e) { return null; } };
// A username account that came from the old system: fetch its old progress once (the server checks this really is that account)
export async function fetchOldProgress() {
  const u = auth && auth.currentUser;
  if (!u || !(u.providerData || []).some(p => p.providerId === 'password')) return { none: true };
  const t = await u.getIdToken();
  const r = await fetch(`${ACCT_API}/legacy`, { method: 'POST', headers: { Authorization: 'Bearer ' + t } });
  if (!r.ok) throw new Error('legacy ' + r.status);
  return r.json();
}
export async function markOldProgressDone() { if (state.user && !state.user.anon && db) await fb.setDoc(ref(), { legacyDone: true }, { merge: true }); }
// Save the signed-in account's progress (an object of key -> value) to the server.
export async function saveAccountProgress(data) {
  if (!cfUser || !tok()) return;
  const d = await api('/progress', 'PUT', { data });
  state.cfProgress = { data, updated: d.updated };
}
export function onAuth(cb) { listeners.add(cb); cb(state); return () => listeners.delete(cb); }
function emit() { listeners.forEach(cb => { try { cb(state); } catch (e) { console.error(e); } }); }

async function init() {
  if (!firebaseConfig) { state.ready = true; emit(); return; }
  try {
    const [appMod, authMod, fsMod] = await Promise.all([
      import(SDK + 'firebase-app.js'), import(SDK + 'firebase-auth.js'), import(SDK + 'firebase-firestore.js')]);
    fb = { ...authMod, ...fsMod };
    const app = appMod.initializeApp(firebaseConfig);
    auth = authMod.getAuth(app);
    db = fsMod.getFirestore(app);
    await authMod.setPersistence(auth, authMod.browserLocalPersistence);
    authMod.getRedirectResult(auth).catch(() => {});
    authMod.onAuthStateChanged(auth, u => { setUser(u); state.ready = true; state.error = null; emit(); });
  } catch (e) {
    // usually: offline, or the Firebase scripts were blocked
    state.ready = true; state.error = navigator.onLine === false ? 'offline' : 'unavailable'; emit();
  }
}

// method: 'google' (default) or 'apple'
export async function signIn(method = 'google') {
  if (cfUser) { api('/logout', 'POST').catch(() => {}); cfSet(null); emit(); }
  if (!state.configured) return 'not-configured';
  if (!auth) return state.error || 'unavailable';
  const apple = method === 'apple', PID = apple ? 'apple.com' : 'google.com';
  let provider;
  if (apple) { provider = new fb.OAuthProvider('apple.com'); provider.addScope('email'); provider.addScope('name'); }
  else { provider = new fb.GoogleAuthProvider(); provider.setCustomParameters({ prompt: 'select_account' }); }
  const credFromErr = e => apple ? fb.OAuthProvider.credentialFromError(e) : fb.GoogleAuthProvider.credentialFromError(e);
  try {
    const cur = auth.currentUser;
    if (cur && cur.isAnonymous) {
      // a guest who signs in keeps the same player (and leaderboard spot); if that Google account
      // already has a player, switch to it instead
      try {
        const r = await fb.linkWithPopup(cur, provider);
        const g = (r.user.providerData || []).find(p => p.providerId === PID);
        if (g) await fb.updateProfile(r.user, { displayName: g.displayName || null, photoURL: g.photoURL || null }).catch(() => {});
        setUser(auth.currentUser); emit(); return 'ok';
      } catch (e) {
        if (e.code === 'auth/credential-already-in-use' || e.code === 'auth/email-already-in-use') {
          const cred = credFromErr(e);
          if (cred) { await fb.signInWithCredential(auth, cred); return 'ok'; }
        }
        throw e;
      }
    }
    await fb.signInWithPopup(auth, provider); return 'ok';
  }
  catch (e) {
    if (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-environment') {
      await fb.signInWithRedirect(auth, provider); return 'redirect';
    }
    if (e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request') return 'cancelled';
    if (e.code === 'auth/unauthorized-domain') return 'unauthorized-domain';
    if (e.code === 'auth/operation-not-allowed') return apple ? 'apple-off' : 'error';
    if (e.code === 'auth/account-exists-with-different-credential') return 'other-provider';
    console.error(e); return 'error';
  }
}
export async function signOut() {
  try { localStorage.removeItem('cc_lastUid'); } catch (e) {} // signing out means really signed out, even offline
  if (cfUser) { api('/logout', 'POST').catch(() => {}); cfSet(null); emit(); }
  if (auth && auth.currentUser) await fb.signOut(auth);
}

const ref = () => fb.doc(db, 'players', state.user.uid);
export async function loadPlayer() {
  if (!state.user || state.user.cf || !db) return null;
  const snap = await fb.getDoc(ref());
  return snap.exists() ? snap.data() : null;
}
export async function savePlayer(data) {
  if (!state.user || state.user.cf || !db) return;
  await fb.setDoc(ref(), { ...data, name: state.user.name, updatedAt: fb.serverTimestamp() }, { merge: true });
}
// Record a finished chess game: new rating + win/loss/draw counters.
export async function recordChessGame({ rating, score, online }) {
  if (!state.user || state.user.cf || !db) return;
  const inc = fb.increment(1);
  const result = online
    ? (score === 1 ? { 'chess.onlineWins': inc } : score === 0 ? { 'chess.onlineLosses': inc } : { 'chess.onlineDraws': inc })
    : {}; // the permanent win/loss record is for online games only
  await fb.updateDoc(ref(), { 'chess.rating': rating, [online ? 'chess.online' : 'chess.games']: inc, ...result, updatedAt: fb.serverTimestamp() })
    .catch(() => savePlayer({ chess: online
      ? { rating, online: 1, onlineWins: score === 1 ? 1 : 0, onlineLosses: score === 0 ? 1 : 0, onlineDraws: score === .5 ? 1 : 0 }
      : { rating, games: 1 } }));
}

// Public leaderboard: leaderboard/{uid} holds only a display name, photo, rating and counts.
const shortName = n => { const p = String(n || 'Player').trim().split(/\s+/); return p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : p[0]; };
const guestLabel = n => {
  n = String(n || '').trim().slice(0, 18);
  return !n || n === 'Player' || /chuckisurmom/i.test(n) ? 'Guest' + state.user.uid.slice(-4).toUpperCase() : n;
};
export async function publishLeaderboard({ rating, games, crowns, chuck, guestName }) {
  if (!state.user || state.user.cf || !db) return;
  await fb.setDoc(fb.doc(db, 'leaderboard', state.user.uid), {
    name: state.user.anon ? guestLabel(guestName) : shortName(state.user.name), photo: state.user.photo || '', rating, games: games || 0, crowns: crowns || 0, chuck: !!chuck,
    updatedAt: fb.serverTimestamp() }, { merge: true });
}
// Public match history: history/{uid} holds that player's most recent games (anyone can read it).
export async function publishHistory(games) {
  if (!state.user || state.user.anon || state.user.cf || !db) return;
  await fb.setDoc(fb.doc(db, 'history', state.user.uid), { games: (games || []).slice(0, 30), updatedAt: fb.serverTimestamp() });
}
// Live games: a signed-in player shares the game they're playing so others can watch it from the leaderboard
export async function livePost(g) {
  const u = auth && auth.currentUser;
  if (!u || u.isAnonymous || !state.user || state.user.anon) return false;
  const t = await u.getIdToken();
  const r = await fetch(`${ACCT_API}/live`, { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...g, name: state.user.name || g.name }), keepalive: true });
  if (!r.ok) return false;
  return r.json().catch(() => ({ ok: true })); // { ok, ctl }: ctl = an admin is playing the bot in this game (mod menu)
}
// Friends, friend requests and challenges (kept on the accounts server)
export async function social(op, body = {}) {
  const u = auth && auth.currentUser;
  if (!u || u.isAnonymous || !state.user || state.user.anon) throw new Error('signed-out');
  const t = await u.getIdToken();
  const r = await fetch(`${ACCT_API}/social`, { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, op, name: state.user.name || 'Player' }) });
  if (!r.ok) throw new Error('social ' + r.status);
  return r.json();
}
export async function liveList() { const r = await fetch(`${ACCT_API}/live`, { cache: 'no-store' }); if (!r.ok) throw new Error('live ' + r.status); return (await r.json()).games || []; }
export async function liveGet(uid) { const r = await fetch(`${ACCT_API}/live?id=${encodeURIComponent(uid)}`, { cache: 'no-store' }); if (!r.ok) throw new Error('live ' + r.status); return r.json(); }
export async function fetchHistory(uid) {
  if (/^cf_\d+$/.test(uid)) { // username account: kept on Cloudflare
    const r = await fetch(`${ACCT_API}/history?id=${uid.slice(3)}`);
    if (!r.ok) throw new Error('unavailable');
    return (await r.json()).games || [];
  }
  if (!db) throw new Error(state.error || 'not-ready');
  const snap = await fb.getDoc(fb.doc(db, 'history', uid));
  return snap.exists() ? (snap.data().games || []) : [];
}
async function fetchFirebaseLeaderboard(n) {
  if (!db) throw new Error(state.error || 'not-ready');
  const q = fb.query(fb.collection(db, 'leaderboard'), fb.orderBy('rating', 'desc'), fb.limit(n));
  const snap = await fb.getDocs(q);
  return snap.docs.map(d => { const x = { uid: d.id, ...d.data() }; if (PHOTO_FOR[d.id]) x.photo = PHOTO_FOR[d.id]; return x; });
}
async function fetchAccountLeaderboard(n) { // username (non-Google) accounts, kept on Cloudflare
  const r = await fetch(`${ACCT_API}/leaderboard?n=${n}`);
  if (!r.ok) throw new Error('unavailable');
  return (await r.json()).rows || [];
}
// Both kinds of account on one board: Google players (Firebase) and username players (Cloudflare)
export async function fetchLeaderboard(n = 50) {
  const [a, b] = await Promise.allSettled([fetchFirebaseLeaderboard(n), fetchAccountLeaderboard(n)]);
  if (a.status === 'rejected' && b.status === 'rejected') throw a.reason;
  const rows = [...(a.value || []), ...(b.value || [])];
  rows.sort((x, y) => (y.rating || 0) - (x.rating || 0));
  return rows.slice(0, n);
}


// ---------- online games: games/{CODE} holds both players and an append-only list of events ----------
export const myUid = () => (auth && auth.currentUser ? auth.currentUser.uid : null);
export async function ensurePlayer(guest = false) {
  if (!state.configured) throw new Error('not-configured');
  if (!auth) throw new Error(state.error || 'unavailable');
  // rated online play needs a Google account; friend games can use a quick anonymous guest sign-in
  if (auth.currentUser && !auth.currentUser.isAnonymous) return auth.currentUser;
  if (guest) {
    if (auth.currentUser) return auth.currentUser;
    try { return (await fb.signInAnonymously(auth)).user; }
    catch (e) { throw new Error(e.code === 'auth/operation-not-allowed' || e.code === 'auth/admin-restricted-operation' ? 'guest-off' : 'unavailable'); }
  }
  throw new Error('need-signin');
}
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), x => CODE_CHARS[x % CODE_CHARS.length]).join('');
export async function onlineCreate({ name, color, mode, pub, guest, r }) {
  const u = await ensurePlayer(guest && !pub);
  for (let i = 0; i < 6; i++) {
    const code = newCode(), ref = fb.doc(db, 'games', code);
    try {
      await fb.runTransaction(db, async tx => {
        if ((await tx.get(ref)).exists()) throw new Error('taken');
        tx.set(ref, { host: u.uid, hostName: name, hostColor: color, mode, guest: null, guestName: null,
          status: pub ? 'public' : 'waiting', hostR: Number.isFinite(+r) ? Math.round(+r) : null, events: [], createdAt: fb.serverTimestamp(), updatedAt: fb.serverTimestamp() });
      });
      return code;
    } catch (e) { if (e.message !== 'taken') throw e; }
  }
  throw new Error('Couldn\'t make a game code. Try again.');
}
export async function onlineJoin(code, name, guest) {
  const u = await ensurePlayer(guest), ref = fb.doc(db, 'games', code);
  return fb.runTransaction(db, async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error('There\'s no game with that code.');
    const d = snap.data();
    if (d.host === u.uid) throw new Error('That\'s your own game. Send the code to a friend.');
    if (d.status === 'closed') throw new Error('That game has ended.');
    if (d.guest && d.guest !== u.uid) throw new Error('That game already has two players.');
    if (!d.guest) tx.update(ref, { guest: u.uid, guestName: name, status: 'playing', updatedAt: fb.serverTimestamp() });
    return { ...d, guest: u.uid, guestName: name };
  });
}
// Quick match pairs you with someone close to your rating: within 150 points at first, and the range
// widens the longer they've been waiting (up to 500), so nobody waits forever.
export async function onlineFindPublic(name, mode, r) {
  const u = await ensurePlayer();
  const snap = await fb.getDocs(fb.query(fb.collection(db, 'games'), fb.where('status', '==', 'public'), fb.limit(25)));
  const now = Date.now(), me = Number.isFinite(+r) ? +r : null;
  const gap = d => (me == null || d.hostR == null ? 0 : Math.abs(d.hostR - me));
  const waited = d => (d.createdAt ? Math.max(0, now - d.createdAt.toMillis()) : 0) / 1000;
  const open = snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .filter(d => d.host !== u.uid && d.mode === mode && d.updatedAt && now - d.updatedAt.toMillis() < 70000)
    .filter(d => gap(d) <= Math.min(500, 150 + waited(d) * 15))
    .sort((a, b) => gap(a) - gap(b) || a.updatedAt.toMillis() - b.updatedAt.toMillis());
  for (const g of open) { try { return { code: g.id, game: await onlineJoin(g.id, name) }; } catch (e) { /* someone else got it */ } }
  return null;
}
export const onlineSend = (code, ev) => fb.updateDoc(fb.doc(db, 'games', code), { events: fb.arrayUnion(ev), updatedAt: fb.serverTimestamp() });
export const onlinePing = code => fb.updateDoc(fb.doc(db, 'games', code), { updatedAt: fb.serverTimestamp() });
export const onlineClose = code => fb.updateDoc(fb.doc(db, 'games', code), { status: 'closed', updatedAt: fb.serverTimestamp() });
export const onlineWatch = (code, cb) => fb.onSnapshot(fb.doc(db, 'games', code), s => cb(s.exists() ? s.data() : null), err => cb(null, err));

// ---------- shared account button (homepage + games) ----------
const G_LOGO = '<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';
const A_LOGO = '<svg width="16" height="18" viewBox="0 0 384 512" aria-hidden="true"><path fill="currentColor" d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z"/></svg>';
const CSS = `
.hf-form{display:flex;flex-direction:column;gap:8px;min-width:250px}
.hf-form .hf-ftitle{font-weight:700;font-size:15px}
.hf-form input{font:inherit;font-size:14px;padding:9px 11px;border-radius:9px;border:1px solid #4a4238;background:#16130f;color:#f1e9dc;outline:none}
.hf-form input:focus{border-color:#e9b949}
.hf-form .hf-go{font:inherit;font-weight:700;padding:9px;border-radius:9px;border:0;background:#e9b949;color:#1d1a15;cursor:pointer}
.hf-form .hf-go:disabled{opacity:.6}
.hf-form .hf-link{font:inherit;font-size:13px;background:none;border:0;color:#cfc4b2;cursor:pointer;text-decoration:underline;padding:2px}
.hf-form .hf-g{display:flex;align-items:center;justify-content:center;gap:6px;text-decoration:none;opacity:.85}
.hf-form .hf-g svg{width:14px;height:14px}
.hf-form .hf-err{color:#ffb4a6;font-size:13px}
.hf-form .hf-em{word-break:normal;overflow-wrap:break-word}
.hf-abtn{display:inline-flex;align-items:center;gap:10px;background:#000;color:#fff;border:1px solid #000;border-radius:20px;padding:7px 14px 7px 12px;font:500 14px -apple-system,Inter,system-ui,sans-serif;cursor:pointer;white-space:nowrap}
.hf-abtn:hover{background:#1a1a1a}
.hf-menu .hf-wide{width:100%;justify-content:center;margin-top:8px;border-radius:20px;padding:9px 14px}
.hf-menu .hf-gbtn.hf-wide{background:#fff;color:#1f1f1f;border:1px solid #dadce0}.hf-menu .hf-gbtn.hf-wide:hover{background:#f7f8f8}
.hf-menu .hf-abtn.hf-wide{background:#000;color:#fff;border:1px solid #444}
.hf-pick .hf-em{word-break:normal}
.hf-acct{position:relative;font:600 14px Inter,system-ui,-apple-system,"Segoe UI",sans-serif}
.hf-gbtn{display:inline-flex;align-items:center;gap:10px;background:#fff;color:#1f1f1f;border:1px solid #dadce0;border-radius:20px;padding:7px 14px 7px 10px;font:500 14px Roboto,Inter,system-ui,sans-serif;cursor:pointer;white-space:nowrap}
.hf-gbtn:hover{background:#f7f8f8}.hf-gbtn:disabled{opacity:.6;cursor:default}
.hf-me{display:inline-flex;align-items:center;gap:8px;background:#2d261e;border:1px solid #3a3127;color:#f1e9dc;border-radius:22px;padding:4px 12px 4px 4px;cursor:pointer}
.hf-me img,.hf-me .hf-ini{width:28px;height:28px;border-radius:50%;display:block}
.hf-me .hf-ini{background:#6b5a3e;display:flex;align-items:center;justify-content:center;font-size:13px}
.hf-menu{position:absolute;right:0;top:calc(100% + 6px);min-width:230px;background:#211c16;border:1px solid #3a3127;border-radius:12px;padding:12px;box-shadow:0 14px 40px rgba(0,0,0,.5);z-index:200;color:#f1e9dc}
.hf-menu[hidden]{display:none}
.hf-menu .hf-em{color:#a99c88;font-weight:500;font-size:12px;margin:2px 0 10px;word-break:break-all}
.hf-menu .hf-row{display:flex;justify-content:space-between;font-weight:500;font-size:13px;padding:4px 0;color:#cfc4b2}
.hf-menu .hf-row b{color:#f1e9dc}
.hf-menu button{width:100%;margin-top:10px;background:#2d261e;border:1px solid #3a3127;color:#f1e9dc;border-radius:8px;padding:8px;font-weight:600;font-size:13px;font-family:inherit;cursor:pointer}
.hf-menu button:hover{background:#3a3126}
.hf-note{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);background:#211c16;border:1px solid #3a3127;color:#f1e9dc;border-radius:12px;padding:12px 16px;max-width:min(92vw,420px);font:500 14px/1.45 Inter,system-ui,sans-serif;box-shadow:0 14px 40px rgba(0,0,0,.5);z-index:300}`;
function note(msg) {
  const n = document.createElement('div'); n.className = 'hf-note'; n.textContent = msg;
  document.body.appendChild(n); setTimeout(() => n.remove(), 5000);
}
const MSG = {
  'not-configured': "Google sign-in isn't set up on this site yet. You can still play, but progress only saves when you're signed in.",
  offline: "You're offline. Sign in when you're back online.",
  unavailable: "Sign-in couldn't load right now. You can still play, but progress only saves when you're signed in.",
  'unauthorized-domain': "This website isn't on the sign-in allow list yet (Firebase → Authentication → Settings → Authorized domains).",
  'apple-off': "Sign in with Apple isn't switched on for this site yet. Use Google for now.",
  'other-provider': "That email already uses a different sign-in. Try the other button (Google or Apple).",
  'bad-name': "Usernames are 3–16 letters, numbers or _ (no spaces).",
  'short-pass': "Passwords need at least 6 characters.",
  'name-taken': "That username is taken. Try another one, or sign in if it's yours.",
  'bad-login': "Wrong username or password.",
  'taken-login': "That username is taken. If it's your account, check your password.",
  'too-many': "Too many tries. Wait a minute and try again.",
  error: "Sign-in didn't work. Please try again."
};
export const authMsg = r => MSG[r] || MSG.error;
const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Mount the account button into `el`. `extra()` can return [label, value] rows for the menu.
export function mountAccount(el, extra) {
  if (!document.getElementById('hf-acct-css')) {
    const st = document.createElement('style'); st.id = 'hf-acct-css'; st.textContent = CSS; document.head.appendChild(st);
  }
  el.classList.add('hf-acct');
  let open = false, mode = 'in', err = '', busy = false;
  const draft = { u: '' };
  document.addEventListener('hf:signin', () => { if (!el.offsetParent || el.getBoundingClientRect().width === 0) return; open = true; err = ''; draw(); });
  const draw = () => {
    if (!state.user || state.user.anon) {
      const dis = state.ready ? '' : 'disabled';
      if (!APPLE_SIGNIN) {
        el.innerHTML = `<button class="hf-gbtn hf-in" type="button" aria-haspopup="true" ${dis}>Sign in</button>
          <form class="hf-menu hf-pick hf-form" ${open ? '' : 'hidden'} autocomplete="on">
            <div class="hf-ftitle">${mode === 'create' ? 'Create an account' : 'Sign in'}</div>
            <div class="hf-em">${mode === 'create' ? 'Pick a username and password to save your progress. Remember them: there\'s no email to reset it.' : 'Use your username and password.'}</div>
            <input name="username" placeholder="Username" autocomplete="username" maxlength="16" autocapitalize="off" spellcheck="false" value="${esc(draft.u)}">
            <input name="password" type="password" placeholder="Password (6+ characters)" autocomplete="${mode === 'create' ? 'new-password' : 'current-password'}" value="">
            <div class="hf-err" ${err ? '' : 'hidden'}>${esc(err)}</div>
            <button type="submit" class="hf-go" ${busy ? 'disabled' : ''}>${busy ? 'One moment…' : mode === 'create' ? 'Create account' : 'Sign in'}</button>
            <button type="button" class="hf-link" data-sw>${mode === 'create' ? 'Already have an account? Sign in' : 'New here? Create an account'}</button>
            <button type="button" class="hf-link hf-g" data-g>${G_LOGO}<span>Use Google instead</span></button>
          </form>`;
        el.querySelector('.hf-in').onclick = e => { e.stopPropagation(); open = !open; err = ''; draw(); if (open) setTimeout(() => el.querySelector('input[name=username]')?.focus(), 0); };
        const f = el.querySelector('form');
        f.onclick = e => e.stopPropagation();
        f.querySelector('[data-sw]').onclick = () => { draft.u = f.username.value; mode = mode === 'create' ? 'in' : 'create'; err = ''; draw(); };
        f.querySelector('[data-g]').onclick = async () => { open = false; draw(); const r = await signIn('google'); if (MSG[r]) note(MSG[r]); };
        f.onsubmit = async e => {
          e.preventDefault(); if (busy) return;
          draft.u = f.username.value; busy = true; err = ''; draw();
          const r = await signInUser(f.username.value || draft.u, e.target.password ? e.target.password.value : '', mode === 'create').catch(() => 'error');
          busy = false;
          if (r === 'ok') { open = false; err = ''; draft.u = ''; } else err = MSG[r] || MSG.error;
          draw();
        };
        return;
      }
      el.innerHTML = `<button class="hf-gbtn hf-in" type="button" aria-haspopup="true" ${dis}>Sign in</button>
        <div class="hf-menu hf-pick" ${open ? '' : 'hidden'}><div class="hf-em">Keep your rating and progress on every device</div>
        <button type="button" class="hf-gbtn hf-wide" data-m="google">${G_LOGO}<span>Continue with Google</span></button>
        <button type="button" class="hf-abtn hf-wide" data-m="apple">${A_LOGO}<span>Continue with Apple</span></button></div>`;
      el.querySelector('.hf-in').onclick = e => { e.stopPropagation(); open = !open; draw(); };
      el.querySelectorAll('[data-m]').forEach(b => b.onclick = async () => {
        open = false; draw(); const r = await signIn(b.dataset.m); if (MSG[r]) note(MSG[r]);
      });
      return;
    }
    const u = state.user, first = esc(u.name.split(' ')[0]);
    const rows = (extra ? extra() : []).map(([k, v]) => `<div class="hf-row"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');
    el.innerHTML = `<button class="hf-me" type="button" aria-haspopup="true">${u.photo ? `<img src="${esc(u.photo)}" alt="" referrerpolicy="no-referrer">` : `<span class="hf-ini">${first[0] || '?'}</span>`}<span>${first}</span></button>
      <div class="hf-menu" ${open ? '' : 'hidden'}><div>${esc(u.name)}</div><div class="hf-em">${esc(u.email)}</div>${rows}<button type="button" class="hf-out">Sign out</button></div>`;
    el.querySelector('.hf-me').onclick = e => { e.stopPropagation(); open = !open; draw(); };
    el.querySelector('.hf-out').onclick = async () => { open = false; await signOut(); };
  };
  document.addEventListener('click', e => { if (open && !el.contains(e.target)) { open = false; draw(); } });
  onAuth(draw);
  return { redraw: draw };
}

init();
cfRestore();
