/**
 * LedgerStore — the structured system of record for the trading journals.
 *
 * A thin, synchronous wrapper around an embedded SQLite database (via
 * better-sqlite3). It holds the datasets from the Trading Journals data schema:
 * the equity, option, futures and futures-option (FOP) trade ledgers, the
 * cashflow ledger, and a derived `positions` view. Broker-authoritative fills
 * are upserted keyed by
 * `trade_id` (idempotent); the agent-written `reasoning` column is the one
 * mutable, non-re-pullable field.
 *
 * Account-scoped: every row carries `account_id` and the `positions` view groups
 * by `(account_id, symbol)`, so paper (DU…) and live (U…) accounts never
 * commingle in one book. The engine is intentionally account-agnostic — which
 * account we see is decided entirely by the gateway/Flex config, not by code.
 *
 * SQLite fits the current reality (single writer, tiny volume, want ACID +
 * constraints without a server). The schema is written in portable SQL so the
 * documented Postgres upgrade path stays a driver swap.
 */

import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

type Logger = { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };

export type EquityTradeRow = {
	trade_id: string;
	account_id: string;
	symbol: string;
	side: "buy" | "sell";
	price: number;
	quantity: number;
	date: string;
	fee: number;
	order_id: string | null;
	conid: string | null;
	currency: string | null;
};

export type OptionTradeRow = {
	trade_id: string;
	account_id: string;
	symbol: string;
	type: "call" | "put";
	strike: number;
	price: number;
	quantity: number;
	date: string;
	expiration: string;
	fee: number;
	order_id: string | null;
	conid: string | null;
	currency: string | null;
};

export type FuturesTradeRow = {
	trade_id: string;
	account_id: string;
	symbol: string;
	side: "buy" | "sell";
	price: number;
	quantity: number;
	/** Contract multiplier (e.g. 1000 for ZN). Applied to price for notional/PnL. */
	multiplier: number;
	date: string;
	expiration: string;
	fee: number;
	order_id: string | null;
	conid: string | null;
	currency: string | null;
};

/**
 * Options on futures. Mirrors OptionTradeRow but carries its own `multiplier`:
 * equity options are uniformly ×100, futures options are not (ES options are
 * ×50, ZN options ×1000, …), so the multiplier has to travel with the row.
 */
export type FopTradeRow = {
	trade_id: string;
	account_id: string;
	symbol: string;
	type: "call" | "put";
	strike: number;
	price: number;
	quantity: number;
	/** Contract multiplier of the underlying future (e.g. 50 for ES options). */
	multiplier: number;
	date: string;
	expiration: string;
	fee: number;
	order_id: string | null;
	conid: string | null;
	currency: string | null;
};

export type CashflowRow = {
	id: string;
	account_id: string;
	symbol: string;
	type: string;
	amount: number;
	date: string;
	note: string | null;
};

export type PositionRow = {
	account_id: string;
	symbol: string;
	/**
	 * IBKR contract id. Part of the position grain: two futures contracts on the
	 * same product (ZN Sep-26 vs ZN Dec-26) can share a `symbol` but never a
	 * conid, so grouping on it keeps them from merging into one bogus position.
	 * NULL for rows whose fills predate conid capture.
	 */
	conid: string | null;
	position: number;
	book_value: number;
	cost: number | null;
	current_price: number | null;
	mark_to_market: number | null;
	premium: number;
	carry: number;
	total_return: number | null;
	/** Asset class of the position: 'STK' or 'FUT'. */
	sec_type: string;
};

/**
 * What `ibkr_refresh_marks` needs to ask the broker for a quote. The conid is
 * the important part: a bare symbol cannot be turned into a TWS contract for
 * anything but a stock (futures need an exchange + expiry, options a strike and
 * right — none of which the ledger stores), so a mark target without a conid is
 * only quotable if it is an equity.
 */
export type MarkTarget = {
	symbol: string;
	conid: string | null;
	sec_type: "STK" | "OPT" | "FUT" | "FOP";
	currency: string | null;
};

const SCHEMA_VERSION = 4;

// Marks are keyed by (conid, symbol), not by symbol alone: a rolled futures
// product reuses its symbol across expiries, so a symbol-only key would let the
// back month overwrite the front month's mark. `conid` is NOT NULL with an empty
// -string sentinel for fills that never carried one — a nullable key column
// would silently admit duplicates (SQLite does not enforce uniqueness on NULLs).
//
// The whole table is a re-pullable cache of quotes, never a system of record, so
// migrations are free to drop and rebuild it.
const MARKET_PRICES_DDL = `CREATE TABLE IF NOT EXISTS market_prices (
	conid  TEXT NOT NULL DEFAULT '',
	symbol TEXT NOT NULL,
	price  REAL NOT NULL,
	asof   TEXT NOT NULL,
	PRIMARY KEY (conid, symbol)
)`;

// The derived positions view (Entity 4). Defined once as a constant so the
// initial CREATE and the v1→v2 rebuild migration stay in lockstep.
//
// Position-bearing ledgers (equity + futures) are each aggregated on their own
// grain, tagged with a per-share `multiplier` (1 for equities, the contract
// multiplier for futures), then UNIONed. book_value and mark_to_market both fold
// in the multiplier, so `mark - book_value` is the correct unrealized PnL for
// futures (no principal) and unchanged for equities (multiplier = 1). Option
// legs — equity options and options on futures alike — contribute fees only;
// premium comes from the cashflow ledger.
const POSITIONS_VIEW_SELECT = `AS
WITH pos AS (
	SELECT account_id, symbol, conid,
	       SUM(quantity)          AS position,
	       SUM(price * quantity)  AS book_value,
	       SUM(fee)               AS fee,
	       1                      AS multiplier,
	       'STK'                  AS sec_type
	FROM equity_trades GROUP BY account_id, symbol, conid
	UNION ALL
	SELECT account_id, symbol, conid,
	       SUM(quantity)                      AS position,
	       SUM(price * quantity * multiplier) AS book_value,
	       SUM(fee)                           AS fee,
	       MAX(multiplier)                    AS multiplier,
	       'FUT'                              AS sec_type
	FROM futures_trades GROUP BY account_id, symbol, conid
),
opt AS (
	SELECT account_id, symbol, SUM(fee) AS option_fee FROM (
		SELECT account_id, symbol, fee FROM option_trades
		UNION ALL
		SELECT account_id, symbol, fee FROM fop_trades
	) GROUP BY account_id, symbol
),
cf AS (
	SELECT account_id, symbol,
	       SUM(CASE WHEN type IN ('premium','option_roll') THEN amount ELSE 0 END) AS cf_premium,
	       SUM(CASE WHEN type IN ('dividend','coupon','interest','futures_roll','fee') THEN amount ELSE 0 END) AS cf_carry
	FROM cashflow GROUP BY account_id, symbol
)
SELECT
	pos.account_id,
	pos.symbol,
	pos.conid,
	pos.position,
	pos.book_value,
	CASE WHEN pos.position != 0 THEN pos.book_value / pos.position END AS cost,
	mp.price                              AS current_price,
	mp.price * pos.position * pos.multiplier AS mark_to_market,
	COALESCE(cf.cf_premium, 0)            AS premium,
	COALESCE(cf.cf_carry, 0) + COALESCE(pos.fee, 0) + COALESCE(opt.option_fee, 0) AS carry,
	(mp.price * pos.position * pos.multiplier - pos.book_value)
		+ COALESCE(cf.cf_premium, 0)
		+ COALESCE(cf.cf_carry, 0) + COALESCE(pos.fee, 0) + COALESCE(opt.option_fee, 0) AS total_return,
	pos.sec_type
FROM pos
LEFT JOIN opt ON opt.account_id = pos.account_id AND opt.symbol = pos.symbol
LEFT JOIN cf  ON cf.account_id  = pos.account_id AND cf.symbol  = pos.symbol
LEFT JOIN market_prices mp
	ON mp.conid = COALESCE(pos.conid, '') AND mp.symbol = pos.symbol`;

export class LedgerStore {
	private db: Database.Database;
	private logger: Logger;

	constructor(dbPath: string, logger: Logger) {
		this.logger = logger;
		if (dbPath !== ":memory:") {
			mkdirSync(dirname(dbPath), { recursive: true });
		}
		this.db = new Database(dbPath);
		this.db.pragma("journal_mode = WAL");
		this.db.pragma("foreign_keys = ON");
		this.migrate();
		this.logger.info(`LedgerStore ready at ${dbPath}`);
	}

	// ── schema ──
	//
	// Migrations are an ordered, idempotent CREATE-IF-NOT-EXISTS list plus a
	// schema_version row. When the schema needs to change, add a versioned step
	// rather than editing the DDL below.
	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);

			CREATE TABLE IF NOT EXISTS equity_trades (
				trade_id   TEXT PRIMARY KEY,
				account_id TEXT NOT NULL,
				symbol     TEXT NOT NULL,
				side       TEXT NOT NULL CHECK (side IN ('buy','sell')),
				price      REAL NOT NULL,
				quantity   INTEGER NOT NULL,
				date       TEXT NOT NULL,
				fee        REAL NOT NULL DEFAULT 0,
				order_id   TEXT,
				conid      TEXT,
				currency   TEXT,
				reasoning  TEXT
			);

			CREATE TABLE IF NOT EXISTS option_trades (
				trade_id   TEXT PRIMARY KEY,
				account_id TEXT NOT NULL,
				symbol     TEXT NOT NULL,
				type       TEXT NOT NULL CHECK (type IN ('call','put')),
				strike     REAL NOT NULL,
				price      REAL NOT NULL,
				quantity   INTEGER NOT NULL,
				date       TEXT NOT NULL,
				expiration TEXT NOT NULL,
				fee        REAL NOT NULL DEFAULT 0,
				order_id   TEXT,
				conid      TEXT,
				currency   TEXT,
				reasoning  TEXT
			);

			CREATE TABLE IF NOT EXISTS cashflow (
				id         TEXT PRIMARY KEY,
				account_id TEXT NOT NULL,
				symbol     TEXT NOT NULL,
				type       TEXT NOT NULL,
				amount     REAL NOT NULL,
				date       TEXT NOT NULL,
				note       TEXT
			);

			${MARKET_PRICES_DDL};

			CREATE TABLE IF NOT EXISTS futures_trades (
				trade_id   TEXT PRIMARY KEY,
				account_id TEXT NOT NULL,
				symbol     TEXT NOT NULL,
				side       TEXT NOT NULL CHECK (side IN ('buy','sell')),
				price      REAL NOT NULL,
				quantity   INTEGER NOT NULL,
				multiplier REAL NOT NULL DEFAULT 1,
				date       TEXT NOT NULL,
				expiration TEXT NOT NULL,
				fee        REAL NOT NULL DEFAULT 0,
				order_id   TEXT,
				conid      TEXT,
				currency   TEXT,
				reasoning  TEXT
			);

			CREATE TABLE IF NOT EXISTS fop_trades (
				trade_id   TEXT PRIMARY KEY,
				account_id TEXT NOT NULL,
				symbol     TEXT NOT NULL,
				type       TEXT NOT NULL CHECK (type IN ('call','put')),
				strike     REAL NOT NULL,
				price      REAL NOT NULL,
				quantity   INTEGER NOT NULL,
				multiplier REAL NOT NULL DEFAULT 1,
				date       TEXT NOT NULL,
				expiration TEXT NOT NULL,
				fee        REAL NOT NULL DEFAULT 0,
				order_id   TEXT,
				conid      TEXT,
				currency   TEXT,
				reasoning  TEXT
			);

			CREATE INDEX IF NOT EXISTS ix_equity_acct_symbol   ON equity_trades(account_id, symbol);
			CREATE INDEX IF NOT EXISTS ix_option_acct_symbol   ON option_trades(account_id, symbol);
			CREATE INDEX IF NOT EXISTS ix_futures_acct_symbol  ON futures_trades(account_id, symbol);
			CREATE INDEX IF NOT EXISTS ix_fop_acct_symbol      ON fop_trades(account_id, symbol);
			CREATE INDEX IF NOT EXISTS ix_cashflow_acct_symbol ON cashflow(account_id, symbol);

			CREATE VIEW IF NOT EXISTS positions ${POSITIONS_VIEW_SELECT};
		`);

		const row = this.db.prepare("SELECT version FROM schema_version LIMIT 1").get() as { version: number } | undefined;
		if (!row) {
			// Fresh DB — the idempotent DDL above already built the current schema.
			this.db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(SCHEMA_VERSION);
			return;
		}
		// v1 → v2 added futures_trades; v2 → v3 added fop_trades; v3 → v4 re-keyed
		// market_prices on (conid, symbol) and put conid in the position grain.
		// New tables come from the idempotent DDL above, but two things it cannot
		// do are handled here: an existing `positions` view is not replaced by
		// CREATE VIEW IF NOT EXISTS, and an existing market_prices keeps its old
		// primary key (SQLite cannot alter one in place).
		//
		// Dropping market_prices is safe at any version: it is a cache of quotes,
		// re-populated by ibkr_refresh_marks. No trade data is touched by any of
		// this, so the migration is safe against the shared ledger.
		if (row.version < SCHEMA_VERSION) {
			this.db.exec(`
				DROP TABLE IF EXISTS market_prices;
				${MARKET_PRICES_DDL};
				DROP VIEW IF EXISTS positions;
				CREATE VIEW positions ${POSITIONS_VIEW_SELECT};
			`);
			this.db.prepare("UPDATE schema_version SET version = ?").run(SCHEMA_VERSION);
			this.logger.warn(`Ledger migrated v${row.version} → v${SCHEMA_VERSION}; market marks were cleared — re-run ibkr_refresh_marks.`);
		}
	}

	// ── writes (idempotent on the primary key) ──

	upsertEquityTrade(row: EquityTradeRow): { inserted: boolean } {
		const info = this.db
			.prepare(
				`INSERT INTO equity_trades (trade_id, account_id, symbol, side, price, quantity, date, fee, order_id, conid, currency)
				 VALUES (@trade_id, @account_id, @symbol, @side, @price, @quantity, @date, @fee, @order_id, @conid, @currency)
				 ON CONFLICT(trade_id) DO NOTHING`,
			)
			.run(row);
		return { inserted: info.changes > 0 };
	}

	upsertOptionTrade(row: OptionTradeRow): { inserted: boolean } {
		const info = this.db
			.prepare(
				`INSERT INTO option_trades (trade_id, account_id, symbol, type, strike, price, quantity, date, expiration, fee, order_id, conid, currency)
				 VALUES (@trade_id, @account_id, @symbol, @type, @strike, @price, @quantity, @date, @expiration, @fee, @order_id, @conid, @currency)
				 ON CONFLICT(trade_id) DO NOTHING`,
			)
			.run(row);
		return { inserted: info.changes > 0 };
	}

	upsertFuturesTrade(row: FuturesTradeRow): { inserted: boolean } {
		const info = this.db
			.prepare(
				`INSERT INTO futures_trades (trade_id, account_id, symbol, side, price, quantity, multiplier, date, expiration, fee, order_id, conid, currency)
				 VALUES (@trade_id, @account_id, @symbol, @side, @price, @quantity, @multiplier, @date, @expiration, @fee, @order_id, @conid, @currency)
				 ON CONFLICT(trade_id) DO NOTHING`,
			)
			.run(row);
		return { inserted: info.changes > 0 };
	}

	upsertFopTrade(row: FopTradeRow): { inserted: boolean } {
		const info = this.db
			.prepare(
				`INSERT INTO fop_trades (trade_id, account_id, symbol, type, strike, price, quantity, multiplier, date, expiration, fee, order_id, conid, currency)
				 VALUES (@trade_id, @account_id, @symbol, @type, @strike, @price, @quantity, @multiplier, @date, @expiration, @fee, @order_id, @conid, @currency)
				 ON CONFLICT(trade_id) DO NOTHING`,
			)
			.run(row);
		return { inserted: info.changes > 0 };
	}

	upsertCashflow(row: CashflowRow): { inserted: boolean } {
		const info = this.db
			.prepare(
				`INSERT INTO cashflow (id, account_id, symbol, type, amount, date, note)
				 VALUES (@id, @account_id, @symbol, @type, @amount, @date, @note)
				 ON CONFLICT(id) DO NOTHING`,
			)
			.run(row);
		return { inserted: info.changes > 0 };
	}

	/**
	 * Write a mark. `conid` is optional so callers holding only a symbol (manual
	 * marks, equity-only paths) still work; it stores the empty-string sentinel,
	 * which is exactly what the positions view falls back to for conid-less rows.
	 */
	upsertMarketPrice(symbol: string, price: number, asof: string, conid: string | null = null): void {
		this.db
			.prepare(
				`INSERT INTO market_prices (conid, symbol, price, asof) VALUES (?, ?, ?, ?)
				 ON CONFLICT(conid, symbol) DO UPDATE SET price = excluded.price, asof = excluded.asof`,
			)
			.run(conid ?? "", symbol, price, asof);
	}

	/** Write the agent's reasoning onto whichever trade table holds this id. */
	setReasoning(tradeId: string, reasoning: string): number {
		const e = this.db.prepare("UPDATE equity_trades SET reasoning = ? WHERE trade_id = ?").run(reasoning, tradeId);
		const o = this.db.prepare("UPDATE option_trades SET reasoning = ? WHERE trade_id = ?").run(reasoning, tradeId);
		const f = this.db.prepare("UPDATE futures_trades SET reasoning = ? WHERE trade_id = ?").run(reasoning, tradeId);
		const p = this.db.prepare("UPDATE fop_trades SET reasoning = ? WHERE trade_id = ?").run(reasoning, tradeId);
		return e.changes + o.changes + f.changes + p.changes;
	}

	// ── reads ──

	/**
	 * Everything held in the ledger that could carry a mark, one row per distinct
	 * (conid, symbol) — the same grain the positions view joins on. Each row keeps
	 * its asset class and conid so the caller can build a real TWS contract
	 * instead of guessing that a bare symbol means a stock.
	 */
	getMarkTargets(): MarkTarget[] {
		return this.db
			.prepare(
				`SELECT symbol, conid, sec_type, currency FROM (
					SELECT symbol, conid, 'STK' AS sec_type, currency FROM equity_trades
					UNION
					SELECT symbol, conid, 'OPT' AS sec_type, currency FROM option_trades
					UNION
					SELECT symbol, conid, 'FUT' AS sec_type, currency FROM futures_trades
					UNION
					SELECT symbol, conid, 'FOP' AS sec_type, currency FROM fop_trades
				) GROUP BY conid, symbol ORDER BY symbol, conid`,
			)
			.all() as MarkTarget[];
	}

	getPositions(accountId?: string): PositionRow[] {
		if (accountId) {
			return this.db.prepare("SELECT * FROM positions WHERE account_id = ?").all(accountId) as PositionRow[];
		}
		return this.db.prepare("SELECT * FROM positions").all() as PositionRow[];
	}

	getTrade(tradeId: string): (EquityTradeRow | OptionTradeRow | FuturesTradeRow | FopTradeRow) & { reasoning: string | null } | undefined {
		const eq = this.db.prepare("SELECT * FROM equity_trades WHERE trade_id = ?").get(tradeId);
		if (eq) return eq as EquityTradeRow & { reasoning: string | null };
		const opt = this.db.prepare("SELECT * FROM option_trades WHERE trade_id = ?").get(tradeId);
		if (opt) return opt as OptionTradeRow & { reasoning: string | null };
		const fut = this.db.prepare("SELECT * FROM futures_trades WHERE trade_id = ?").get(tradeId);
		if (fut) return fut as FuturesTradeRow & { reasoning: string | null };
		const fop = this.db.prepare("SELECT * FROM fop_trades WHERE trade_id = ?").get(tradeId);
		return fop as (FopTradeRow & { reasoning: string | null }) | undefined;
	}

	/** Row counts per table + the derived view (diagnostics). */
	counts(): Record<string, number> {
		const n = (table: string) => (this.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
		return {
			equity_trades: n("equity_trades"),
			option_trades: n("option_trades"),
			futures_trades: n("futures_trades"),
			fop_trades: n("fop_trades"),
			cashflow: n("cashflow"),
			market_prices: n("market_prices"),
			positions: n("positions"),
		};
	}

	/** A few trade ids across the ledgers (equity, option, futures, then FOP). */
	firstTradeIds(limit: number): Array<{ trade_id: string; symbol: string; kind: "equity" | "option" | "futures" | "fop" }> {
		type Row = { trade_id: string; symbol: string; kind: "equity" | "option" | "futures" | "fop" };
		const out: Row[] = [];
		const sources: Array<[Row["kind"], string]> = [
			["equity", "equity_trades"],
			["option", "option_trades"],
			["futures", "futures_trades"],
			["fop", "fop_trades"],
		];
		for (const [kind, table] of sources) {
			const remaining = limit - out.length;
			if (remaining <= 0) break;
			out.push(
				...(this.db
					.prepare(`SELECT trade_id, symbol, '${kind}' AS kind FROM ${table} LIMIT ?`)
					.all(remaining) as Row[]),
			);
		}
		return out;
	}

	close(): void {
		this.db.close();
	}
}
