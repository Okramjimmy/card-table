// Card Table — Cloudflare Worker (API) + static assets (public/) + D1 database.

const MAX_PLAYERS = 12;
const SUIT_SYM = { S: '♠', H: '♥', D: '♦', C: '♣' };
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SESSION_MS = 10 * 365 * 24 * 3600 * 1000; // stays logged in until the user logs out

/* ---------- helpers ---------- */
class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}
const bad = (msg, status = 400) => { throw new HttpError(status, msg); };
const needTurn = (t, user) => {
  if (t.turns && t.turn_user_id && t.turn_user_id !== user.id) bad("It's not your turn", 409);
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
const int = (v, min, max, def) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
const readBody = async (req) => { try { return (await req.json()) || {}; } catch { return {}; } };
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/* ---------- crypto ---------- */
const enc = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
const randHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function pbkdf2(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: unhex(saltHex), iterations: 100000 }, key, 256);
  return hex(bits);
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/* ---------- shuffling ----------
   Fisher–Yates driven by crypto.getRandomValues, with rejection sampling so
   every index is drawn without modulo bias. All 52·n! orderings are equally likely.
   The shuffled order is stored server-side; players never see cards they don't hold. */
function randInt(n) {
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  do { crypto.getRandomValues(buf); } while (buf[0] >= limit);
  return buf[0] % n;
}
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
function buildDeck(decks, jokers) {
  const d = [];
  for (let k = 0; k < decks; k++) {
    for (const s of 'SHDC') for (const r of RANKS) d.push(r + s);
    if (jokers) d.push('JKR', 'JKB');
  }
  return shuffle(d);
}
const pretty = (c) => (c.startsWith('JK') ? 'Joker' : c.slice(0, -1) + SUIT_SYM[c.slice(-1)]);

/* ---------- db statements ---------- */
const insertDeck = (env, tid, round, deck) =>
  // values are server-generated (ints + validated card codes), never user input
  env.DB.prepare(
    `INSERT INTO game_cards (table_id, round, pos, card) VALUES ` +
      deck.map((c, i) => `(${tid | 0},${round | 0},${i},'${c}')`).join(','));

const insertEvent = (env, tid, round, uid, type, text) =>
  env.DB.prepare('INSERT INTO events (table_id, round, user_id, type, text, created_at) VALUES (?,?,?,?,?,?)')
    .bind(tid, round, uid, type, text, Date.now());

const drawStmt = (env, t, uid, n, now) =>
  env.DB.prepare(
    `UPDATE game_cards SET owner_id=?, state='hand', moved_at=?
     WHERE table_id=? AND round=? AND state='deck' AND pos IN (
       SELECT pos FROM game_cards WHERE table_id=? AND round=? AND state='deck' ORDER BY pos LIMIT ?)
     RETURNING pos, card`).bind(uid, now, t.id, t.round, t.id, t.round, n);

const deckLeft = async (env, t) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM game_cards WHERE table_id=? AND round=? AND state='deck'`)
    .bind(t.id, t.round).first()).n;

/* ---------- entry ---------- */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await route(request, env, url);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'Server error' }, 500);
    }
  },
};

async function route(req, env, url) {
  const m = req.method, p = url.pathname;

  if (m === 'POST' && p === '/api/register') return register(env, await readBody(req));
  if (m === 'POST' && p === '/api/login') return login(env, await readBody(req));

  const user = await authenticate(req, env);

  if (m === 'POST' && p === '/api/logout') {
    const tok = (req.headers.get('authorization') || '').slice(7);
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha256(tok)).run();
    return json({ ok: true });
  }
  if (m === 'GET' && p === '/api/me') return json({ user });
  if (m === 'GET' && p === '/api/users/search') return searchUsers(env, url.searchParams.get('q') || '');
  if (m === 'GET' && p === '/api/tables') return listTables(env, user);
  if (m === 'POST' && p === '/api/tables') return createTable(env, user, await readBody(req));

  const mt = p.match(/^\/api\/tables\/(\d+)(?:\/([a-z]+)(?:\/(\d+))?)?$/);
  if (!mt) bad('Not found', 404);
  const tid = Number(mt[1]), action = mt[2] || '', sub = mt[3] ? Number(mt[3]) : null;
  const t = await loadTable(env, tid, user);

  if (m === 'GET' && !action) return tableState(env, user, t, url.searchParams);

  const b = await readBody(req);
  const needHost = () => { if (t.host_id !== user.id) bad('Only the host can do that', 403); };
  const needOpen = () => { if (t.status !== 'open') bad('This session has ended'); };

  if (m === 'POST' && action === 'messages') return postMessage(env, user, t, b);

  if (m === 'POST' && action === 'draw') { needOpen(); return draw(env, user, t, b); }
  if (m === 'POST' && action === 'play') { needOpen(); return playCard(env, user, t, b); }
  if (m === 'POST' && action === 'takeback') { needOpen(); return takeBack(env, user, t, b); }
  if (m === 'POST' && action === 'pickup') { needOpen(); return pickup(env, user, t); }
  if (m === 'POST' && action === 'endturn') { needOpen(); return endTurn(env, user, t, b); }

  if (m === 'POST' && action === 'players') { needHost(); needOpen(); return addPlayer(env, user, t, b); }
  if (m === 'DELETE' && action === 'players' && sub) { needHost(); needOpen(); return removePlayer(env, user, t, sub); }
  if (m === 'POST' && action === 'deal') { needHost(); needOpen(); return deal(env, user, t, b); }
  if (m === 'POST' && action === 'shuffle') { needHost(); needOpen(); return reshuffle(env, user, t); }
  if (m === 'POST' && action === 'clear') { needHost(); needOpen(); return clearTable(env, user, t); }
  if (m === 'POST' && action === 'settings') { needHost(); needOpen(); return settings(env, user, t, b); }
  if (m === 'POST' && action === 'close') { needHost(); needOpen(); return closeTable(env, user, t); }

  bad('Not found', 404);
}

/* ---------- auth ---------- */
async function createSession(env, userId) {
  const token = randHex(32), now = Date.now();
  await env.DB.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)')
    .bind(await sha256(token), userId, now, now + SESSION_MS).run();
  return token;
}

async function authenticate(req, env) {
  const h = req.headers.get('authorization') || '';
  if (!h.startsWith('Bearer ')) bad('Please log in', 401);
  const u = await env.DB.prepare(
    `SELECT u.id, u.username, u.name FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash=? AND s.expires_at>?`).bind(await sha256(h.slice(7)), Date.now()).first();
  if (!u) bad('Session expired, please log in', 401);
  return u;
}

async function register(env, b) {
  const username = String(b.username || '').trim();
  const password = String(b.password || '');
  const name = String(b.name || '').trim().slice(0, 30) || username;
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) bad('Username: 3–20 letters, numbers or _');
  if (password.length < 6 || password.length > 100) bad('Password must be at least 6 characters');
  const salt = randHex(16);
  const hash = await pbkdf2(password, salt);
  let res;
  try {
    res = await env.DB.prepare('INSERT INTO users (username, name, pass_hash, salt, created_at) VALUES (?,?,?,?,?)')
      .bind(username, name, hash, salt, Date.now()).run();
  } catch (e) {
    if (String(e).includes('UNIQUE')) bad('That username is taken', 409);
    throw e;
  }
  const id = res.meta.last_row_id;
  return json({ token: await createSession(env, id), user: { id, username, name } });
}

async function login(env, b) {
  const username = String(b.username || '').trim();
  const u = await env.DB.prepare('SELECT * FROM users WHERE username=?').bind(username).first();
  const hash = await pbkdf2(String(b.password || ''), u ? u.salt : '00'.repeat(16));
  if (!u || !safeEqual(hash, u.pass_hash)) bad('Wrong username or password', 401);
  return json({ token: await createSession(env, u.id), user: { id: u.id, username: u.username, name: u.name } });
}

async function searchUsers(env, q) {
  q = q.trim().slice(0, 20);
  if (!q) return json({ users: [] });
  const like = q.replace(/[\\%_]/g, '\\$&') + '%';
  const { results } = await env.DB.prepare(
    `SELECT username, name FROM users WHERE username LIKE ? ESCAPE '\\' ORDER BY username LIMIT 8`).bind(like).all();
  return json({ users: results });
}

/* ---------- tables ---------- */
async function loadTable(env, id, user) {
  const t = await env.DB.prepare('SELECT * FROM tables WHERE id=?').bind(id).first();
  if (!t) bad('Table not found', 404);
  const mem = await env.DB.prepare('SELECT 1 AS x FROM table_players WHERE table_id=? AND user_id=?').bind(id, user.id).first();
  if (!mem) bad('You are not at this table', 403);
  return t;
}

async function listTables(env, user) {
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.name, t.status, t.round, t.host_id, h.name AS host_name, t.created_at,
            (SELECT COUNT(*) FROM table_players WHERE table_id=t.id) AS players
     FROM tables t
     JOIN table_players tp ON tp.table_id=t.id AND tp.user_id=?
     JOIN users h ON h.id=t.host_id
     ORDER BY t.id DESC LIMIT 100`).bind(user.id).all();
  return json({ tables: results });
}

async function createTable(env, user, b) {
  const name = String(b.name || '').trim().slice(0, 40) || `${user.name}'s table`;
  const now = Date.now();
  const r = await env.DB.prepare(
    'INSERT INTO tables (name, host_id, decks, jokers, round, created_at, turn_user_id) VALUES (?,?,1,0,1,?,?)')
    .bind(name, user.id, now, user.id).run();
  const id = r.meta.last_row_id;
  const deck = buildDeck(1, 0);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO table_players (table_id, user_id, joined_at) VALUES (?,?,?)').bind(id, user.id, now),
    insertDeck(env, id, 1, deck),
    insertEvent(env, id, 1, user.id, 'create', `${user.name} opened the table · 52 cards shuffled`),
  ]);
  return json({ id });
}

async function tableState(env, user, t, q) {
  const since = int(q.get('since'), 0, 1e12, 0);
  const esince = int(q.get('esince'), 0, 1e12, 0);
  const [players, hand, pile, counts, msgs, evs, host] = await env.DB.batch([
    env.DB.prepare(
      `SELECT u.id, u.username, u.name,
         (SELECT COUNT(*) FROM game_cards g WHERE g.table_id=? AND g.round=? AND g.owner_id=u.id AND g.state='hand') AS hand_count
       FROM table_players tp JOIN users u ON u.id=tp.user_id WHERE tp.table_id=? ORDER BY tp.joined_at`)
      .bind(t.id, t.round, t.id),
    env.DB.prepare(
      `SELECT pos, card FROM game_cards WHERE table_id=? AND round=? AND owner_id=? AND state='hand' ORDER BY moved_at, pos`)
      .bind(t.id, t.round, user.id),
    env.DB.prepare(
      `SELECT g.pos, g.card, g.owner_id, u.name FROM game_cards g JOIN users u ON u.id=g.owner_id
       WHERE g.table_id=? AND g.round=? AND g.state='table' ORDER BY g.moved_at, g.pos`).bind(t.id, t.round),
    env.DB.prepare(
      `SELECT COUNT(*) AS total, SUM(state='deck') AS deck FROM game_cards WHERE table_id=? AND round=?`).bind(t.id, t.round),
    env.DB.prepare(
      `SELECT * FROM (SELECT m.id, m.user_id, u.name, m.body, m.created_at FROM messages m
         JOIN users u ON u.id=m.user_id WHERE m.table_id=? AND m.id>? ORDER BY m.id DESC LIMIT 100) ORDER BY id`)
      .bind(t.id, since),
    env.DB.prepare(
      `SELECT * FROM (SELECT id, type, user_id, text, round, created_at FROM events
         WHERE table_id=? AND id>? ORDER BY id DESC LIMIT 100) ORDER BY id`).bind(t.id, esince),
    env.DB.prepare('SELECT name FROM users WHERE id=?').bind(t.host_id),
  ]);
  const c = counts.results[0];
  return json({
    me: { id: user.id },
    table: {
      id: t.id, name: t.name, status: t.status, host_id: t.host_id, host_name: host.results[0]?.name,
      allow_draw: !!t.allow_draw, turns: !!t.turns, turn_user_id: t.turn_user_id, round: t.round,
      deck_total: c.total, deck_left: c.deck || 0, created_at: t.created_at,
    },
    players: players.results,
    hand: hand.results,
    pile: pile.results,
    messages: msgs.results,
    events: evs.results,
  });
}

/* ---------- player management (host) ---------- */
async function addPlayer(env, user, t, b) {
  const username = String(b.username || '').trim().replace(/^@/, '');
  const u = await env.DB.prepare('SELECT id, name FROM users WHERE username=?').bind(username).first();
  if (!u) bad('No user with that username', 404);
  const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM table_players WHERE table_id=?').bind(t.id).first()).n;
  if (n >= MAX_PLAYERS) bad(`Max ${MAX_PLAYERS} players per table`);
  const dup = await env.DB.prepare('SELECT 1 AS x FROM table_players WHERE table_id=? AND user_id=?').bind(t.id, u.id).first();
  if (dup) bad('Already at the table', 409);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO table_players (table_id, user_id, joined_at) VALUES (?,?,?)').bind(t.id, u.id, Date.now()),
    insertEvent(env, t.id, t.round, user.id, 'join', `${user.name} added ${u.name} to the table`),
  ]);
  return json({ ok: true });
}

async function removePlayer(env, user, t, uid) {
  if (uid === t.host_id) bad("The host can't leave their own table");
  const u = await env.DB.prepare(
    'SELECT u.name FROM table_players tp JOIN users u ON u.id=tp.user_id WHERE tp.table_id=? AND tp.user_id=?')
    .bind(t.id, uid).first();
  if (!u) bad('Player not found', 404);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM table_players WHERE table_id=? AND user_id=?').bind(t.id, uid),
    env.DB.prepare('UPDATE tables SET turn_user_id=host_id WHERE id=? AND turn_user_id=?').bind(t.id, uid),
    env.DB.prepare(`UPDATE game_cards SET state='discard', moved_at=? WHERE table_id=? AND round=? AND owner_id=? AND state='hand'`)
      .bind(Date.now(), t.id, t.round, uid),
    insertEvent(env, t.id, t.round, user.id, 'leave', `${user.name} removed ${u.name} (their hand was discarded)`),
  ]);
  return json({ ok: true });
}

async function settings(env, user, t, b) {
  const sets = [], vals = [], notes = [];
  if ('allow_draw' in b) {
    sets.push('allow_draw=?'); vals.push(b.allow_draw ? 1 : 0);
    notes.push(b.allow_draw ? 'Players can now draw cards themselves' : 'Self-draw turned off — only the host deals');
  }
  if ('turns' in b) {
    sets.push('turns=?'); vals.push(b.turns ? 1 : 0);
    if (b.turns && !t.turn_user_id) { sets.push('turn_user_id=?'); vals.push(t.host_id); }
    notes.push(b.turns ? 'Turn-based play is on' : 'Turn-based play is off — anyone can act');
  }
  if (!sets.length) bad('Nothing to change');
  await env.DB.batch([
    env.DB.prepare(`UPDATE tables SET ${sets.join(', ')} WHERE id=?`).bind(...vals, t.id),
    insertEvent(env, t.id, t.round, user.id, 'settings', notes.join(' · ')),
  ]);
  return json({ ok: true });
}

async function closeTable(env, user, t) {
  await env.DB.batch([
    env.DB.prepare(`UPDATE tables SET status='closed', closed_at=? WHERE id=?`).bind(Date.now(), t.id),
    insertEvent(env, t.id, t.round, user.id, 'close', `${user.name} ended the session`),
  ]);
  return json({ ok: true });
}

/* ---------- dealing ---------- */
async function reshuffle(env, user, t) {
  const round = t.round + 1;
  const deck = buildDeck(1, 0); // one standard 52-card deck — no jokers, no duplicates
  const res = await env.DB.batch([
    env.DB.prepare('UPDATE tables SET round=?, decks=1, jokers=0, turn_user_id=host_id WHERE id=? AND round=?').bind(round, t.id, t.round),
    insertDeck(env, t.id, round, deck),
    insertEvent(env, t.id, round, user.id, 'shuffle', `${user.name} shuffled a fresh 52-card deck · round ${round}`),
  ]);
  return json({ round, changes: res[0].meta.changes });
}

async function deal(env, user, t, b) {
  const count = int(b.count, 1, 54, 1);
  const ids = [...new Set((Array.isArray(b.user_ids) ? b.user_ids : []).map(Number))].filter(Boolean);
  if (!ids.length) bad('Select at least one player');
  const { results: players } = await env.DB.prepare(
    'SELECT u.id, u.name FROM table_players tp JOIN users u ON u.id=tp.user_id WHERE tp.table_id=?').bind(t.id).all();
  const byId = new Map(players.map((p) => [p.id, p]));
  for (const id of ids) if (!byId.has(id)) bad('Player is not at this table');
  const left = await deckLeft(env, t);
  const need = count * ids.length;
  if (need > left) bad(`Only ${plural(left, 'card')} left in the deck (need ${need})`);
  const now = Date.now();
  const res = await env.DB.batch(ids.map((id) => drawStmt(env, t, id, count, now)));
  const got = res.reduce((a, r) => a + r.results.length, 0);
  const names = ids.map((id) => byId.get(id).name).join(', ');
  await insertEvent(env, t.id, t.round, user.id, 'deal',
    `${user.name} dealt ${plural(count, 'card')} each to ${names} (${got} total)`).run();
  return json({ dealt: got });
}

async function draw(env, user, t, b) {
  needTurn(t, user);
  if (!t.allow_draw && t.host_id !== user.id) bad('The host has turned off self-draw');
  const want = int(b.count, 1, 54, 1);
  const left = await deckLeft(env, t);
  if (left < 1) bad('The deck is empty');
  const { results } = await drawStmt(env, t, user.id, Math.min(want, left), Date.now()).all();
  if (!results.length) bad('The deck is empty');
  await insertEvent(env, t.id, t.round, user.id, 'draw', `${user.name} drew ${plural(results.length, 'card')}`).run();
  return json({ cards: results.sort((a, b) => a.pos - b.pos) });
}

async function playCard(env, user, t, b) {
  needTurn(t, user);
  // one card ({pos}) or several ({positions}) — played in the order given; the last one becomes the "latest" card
  let list = Array.isArray(b.positions) ? b.positions : [b.pos];
  list = [...new Set(list.map(Number))].filter((n) => Number.isInteger(n) && n >= 0).slice(0, 54);
  if (!list.length) bad('Select a card first');
  const ins = list.join(','); // validated integers only
  const { results } = await env.DB.prepare(
    `SELECT pos, card FROM game_cards WHERE table_id=? AND round=? AND owner_id=? AND state='hand' AND pos IN (${ins})`)
    .bind(t.id, t.round, user.id).all();
  if (results.length !== list.length) bad('Some of those cards are not in your hand');
  const byPos = new Map(results.map((r) => [r.pos, r.card]));
  const order = list.map((pos, i) => `WHEN ${pos} THEN ${i}`).join(' ');
  await env.DB.prepare(
    `UPDATE game_cards SET state='table', moved_at=${Date.now()} + CASE pos ${order} END
     WHERE table_id=? AND round=? AND owner_id=? AND state='hand' AND pos IN (${ins})`)
    .bind(t.id, t.round, user.id).run();
  const names = list.map((p) => pretty(byPos.get(p))).join(', ');
  await insertEvent(env, t.id, t.round, user.id, 'play', `${user.name} played ${names}`).run();
  return json({ ok: true, played: list.length });
}

async function pickup(env, user, t) {
  needTurn(t, user);
  if (!t.allow_draw && t.host_id !== user.id) bad('The host has turned off self-draw');
  const r = await env.DB.prepare(
    `UPDATE game_cards SET owner_id=?, state='hand', moved_at=?
     WHERE table_id=? AND round=? AND state='table' AND pos = (
       SELECT pos FROM game_cards WHERE table_id=? AND round=? AND state='table' ORDER BY moved_at DESC, pos DESC LIMIT 1)
     RETURNING card`).bind(user.id, Date.now(), t.id, t.round, t.id, t.round).first();
  if (!r) bad('Nothing on the table to pick up');
  await insertEvent(env, t.id, t.round, user.id, 'pickup', `${user.name} picked up ${pretty(r.card)} from the table`).run();
  return json({ card: r.card });
}

async function takeBack(env, user, t, b) {
  needTurn(t, user);
  const pos = int(b.pos, 0, 1e6, -1);
  const r = await env.DB.prepare(
    `UPDATE game_cards SET state='hand', moved_at=? WHERE table_id=? AND round=? AND pos=? AND owner_id=? AND state='table' RETURNING card`)
    .bind(Date.now(), t.id, t.round, pos, user.id).first();
  if (!r) bad('That card is not yours on the table');
  await insertEvent(env, t.id, t.round, user.id, 'takeback', `${user.name} took back ${pretty(r.card)}`).run();
  return json({ ok: true });
}

async function clearTable(env, user, t) {
  const r = await env.DB.prepare(
    `UPDATE game_cards SET state='discard', moved_at=? WHERE table_id=? AND round=? AND state='table'`)
    .bind(Date.now(), t.id, t.round).run();
  await insertEvent(env, t.id, t.round, user.id, 'clear',
    `${user.name} cleared the table (${plural(r.meta.changes, 'card')})`).run();
  return json({ cleared: r.meta.changes });
}

async function endTurn(env, user, t, b) {
  if (!t.turns) bad('Turn-based play is off');
  const { results: pl } = await env.DB.prepare(
    'SELECT u.id, u.name FROM table_players tp JOIN users u ON u.id=tp.user_id WHERE tp.table_id=? ORDER BY tp.joined_at, u.id')
    .bind(t.id).all();
  const isHost = t.host_id === user.id;
  const cur = pl.find((p) => p.id === t.turn_user_id);
  let target, text;
  if (b.user_id) {
    if (!isHost) bad('Only the host can give the turn', 403);
    target = pl.find((p) => p.id === Number(b.user_id));
    if (!target) bad('Player is not at this table');
    text = `${user.name} gave the turn to ${target.name}`;
  } else {
    if (cur && cur.id !== user.id && !isHost) bad("It's not your turn", 409);
    target = pl[(pl.findIndex((p) => p.id === t.turn_user_id) + 1) % pl.length];
    text = cur && cur.id !== user.id
      ? `${user.name} skipped ${cur.name}'s turn — ${target.name}'s turn`
      : `${user.name} ended their turn — ${target.name}'s turn`;
  }
  await env.DB.batch([
    env.DB.prepare('UPDATE tables SET turn_user_id=? WHERE id=?').bind(target.id, t.id),
    insertEvent(env, t.id, t.round, user.id, 'turn', text),
  ]);
  return json({ turn_user_id: target.id });
}

/* ---------- chat ---------- */
async function postMessage(env, user, t, b) {
  const body = String(b.body || '').trim().slice(0, 500);
  if (!body) bad('Message is empty');
  const r = await env.DB.prepare('INSERT INTO messages (table_id, user_id, body, created_at) VALUES (?,?,?,?)')
    .bind(t.id, user.id, body, Date.now()).run();
  return json({ id: r.meta.last_row_id });
}
