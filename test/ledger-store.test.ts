import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LedgerStore } from "../src/data/ledger-store.ts";
import type { EquityTradeRow, OptionTradeRow, CashflowRow, FuturesTradeRow, FopTradeRow } from "../src/data/ledger-store.ts";

const silentLogger = { info() {}, warn() {}, error() {} };

function freshStore(): LedgerStore {
	return new LedgerStore(":memory:", silentLogger);
}

function equityRow(overrides: Partial<EquityTradeRow>): EquityTradeRow {
	return {
		trade_id: "t-1",
		account_id: "DU1",
		symbol: "0941.HK",
		side: "buy",
		price: 80,
		quantity: 100000,
		date: "2026-01-02",
		fee: 0,
		order_id: null,
		conid: null,
		currency: "HKD",
		...overrides,
	};
}

function optionRow(overrides: Partial<OptionTradeRow>): OptionTradeRow {
	return {
		trade_id: "o-1",
		account_id: "DU1",
		symbol: "AAPL",
		type: "call",
		strike: 200,
		price: 3.2,
		quantity: -5,
		date: "2026-01-15",
		expiration: "2026-02-20",
		fee: -1,
		order_id: null,
		conid: null,
		currency: "USD",
		...overrides,
	};
}

function cashflow(overrides: Partial<CashflowRow>): CashflowRow {
	return {
		id: "cf-1",
		account_id: "DU1",
		symbol: "0941.HK",
		type: "premium",
		amount: 10000,
		date: "2026-01-15",
		note: null,
		...overrides,
	};
}

function futuresRow(overrides: Partial<FuturesTradeRow>): FuturesTradeRow {
	return {
		trade_id: "f-1",
		account_id: "DU1",
		symbol: "ZN",
		side: "buy",
		price: 111,
		quantity: 10,
		multiplier: 1000,
		date: "2026-01-02",
		expiration: "2026-09-21",
		fee: 0,
		order_id: null,
		conid: null,
		currency: "USD",
		...overrides,
	};
}

function fopRow(overrides: Partial<FopTradeRow>): FopTradeRow {
	return {
		trade_id: "fo-1",
		account_id: "DU1",
		symbol: "ES",
		type: "put",
		strike: 5200,
		price: 41.25,
		quantity: -2,
		multiplier: 50,
		date: "2026-01-15",
		expiration: "2026-09-18",
		fee: -3.7,
		order_id: null,
		conid: null,
		currency: "USD",
		...overrides,
	};
}

test("upsert is idempotent on trade_id (DO NOTHING, no overwrite)", () => {
	const store = freshStore();
	assert.equal(store.upsertEquityTrade(equityRow({ trade_id: "dup" })).inserted, true);
	assert.equal(store.upsertEquityTrade(equityRow({ trade_id: "dup", price: 999 })).inserted, false);
	const positions = store.getPositions("DU1");
	assert.equal(positions.length, 1);
	assert.equal(positions[0].book_value, 80 * 100000); // price stayed 80
	store.close();
});

test("a conflicting re-upsert does NOT wipe an already-written reasoning", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "keep" }));
	store.setReasoning("keep", "core position");
	// A later reconcile pass re-inserts the same fill:
	assert.equal(store.upsertEquityTrade(equityRow({ trade_id: "keep" })).inserted, false);
	const row = store.getTrade("keep") as { reasoning: string | null };
	assert.equal(row.reasoning, "core position");
	store.close();
});

test("cashflow upsert is idempotent on id", () => {
	const store = freshStore();
	assert.equal(store.upsertCashflow(cashflow({ id: "x" })).inserted, true);
	assert.equal(store.upsertCashflow(cashflow({ id: "x", amount: 999 })).inserted, false);
	store.close();
});

test("positions view reconciles the 0941.HK worked example (total_return = 453,000)", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "eq-buy", side: "buy", price: 80, quantity: 100000 }));
	store.upsertEquityTrade(equityRow({ trade_id: "eq-sell", side: "sell", price: 82, quantity: -20000, date: "2026-03-02" }));

	for (let i = 0; i < 5; i++) {
		store.upsertCashflow(cashflow({ id: `tx-prem-${i}`, type: "premium", amount: 10000 }));
		store.upsertCashflow(cashflow({ id: `tx-fee-${i}`, type: "fee", amount: -1000 }));
	}
	store.upsertMarketPrice("0941.HK", 84.6, "2026-03-10");

	const [pos] = store.getPositions("DU1");
	assert.equal(pos.position, 80000);
	assert.equal(pos.book_value, 6_360_000);
	assert.equal(pos.cost, 79.5);
	assert.equal(pos.mark_to_market, 6_768_000);
	assert.equal(pos.premium, 50_000);
	assert.equal(pos.carry, -5_000);
	assert.equal(pos.total_return, 453_000);
	store.close();
});

test("carry sums option_roll into premium and trade fees + non-trade cashflows into carry", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "eq", symbol: "TST", quantity: 100, price: 10, fee: -2, currency: "USD" }));
	store.upsertOptionTrade(optionRow({ trade_id: "opt", symbol: "TST", fee: -1 }));
	store.upsertCashflow(cashflow({ id: "roll", symbol: "TST", type: "option_roll", amount: 300 }));
	store.upsertCashflow(cashflow({ id: "div", symbol: "TST", type: "dividend", amount: 50 }));
	store.upsertMarketPrice("TST", 11, "2026-03-10");

	const [pos] = store.getPositions("DU1");
	// premium = option_roll cashflow only (option legs deferred) = 300
	assert.equal(pos.premium, 300);
	// carry = dividend(50) + equity_fee(-2) + option_fee(-1) = 47
	assert.equal(pos.carry, 47);
	store.close();
});

test("cost is NULL when the net position is flat", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "in", symbol: "FLAT", quantity: 100, price: 10 }));
	store.upsertEquityTrade(equityRow({ trade_id: "out", symbol: "FLAT", quantity: -100, price: 12, side: "sell" }));
	const [pos] = store.getPositions("DU1");
	assert.equal(pos.position, 0);
	assert.equal(pos.cost, null);
	store.close();
});

test("a position with no market price yields NULL mtm but real premium/carry", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "nomark", symbol: "NOPX", quantity: 100, price: 10 }));
	store.upsertCashflow(cashflow({ id: "p", symbol: "NOPX", type: "premium", amount: 500 }));
	const [pos] = store.getPositions("DU1");
	assert.equal(pos.current_price, null);
	assert.equal(pos.mark_to_market, null);
	assert.equal(pos.total_return, null); // NULL propagates through the arithmetic
	assert.equal(pos.premium, 500);
	store.close();
});

test("upsertMarketPrice overwrites the prior mark on conflict", () => {
	const store = freshStore();
	store.upsertMarketPrice("AAA", 10, "2026-01-01");
	store.upsertMarketPrice("AAA", 20, "2026-01-02");
	store.upsertEquityTrade(equityRow({ trade_id: "a", symbol: "AAA", quantity: 10, price: 5 }));
	const [pos] = store.getPositions("DU1");
	assert.equal(pos.current_price, 20);
	assert.equal(pos.mark_to_market, 200);
	store.close();
});

test("setReasoning round-trips and is keyed by trade_id (equity and option)", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "eq-r" }));
	store.upsertOptionTrade(optionRow({ trade_id: "opt-r" }));
	assert.equal(store.setReasoning("eq-r", "equity why"), 1);
	assert.equal(store.setReasoning("opt-r", "option why"), 1);
	assert.equal(store.setReasoning("nope", "x"), 0);
	assert.equal((store.getTrade("eq-r") as { reasoning: string | null }).reasoning, "equity why");
	assert.equal((store.getTrade("opt-r") as { reasoning: string | null }).reasoning, "option why");
	store.close();
});

test("getMarkTargets returns distinct symbols across the trade ledgers", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "e1", symbol: "AAA" }));
	store.upsertEquityTrade(equityRow({ trade_id: "e2", symbol: "AAA" }));
	store.upsertEquityTrade(equityRow({ trade_id: "e3", symbol: "BBB" }));
	store.upsertOptionTrade(optionRow({ trade_id: "o1", symbol: "CCC" }));
	const symbols = store.getMarkTargets().map((s) => s.symbol);
	assert.deepEqual(symbols, ["AAA", "BBB", "CCC"]);
	store.close();
});

test("getMarkTargets carries the conid and asset class needed to build a contract", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "e", symbol: "AAPL", conid: "265598", currency: "USD" }));
	store.upsertFuturesTrade(futuresRow({ trade_id: "f", symbol: "ZN", conid: "840227361" }));
	store.upsertFopTrade(fopRow({ trade_id: "fo", symbol: "ES", conid: "712345678" }));

	const bySymbol = Object.fromEntries(store.getMarkTargets().map((t) => [t.symbol, t]));
	assert.deepEqual(bySymbol.AAPL, { symbol: "AAPL", conid: "265598", sec_type: "STK", currency: "USD" });
	assert.deepEqual(bySymbol.ZN, { symbol: "ZN", conid: "840227361", sec_type: "FUT", currency: "USD" });
	assert.deepEqual(bySymbol.ES, { symbol: "ES", conid: "712345678", sec_type: "FOP", currency: "USD" });
	store.close();
});

test("two expiries of one futures product stay separate positions with separate marks", () => {
	const store = freshStore();
	// A roll: same product symbol "ZN", two contracts. Keyed only by symbol these
	// would merge into one position and the second mark would clobber the first.
	store.upsertFuturesTrade(futuresRow({ trade_id: "front", symbol: "ZN", conid: "111", quantity: 10, price: 111, expiration: "2026-09-21" }));
	store.upsertFuturesTrade(futuresRow({ trade_id: "back", symbol: "ZN", conid: "222", quantity: -10, price: 112, side: "sell", expiration: "2026-12-21" }));
	store.upsertMarketPrice("ZN", 111.5, "2026-03-10", "111");
	store.upsertMarketPrice("ZN", 112.5, "2026-03-10", "222");

	const rows = store.getPositions("DU1").sort((a, b) => (a.conid ?? "").localeCompare(b.conid ?? ""));
	assert.equal(rows.length, 2);
	assert.equal(rows[0].conid, "111");
	assert.equal(rows[0].position, 10);
	assert.equal(rows[0].current_price, 111.5);
	assert.equal(rows[0].total_return, 5_000);   // (111.5 − 111) × 10 × 1000
	assert.equal(rows[1].conid, "222");
	assert.equal(rows[1].position, -10);
	assert.equal(rows[1].current_price, 112.5);
	assert.equal(rows[1].total_return, -5_000);  // short into a rising mark
	store.close();
});

test("a conid-less mark still reaches a conid-less position (the legacy path)", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "e", symbol: "OLD", quantity: 100, price: 10, conid: null }));
	store.upsertMarketPrice("OLD", 12, "2026-03-10"); // no conid argument
	const [pos] = store.getPositions("DU1");
	assert.equal(pos.conid, null);
	assert.equal(pos.current_price, 12);
	assert.equal(pos.mark_to_market, 1_200);
	store.close();
});

test("marks for different symbols do not collide under the empty-conid sentinel", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "a", symbol: "AAA", quantity: 10, price: 1, conid: null }));
	store.upsertEquityTrade(equityRow({ trade_id: "b", symbol: "BBB", quantity: 10, price: 1, conid: null }));
	store.upsertMarketPrice("AAA", 5, "2026-03-10");
	store.upsertMarketPrice("BBB", 7, "2026-03-10");
	const byS = Object.fromEntries(store.getPositions("DU1").map((r) => [r.symbol, r]));
	assert.equal(byS.AAA.current_price, 5);
	assert.equal(byS.BBB.current_price, 7);
	store.close();
});

test("accounts are isolated in the positions book", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "paper", account_id: "DU1", quantity: 100000 }));
	store.upsertEquityTrade(equityRow({ trade_id: "live", account_id: "U9", quantity: 500 }));

	assert.equal(store.getPositions("DU1").length, 1);
	assert.equal(store.getPositions("DU1")[0].position, 100000);
	assert.equal(store.getPositions("U9").length, 1);
	assert.equal(store.getPositions("U9")[0].position, 500);
	assert.equal(store.getPositions().length, 2);
	store.close();
});

test("the same symbol under two accounts stays separate", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "a1", account_id: "DU1", symbol: "SAME", quantity: 100, price: 10 }));
	store.upsertEquityTrade(equityRow({ trade_id: "a2", account_id: "U9", symbol: "SAME", quantity: 7, price: 10 }));
	store.upsertMarketPrice("SAME", 12, "2026-03-10");
	assert.equal(store.getPositions("DU1")[0].position, 100);
	assert.equal(store.getPositions("U9")[0].position, 7);
	store.close();
});

test("futures appear in the positions view with multiplier-scaled MTM and PnL", () => {
	const store = freshStore();
	// Buy 10 ZN @ 111.0, multiplier 1000; mark to 112.0 → +1.0 pt × 1000 × 10 = +10,000.
	store.upsertFuturesTrade(futuresRow({ trade_id: "zn-buy", side: "buy", quantity: 10, price: 111, multiplier: 1000 }));
	store.upsertMarketPrice("ZN", 112, "2026-03-10");

	const [pos] = store.getPositions("DU1");
	assert.equal(pos.sec_type, "FUT");
	assert.equal(pos.position, 10);
	assert.equal(pos.book_value, 1_110_000);       // 111 × 10 × 1000
	assert.equal(pos.mark_to_market, 1_120_000);   // 112 × 10 × 1000
	assert.equal(pos.total_return, 10_000);        // (mark − book) with no premium/carry
	store.close();
});

test("equity and futures positions coexist without cross-contaminating the view", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "e", symbol: "AAPL", quantity: 100, price: 200, currency: "USD" }));
	store.upsertFuturesTrade(futuresRow({ trade_id: "f", symbol: "ZN", quantity: 5, price: 110, multiplier: 1000 }));
	store.upsertMarketPrice("AAPL", 210, "2026-03-10");
	store.upsertMarketPrice("ZN", 110, "2026-03-10");

	const rows = store.getPositions("DU1").sort((a, b) => a.symbol.localeCompare(b.symbol));
	assert.equal(rows.length, 2);
	const aapl = rows.find((r) => r.symbol === "AAPL")!;
	const zn = rows.find((r) => r.symbol === "ZN")!;
	assert.equal(aapl.sec_type, "STK");
	assert.equal(aapl.mark_to_market, 21_000);     // 210 × 100 × 1 (equity multiplier)
	assert.equal(zn.sec_type, "FUT");
	assert.equal(zn.total_return, 0);              // marked at entry → flat PnL
	assert.equal(store.counts().futures_trades, 1);
	store.close();
});

test("setReasoning writes onto a futures trade too", () => {
	const store = freshStore();
	store.upsertFuturesTrade(futuresRow({ trade_id: "zn-1" }));
	assert.equal(store.setReasoning("zn-1", "duration hedge for the cash book"), 1);
	const t = store.getTrade("zn-1");
	assert.equal((t as { reasoning: string | null }).reasoning, "duration hedge for the cash book");
	store.close();
});

test("FOP upsert is idempotent and lands in its own ledger, not option_trades", () => {
	const store = freshStore();
	assert.equal(store.upsertFopTrade(fopRow({ trade_id: "fo-dup" })).inserted, true);
	assert.equal(store.upsertFopTrade(fopRow({ trade_id: "fo-dup", price: 999 })).inserted, false);
	const counts = store.counts();
	assert.equal(counts.fop_trades, 1);
	assert.equal(counts.option_trades, 0);
	store.close();
});

test("FOP legs contribute fees to carry without creating a position (same as equity options)", () => {
	const store = freshStore();
	store.upsertFuturesTrade(futuresRow({ trade_id: "f", symbol: "ES", quantity: 2, price: 5100, multiplier: 50 }));
	// A protective put on the same underlying: fee only, no position of its own.
	store.upsertFopTrade(fopRow({ trade_id: "fo", symbol: "ES", fee: -3.7 }));
	store.upsertMarketPrice("ES", 5100, "2026-03-10");

	const rows = store.getPositions("DU1");
	assert.equal(rows.length, 1, "the FOP leg must not surface as a separate position row");
	assert.equal(rows[0].sec_type, "FUT");
	assert.equal(rows[0].position, 2);
	assert.equal(rows[0].carry, -3.7);          // FOP fee folded into carry
	assert.equal(rows[0].total_return, -3.7);   // marked at entry → PnL is the fee alone
	store.close();
});

test("FOP and equity-option fees on the same symbol both fold into carry", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "e", symbol: "MIX", quantity: 100, price: 10, fee: -2, currency: "USD" }));
	store.upsertOptionTrade(optionRow({ trade_id: "o", symbol: "MIX", fee: -1 }));
	store.upsertFopTrade(fopRow({ trade_id: "fo", symbol: "MIX", fee: -4 }));
	store.upsertMarketPrice("MIX", 10, "2026-03-10");

	const [pos] = store.getPositions("DU1");
	assert.equal(pos.carry, -7); // equity fee(-2) + option fee(-1) + FOP fee(-4)
	store.close();
});

test("setReasoning and getTrade reach a FOP row", () => {
	const store = freshStore();
	store.upsertFopTrade(fopRow({ trade_id: "fo-r" }));
	assert.equal(store.setReasoning("fo-r", "tail hedge on the ES long"), 1);
	const t = store.getTrade("fo-r") as FopTradeRow & { reasoning: string | null };
	assert.equal(t.reasoning, "tail hedge on the ES long");
	assert.equal(t.multiplier, 50);
	assert.equal(t.strike, 5200);
	store.close();
});

test("getMarkTargets and firstTradeIds span the FOP ledger too", () => {
	const store = freshStore();
	store.upsertEquityTrade(equityRow({ trade_id: "e1", symbol: "AAA" }));
	store.upsertFopTrade(fopRow({ trade_id: "fo1", symbol: "ZZZ" }));
	assert.deepEqual(store.getMarkTargets().map((s) => s.symbol), ["AAA", "ZZZ"]);
	const ids = store.firstTradeIds(10);
	assert.deepEqual(
		ids.map((r) => r.kind).sort(),
		["equity", "fop"],
	);
	// The limit is still respected across the four ledgers.
	assert.equal(store.firstTradeIds(1).length, 1);
	store.close();
});

test("migrates a symbol-keyed (v3) market_prices to the conid-keyed table", () => {
	const dir = mkdtempSync(join(tmpdir(), "ledger-mig-v3-"));
	const dbPath = join(dir, "ledger.sqlite");
	// v3: all four ledgers exist, but marks are keyed by symbol alone — so the two
	// ZN expiries below could only ever hold one mark between them.
	const raw = new Database(dbPath);
	raw.exec(`
		CREATE TABLE equity_trades (trade_id TEXT PRIMARY KEY, account_id TEXT, symbol TEXT, side TEXT, price REAL, quantity INTEGER, date TEXT, fee REAL DEFAULT 0, order_id TEXT, conid TEXT, currency TEXT, reasoning TEXT);
		CREATE TABLE option_trades (trade_id TEXT PRIMARY KEY, account_id TEXT, symbol TEXT, type TEXT, strike REAL, price REAL, quantity INTEGER, date TEXT, expiration TEXT, fee REAL DEFAULT 0, order_id TEXT, conid TEXT, currency TEXT, reasoning TEXT);
		CREATE TABLE futures_trades (trade_id TEXT PRIMARY KEY, account_id TEXT, symbol TEXT, side TEXT, price REAL, quantity INTEGER, multiplier REAL DEFAULT 1, date TEXT, expiration TEXT, fee REAL DEFAULT 0, order_id TEXT, conid TEXT, currency TEXT, reasoning TEXT);
		CREATE TABLE fop_trades (trade_id TEXT PRIMARY KEY, account_id TEXT, symbol TEXT, type TEXT, strike REAL, price REAL, quantity INTEGER, multiplier REAL DEFAULT 1, date TEXT, expiration TEXT, fee REAL DEFAULT 0, order_id TEXT, conid TEXT, currency TEXT, reasoning TEXT);
		CREATE TABLE cashflow (id TEXT PRIMARY KEY, account_id TEXT, symbol TEXT, type TEXT, amount REAL, date TEXT, note TEXT);
		CREATE TABLE market_prices (symbol TEXT PRIMARY KEY, price REAL, asof TEXT);
		CREATE TABLE schema_version (version INTEGER NOT NULL);
		INSERT INTO schema_version (version) VALUES (3);
		CREATE VIEW positions AS SELECT account_id, symbol, SUM(quantity) AS position FROM futures_trades GROUP BY account_id, symbol;
		INSERT INTO futures_trades (trade_id, account_id, symbol, side, price, quantity, multiplier, date, expiration, conid) VALUES
			('front','DU1','ZN','buy',111,10,1000,'2026-01-02','2026-09-21','111'),
			('back','DU1','ZN','sell',112,-10,1000,'2026-01-02','2026-12-21','222');
		INSERT INTO market_prices (symbol, price, asof) VALUES ('ZN', 111.5, '2026-02-01');
	`);
	raw.close();

	const store = new LedgerStore(dbPath, silentLogger);
	// The stale symbol-keyed mark is gone (marks are a re-pullable cache)…
	assert.equal(store.counts().market_prices, 0);
	// …and the rebuilt table now holds one mark per contract.
	store.upsertMarketPrice("ZN", 111.5, "2026-03-10", "111");
	store.upsertMarketPrice("ZN", 112.5, "2026-03-10", "222");
	const rows = store.getPositions("DU1").sort((a, b) => (a.conid ?? "").localeCompare(b.conid ?? ""));
	assert.equal(rows.length, 2);
	assert.equal(rows[0].current_price, 111.5);
	assert.equal(rows[1].current_price, 112.5);
	assert.equal(store.counts().futures_trades, 2); // trade data untouched
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

test("migrates a pre-FOP (v2) database: adds fop_trades and rebuilds the positions view", () => {
	const dir = mkdtempSync(join(tmpdir(), "ledger-mig-v2-"));
	const dbPath = join(dir, "ledger.sqlite");
	// A v2 database: futures already exist, but there is no fop_trades table and
	// the positions view predates the FOP fee union.
	const raw = new Database(dbPath);
	raw.exec(`
		CREATE TABLE equity_trades (trade_id TEXT PRIMARY KEY, account_id TEXT, symbol TEXT, side TEXT, price REAL, quantity INTEGER, date TEXT, fee REAL DEFAULT 0, order_id TEXT, conid TEXT, currency TEXT, reasoning TEXT);
		CREATE TABLE option_trades (trade_id TEXT PRIMARY KEY, account_id TEXT, symbol TEXT, type TEXT, strike REAL, price REAL, quantity INTEGER, date TEXT, expiration TEXT, fee REAL DEFAULT 0, order_id TEXT, conid TEXT, currency TEXT, reasoning TEXT);
		CREATE TABLE futures_trades (trade_id TEXT PRIMARY KEY, account_id TEXT, symbol TEXT, side TEXT, price REAL, quantity INTEGER, multiplier REAL DEFAULT 1, date TEXT, expiration TEXT, fee REAL DEFAULT 0, order_id TEXT, conid TEXT, currency TEXT, reasoning TEXT);
		CREATE TABLE cashflow (id TEXT PRIMARY KEY, account_id TEXT, symbol TEXT, type TEXT, amount REAL, date TEXT, note TEXT);
		CREATE TABLE market_prices (symbol TEXT PRIMARY KEY, price REAL, asof TEXT);
		CREATE TABLE schema_version (version INTEGER NOT NULL);
		INSERT INTO schema_version (version) VALUES (2);
		CREATE VIEW positions AS SELECT account_id, symbol, SUM(quantity) AS position FROM futures_trades GROUP BY account_id, symbol;
		INSERT INTO futures_trades (trade_id, account_id, symbol, side, price, quantity, multiplier, date, expiration) VALUES ('f1','DU1','ES','buy',5100,2,50,'2026-01-02','2026-09-18');
	`);
	raw.close();

	const store = new LedgerStore(dbPath, silentLogger);
	store.upsertFopTrade(fopRow({ trade_id: "fo", symbol: "ES", fee: -3.7 }));
	store.upsertMarketPrice("ES", 5100, "2026-03-10");

	const [es] = store.getPositions("DU1");
	// The rebuilt view exposes the full column set and folds the FOP fee in.
	assert.equal(es.sec_type, "FUT");
	assert.equal(es.position, 2);
	assert.equal(es.carry, -3.7);
	assert.equal(store.counts().fop_trades, 1);
	assert.equal(store.counts().futures_trades, 1); // pre-existing data untouched
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

test("migrates a pre-futures (v1) database: adds futures_trades and rebuilds the positions view", () => {
	const dir = mkdtempSync(join(tmpdir(), "ledger-mig-"));
	const dbPath = join(dir, "ledger.sqlite");
	// Stand up a realistic v1 database: the old equity-only schema, an equity
	// position, version=1, and the pre-futures positions view (no futures_trades).
	const raw = new Database(dbPath);
	raw.exec(`
		CREATE TABLE equity_trades (trade_id TEXT PRIMARY KEY, account_id TEXT, symbol TEXT, side TEXT, price REAL, quantity INTEGER, date TEXT, fee REAL DEFAULT 0, order_id TEXT, conid TEXT, currency TEXT, reasoning TEXT);
		CREATE TABLE option_trades (trade_id TEXT PRIMARY KEY, account_id TEXT, symbol TEXT, type TEXT, strike REAL, price REAL, quantity INTEGER, date TEXT, expiration TEXT, fee REAL DEFAULT 0, order_id TEXT, conid TEXT, currency TEXT, reasoning TEXT);
		CREATE TABLE cashflow (id TEXT PRIMARY KEY, account_id TEXT, symbol TEXT, type TEXT, amount REAL, date TEXT, note TEXT);
		CREATE TABLE market_prices (symbol TEXT PRIMARY KEY, price REAL, asof TEXT);
		CREATE TABLE schema_version (version INTEGER NOT NULL);
		INSERT INTO schema_version (version) VALUES (1);
		CREATE VIEW positions AS SELECT account_id, symbol, SUM(quantity) AS position FROM equity_trades GROUP BY account_id, symbol;
		INSERT INTO equity_trades (trade_id, account_id, symbol, side, price, quantity, date) VALUES ('e1','DU1','AAPL','buy',200,100,'2026-01-02');
	`);
	raw.close();

	// Reopen through LedgerStore → migrate() must upgrade v1 → v2 in place.
	const store = new LedgerStore(dbPath, silentLogger);
	// futures_trades now exists and accepts writes (table was added)…
	store.upsertFuturesTrade(futuresRow({ trade_id: "zn", symbol: "ZN", quantity: 10, price: 111, multiplier: 1000 }));
	store.upsertMarketPrice("ZN", 112, "2026-03-10");
	// …and the view was rebuilt: the futures position now surfaces (the old view could not express it).
	const zn = store.getPositions("DU1").find((r) => r.symbol === "ZN");
	assert.ok(zn, "futures position should appear after the v1→v2 view rebuild");
	assert.equal(zn!.total_return, 10_000);
	assert.equal(zn!.sec_type, "FUT");
	// Pre-existing equity data is untouched by the migration.
	const aapl = store.getPositions("DU1").find((r) => r.symbol === "AAPL");
	assert.equal(aapl!.position, 100);
	assert.equal(store.counts().futures_trades, 1);
	// v1 → v3 in one hop: the FOP ledger exists too.
	assert.equal(store.counts().fop_trades, 0);
	assert.equal(store.upsertFopTrade(fopRow({ trade_id: "fo" })).inserted, true);
	store.close();
	rmSync(dir, { recursive: true, force: true });
});
