/**
 * Cross-format duplicate detection for bank ledger inserts.
 *
 * CSV imports fingerprint a hash of the statement line. Moneybird, bunq and
 * Stripe fingerprint their own ids (`moneybird:<id>`, `bunq:<id>`, `stripe:<id>`).
 * The same booked line can therefore exist under two fingerprint formats.
 */

export type FingerprintFamily = "moneybird" | "bunq" | "stripe" | "csv" | "other";

export function fingerprintFamily(fingerprint: string): FingerprintFamily {
  const value = fingerprint.trim();
  if (value.startsWith("moneybird:")) return "moneybird";
  if (value.startsWith("bunq:")) return "bunq";
  if (value.startsWith("stripe:")) return "stripe";
  if (/^[0-9a-f]{64}$/i.test(value)) return "csv";
  return "other";
}

export function normalizeIbanOrText(value: string | null | undefined): string {
  const raw = (value ?? "").trim();
  if (!raw) return "";
  const compact = raw.replace(/\s+/g, "").toUpperCase();
  if (/^[A-Z]{2}\d{2}[A-Z0-9]{8,30}$/.test(compact)) return compact;
  return raw.toLowerCase().replace(/\s+/g, " ");
}

export function normalizeDescription(
  payee: string | null | undefined,
  memo: string | null | undefined,
): string {
  return `${payee ?? ""} ${memo ?? ""}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export type DedupeCandidate = {
  id: string;
  fingerprint: string;
  counterparty: string | null;
  payee: string | null;
  memo: string | null;
};

export type IncomingDedupeRow = {
  fingerprint: string;
  counterparty: string | null;
  payee: string | null;
  memo: string | null;
};

function counterpartyKey(row: {
  counterparty: string | null;
  payee: string | null;
}): string {
  const counterparty = normalizeIbanOrText(row.counterparty);
  if (counterparty) return `cp:${counterparty}`;
  const payee = normalizeIbanOrText(row.payee);
  return payee ? `payee:${payee}` : "";
}

/**
 * Pick one existing row from another fingerprint format that this insert
 * should attach to instead of inserting.
 *
 * `linkedCounts` is how many earlier cross-format skips already consumed each
 * existing row. A row can absorb one incoming row per copy already stored, so
 * a second legitimate same-day, same-amount payment still inserts once the
 * matching copies are used up.
 *
 * When several existing rows share the counterparty, description/reference is
 * the tiebreaker. If that still leaves more than one unused candidate and none
 * matches the description, the insert is kept.
 */
export function chooseCrossFormatMatch(
  incoming: IncomingDedupeRow,
  candidates: DedupeCandidate[],
  linkedCounts: ReadonlyMap<string, number>,
): DedupeCandidate | null {
  const incomingFamily = fingerprintFamily(incoming.fingerprint);
  const incomingKey = counterpartyKey(incoming);
  if (!incomingKey) return null;

  const unused = candidates.filter((candidate) => {
    if (candidate.fingerprint === incoming.fingerprint) return false;
    if (fingerprintFamily(candidate.fingerprint) === incomingFamily) return false;
    if (counterpartyKey(candidate) !== incomingKey) return false;
    return (linkedCounts.get(candidate.id) ?? 0) < 1;
  });
  if (unused.length === 0) return null;
  if (unused.length === 1) return unused[0]!;

  const incomingDescription = normalizeDescription(incoming.payee, incoming.memo);
  if (!incomingDescription) return null;
  const described = unused.filter(
    (candidate) =>
      normalizeDescription(candidate.payee, candidate.memo) === incomingDescription,
  );
  if (described.length === 1) return described[0]!;
  return null;
}
