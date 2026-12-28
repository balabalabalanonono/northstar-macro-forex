import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const SYMBOLS = ['EUR-USD.KRAKEN', 'GBP-USD.KRAKEN', 'AUD-USD.KRAKEN', 'USD-CAD.KRAKEN'];
const MINUTE = 60_000;
const FAST = 30;
const SLOW = 120;
const GROSS_CAP = 0.25;
const PAIR_CAP = 0.07;
const REBALANCE_BAND = 0.0075;
const SUBMISSION_TARGET = 12;
const MIN_ORDER_USD = 10;
const DAILY_STOP = 0.0035;
const PAIR_STOP = 0.0015;

function log(event, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));
}

const newYork = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

function session(now = new Date()) {
  const parts = newYork.formatToParts(now).map(({ type, value }) => [type, value]);
  const { year, month, day, hour, minute } = Object.fromEntries(parts);
  const date = `${year}-${month}-${day}`;
  const clock = `${hour}:${minute}`;
  const local = `${date}T${clock}`;
  const cutDate = Date.UTC(Number(year), Number(month) - 1, Number(day) + Number(clock >= '17:00'));
  const tradingDay = new Date(cutDate).toISOString().slice(0, 10);
  let mode = 'open';
  if (local >= '2027-01-04T16:55') mode = 'ended';
  else if (local < '2026-12-27T17:00' || (local >= '2026-12-31T17:00' && local < '2027-01-03T17:00')) mode = 'closed';
  else if (clock >= '16:55' && clock < '17:15') mode = 'pause';
  else if (['2026-12-31', '2027-01-04'].includes(date) && clock >= '16:30' && clock < '16:55') mode = 'flatten';
  return { tradingDay, mode, local };
}

function canSubmit(snapshot, current = session()) {
  return ['open', 'flatten'].includes(current.mode) && current.mode === snapshot.mode
    && current.tradingDay === snapshot.tradingDay;
}

function rebalanceBand(market, submittedOrders, risk) {
  const finalWindow = market.mode === 'open' && market.local >= '2027-01-04T15:00' && market.local < '2027-01-04T16:30';
  return finalWindow && !risk.halted && submittedOrders < SUBMISSION_TARGET ? 0 : REBALANCE_BAND;
}

function ema(prices, period) {
  const alpha = 2 / (period + 1);
  return prices.reduce((average, price) => average + alpha * (price - average));
}

function signal(prices) {
  if (prices.length < SLOW) return null;
  const fast = ema(prices, FAST);
  const slow = ema(prices, SLOW);
  const recent = prices.slice(-FAST);
  const mean = recent.reduce((sum, price) => sum + price, 0) / recent.length;
  const variance = recent.reduce((sum, price) => sum + (price - mean) ** 2, 0) / recent.length;
  const deviation = Math.max(Math.sqrt(variance), mean * 0.0001);
  const zScore = (recent.at(-1) - mean) / deviation;
  const clip = value => Math.max(-1, Math.min(1, value));
  const trend = clip((fast - slow) / (slow * 0.001));
  return clip(0.65 * trend - 0.35 * clip(zScore / 2));
}

async function requestJson(url, options = {}, beforeAttempt = () => {}) {
  for (let attempt = 0; ; attempt++) {
    beforeAttempt();
    const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(5_000) });
    if (response.ok) return response.json();
    await response.body?.cancel();
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= 2) throw new Error(`HTTP ${response.status} ${new URL(url).pathname}`);
    const delay = 500 * 2 ** attempt;
    log('retry', { path: new URL(url).pathname, status: response.status, delay });
    await sleep(delay);
  }
}

function errorText(error) {
  return error.cause?.code ? `${error.message} (${error.cause.code})` : error.message;
}

function readCandles(doc, now = Date.now()) {
  const candles = Object.values(doc.result ?? {}).find(Array.isArray);
  if (doc.error?.length || !candles?.length) throw new Error(doc.error?.join(', ') || 'No candles');
  const closed = candles.slice(-3 * SLOW - 1, -1);
  const age = now - Number(closed.at(-1)?.[0]) * 1000;
  if (!(age >= MINUTE && age <= 3 * MINUTE)) throw new Error('No recent closed candle');
  const prices = [];
  for (const [index, candle] of closed.entries()) {
    const price = Number(candle[4]);
    if (!Number.isFinite(price) || price <= 0) throw new Error('Invalid candle price');
    if (index && candle[0] - closed[index - 1][0] !== 60) prices.length = 0;
    prices.push(price);
  }
  return { price: prices.at(-1), score: signal(prices) };
}

async function krakenQuote(symbol) {
  const pair = symbol.slice(0, 7).replace('-', '');
  const since = Math.floor(Date.now() / 1000) - (3 * SLOW + 1) * 60;
  try {
    const url = `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=1&since=${since}`;
    return readCandles(await requestJson(url));
  } catch (error) {
    log('quote_error', { symbol, error: errorText(error) });
    return { price: null, score: null };
  }
}

function readState(path) {
  let state;
  try {
    state = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { seq: 0, submittedOrders: 0, risk: null };
    throw error;
  }
  const risk = state?.risk;
  if (state && state.submittedOrders === undefined) state.submittedOrders = 0;
  if (!Number.isSafeInteger(state?.seq) || state.seq < 0
    || !Number.isSafeInteger(state.submittedOrders) || state.submittedOrders < 0 || state.submittedOrders > state.seq
    || (risk !== null && (
    !risk?.tradingDay || !Number.isFinite(risk.startEquity) || risk.startEquity <= 0
    || typeof risk.halted !== 'boolean' || !Array.isArray(risk.stopped) || !Array.isArray(risk.exits)
  ))) throw new Error(`Invalid state at ${path}; restore it before restarting`);
  return state;
}

function saveState(path, state) {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600, flush: true });
  renameSync(temporary, path);
}

function reserveTag(bot) {
  if (!Number.isSafeInteger(++bot.state.seq)) throw new Error('Order counter exhausted');
  saveState(bot.statePath, bot.state);
  return `mf1.${bot.commit8}.${bot.state.seq}`;
}

function recordSubmission(bot, accepted) {
  if (!accepted?.order || !accepted.receipt || accepted.order.status === 'rejected') {
    throw new Error('Order acceptance not confirmed');
  }
  bot.state.submittedOrders += 1;
  saveState(bot.statePath, bot.state);
}

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function position(symbol, raw, price) {
  if (!raw) return { current: 0, pnl: 0 };
  const quantity = numberOrNull(raw.qty);
  if (quantity === null) return { current: null, pnl: null };
  if (!quantity) return { current: 0, pnl: 0 };
  const side = String(raw.side ?? raw.position_side ?? '').trim().toLowerCase();
  const signed = side === 'short' || side === 'sell' ? -Math.abs(quantity) : quantity;
  const usdBase = symbol === 'USD-CAD.KRAKEN';
  const reportedMark = numberOrNull(raw.mark_price);
  const mark = reportedMark > 0 ? reportedMark : price;
  const entry = numberOrNull(raw.avg_entry_price ?? raw.avg_price ?? raw.entry_price);
  const value = numberOrNull(raw.market_value_usd ?? raw.market_value ?? raw.notional_usd ?? raw.notional);
  const unit = usdBase ? 1 : mark > 0 ? mark : Math.abs(value / quantity);
  const current = unit > 0 ? signed * unit : null;
  const reported = numberOrNull(raw.unrealized_pnl ?? raw.unrealized_pnl_usd ?? raw.unrealized_pl);
  const estimated = mark > 0 && entry > 0 ? signed * (mark - entry) / (usdBase ? mark : 1) : null;
  return { current, pnl: reported ?? estimated };
}

function updateRisk(previous, market, equity, rows) {
  const { tradingDay, mode } = market;
  const risk = previous?.tradingDay === tradingDay ? previous : {
    tradingDay, startEquity: equity, halted: false, stopped: [], exits: previous?.exits ?? [],
  };
  if (equity < risk.startEquity * (1 - DAILY_STOP)) risk.halted = true;
  for (const { symbol, pnl } of rows) {
    if (pnl !== null && pnl < -equity * PAIR_STOP && !risk.stopped.includes(symbol)) risk.stopped.push(symbol);
  }
  risk.exits = rows.filter(({ symbol, current }) => current !== 0 && (
    mode === 'flatten' || risk.halted || risk.stopped.includes(symbol) || risk.exits.includes(symbol)
  )).map(row => row.symbol);
  return risk;
}

function sizePortfolio(rows, equity, risk, mode, band = REBALANCE_BAND) {
  const cap = equity * GROSS_CAP;
  const plans = rows.map(row => {
    const { symbol, score, current, pnl } = row;
    const exit = mode === 'flatten' || risk.halted || risk.stopped.includes(symbol) || risk.exits.includes(symbol);
    const hold = score === null || current === null || pnl === null || !row.listed;
    const target = exit ? 0 : hold ? current : equity * PAIR_CAP * score;
    return { ...row, exit, hold, target };
  });
  const gross = plans.reduce((sum, plan) => sum + Math.abs(plan.current ?? cap), 0);
  const desired = plans.reduce((sum, plan) => sum + Math.abs(plan.target ?? cap), 0);
  const scale = desired > cap ? cap / desired : 1;
  let room = Math.max(0, cap - gross);
  for (const plan of plans) {
    const { current, exit } = plan;
    if (current === null) continue;
    if (!exit) {
      if (plan.hold) continue;
      const magnitude = Math.min(Math.abs(plan.target) * scale, Math.abs(current) + room);
      plan.target = Math.sign(plan.target) * magnitude;
    }
    const delta = plan.target - current;
    const amount = Math.floor(Math.abs(delta) * 100 + 1e-8) / 100;
    if (!exit && (amount <= equity * band || amount < Math.max(MIN_ORDER_USD, plan.minimum))) continue;
    const notional = exit && amount === 0 ? Math.abs(delta).toFixed(8) : amount.toFixed(2);
    if (Number(notional) === 0) continue;
    plan.side = delta > 0 ? 'buy' : 'sell';
    plan.notional = notional;
    plan.safeguardOnly = !exit && amount <= equity * REBALANCE_BAND;
    room = Math.max(0, room - Math.max(0, Math.abs(plan.target) - Math.abs(current)));
  }
  return plans;
}

function orderQueue(plans) {
  const priority = plan => {
    if (plan.exit) return 0;
    if (Math.abs(plan.target) < Math.abs(plan.current)) return 1;
    return plan.safeguardOnly ? 3 : 2;
  };
  return plans.filter(plan => plan.side).sort((left, right) => priority(left) - priority(right));
}

function paperApi(baseUrl, key) {
  return (path, order, beforeAttempt) => requestJson(`${baseUrl}${path}`, {
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${key}` },
    method: order ? 'POST' : 'GET',
    body: order ? JSON.stringify(order) : undefined,
  }, beforeAttempt);
}

async function portfolio(bot, tradingDay) {
  if (bot.dryRun) return { equity: 100_000, positions: [], instruments: null };
  const [account, positions] = await Promise.all([bot.api('/v1/account'), bot.api('/v1/positions')]);
  const equity = numberOrNull(account.equity);
  if (!(equity > 0) || !Array.isArray(positions.items)) throw new Error('Invalid account or positions snapshot');
  if (bot.listingDay !== tradingDay) {
    try {
      const instruments = await bot.api('/v1/instruments?asset_class=fx');
      if (!Array.isArray(instruments.items)) throw new Error('Invalid FX instruments');
      bot.instruments = new Map(instruments.items.map(item => [item.symbol, item]));
      bot.listingDay = tradingDay;
    } catch (error) {
      log('instruments_error', { error: errorText(error) });
      bot.instruments = new Map();
    }
  }
  return { equity, positions: positions.items, instruments: bot.instruments };
}

async function submit(bot, market, plan) {
  const checkSession = () => {
    if (!canSubmit(market)) throw new Error('Trading session changed; skipping order');
  };
  checkSession();
  const order = {
    client_order_id: reserveTag(bot), symbol: plan.symbol, asset_class: 'fx',
    side: plan.side, type: 'market', notional: plan.notional, time_in_force: 'gtc',
  };
  if (bot.dryRun) {
    log('intended_order', order);
    return;
  }
  const accepted = await bot.api('/v1/orders', order, checkSession);
  recordSubmission(bot, accepted);
  log('order', { ...order, status: accepted.order.status, order_id: accepted.receipt.order_id, submittedOrders: bot.state.submittedOrders });
}

async function step(bot) {
  const start = session();
  if (['closed', 'ended'].includes(start.mode)) {
    log('market', start);
    return start.mode;
  }
  const [{ equity, positions, instruments }, quotes] = await Promise.all([
    portfolio(bot, start.tradingDay), Promise.all(SYMBOLS.map(krakenQuote)),
  ]);
  const market = session();
  if (market.tradingDay !== start.tradingDay) {
    log('snapshot_discarded', { ...market, reason: 'trading_day_changed' });
    return market.mode;
  }
  const rows = SYMBOLS.map((symbol, index) => {
    const { price, score } = quotes[index];
    const raw = positions.find(item => item.symbol === symbol);
    const { current, pnl } = position(symbol, raw, price);
    const listed = !instruments || instruments.has(symbol);
    const unit = symbol === 'USD-CAD.KRAKEN' ? 1 : price;
    const minimum = (numberOrNull(instruments?.get(symbol)?.min_qty) ?? 0) * unit;
    if (current === null || pnl === null) log('position_error', { symbol, current, pnl });
    return { symbol, price, score, current, pnl, listed, minimum };
  });
  const risk = updateRisk(bot.dryRun ? null : bot.state.risk, market, equity, rows);
  if (!bot.dryRun) {
    bot.state.risk = risk;
    saveState(bot.statePath, bot.state);
  }
  const { submittedOrders } = bot.state;
  const band = rebalanceBand(market, submittedOrders, risk);
  if (band === 0) {
    log('fills_safeguard', { ...market, active: true, submittedOrders, target: SUBMISSION_TARGET, band, dryRun: bot.dryRun });
  }
  const plans = sizePortfolio(rows, equity, risk, market.mode, band);
  log('cycle', { ...market, equity, risk, submittedOrders, band, plans });
  if (canSubmit(market)) {
    for (const plan of orderQueue(plans)) {
      if (plan.safeguardOnly && bot.state.submittedOrders >= SUBMISSION_TARGET) continue;
      try {
        await submit(bot, market, plan);
        if (band === 0 && bot.state.submittedOrders === SUBMISSION_TARGET) {
          log('fills_safeguard', { active: false, submittedOrders: bot.state.submittedOrders, band: REBALANCE_BAND });
        }
      } catch (error) {
        log('order_error', { symbol: plan.symbol, error: errorText(error) });
      }
    }
  }
  return market.mode;
}

function selftest() {
  const flat = Array(SLOW).fill(1);
  const up = flat.map((price, index) => price + index * 0.0001);
  const down = up.toReversed();
  assert.equal(signal(up.slice(1)), null);
  assert.equal(signal(flat), 0);
  assert.ok(signal(up) > 0 && signal(up) <= 1);
  assert.ok(signal(down) < 0 && signal(down) >= -1);
  assert.ok(signal([...up, up.at(-1) - 0.003]) > signal(up));
  const bars = [...up, 999].map((price, index) => [index * 60, 0, 0, 0, String(price)]);
  const ticker = { result: { EURUSD: bars, last: 123 } };
  assert.deepEqual(readCandles(ticker, SLOW * MINUTE), { price: up.at(-1), score: signal(up) });
  assert.throws(() => readCandles(ticker, (SLOW + 4) * MINUTE), /recent/);

  const at = stamp => session(new Date(`${stamp}:00Z`));
  const open = at('2026-12-28T21:54');
  assert.equal(open.mode, 'open');
  assert.equal(at('2026-12-28T21:55').mode, 'pause');
  assert.equal(at('2026-12-28T22:00').tradingDay, '2026-12-29');
  assert.equal(at('2026-12-28T22:15').mode, 'open');
  assert.equal(at('2026-12-31T21:29').mode, 'open');
  assert.equal(at('2026-12-31T21:30').mode, 'flatten');
  assert.equal(at('2026-12-31T22:00').mode, 'closed');
  assert.equal(at('2027-01-03T21:59').mode, 'closed');
  assert.equal(at('2027-01-03T22:00').mode, 'pause');
  assert.equal(at('2027-01-03T22:15').mode, 'open');
  assert.equal(at('2027-01-04T21:54').mode, 'flatten');
  assert.equal(at('2027-01-04T21:55').mode, 'ended');
  assert.equal(canSubmit(open, at('2026-12-28T21:55')), false);

  const rows = SYMBOLS.map((symbol, index) => ({
    symbol, current: 0, score: index % 2 ? -1 : 1, pnl: 0, minimum: 0, listed: true,
  }));
  const risk = updateRisk(null, open, 100_000, rows);
  const finalPass = at('2027-01-04T20:00');
  assert.equal(rebalanceBand(open, 0, risk), REBALANCE_BAND);
  assert.equal(rebalanceBand(at('2027-01-04T19:59'), 11, risk), REBALANCE_BAND);
  assert.equal(rebalanceBand(finalPass, 11, risk), 0);
  assert.equal(rebalanceBand(finalPass, 12, risk), REBALANCE_BAND);
  assert.equal(rebalanceBand(finalPass, 0, { ...risk, halted: true }), REBALANCE_BAND);
  assert.equal(rebalanceBand(at('2027-01-04T21:29'), 1, risk), 0);
  assert.equal(rebalanceBand(at('2027-01-04T21:30'), 1, risk), REBALANCE_BAND);
  const plans = sizePortfolio(rows, 100_000, risk, 'open');
  assert.deepEqual(plans.map(plan => plan.target), [6250, -6250, 6250, -6250]);
  assert.deepEqual(plans.map(plan => plan.side), ['buy', 'sell', 'buy', 'sell']);
  const [first] = rows;
  const size = (changes, equity = 100_000, band = REBALANCE_BAND) =>
    sizePortfolio([{ ...first, ...changes }], equity, risk, 'open', band)[0];
  assert.equal(size({}).notional, '7000.00');
  assert.equal(size({ current: 6250 }).side, undefined);
  assert.equal(size({ current: 6249 }).notional, '751.00');
  assert.equal(size({ current: 6900 }, 100_000, 0).notional, '100.00');
  assert.equal(size({ current: 6900 }, 100_000, 0).safeguardOnly, true);
  assert.equal(size({ current: 6991 }, 100_000, 0).side, undefined);
  assert.equal(size({ current: 6900, minimum: 101 }, 100_000, 0).side, undefined);
  assert.equal(size({ current: 7000 }, 100_000, 0).side, undefined);
  const short = size({ current: 1500, score: -0.5 });
  assert.deepEqual([short.side, short.notional], ['sell', '5000.00']);
  const cover = size({ current: -5000, score: -0.5 });
  assert.deepEqual([cover.side, cover.notional], ['buy', '1500.00']);
  assert.equal(size({}, 100).side, undefined);
  assert.equal(size({ minimum: 7001 }).side, undefined);
  const occupied = rows.map(row => ({ ...row, current: 7000, score: 0 }));
  occupied[3] = rows[3];
  assert.equal(sizePortfolio(occupied, 100_000, risk, 'open', 0)[3].notional, '4000.00');
  assert.equal(sizePortfolio(rows, 100_000, risk, 'flatten')[0].side, undefined);
  const tiny = [{ ...first, current: -0.004, score: null, pnl: null, minimum: 100 }];
  const [close] = sizePortfolio(tiny, 100_000, risk, 'flatten');
  assert.deepEqual([close.side, Number(close.notional)], ['buy', 0.004]);
  assert.deepEqual(orderQueue([plans[0], cover, close]), [close, cover, plans[0]]);
  assert.equal(position(first.symbol, { qty: '-100', avg_entry_price: '1' }, 1.25).pnl, -25);
  assert.equal(position(first.symbol, { qty: '100', side: 'SELL', mark_price: '0' }, 1.25).current, -125);
  assert.equal(position(first.symbol, { qty: '-100', side: 'SHORT', notional: '125' }, null).current, -125);
  assert.equal(position(first.symbol, { qty: '100', avg_entry_price: '1' }, null).current, null);
  const cad = position(SYMBOLS[3], { qty: '125', side: 'short', avg_entry_price: '1' }, 1.25);
  assert.deepEqual(cad, { current: -125, pnl: -25 });
  assert.equal(position(SYMBOLS[3], { qty: '125', notional: '150' }, null).current, 125);
  const losing = [{ ...first, current: -5000, score: null, pnl: -151 }];
  const stopped = updateRisk(null, open, 100_000, losing);
  assert.equal(sizePortfolio(losing, 100_000, stopped, 'open', 0)[0].side, 'buy');
  assert.equal(sizePortfolio(rows, 100_000, updateRisk(stopped, open, 100_000, rows), 'open', 0)[0].side, undefined);
  assert.equal(updateRisk(risk, open, 99_650, rows).halted, false);
  assert.equal(updateRisk(risk, open, 99_649, rows).halted, true);
  assert.equal(updateRisk(risk, open, 100_000, rows).halted, true);
  assert.equal(size({ current: 5, score: null }).notional, '5.00');
  const nextDay = at('2026-12-28T22:15');
  const pending = [{ ...first, current: 5 }];
  updateRisk(risk, open, 100_000, pending);
  const rolled = updateRisk(risk, nextDay, 99_600, pending);
  assert.equal(rolled.halted, false);
  assert.equal(rolled.startEquity, 99_600);
  assert.deepEqual(rolled.exits, [first.symbol]);
  assert.deepEqual(updateRisk(rolled, nextDay, 99_650, rows).exits, []);

  const directory = mkdtempSync(join(tmpdir(), 'northstar-'));
  try {
    const statePath = join(directory, 'state.json');
    assert.equal(readState(statePath).submittedOrders, 0);
    saveState(statePath, { seq: 0, risk });
    const bot = { statePath, commit8: 'abcd1234', state: readState(statePath) };
    assert.equal(reserveTag(bot), 'mf1.abcd1234.1');
    assert.equal(readState(statePath).submittedOrders, 0);
    assert.throws(() => recordSubmission(bot, { order: { status: 'rejected' }, receipt: {} }), /not confirmed/);
    assert.equal(bot.state.submittedOrders, 0);
    recordSubmission(bot, { order: { status: 'accepted' }, receipt: { order_id: 'test' } });
    bot.state = readState(statePath);
    assert.equal(bot.state.risk.halted, true);
    assert.equal(bot.state.submittedOrders, 1);
    bot.state.risk = updateRisk(bot.state.risk, nextDay, 99_600, pending);
    assert.equal(reserveTag(bot), 'mf1.abcd1234.2');
    assert.equal(readState(statePath).submittedOrders, 1);
    assert.deepEqual(readState(statePath).risk.exits, [first.symbol]);
    saveState(statePath, { seq: 10, submittedOrders: -1, risk: null });
    assert.throws(() => readState(statePath), /Invalid state/);
    saveState(statePath, { seq: -1, risk: null });
    assert.throws(() => readState(statePath), /Invalid state/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  log('selftest', { result: 'passed', checks: ['signal', 'calendar', 'sizing', 'positions', 'risk', 'tagging', 'fills_safeguard'] });
}

async function main() {
  if (process.argv.includes('--selftest')) return selftest();
  const dryRun = process.env.DRY_RUN === '1';
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase() || (dryRun ? '00000000' : '');
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be exactly 8 hex characters');
  const statePath = resolve(process.env.STATE_PATH?.trim() || './bot-state.json');
  const bot = { dryRun, commit8, statePath, state: readState(statePath) };
  if (!dryRun) {
    const key = process.env.CT_API_KEY?.trim();
    if (!key) throw new Error('Missing CT_API_KEY for paper trading');
    const base = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
    bot.api = paperApi(base.replace(/\/+$/, ''), key);
  }
  log('start', { strategy: 'Northstar Macro', dryRun, commit8, symbols: SYMBOLS });
  do {
    const started = Date.now();
    try {
      if (await step(bot) === 'ended') break;
    } catch (error) {
      log('cycle_error', { error: errorText(error) });
    }
    if (process.env.ONCE === '1') break;
    await sleep(Math.max(0, MINUTE - (Date.now() - started)));
  } while (true);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    log('fatal', { error: errorText(error) });
    process.exitCode = 1;
  });
}
