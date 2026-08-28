import { test } from "node:test";
import assert from "node:assert/strict";
import pkg from "@stoqey/ib";
const { SecType } = pkg;
import { buildQuoteContract } from "../src/data/quote-contract.ts";

// buildQuoteContract is the routing decision behind every mark refresh: given
// what the ledger stored about an instrument, can we ask TWS for a quote, and
// as what? These tests pin the rules without needing a gateway.

test("an equity is quotable from a bare symbol on SMART", () => {
	assert.deepEqual(buildQuoteContract({ symbol: "AAPL" }), {
		symbol: "AAPL",
		secType: SecType.STK,
		currency: "USD",
		exchange: "SMART",
	});
});

test("currency defaults to USD but is honoured when the ledger has one", () => {
	assert.equal(buildQuoteContract({ symbol: "0941.HK", currency: "HKD" })!.currency, "HKD");
	assert.equal(buildQuoteContract({ symbol: "AAPL", currency: null })!.currency, "USD");
});

test("a conid takes precedence over the symbol — it is the exact contract", () => {
	const c = buildQuoteContract({ symbol: "AAPL", conid: "265598", sec_type: "STK" })!;
	assert.equal(c.conId, 265598);
	assert.equal(c.symbol, undefined); // conid alone identifies it; no ambiguity to add
	assert.equal(c.exchange, "SMART"); // equities route via SMART, no lookup needed
});

test("futures/options quote by conid and leave the exchange to be resolved", () => {
	for (const [sec_type, secType] of [["FUT", SecType.FUT], ["OPT", SecType.OPT], ["FOP", SecType.FOP]] as const) {
		const c = buildQuoteContract({ symbol: "ZN", conid: "840227361", sec_type })!;
		assert.equal(c.secType, secType);
		assert.equal(c.conId, 840227361);
		// Not SMART: futures route to a real venue, filled in from contract details.
		assert.equal(c.exchange, undefined);
	}
});

test("a non-equity with no conid is NOT quotable — the ledger lacks exchange/expiry/strike", () => {
	assert.equal(buildQuoteContract({ symbol: "ZN", sec_type: "FUT" }), null);
	assert.equal(buildQuoteContract({ symbol: "ES", sec_type: "FOP", conid: null }), null);
	assert.equal(buildQuoteContract({ symbol: "AAPL", sec_type: "OPT", conid: "" }), null);
});

test("a malformed conid falls back to the symbol path rather than sending garbage", () => {
	// Equity: still quotable by symbol.
	const stk = buildQuoteContract({ symbol: "AAPL", sec_type: "STK", conid: "not-a-number" })!;
	assert.equal(stk.conId, undefined);
	assert.equal(stk.symbol, "AAPL");
	// Non-equity: nothing left to fall back to.
	assert.equal(buildQuoteContract({ symbol: "ZN", sec_type: "FUT", conid: "not-a-number" }), null);
	assert.equal(buildQuoteContract({ symbol: "ZN", sec_type: "FUT", conid: "0" }), null);
});

test("an unknown asset class is treated as an equity rather than dropped", () => {
	const c = buildQuoteContract({ symbol: "AAA", sec_type: "WARRANT" })!;
	assert.equal(c.secType, SecType.STK);
});

test("asset class is case-insensitive (ledger writes upper, callers may not)", () => {
	assert.equal(buildQuoteContract({ symbol: "ZN", sec_type: "fut", conid: "1" })!.secType, SecType.FUT);
});
