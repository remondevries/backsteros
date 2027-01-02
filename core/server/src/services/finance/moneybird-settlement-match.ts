/**
 * Moneybird card authorisations settle under a NEW mutation id: the authorised
 * mutation stays in Moneybird as amount 0 / settlement_state "captured", but
 * Moneybird's synchronization list no longer returns it. The sync therefore
 * sees the local authorised row as an orphan and the settled mutation as new.
 *
 * These helpers decide which orphan row is the same card charge as which new
 * settled mutation, so the sync can update the existing row in place (keeping
 * its id and every user-set field) instead of deleting it and inserting a
 * fresh, uncategorized row.
 *
 * Moneybird exposes no link between the two mutations
 * (account_servicer_transaction_id, financial_statement_id and batch_reference
 * all differ), so matching is a strict heuristic and never guesses.
 */

export const SETTLEMENT_MATCH_MAX_DAYS_AFTER = 14;
export const SETTLEMENT_MATCH_MAX_DAYS_BEFORE = 1;

export type SettlementMatchLocalRow = {
  id: string;
  bookedOn: string;
  amountCents: number;
  currency: string;
  payee: string;
  memo: string | null;
};

export type SettlementMatchCandidate = {
  externalId: string;
  bookedOn: string;
  amountCents: number;
  currency: string;
  payee: string;
  memo: string | null;
  settlementState: string | null;
};

export type SettlementMatchResult = {
  /** local row id -> settled mutation external id (safe, unique both ways). */
  matches: Map<string, string>;
  /** local row id -> candidate external ids, when more than one pairing fits. */
  ambiguous: Map<string, string[]>;
};

export function normalizeSettlementDescription(
  value: string | null | undefined,
): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function descriptionOf(row: { payee: string; memo: string | null }): string {
  const memo = normalizeSettlementDescription(row.memo);
  return memo || normalizeSettlementDescription(row.payee);
}

function dayNumber(isoDate: string): number | null {
  const m = isoDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  return Math.round(
    Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000,
  );
}

export function isSettlementReplacementCandidate(
  candidate: SettlementMatchCandidate,
): boolean {
  const state = (candidate.settlementState ?? "").trim().toLowerCase();
  return state === "settled" && candidate.amountCents !== 0;
}

export function settlementCandidateFits(
  local: SettlementMatchLocalRow,
  candidate: SettlementMatchCandidate,
): boolean {
  if (!isSettlementReplacementCandidate(candidate)) return false;
  if (local.amountCents === 0) return false;
  if (candidate.amountCents !== local.amountCents) return false;
  if (
    local.currency.trim().toUpperCase() !==
    candidate.currency.trim().toUpperCase()
  ) {
    return false;
  }
  const localDescription = descriptionOf(local);
  if (!localDescription || localDescription !== descriptionOf(candidate)) {
    return false;
  }
  const localDay = dayNumber(local.bookedOn);
  const candidateDay = dayNumber(candidate.bookedOn);
  if (localDay == null || candidateDay == null) return false;
  const delta = candidateDay - localDay;
  return (
    delta >= -SETTLEMENT_MATCH_MAX_DAYS_BEFORE &&
    delta <= SETTLEMENT_MATCH_MAX_DAYS_AFTER
  );
}

/**
 * Pair orphaned local rows with new settled mutations.
 * A pairing is only returned when the local row has exactly one fitting
 * candidate and that candidate fits exactly one local row.
 */
export function matchSettledReplacements(
  locals: SettlementMatchLocalRow[],
  candidates: SettlementMatchCandidate[],
): SettlementMatchResult {
  const fitsByLocal = new Map<string, string[]>();
  const localsByCandidate = new Map<string, string[]>();
  for (const local of locals) {
    const fits: string[] = [];
    for (const candidate of candidates) {
      if (!settlementCandidateFits(local, candidate)) continue;
      fits.push(candidate.externalId);
      const list = localsByCandidate.get(candidate.externalId) ?? [];
      list.push(local.id);
      localsByCandidate.set(candidate.externalId, list);
    }
    fitsByLocal.set(local.id, fits);
  }

  const matches = new Map<string, string>();
  const ambiguous = new Map<string, string[]>();
  for (const local of locals) {
    const fits = fitsByLocal.get(local.id) ?? [];
    if (fits.length === 0) continue;
    if (fits.length === 1) {
      const candidateId = fits[0]!;
      if ((localsByCandidate.get(candidateId) ?? []).length === 1) {
        matches.set(local.id, candidateId);
        continue;
      }
    }
    ambiguous.set(local.id, fits);
  }
  return { matches, ambiguous };
}

/** True when Moneybird kept the mutation as a captured (zeroed) authorisation. */
export function isCapturedMoneybirdMutation(mutation: {
  settlementState: string | null;
}): boolean {
  return (mutation.settlementState ?? "").trim().toLowerCase() === "captured";
}
