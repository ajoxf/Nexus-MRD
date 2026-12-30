/*
 * What kind of account this is, and therefore what you can feed it.
 *
 * A desk runs several accounts at once — Orient through TT, two or three MT5 logins, an OKX
 * wallet — and each takes a completely different thing. Orient sends password-protected zips
 * of CSVs. MT5 exports an XLSX whose comments say which trades were spreads. OKX publishes
 * no statement worth the name and is read through its API instead.
 *
 * Until now the Statements tab had one Orient uploader and one MT5 uploader and no idea
 * which account anything belonged to. That worked while there was one of each. It stopped
 * working the moment there were three MT5 logins, and it is why one trader ended up using
 * the Orient account slot to hold an MT5 account — there was nowhere else to put it.
 *
 * Pure: an account goes in, its kind comes out. No database, no clock, no guessing from the
 * data it holds — the kind is a property of the account, not of what happens to be in it.
 */

export const KINDS = [
  {
    key: "orient",
    label: "Orient",
    source: "Daily statement zips, and the monthly PDF",
    note: "Password-protected, opened in your browser — the password never leaves it.",
  },
  {
    key: "mt5",
    label: "MT5",
    source: "A Trade History Report (.xlsx)",
    note: "One upload fills the spread view and the book together.",
  },
  {
    key: "okx",
    label: "OKX",
    source: "Readings taken from the API",
    note: "OKX publishes no past margin, so a reading not taken is gone for good.",
  },
  {
    key: "manual",
    label: "Manual",
    source: "Fills pasted or uploaded by hand",
    note: "For an account with no statement feed of its own.",
  },
];

export const labelOfKind = (key) => KINDS.find((k) => k.key === key)?.label ?? "Manual";
export const kindMeta = (key) => KINDS.find((k) => k.key === key) ?? KINDS[KINDS.length - 1];

/**
 * The kind of an account.
 *
 * A `kind` the trader set always wins. Where none is set — every account that existed before
 * this did — it is inferred from the id, because the ids were assigned by the importers and
 * are reliable: `mt5:100030` came from an MT5 report and nothing else creates that shape.
 *
 * Inference never looks at the account's NAME. One desk had an account whose id was `orient`
 * and whose name was "MT5 - 100156", because the trader renamed it to work around not being
 * able to add a second MT5 account. Trusting the name there would have put MT5 trades through
 * the Orient statement reader.
 */
export function kindOf(broker) {
  const set = String(broker?.kind ?? "").trim().toLowerCase();
  if (KINDS.some((k) => k.key === set)) return set;

  const id = String(broker?.id ?? "").trim().toLowerCase();
  if (id === "mt5" || id.startsWith("mt5:")) return "mt5";
  if (id === "orient" || id.startsWith("orient:")) return "orient";
  if (id === "okx" || id.startsWith("okx:")) return "okx";
  return "manual";
}

/** The MT5 login behind an account id, or null. */
export const mt5LoginOf = (broker) => {
  const m = /^mt5:(.+)$/i.exec(String(broker?.id ?? "").trim());
  return m ? m[1] : null;
};

/**
 * Every account with what is loaded against it.
 *
 * Counts are passed in rather than worked out here, so this stays pure and the screen cannot
 * disagree with the panels underneath it about how many statements an account holds.
 *
 *   `statements`  Orient statements, as stored: [{ account, statement_date, ... }]
 *   `mt5Reports`  parsed MT5 reports: [{ account }]
 *   `okxReadings` how many OKX snapshots exist in total
 *   `fills`       every fill, for the count per account
 */
/*
 * The account a report is for, however the caller holds it.
 *
 * A report is `{ account, positions, orders }` once parsed, but the screen keeps it wrapped
 * as `{ checksum, fileName, sheet, report }` — and reading the wrapper's own `account`, which
 * does not exist, silently matched nothing. Every real account then read "none".
 */
const accountOfReport = (r) => String(r?.account ?? r?.report?.account ?? "").trim();

export function accountSources({ brokers = [], statements = [], mt5Reports = [], okxReadings = 0, fills = [] } = {}) {
  const fillsBy = new Map();
  for (const f of fills) {
    const id = f?.broker || "default";
    fillsBy.set(id, (fillsBy.get(id) ?? 0) + 1);
  }

  return brokers.map((b) => {
    const kind = kindOf(b);
    const login = mt5LoginOf(b);
    let loaded = 0;
    let unit = "";

    if (kind === "mt5") {
      /*
       * Matched on the login, EXACTLY.
       *
       * An account with no login in its id — the legacy `mt5`, from before each login had
       * its own account — claims only reports that name no account either. Letting it match
       * everything is worse than it sounds: it showed "2 reports" against an empty legacy
       * account while the two real logins beside it, holding eight fills each, both read
       * "none". The one account with nothing in it looked like the only one that was fed.
       */
      loaded = mt5Reports.filter((r) => accountOfReport(r) === (login ?? "")).length;
      unit = loaded === 1 ? "report" : "reports";
    } else if (kind === "orient") {
      /*
       * Orient numbers its sub-accounts by extending the main one, so a statement belongs to
       * this account when its number STARTS WITH the number set against the account. With
       * nothing set, every Orient statement counts — which is right while there is one
       * Orient account and visibly wrong the moment there are two, so the screen asks.
       */
      const no = String(b?.account ?? "").trim();
      loaded = statements.filter((s) => !no || String(s?.account ?? "").startsWith(no)).length;
      unit = loaded === 1 ? "statement" : "statements";
    } else if (kind === "okx") {
      loaded = okxReadings;
      unit = loaded === 1 ? "reading" : "readings";
    } else {
      loaded = fillsBy.get(b.id) ?? 0;
      unit = loaded === 1 ? "fill" : "fills";
    }

    return {
      id: b.id,
      name: b.name || b.id,
      kind,
      login,
      currency: b.currency || "USD",
      fills: fillsBy.get(b.id) ?? 0,
      loaded,
      unit,
      /*
       * An account with trades and no statements is the one to ring about. An account with
       * neither is simply new, and saying "nothing loaded" about it would be noise.
       */
      needsStatements: kind !== "manual" && loaded === 0 && (fillsBy.get(b.id) ?? 0) > 0,
      /** More than one Orient account and no number set: the statements cannot be split. */
      ambiguous: kind === "orient" && !String(b?.account ?? "").trim(),
    };
  });
}

/** Does this desk have more than one account of a kind that needs telling apart? */
export const needsAccountNumbers = (sources) =>
  sources.filter((s) => s.kind === "orient").length > 1 &&
  sources.some((s) => s.kind === "orient" && s.ambiguous);
