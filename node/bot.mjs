// Favourite Carry Weekly — live prediction-market bot for
// predicted-predictions-week-01 (Node 22, standard library only).
//
// One concept: near-certain favourite carry, bought once and held.
// The score is annualized MPPM(gamma=10) over eight UTC calendar-day
// splits, so one bad split costs far more than one good split pays.
// The venue fee on a prediction fill is 5% * p * (1-p) per share, which
// is ~1% of notional at p=0.80 but only ~0.2% at p=0.96: churn in
// mid-priced contracts bleeds fees, while a near-certain favourite is
// cheap to enter and its price mechanically drifts toward $1 as its
// end date approaches. So this bot buys tiny positions in many
// diversified 0.90-0.998 favourite-side contracts, once each, and then
// does almost nothing.
//
// Universe (picked once, then frozen in state): the venue lists only
// a few dozen prediction contracts, so the bot starts from its own
// instrument list and joins Polymarket books onto it. Favourite side
// only, mid 0.90-0.998, spread <= 0.02, 24h volume >= $2k, ending
// 2026-12-31 or later (theta inside the race window, no same-day
// sports binaries), book deep enough that a per-name order fills
// within 1c of the ask, at most 3 names per theme cluster (Cuba,
// Bitcoin, Middle East, ...) so one headline cannot flip the book.
// Names ending by late January come first, then cheapest carry.
//
// Sizing: 17 names x 1.3% of equity, 23% total cap. One market buy
// per name, tagged mf1.<commit8>.<n>. No rebalancing, no averaging
// down, no new names after the initial book is on (replacements only
// if an initial order is refused, and only before 2027-01-01T12:00Z).
// A name is sold only to lock a near-settlement mark (mid >= 0.995)
// or to cap a breakdown (mid <= 0.85). If equity falls 1.5% from the
// $100k start, no further buys are placed. Positions still open at
// the deadline are held for their mark rather than sold into spread
// plus fee.
//
// Env: CT_API_KEY, RACE_COMMIT8 (required); PREDICTED_API_URL,
// POLL_INTERVAL_SEC, BOT_STATE, BOT_LOG, ONCE (optional). No key in repo.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const PICKS = 17;
const PER_NAME_FRAC = 0.013;
const TOTAL_FRAC = 0.23;
const MIN_MID = 0.90;
const MAX_MID = 0.998;
const MAX_SPREAD = 0.02;
const MIN_VOLUME_24H = 2_000;
const MIN_BID_DEPTH = 1_000;
const MAX_SLIPPAGE = 0.01;
const CLUSTER_CAP = 3;
const END_MIN_MS = Date.parse('2026-12-31T00:00:00Z');
const END_MAX_MS = Date.parse('2028-12-31T00:00:00Z');
const LAST_BUY_MS = Date.parse('2027-01-01T12:00:00Z');
const LOCK_MID = 0.995;
const BREAKDOWN_MID = 0.85;
const EQUITY_FLOOR = 98_500;
const DEADLINE_MS = Date.parse('2027-01-02T23:47:00Z');

function need(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

function log(state, event, fields = {}) {
  const row = { at: new Date().toISOString(), event, ...fields };
  console.log(JSON.stringify(row));
  if (state.logPath) appendFileSync(state.logPath, `${JSON.stringify(row)}\n`);
}

async function fetchJson(url, init = {}, timeoutMs = 20_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

function api(state, path, init = {}) {
  return fetchJson(`${state.base}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${state.apiKey}`, ...(init.headers ?? {}) },
  });
}

// predicted.gg names a Polymarket side <SLUG>_YES.POLYMARKET (truncated
// with a hash tail past 64 chars); reproduce that naming to join venues.
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

// Theme clusters: one headline must not flip more than CLUSTER_CAP names.
const CLUSTERS = [
  ['cuba', /cuba|cuban|diaz-canel|daz-canel/],
  ['bitcoin', /bitcoin|btc/],
  ['ethereum', /ethereum|eth-/],
  ['mideast', /iran|israel|hezbollah|hamas|gaza/],
  ['france', /french|france|hollande|philippe|glucksmann/],
  ['nvidia', /jensen|nvidia/],
  ['musk', /elon|musk|tweets/],
  ['russia', /russia|ukraine|nato/],
  ['china', /china|taiwan/],
  ['nfl', /nfl|chiefs|broncos|seahawks|vikings|patriots|lions|super-bowl/],
  ['fed', /fed-|federal-reserve/],
  ['ai', /ai-model|openai|google-have|chatgpt|gemini/],
];
function clusterOf(slug) {
  for (const [name, re] of CLUSTERS) if (re.test(slug)) return name;
  return slug.split('-').slice(0, 3).join('-');
}

async function fetchBooks(tokens) {
  const books = new Map();
  for (let i = 0; i < tokens.length; i += 50) {
    const docs = await fetchJson('https://clob.polymarket.com/books', {
      method: 'POST',
      body: JSON.stringify(tokens.slice(i, i + 50).map((t) => ({ token_id: t }))),
    });
    for (const doc of docs) {
      const bids = (doc.bids ?? []).map((l) => [Number(l.price), Number(l.size)])
        .filter(([p, s]) => Number.isFinite(p) && Number.isFinite(s)).sort((a, b) => b[0] - a[0]);
      const asks = (doc.asks ?? []).map((l) => [Number(l.price), Number(l.size)])
        .filter(([p, s]) => Number.isFinite(p) && Number.isFinite(s)).sort((a, b) => a[0] - b[0]);
      if (!bids.length || !asks.length) continue;
      const bid = bids[0][0];
      const ask = asks[0][0];
      books.set(doc.asset_id, {
        bid, ask, mid: (bid + ask) / 2, spread: ask - bid,
        bidDepth: bids.filter(([p]) => p >= bid - 0.01).reduce((a, [p, s]) => a + p * s, 0),
        asks,
      });
    }
  }
  return books;
}

// Average price of buying `notional` walking the ask side; null if the
// book cannot fill it.
function avgBuyPrice(book, notional) {
  let needQty = notional / book.ask;
  let got = 0;
  let cost = 0;
  for (const [p, s] of book.asks) {
    const take = Math.min(s, needQty - got);
    got += take;
    cost += take * p;
    if (got >= needQty) break;
  }
  return got >= needQty ? cost / got : null;
}

async function pickUniverse(state, equity) {
  const perName = equity * PER_NAME_FRAC;
  // The venue lists only a few dozen prediction contracts, so start from
  // its own instrument list and join Polymarket books onto it, instead of
  // scanning Gamma and discovering most names are not listed here.
  const inst = await api(state, '/v1/instruments?asset_class=prediction&resolution_status=open&limit=500');
  const wanted = new Map((inst.items ?? [])
    .filter((i) => i.tradable && !i.close_only && i.asset_class === 'prediction')
    .map((i) => [i.symbol, i]));
  const candidates = [];
  for (let offset = 0; offset < 5000 && candidates.length < wanted.size; offset += 100) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    for (const m of markets) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (!wanted.has(symbol)) continue;
        candidates.push({
          slug: m.slug,
          symbol,
          token: tokens[i],
          volume: Number(m.volume24hr) || 0,
          endsAt: Date.parse(m.endDate),
          cluster: clusterOf(m.slug),
        });
      }
    }
    if (markets.length < 100) break;
  }
  const books = await fetchBooks(candidates.map((c) => c.token));
  const liquid = candidates
    .map((c) => ({ ...c, book: books.get(c.token) }))
    .filter((c) => c.book && c.book.mid >= MIN_MID && c.book.mid <= MAX_MID
      && c.book.spread <= MAX_SPREAD && c.book.bidDepth >= MIN_BID_DEPTH
      && c.volume >= MIN_VOLUME_24H
      && c.endsAt >= END_MIN_MS && c.endsAt <= END_MAX_MS)
    .map((c) => ({ ...c, avgPx: avgBuyPrice(c.book, perName) }))
    .filter((c) => c.avgPx !== null && c.avgPx <= c.book.ask + MAX_SLIPPAGE)
    // Theta inside the window first (ends by late January), then the
    // cheapest carry (lowest mid) first.
    .sort((a, b) => ((a.endsAt <= Date.parse('2027-01-28T00:00:00Z') ? 0 : 1)
      - (b.endsAt <= Date.parse('2027-01-28T00:00:00Z') ? 0 : 1))
      || (a.book.mid - b.book.mid));
  const picks = [];
  const perCluster = new Map();
  for (const c of liquid) {
    if (picks.length >= PICKS + 16) break;
    const n = perCluster.get(c.cluster) ?? 0;
    if (picks.length < PICKS && n >= CLUSTER_CAP) continue;
    picks.push(c);
    perCluster.set(c.cluster, n + 1);
  }
  state.candidates = picks.map((p) => ({
    symbol: p.symbol, token: p.token, slug: p.slug, cluster: p.cluster, endsAt: p.endsAt,
  }));
  for (const p of picks) state.tokens[p.symbol] = p.token;
  log(state, 'picked', {
    picks: picks.slice(0, PICKS).map((p) => `${p.slug}@${p.book.mid.toFixed(3)}`),
    reserves: Math.max(0, picks.length - PICKS),
  });
}

function save(state) {
  if (!state.statePath) return;
  const { seq, candidates, tokens, bought, sold, ordersPlaced } = state;
  writeFileSync(state.statePath, JSON.stringify(
    { seq, candidates, tokens, bought, sold, ordersPlaced }, null, 2));
}

function load(state) {
  if (!state.statePath || !existsSync(state.statePath)) return;
  try {
    Object.assign(state, JSON.parse(readFileSync(state.statePath, 'utf8')));
    log(state, 'state_loaded', { seq: state.seq, bought: state.bought?.length ?? 0 });
  } catch (err) {
    log(state, 'state_load_failed', { message: err.message });
  }
}

async function placeOrder(state, order) {
  state.seq += 1;
  state.ordersPlaced += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  save(state); // persist the counter before the order leaves the machine
  const accepted = await api(state, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', ...order }),
  });
  log(state, 'order', {
    id: clientOrderId, symbol: order.symbol, side: order.side,
    notional: order.notional ?? null, qty: order.qty ?? null,
    status: accepted.order?.status ?? 'accepted',
    filled_qty: accepted.order?.filled_qty ?? null,
    avg_fill_price: accepted.order?.avg_fill_price ?? null,
    fees: accepted.order?.fees ?? null,
  });
  return accepted;
}

async function step(state) {
  const [account, posList] = await Promise.all([api(state, '/v1/account'), api(state, '/v1/positions')]);
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map((posList.items ?? [])
    .filter((p) => Number(p.qty) > 0)
    .map((p) => [String(p.symbol), { qty: Number(p.qty), qtyText: String(p.qty) }]));

  if (!state.candidates.length) {
    await pickUniverse(state, equity);
    save(state);
  }

  // Books for everything we hold or might still buy.
  const symbols = [...new Set([...positions.keys(), ...state.candidates.map((c) => c.symbol)])]
    .filter((s) => state.tokens[s]);
  const books = await fetchBooks(symbols.map((s) => state.tokens[s]));
  const bookOf = (s) => books.get(state.tokens[s]);

  let traded = 0;
  // Exits first: lock near-settlement, cap breakdowns. Nothing else sells.
  for (const [symbol, pos] of positions) {
    const book = bookOf(symbol);
    if (!book || state.sold.includes(symbol)) continue;
    if (book.mid >= LOCK_MID || book.mid <= BREAKDOWN_MID) {
      try {
        state.sold.push(symbol);
        save(state);
        await placeOrder(state, { symbol, side: 'sell', type: 'market', qty: pos.qtyText });
        traded += 1;
        log(state, 'exit', { symbol, mid: book.mid, reason: book.mid >= LOCK_MID ? 'lock' : 'breakdown' });
      } catch (err) {
        log(state, 'order_refused', { symbol, message: err.message });
      }
    }
  }

  // Entries: fill the book once, 1.5% a name, 21% total, then stop.
  const heldValue = [...positions.entries()]
    .reduce((a, [s, p]) => a + p.qty * (bookOf(s)?.mid ?? 0), 0);
  const mayBuy = Date.now() < Math.min(LAST_BUY_MS, DEADLINE_MS) && equity >= EQUITY_FLOOR;
  if (mayBuy && state.bought.length < PICKS) {
    for (const c of state.candidates) {
      if (state.bought.length >= PICKS) break;
      if (state.bought.includes(c.symbol) || positions.has(c.symbol)) continue;
      const book = bookOf(c.symbol);
      if (!book || book.mid < MIN_MID || book.mid > MAX_MID || book.spread > MAX_SPREAD) continue;
      const notional = Math.min(equity * PER_NAME_FRAC, equity * TOTAL_FRAC - heldValue);
      if (notional < 100) break;
      try {
        state.bought.push(c.symbol);
        save(state); // never buy the same name twice, even after a crash
        await placeOrder(state, {
          symbol: c.symbol, side: 'buy', type: 'market', notional: notional.toFixed(2),
        });
        traded += 1;
      } catch (err) {
        log(state, 'order_refused', { symbol: c.symbol, message: err.message });
      }
    }
  }
  save(state);
  log(state, 'cycle', {
    equity: Math.round(equity), positions: positions.size,
    bought: state.bought.length, sold: state.sold.length, traded,
  });
}

async function main() {
  const commit8 = need('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const state = {
    base: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: need('CT_API_KEY'),
    commit8,
    pollSec: Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 600),
    statePath: process.env.BOT_STATE || '',
    logPath: process.env.BOT_LOG || '',
    seq: 0,
    ordersPlaced: 0,
    candidates: [],
    tokens: {},
    bought: [],
    sold: [],
  };
  load(state);
  log(state, 'start', { commit8, pollSec: state.pollSec, seq: state.seq });
  while (Date.now() < DEADLINE_MS) {
    try { await step(state); }
    catch (err) { log(state, 'cycle_error', { message: err.message }); }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, state.pollSec * 1000));
  }
  log(state, 'deadline_reached', {});
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
