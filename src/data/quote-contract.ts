/**
 * buildQuoteContract — the routing decision behind every market data request.
 *
 * Kept in its own module, free of any socket or connection state, because the
 * rules below are the interesting part and they should be testable without a
 * gateway (and without the class that owns the TWS connection).
 */

// Type-only import on purpose: @stoqey/ib is CommonJS, and a value import of the
// SecType enum makes this module unloadable under Node's ESM type-stripping (how
// the unit tests run it). SecType is a string enum whose members equal their
// names, so the literals below are the same values, minus the runtime dependency.
import type { Contract, SecType } from "@stoqey/ib";

/** What the ledger knows about an instrument, as far as quoting it goes. */
export type QuoteTarget = {
	symbol: string;
	conid?: string | number | null;
	/** 'STK' | 'OPT' | 'FUT' | 'FOP'. Defaults to STK when absent. */
	sec_type?: string | null;
	currency?: string | null;
};

const STK = "STK" as SecType;
const SEC_TYPES: Record<string, SecType> = {
	STK,
	OPT: "OPT" as SecType,
	FUT: "FUT" as SecType,
	FOP: "FOP" as SecType,
};

/**
 * Turn a ledger row into a TWS contract, or null when it cannot be identified.
 *
 * TWS resolves a market data request to exactly one contract or rejects it. A
 * stock is pinned down by symbol + currency on SMART, which is why the bare
 * symbol path works. Nothing else is: "ZN" is a *product*, not a contract — the
 * tradeable thing is "ZN expiring 2026-09 on CBOT", and futures are not routable
 * via SMART at all. Options additionally need strike and right.
 *
 * The ledger stores none of exchange/expiry/right, so for non-equities the conid
 * — IBKR's globally unique contract id, captured from Flex on every fill — is
 * the only usable key. No conid on a non-equity row means no quote, and saying
 * so plainly beats sending a request that comes back as error 200.
 */
export function buildQuoteContract(t: QuoteTarget): Contract | null {
	const currency = t.currency || "USD";
	const secType = SEC_TYPES[(t.sec_type || "STK").toUpperCase()] ?? STK;
	const conId = t.conid ? Number(t.conid) : NaN;

	if (Number.isFinite(conId) && conId > 0) {
		// Exchange is resolved from contract details later; SMART is already right
		// for equities, so they skip that lookup.
		return secType === STK
			? { conId, secType, currency, exchange: "SMART" }
			: { conId, secType, currency };
	}
	if (secType === STK) {
		return { symbol: t.symbol, secType, currency, exchange: "SMART" };
	}
	return null;
}
