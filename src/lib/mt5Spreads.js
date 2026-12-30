/*
 * Which MT5 trades were spreads.
 *
 * An MT5 report has no "spread" column. What it has is the Comment the placing system
 * wrote on each opening order, and the Mirror-MT5 algo writes a different one on every
 * route it can take. Those comments are the whole of the evidence, so this file is a
 * reading of them and nothing else — no network, no database, no guessing from P&L.
 *
 * The vocabulary below is not inferred from the sample. It is read from the algo that
 * places the orders (nishant-patel-git/mirror-mt5-trader), and the distinction that
 * matters is this:
 *
 *   A spread crossed at market has BOTH legs stamped with ONE id and an :A / :B suffix.
 *   Those pair with certainty.
 *
 *   A spread that started as a resting limit does NOT. The quoting leg carries a bare
 *   LADDER id with no suffix; when it fills, the crossing leg is sent under a FRESH
 *   HEDGE id. Two legs of one spread, two unrelated ids, nothing linking them in the
 *   statement at all.
 *
 * So "which of these are spreads" has two answers, and this module keeps them apart
 * rather than averaging them into one confident-looking list. The first kind is
 * reported as settled. The second is reported as a candidate for a person to confirm,
 * because the alternative is a spread history built on a guess nobody was told about.
 */

/** Both legs of one market-crossed spread: `LADDER0002-8eb6:A` and `:B`. */
export const LEG_TAG = /^(LADDER\d+-[0-9a-f]+):([AB])$/i;

/**
 * The leg crossed to cover a quote that filled: `HEDGE0005-6293:B`.
 *
 * It carries the SAME `:A` / `:B` suffix as a market-crossed leg, because the algo sends it
 * down the same path — the suffix says which side of the pair it is, not how it got there.
 * What it does NOT carry is the quoting leg's id, so the suffix pairs it with nothing.
 */
export const HEDGE_LEG = /^(HEDGE\d+-[0-9a-f]+):([AB])$/i;

/**
 * A resting limit on ONE leg. No suffix, because at the time it is placed there is no
 * other leg — it may never fill, and if it does the hedge is a separate decision.
 */
export const QUOTE_TAG = /^(LADDER\d+-[0-9a-f]+)$/i;

/** The leg crossed to cover a quote that filled. A new id, unrelated to the quote's. */
export const HEDGE_TAG = /^(HEDGE\d+-[0-9a-f]+)$/i;

/*
 * Comments that never open a spread.
 *
 * CLOSE closes a position, UNWIND takes off a leg whose partner was refused, CXL cancels,
 * RECONCILE and UNCLAIMED are the tidy-up paths. None carries a spread id — which is why
 * a close can only be tied to its spread through the position ticket, never through its
 * own comment.
 */
export const CLOSING = new Set(["CLOSE", "UNWIND", "CXL", "RECONCILE", "UNCLAIMED"]);

/** How far apart a quote fill and its hedge may be and still be offered as one spread. */
export const HEDGE_WINDOW_SEC = 120;

/**
 * What one order's comment says about it.
 *
 * `manual` is the honest answer for anything else, including an empty comment: a trade
 * the trader placed from the terminal by hand is not a failure to parse.
 */
export function classifyComment(comment) {
  const text = String(comment ?? "").trim();
  if (!text) return { kind: "manual", key: null, leg: null };

  const upper = text.toUpperCase();
  if (CLOSING.has(upper)) return { kind: "close", key: null, leg: null, reason: upper };

  const legged = LEG_TAG.exec(text);
  if (legged) return { kind: "spread-leg", key: legged[1].toUpperCase(), leg: legged[2].toUpperCase() };

  /*
   * Checked BEFORE the bare forms, and separately from LADDER.
   *
   * `HEDGE0005-6293:B` looks like half of a tagged pair and is not one: its partner is a
   * resting LADDER quote under a different id entirely. Folding it in with the LADDER legs
   * would report it as a spread whose other half is missing — which reads as a naked
   * position, and it is the opposite: it is the leg that covered one.
   */
  const hedgeLeg = HEDGE_LEG.exec(text);
  if (hedgeLeg) return { kind: "hedge", key: hedgeLeg[1].toUpperCase(), leg: hedgeLeg[2].toUpperCase() };

  const quote = QUOTE_TAG.exec(text);
  if (quote) return { kind: "quote", key: quote[1].toUpperCase(), leg: null };

  const hedge = HEDGE_TAG.exec(text);
  if (hedge) return { kind: "hedge", key: hedge[1].toUpperCase(), leg: null };

  return { kind: "manual", key: null, leg: null };
}

/**
 * MT5 writes times as `2026.12.14 16:40:23`, which `new Date()` reads as NaN.
 *
 * Returned as epoch seconds, or null. Null is never treated as "now" or as zero: a row
 * whose time cannot be read drops out of every window test rather than landing in one.
 */
export function mt5Time(value) {
  const m = /^(\d{4})\.(\d{2})\.(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(value ?? "").trim());
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  return Number.isFinite(ms) ? ms / 1000 : null;
}

const num = (v) => {
  if (v === null || v === undefined) return 0;
  const n = Number(String(v).replace(/\s|,/g, ""));
  return Number.isFinite(n) ? n : 0;
};

/** Profit, commission and swap together — what the spread actually made. */
export const legNet = (p) => num(p?.profit) + num(p?.commission) + num(p?.swap);

const round2 = (n) => Math.round(n * 100) / 100;

/*
 * The id is NOT guaranteed unique, and the statement proves it.
 *
 * The algo mints it as `LADDER{counter:04d}-{4 hex}` where the counter restarts at 1 with
 * the process. Fifteen days of the sample carry FOUR different spreads called LADDER0002,
 * told apart only by the hex. Four hex characters is 65,536 values, so two spreads sharing
 * a whole id is unlikely but not impossible, and a parser that assumes otherwise would
 * silently weld two unrelated trades into one.
 *
 * So the id groups, and the opening TIME splits. Legs of one spread are sent within
 * milliseconds of each other; a reused id is days apart.
 */
function splitByOpening(legs) {
  const sorted = [...legs].sort((x, y) => (x.openedAt ?? 0) - (y.openedAt ?? 0));
  const out = [];
  let run = [];
  for (const leg of sorted) {
    if (!run.length) { run = [leg]; continue; }
    const apart = Math.abs((leg.openedAt ?? 0) - (run[run.length - 1].openedAt ?? 0));
    const sameLegLetter = run.some((l) => l.leg && l.leg === leg.leg);
    if (apart > HEDGE_WINDOW_SEC || sameLegLetter) { out.push(run); run = [leg]; }
    else run.push(leg);
  }
  if (run.length) out.push(run);
  return out;
}

/**
 * Read the spreads out of one MT5 report.
 *
 * `orders` and `positions` are the report's two sections, already parsed into objects.
 * An opening order and the position it opened share a ticket — that is MT5's own rule and
 * the only thing joining a comment to a P&L.
 *
 * Returns four lists, kept separate on purpose:
 *
 *   settled    both legs tagged with one id. These are spreads, and we can say so.
 *   candidate  a quote fill and a hedge that look like one spread but carry unrelated
 *              ids. Offered for a person to confirm, never counted as settled.
 *   half       one tagged leg whose partner is not in the report. Usually a spread whose
 *              second leg was refused and unwound — a naked leg, and worth seeing.
 *   single     everything else: hand-placed trades, and legs nothing could be made of.
 */
export function spreadsFrom({ orders = [], positions = [] } = {}) {
  const byTicket = new Map();
  for (const p of positions) {
    const id = String(p?.id ?? "").trim();
    if (id) byTicket.set(id, p);
  }

  const opened = [];
  const closes = [];
  for (const o of orders) {
    const id = String(o?.id ?? "").trim();
    const seen = classifyComment(o?.comment);
    if (seen.kind === "close") { closes.push({ id, ...seen }); continue; }

    /*
     * An order with no position behind it never became a trade — a cancelled or rejected
     * pending. It is evidence about intent, not about the book, and the book is what this
     * is for.
     */
    const position = byTicket.get(id);
    if (!position) continue;

    opened.push({
      ...seen,
      id,
      symbol: String(position.symbol ?? "").trim(),
      side: String(position.side ?? "").trim().toLowerCase(),
      volume: num(position.volume),
      net: legNet(position),
      openedAt: mt5Time(position.openedAt ?? o?.openedAt),
      closedAt: mt5Time(position.closedAt),
      position,
    });
  }

  const settled = [];
  const half = [];
  const single = [];

  const tagged = new Map();
  for (const leg of opened.filter((l) => l.kind === "spread-leg")) {
    if (!tagged.has(leg.key)) tagged.set(leg.key, []);
    tagged.get(leg.key).push(leg);
  }

  for (const [key, legs] of tagged) {
    for (const run of splitByOpening(legs)) {
      if (run.length === 2 && run[0].leg !== run[1].leg) {
        const ordered = [...run].sort((x, y) => x.leg.localeCompare(y.leg));
        settled.push(makeSpread(key, ordered, "tagged"));
      } else {
        /*
         * A lone :A or :B. The algo sends leg A, and on a refusal takes it straight back
         * off under UNWIND — so this is what a spread that never completed looks like
         * afterwards. Reported rather than quietly dropped: a leg that was naked, even
         * briefly, is the thing a risk desk most wants to know happened.
         */
        for (const leg of run) half.push(makeSpread(key, [leg], "half"));
      }
    }
  }

  // The resting-limit route: a bare LADDER id, then a FRESH HEDGE id for the other side.
  const quotes = opened.filter((l) => l.kind === "quote");
  const hedges = opened.filter((l) => l.kind === "hedge");
  const takenHedges = new Set();
  const candidate = [];

  for (const quote of quotes) {
    let best = null;
    for (const hedge of hedges) {
      if (takenHedges.has(hedge.id)) continue;
      if (hedge.symbol === quote.symbol) continue;          // a spread has two instruments
      if (hedge.side === quote.side) continue;              // and opposite sides
      if (quote.openedAt === null || hedge.openedAt === null) continue;
      const apart = Math.abs(hedge.openedAt - quote.openedAt);
      if (apart > HEDGE_WINDOW_SEC) continue;
      if (!best || apart < best.apart) best = { hedge, apart };
    }
    if (best) {
      takenHedges.add(best.hedge.id);
      const spread = makeSpread(`${quote.key}+${best.hedge.key}`, [quote, best.hedge], "candidate");
      spread.apartSec = best.apart;
      candidate.push(spread);
    } else {
      single.push(makeSpread(quote.key, [quote], "single"));
    }
  }

  for (const hedge of hedges) {
    if (!takenHedges.has(hedge.id)) single.push(makeSpread(hedge.key, [hedge], "single"));
  }
  for (const leg of opened.filter((l) => l.kind === "manual")) {
    single.push(makeSpread(null, [leg], "single"));
  }

  const byTime = (a, b) => (a.openedAt ?? 0) - (b.openedAt ?? 0);
  settled.sort(byTime); candidate.sort(byTime); half.sort(byTime); single.sort(byTime);

  return { settled, candidate, half, single, closes };
}

function makeSpread(key, legs, confidence) {
  return {
    key,
    confidence,
    legs: legs.map((l) => ({
      id: l.id, symbol: l.symbol, side: l.side, volume: l.volume,
      net: round2(l.net), leg: l.leg ?? null, tag: l.key ?? null,
      openPrice: l.position?.openPrice ?? null,
      closePrice: l.position?.closePrice ?? null,
    })),
    net: round2(legs.reduce((s, l) => s + l.net, 0)),
    openedAt: legs.reduce((a, l) => (a === null ? l.openedAt : Math.min(a, l.openedAt ?? a)), null),
    closedAt: legs.reduce((a, l) => (a === null ? l.closedAt : Math.max(a, l.closedAt ?? a)), null),
  };
}

/**
 * One line a person can read, for the confirm-with-the-dealer screen.
 *
 * Deliberately says what it is NOT sure about. "Gold/Silver" with no qualifier reads as
 * settled fact, and for a candidate it is not one.
 */
export function describe(spread) {
  const legs = spread.legs.map((l) => `${l.side} ${l.volume} ${l.symbol}`).join("  vs  ");
  if (spread.confidence === "tagged") return `${legs} — paired by ${spread.key}`;
  if (spread.confidence === "candidate") return `${legs} — not tagged as a pair; ${spread.apartSec ?? "?"}s apart`;
  if (spread.confidence === "half") return `${legs} — one leg only, no partner in this report`;
  return legs;
}

/** Totals for a report, so a summary line cannot disagree with the list under it. */
export function summarise(found) {
  const sum = (list) => round2(list.reduce((s, x) => s + x.net, 0));
  return {
    settled: found.settled.length,
    candidate: found.candidate.length,
    half: found.half.length,
    single: found.single.length,
    netSettled: sum(found.settled),
    netCandidate: sum(found.candidate),
    netHalf: sum(found.half),
    netSingle: sum(found.single),
    net: round2(sum(found.settled) + sum(found.candidate) + sum(found.half) + sum(found.single)),
  };
}

/* ------------------------------------------------------------------ margin

 * What a spread ties up.
 *
 * Margin per leg is lots x units per lot x entry price / leverage, and a spread's margin is
 * its two legs ADDED. No offset: a gold leg and a silver leg are two positions in two
 * instruments, and netting their margin because a trader thinks of them as one trade is how
 * an account looks half as risky on the screen as it is at the broker.
 *
 * Both inputs are the trader's to set and neither is read off the report. Units per lot
 * differ by instrument, and the leverage printed on a statement is not always the one the
 * broker holds. An unknown instrument returns null — which the screen shows as "set this"
 * rather than as a margin of zero, because zero is a number a person will believe.
 */
export function legMargin(leg, { sizes = {}, leverage = null } = {}) {
  const units = Number(sizes?.[leg?.symbol]);
  const price = Number(leg?.openPrice);
  const lots = Number(leg?.volume);
  const lev = Number(leverage);
  if (!Number.isFinite(units) || units <= 0) return { notional: null, margin: null, why: "no contract size" };
  if (!Number.isFinite(lev) || lev <= 0) return { notional: null, margin: null, why: "no leverage" };
  if (!Number.isFinite(price) || !Number.isFinite(lots)) return { notional: null, margin: null, why: "no entry price" };
  const notional = lots * units * price;
  return { notional: round2(notional), margin: round2(notional / lev), why: null };
}

/**
 * The same, for a whole spread. Null if ANY leg is unpriced — a half-known total is worse
 * than none, because it reads as the whole and is quietly short.
 *
 * The legs are ROUNDED FIRST and then added, not added and then rounded.
 *
 * The two differ by a cent often enough to matter: gold's leg is 370.996 and silver's is
 * 213.355, which display as 371.00 and 213.36 and total 584.36 — while the unrounded sum
 * rounds to 584.35. The screen shows the legs, so the legs have to add up to the total
 * printed beside them. A column that does not add up is the thing a trader notices first,
 * and once they have found one that is wrong by a cent they are right to check everything
 * else by hand.
 */
export function spreadMargin(spread, opts) {
  const legs = (spread?.legs ?? []).map((l) => legMargin(l, opts));
  if (legs.some((l) => l.margin === null)) {
    return { notional: null, margin: null, legs, missing: [...new Set(legs.filter((l) => l.why).map((l) => l.why))] };
  }
  return {
    notional: round2(legs.reduce((t, l) => t + l.notional, 0)),
    margin: round2(legs.reduce((t, l) => t + l.margin, 0)),
    legs, missing: [],
  };
}

/** Every instrument in a report, so the settings screen can ask about the ones it lacks. */
export function instrumentsIn(found, sizes = {}) {
  const seen = new Set();
  for (const list of [found?.settled, found?.candidate, found?.half, found?.single]) {
    for (const s of list ?? []) for (const l of s.legs) if (l.symbol) seen.add(l.symbol);
  }
  return [...seen].sort().map((symbol) => ({ symbol, units: Number(sizes?.[symbol]) || null }));
}

/**
 * The most margin on at once.
 *
 * Spreads that overlap in time are on together, so the peak is a sweep over the open and
 * close of each rather than the largest single spread — two $600 spreads held at the same
 * time tie up $1,200, and reporting the larger of them would understate it by half.
 */
export function peakMargin(spreads, opts) {
  const events = [];
  for (const s of spreads ?? []) {
    const { margin } = spreadMargin(s, opts);
    if (margin === null || s.openedAt === null) continue;
    events.push({ at: s.openedAt, delta: margin });
    events.push({ at: s.closedAt ?? s.openedAt, delta: -margin });
  }
  // A close at the same instant as an open releases first: the broker frees the old margin
  // before holding the new, and assuming otherwise invents a peak that never happened.
  events.sort((a, b) => a.at - b.at || a.delta - b.delta);
  let running = 0, peak = 0, at = null;
  for (const e of events) {
    running += e.delta;
    if (running > peak) { peak = running; at = e.at; }
  }
  return { peak: round2(peak), at };
}
