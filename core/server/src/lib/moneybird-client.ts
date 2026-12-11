/**
 * Thin Moneybird REST client (API v2).
 * Moneybird IDs are large integers — always treat as strings.
 * @see https://developer.moneybird.com/introduction
 */

import { enqueueMoneybirdRequest } from "./moneybird-request-gate.js";

const MONEYBIRD_API_BASE = "https://moneybird.com/api/v2";

export type MoneybirdAdministration = {
  id: string;
  name: string;
  language: string | null;
  currency: string | null;
};

/**
 * Payment row on a Moneybird sales invoice. `price` is in the invoice
 * currency, `priceBase` in the administration (EUR) currency.
 */
export type MoneybirdInvoicePayment = {
  id: string;
  paymentDate: string | null;
  price: string | null;
  priceBase: string | null;
};

export type MoneybirdSalesInvoice = {
  id: string;
  invoiceId: string | null;
  state: string;
  invoiceDate: string | null;
  dueDate: string | null;
  reference: string | null;
  currency: string | null;
  totalPriceInclTax: string | null;
  totalPriceExclTax: string | null;
  /** Administration-currency (EUR) totals; equal to the face totals for EUR. */
  totalPriceInclTaxBase: string | null;
  totalPriceExclTaxBase: string | null;
  /** Unpaid amount in invoice currency / administration (EUR) currency. */
  totalUnpaid: string | null;
  totalUnpaidBase: string | null;
  payments: MoneybirdInvoicePayment[];
  contactId: string | null;
  contactName: string | null;
};

/** Purchase invoice (`documents/purchase_invoices`) — payables outstanding. */
export type MoneybirdPurchaseInvoice = {
  id: string;
  state: string;
  reference: string | null;
  date: string | null;
  dueDate: string | null;
  currency: string | null;
  totalPriceInclTax: string | null;
  totalPriceExclTax: string | null;
  totalPriceInclTaxBase: string | null;
  totalPriceExclTaxBase: string | null;
  /**
   * Not part of Moneybird's purchase_invoice_response schema. Mapped when
   * present for diagnostics, but payables never use these (OS-184).
   */
  totalUnpaid: string | null;
  totalUnpaidBase: string | null;
  /** Used to derive outstanding = total − payments (purchase payables path). */
  payments: MoneybirdInvoicePayment[];
  contactId: string | null;
  contactName: string | null;
};

export type MoneybirdInvoiceParty = {
  companyName: string | null;
  firstName: string | null;
  lastName: string | null;
  address1: string | null;
  address2: string | null;
  zipcode: string | null;
  city: string | null;
  country: string | null;
  customerId: string | null;
  phone: string | null;
  email: string | null;
  chamberOfCommerce: string | null;
  taxNumber: string | null;
  bankAccountNumber: string | null;
};

export type MoneybirdInvoiceLine = {
  id: string;
  description: string;
  amount: string | null;
  price: string | null;
  totalPriceExclTax: string | null;
  taxRateId: string | null;
  taxPercentage: string | null;
};

export type MoneybirdInvoiceTaxTotal = {
  taxRateId: string | null;
  taxableAmount: string | null;
  taxAmount: string | null;
  taxPercentage: string | null;
};

export type MoneybirdSalesInvoiceDetail = {
  id: string;
  invoiceId: string | null;
  state: string;
  language: string | null;
  identityId: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  reference: string | null;
  currency: string | null;
  pricesAreInclTax: boolean;
  totalPriceInclTax: string | null;
  totalPriceExclTax: string | null;
  totalPriceInclTaxBase: string | null;
  totalPriceExclTaxBase: string | null;
  totalUnpaid: string | null;
  totalUnpaidBase: string | null;
  payments: MoneybirdInvoicePayment[];
  contactId: string | null;
  recipient: MoneybirdInvoiceParty;
  lines: MoneybirdInvoiceLine[];
  taxTotals: MoneybirdInvoiceTaxTotal[];
};

/** History row from Moneybird `sales_invoices.events`. */
export type MoneybirdSalesInvoiceEvent = {
  action: string;
  createdAt: string | null;
  userId: string | null;
};

export type MoneybirdIdentity = MoneybirdInvoiceParty & {
  id: string;
};

export type MoneybirdTaxRate = {
  id: string;
  percentage: string | null;
  name: string | null;
};

export type MoneybirdFinancialAccount = {
  id: string;
  type: string | null;
  name: string;
  identifier: string | null;
  currency: string | null;
  provider: string | null;
  moneybirdAccount: boolean;
  active: boolean;
};

export type MoneybirdFinancialMutationSyncId = {
  id: string;
  version: number | null;
};

export type MoneybirdFinancialMutation = {
  id: string;
  amount: string;
  code: string | null;
  date: string;
  message: string | null;
  contraAccountName: string | null;
  contraAccountNumber: string | null;
  state: string | null;
  settlementState: string | null;
  financialAccountId: string | null;
  currency: string | null;
  accountServicerTransactionId: string | null;
  version: number | null;
  raw: Record<string, unknown>;
};

/** A payment booking on a financial mutation (links the bank line to an invoice/document). */
export type MoneybirdMutationPayment = {
  id: string;
  invoiceType: string;
  invoiceId: string;
};

/** File metadata from a Moneybird attachable (purchase invoice, receipt, sales invoice, …). */
export type MoneybirdAttachmentMeta = {
  id: string;
  filename: string | null;
  contentType: string | null;
  size: number | null;
};

export type MoneybirdDownloadedFile = {
  bytes: Uint8Array;
  contentType: string;
  filename: string | null;
};

/**
 * Moneybird `invoice_type` on a mutation payment → REST collection path under
 * `/api/v2/{administration_id}/…`.
 */
export function moneybirdAttachableCollectionPath(
  invoiceType: string,
): string | null {
  switch (invoiceType.trim()) {
    case "SalesInvoice":
      return "sales_invoices";
    case "ExternalSalesInvoice":
      return "external_sales_invoices";
    case "PurchaseInvoice":
      return "documents/purchase_invoices";
    case "Receipt":
      return "documents/receipts";
    case "GeneralJournalDocument":
      return "documents/general_journal_documents";
    case "GeneralDocument":
    case "TypelessDocument":
    case "Document":
      return "documents/general_documents";
    default:
      return null;
  }
}

export function mapMoneybirdMutationPayments(
  raw: unknown,
): MoneybirdMutationPayment[] {
  if (!Array.isArray(raw)) return [];
  const out: MoneybirdMutationPayment[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    const id = asStringId(record.id);
    const invoiceType = asOptionalString(record.invoice_type);
    const invoiceId = asStringId(record.invoice_id);
    if (!id || !invoiceType || !invoiceId) continue;
    out.push({ id, invoiceType, invoiceId });
  }
  return out;
}

export function mapMoneybirdAttachmentMeta(
  raw: Record<string, unknown>,
): MoneybirdAttachmentMeta | null {
  const id = asStringId(raw.id);
  if (!id) return null;
  const sizeRaw = raw.size ?? raw.byte_size;
  const size =
    typeof sizeRaw === "number" && Number.isFinite(sizeRaw) && sizeRaw >= 0
      ? Math.trunc(sizeRaw)
      : typeof sizeRaw === "string" && sizeRaw.trim()
        ? Number(sizeRaw)
        : null;
  return {
    id,
    filename: asOptionalString(raw.filename) ?? asOptionalString(raw.name),
    contentType:
      asOptionalString(raw.content_type) ?? asOptionalString(raw.mime_type),
    size: size != null && Number.isFinite(size) && size >= 0 ? size : null,
  };
}

export class MoneybirdApiError extends Error {
  readonly status: number;
  readonly body: string;
  /** Stable machine code for scheduler / API consumers (e.g. sync_in_progress). */
  readonly code: string | null;

  constructor(
    status: number,
    body: string,
    message?: string,
    code: string | null = null,
  ) {
    super(message ?? `Moneybird API error (${status})`);
    this.name = "MoneybirdApiError";
    this.status = status;
    this.body = body;
    this.code = code;
  }
}

function asStringId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  return null;
}

function asOptionalString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return null;
}

export function mapMoneybirdAdministration(
  raw: Record<string, unknown>,
): MoneybirdAdministration {
  const id = asStringId(raw.id);
  if (!id) {
    throw new Error("Moneybird administration missing id");
  }
  return {
    id,
    name: asOptionalString(raw.name) ?? "Administration",
    language: asOptionalString(raw.language),
    currency: asOptionalString(raw.currency),
  };
}

function mapMoneybirdInvoicePayments(raw: unknown): MoneybirdInvoicePayment[] {
  if (!Array.isArray(raw)) return [];
  const out: MoneybirdInvoicePayment[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    const id = asStringId(record.id);
    if (!id) continue;
    out.push({
      id,
      paymentDate: asOptionalString(record.payment_date),
      price: asMoneyAmount(record.price),
      priceBase: asMoneyAmount(record.price_base),
    });
  }
  return out;
}

export function mapMoneybirdSalesInvoice(
  raw: Record<string, unknown>,
): MoneybirdSalesInvoice {
  const id = asStringId(raw.id);
  if (!id) {
    throw new Error("Moneybird sales invoice missing id");
  }
  const contact =
    raw.contact && typeof raw.contact === "object" && !Array.isArray(raw.contact)
      ? (raw.contact as Record<string, unknown>)
      : null;
  const contactName =
    asOptionalString(contact?.company_name) ??
    asOptionalString(contact?.firstname) ??
    asOptionalString(contact?.lastname) ??
    null;

  return {
    id,
    invoiceId: asOptionalString(raw.invoice_id),
    state: asOptionalString(raw.state) ?? "unknown",
    invoiceDate: asOptionalString(raw.invoice_date),
    dueDate: asOptionalString(raw.due_date),
    reference: asOptionalString(raw.reference),
    currency: asOptionalString(raw.currency),
    totalPriceInclTax: asOptionalString(raw.total_price_incl_tax),
    totalPriceExclTax: asOptionalString(raw.total_price_excl_tax),
    totalPriceInclTaxBase: asMoneyAmount(raw.total_price_incl_tax_base),
    totalPriceExclTaxBase: asMoneyAmount(raw.total_price_excl_tax_base),
    totalUnpaid: asMoneyAmount(raw.total_unpaid),
    totalUnpaidBase: asMoneyAmount(raw.total_unpaid_base),
    payments: mapMoneybirdInvoicePayments(raw.payments),
    contactId: asStringId(raw.contact_id),
    contactName,
  };
}

export function mapMoneybirdPurchaseInvoice(
  raw: Record<string, unknown>,
): MoneybirdPurchaseInvoice {
  const id = asStringId(raw.id);
  if (!id) {
    throw new Error("Moneybird purchase invoice missing id");
  }
  const contact =
    raw.contact && typeof raw.contact === "object" && !Array.isArray(raw.contact)
      ? (raw.contact as Record<string, unknown>)
      : null;
  const contactName =
    asOptionalString(contact?.company_name) ??
    asOptionalString(contact?.firstname) ??
    asOptionalString(contact?.lastname) ??
    null;
  return {
    id,
    state: asOptionalString(raw.state) ?? "unknown",
    reference: asOptionalString(raw.reference),
    date: asOptionalString(raw.date),
    dueDate: asOptionalString(raw.due_date),
    currency: asOptionalString(raw.currency),
    totalPriceInclTax: asMoneyAmount(raw.total_price_incl_tax),
    totalPriceExclTax: asMoneyAmount(raw.total_price_excl_tax),
    totalPriceInclTaxBase: asMoneyAmount(raw.total_price_incl_tax_base),
    totalPriceExclTaxBase: asMoneyAmount(raw.total_price_excl_tax_base),
    totalUnpaid: asMoneyAmount(raw.total_unpaid),
    totalUnpaidBase: asMoneyAmount(raw.total_unpaid_base),
    payments: mapMoneybirdInvoicePayments(raw.payments),
    contactId: asStringId(raw.contact_id) ?? asStringId(contact?.id),
    contactName,
  };
}

function emptyParty(): MoneybirdInvoiceParty {
  return {
    companyName: null,
    firstName: null,
    lastName: null,
    address1: null,
    address2: null,
    zipcode: null,
    city: null,
    country: null,
    customerId: null,
    phone: null,
    email: null,
    chamberOfCommerce: null,
    taxNumber: null,
    bankAccountNumber: null,
  };
}

export function mapMoneybirdInvoiceParty(
  raw: Record<string, unknown> | null,
): MoneybirdInvoiceParty {
  if (!raw) return emptyParty();
  return {
    companyName: asOptionalString(raw.company_name),
    firstName: asOptionalString(raw.firstname),
    lastName: asOptionalString(raw.lastname),
    address1: asOptionalString(raw.address1),
    address2: asOptionalString(raw.address2),
    zipcode: asOptionalString(raw.zipcode),
    city: asOptionalString(raw.city),
    country: asOptionalString(raw.country),
    customerId: asOptionalString(raw.customer_id),
    phone: asOptionalString(raw.phone),
    email: asOptionalString(raw.email),
    chamberOfCommerce: asOptionalString(raw.chamber_of_commerce),
    taxNumber: asOptionalString(raw.tax_number),
    bankAccountNumber:
      asOptionalString(raw.bank_account_number) ??
      asOptionalString(raw.bank_account),
  };
}

export function mapMoneybirdIdentity(
  raw: Record<string, unknown>,
): MoneybirdIdentity {
  const id = asStringId(raw.id);
  if (!id) {
    throw new Error("Moneybird identity missing id");
  }
  return {
    id,
    ...mapMoneybirdInvoiceParty(raw),
  };
}

export function mapMoneybirdFinancialAccount(
  raw: Record<string, unknown>,
): MoneybirdFinancialAccount {
  const id = asStringId(raw.id);
  if (!id) {
    throw new Error("Moneybird financial account missing id");
  }
  return {
    id,
    type: asOptionalString(raw.type),
    name: asOptionalString(raw.name) ?? "Financial account",
    identifier: asOptionalString(raw.identifier),
    currency: asOptionalString(raw.currency),
    provider: asOptionalString(raw.provider),
    moneybirdAccount: Boolean(raw.moneybird_account),
    active: raw.active === undefined ? true : Boolean(raw.active),
  };
}

export function mapMoneybirdFinancialMutationSyncId(
  raw: Record<string, unknown>,
): MoneybirdFinancialMutationSyncId {
  const id = asStringId(raw.id);
  if (!id) {
    throw new Error("Moneybird financial mutation sync id missing id");
  }
  const versionRaw = raw.version;
  const version =
    typeof versionRaw === "number" && Number.isFinite(versionRaw)
      ? versionRaw
      : typeof versionRaw === "string" && versionRaw.trim()
        ? Number(versionRaw)
        : null;
  return {
    id,
    version: version != null && Number.isFinite(version) ? version : null,
  };
}

export function mapMoneybirdFinancialMutation(
  raw: Record<string, unknown>,
): MoneybirdFinancialMutation {
  const id = asStringId(raw.id);
  if (!id) {
    throw new Error("Moneybird financial mutation missing id");
  }
  const amount = asMoneyAmount(raw.amount) ?? asOptionalString(raw.amount);
  if (!amount) {
    throw new Error(`Moneybird financial mutation ${id} missing amount`);
  }
  const date = asOptionalString(raw.date);
  if (!date) {
    throw new Error(`Moneybird financial mutation ${id} missing date`);
  }
  const versionRaw = raw.version;
  const version =
    typeof versionRaw === "number" && Number.isFinite(versionRaw)
      ? versionRaw
      : typeof versionRaw === "string" && versionRaw.trim()
        ? Number(versionRaw)
        : null;
  return {
    id,
    amount,
    code: asOptionalString(raw.code),
    date,
    message: asOptionalString(raw.message),
    contraAccountName: asOptionalString(raw.contra_account_name),
    contraAccountNumber: asOptionalString(raw.contra_account_number),
    state: asOptionalString(raw.state),
    settlementState: asOptionalString(raw.settlement_state),
    financialAccountId: asStringId(raw.financial_account_id),
    currency: asOptionalString(raw.currency),
    accountServicerTransactionId: asOptionalString(
      raw.account_servicer_transaction_id,
    ),
    version: version != null && Number.isFinite(version) ? version : null,
    raw,
  };
}

export function mapMoneybirdTaxRate(
  raw: Record<string, unknown>,
): MoneybirdTaxRate {
  const id = asStringId(raw.id);
  if (!id) {
    throw new Error("Moneybird tax rate missing id");
  }
  return {
    id,
    percentage: asOptionalString(raw.percentage),
    name: asOptionalString(raw.name),
  };
}

function asMoneyAmount(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

export function mapMoneybirdInvoiceLine(
  raw: Record<string, unknown>,
  taxPercentageByRateId?: Map<string, string | null>,
): MoneybirdInvoiceLine {
  const id = asStringId(raw.id) ?? "0";
  const taxRateId = asStringId(raw.tax_rate_id);
  return {
    id,
    description: asOptionalString(raw.description) ?? "",
    amount: asOptionalString(raw.amount),
    price: asMoneyAmount(raw.price),
    totalPriceExclTax: asMoneyAmount(
      raw.total_price_excl_tax_with_discount ?? raw.total_price_excl_tax,
    ),
    taxRateId,
    taxPercentage:
      taxRateId && taxPercentageByRateId
        ? (taxPercentageByRateId.get(taxRateId) ?? null)
        : null,
  };
}

export function mapMoneybirdInvoiceTaxTotal(
  raw: Record<string, unknown>,
  taxPercentageByRateId?: Map<string, string | null>,
): MoneybirdInvoiceTaxTotal {
  const taxRateId = asStringId(raw.tax_rate_id);
  return {
    taxRateId,
    taxableAmount: asMoneyAmount(raw.taxable_amount),
    taxAmount: asMoneyAmount(raw.tax_amount),
    taxPercentage:
      taxRateId && taxPercentageByRateId
        ? (taxPercentageByRateId.get(taxRateId) ?? null)
        : null,
  };
}

export function mapMoneybirdSalesInvoiceDetail(
  raw: Record<string, unknown>,
  taxPercentageByRateId?: Map<string, string | null>,
): MoneybirdSalesInvoiceDetail {
  const id = asStringId(raw.id);
  if (!id) {
    throw new Error("Moneybird sales invoice missing id");
  }
  const contact =
    raw.contact && typeof raw.contact === "object" && !Array.isArray(raw.contact)
      ? (raw.contact as Record<string, unknown>)
      : null;
  const details = Array.isArray(raw.details) ? raw.details : [];
  const taxTotals = Array.isArray(raw.tax_totals) ? raw.tax_totals : [];

  return {
    id,
    invoiceId: asOptionalString(raw.invoice_id),
    state: asOptionalString(raw.state) ?? "unknown",
    language: asOptionalString(raw.language),
    identityId: asStringId(raw.identity_id),
    invoiceDate: asOptionalString(raw.invoice_date),
    dueDate: asOptionalString(raw.due_date),
    reference: asOptionalString(raw.reference),
    currency: asOptionalString(raw.currency),
    pricesAreInclTax: Boolean(raw.prices_are_incl_tax),
    totalPriceInclTax: asMoneyAmount(raw.total_price_incl_tax),
    totalPriceExclTax: asMoneyAmount(raw.total_price_excl_tax),
    totalPriceInclTaxBase: asMoneyAmount(raw.total_price_incl_tax_base),
    totalPriceExclTaxBase: asMoneyAmount(raw.total_price_excl_tax_base),
    totalUnpaid: asMoneyAmount(raw.total_unpaid),
    totalUnpaidBase: asMoneyAmount(raw.total_unpaid_base),
    payments: mapMoneybirdInvoicePayments(raw.payments),
    contactId: asStringId(raw.contact_id) ?? asStringId(contact?.id),
    recipient: mapMoneybirdInvoiceParty(contact),
    lines: details
      .filter(
        (row): row is Record<string, unknown> =>
          Boolean(row) && typeof row === "object" && !Array.isArray(row),
      )
      .map((row) => mapMoneybirdInvoiceLine(row, taxPercentageByRateId)),
    taxTotals: taxTotals
      .filter(
        (row): row is Record<string, unknown> =>
          Boolean(row) && typeof row === "object" && !Array.isArray(row),
      )
      .map((row) => mapMoneybirdInvoiceTaxTotal(row, taxPercentageByRateId)),
  };
}

export function mapMoneybirdSalesInvoiceEvents(
  raw: Record<string, unknown>,
): MoneybirdSalesInvoiceEvent[] {
  const events = Array.isArray(raw.events) ? raw.events : [];
  const out: MoneybirdSalesInvoiceEvent[] = [];
  for (const row of events) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    const action = asOptionalString(record.action);
    if (!action) continue;
    out.push({
      action,
      createdAt:
        asOptionalString(record.created_at) ??
        asOptionalString(record.updated_at),
      userId: asStringId(record.user_id),
    });
  }
  return out;
}

export function applyTaxPercentagesToDetail(
  detail: MoneybirdSalesInvoiceDetail,
  taxPercentageByRateId: Map<string, string | null>,
): MoneybirdSalesInvoiceDetail {
  return {
    ...detail,
    lines: detail.lines.map((line) => ({
      ...line,
      taxPercentage:
        line.taxRateId != null
          ? (taxPercentageByRateId.get(line.taxRateId) ?? null)
          : null,
    })),
    taxTotals: detail.taxTotals.map((total) => ({
      ...total,
      taxPercentage:
        total.taxRateId != null
          ? (taxPercentageByRateId.get(total.taxRateId) ?? null)
          : null,
    })),
  };
}

export type MoneybirdClientOptions = {
  apiToken: string;
  administrationId?: string | null;
  fetchImpl?: typeof fetch;
};

export class MoneybirdClient {
  private readonly apiToken: string;
  private readonly administrationId: string | null;
  private readonly fetchImpl: typeof fetch;

  constructor(options: MoneybirdClientOptions) {
    this.apiToken = options.apiToken.trim();
    this.administrationId = options.administrationId?.trim() || null;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async requestJson<T>(
    path: string,
    init?: RequestInit,
  ): Promise<T> {
    return enqueueMoneybirdRequest(async () => {
      const url = `${MONEYBIRD_API_BASE}${path}`;
      const response = await this.fetchImpl(url, {
        ...init,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiToken}`,
          ...(init?.headers ?? {}),
        },
      });
      const body = await response.text();
      if (!response.ok) {
        throw new MoneybirdApiError(
          response.status,
          body,
          `Moneybird request failed (${response.status}) for ${path}`,
        );
      }
      if (!body) {
        return undefined as T;
      }
      return JSON.parse(body) as T;
    });
  }

  async listAdministrations(): Promise<MoneybirdAdministration[]> {
    const raw = await this.requestJson<unknown[]>("/administrations.json");
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (row): row is Record<string, unknown> =>
          Boolean(row) && typeof row === "object" && !Array.isArray(row),
      )
      .map(mapMoneybirdAdministration);
  }

  private requireAdministrationId(): string {
    if (!this.administrationId) {
      throw new MoneybirdApiError(
        400,
        "",
        "Moneybird administration id is required",
      );
    }
    return this.administrationId;
  }

  async listSalesInvoices(options?: {
    page?: number;
    perPage?: number;
    filter?: string;
  }): Promise<MoneybirdSalesInvoice[]> {
    const administrationId = this.requireAdministrationId();
    const params = new URLSearchParams();
    if (options?.page) params.set("page", String(options.page));
    if (options?.perPage) params.set("per_page", String(options.perPage));
    if (options?.filter) params.set("filter", options.filter);
    const query = params.toString();
    const path = `/${encodeURIComponent(administrationId)}/sales_invoices.json${
      query ? `?${query}` : ""
    }`;
    const raw = await this.requestJson<unknown[]>(path);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (row): row is Record<string, unknown> =>
          Boolean(row) && typeof row === "object" && !Array.isArray(row),
      )
      .map(mapMoneybirdSalesInvoice);
  }

  /**
   * Purchase invoices (payables) from `documents/purchase_invoices`.
   * Use `filter: PAYABLES_FILTER` (new|open|pending_payment|late) to list
   * unpaid ones across all periods.
   */
  async listPurchaseInvoices(options?: {
    page?: number;
    perPage?: number;
    filter?: string;
  }): Promise<MoneybirdPurchaseInvoice[]> {
    const administrationId = this.requireAdministrationId();
    const params = new URLSearchParams();
    if (options?.page) params.set("page", String(options.page));
    if (options?.perPage) params.set("per_page", String(options.perPage));
    if (options?.filter) params.set("filter", options.filter);
    const query = params.toString();
    const path = `/${encodeURIComponent(administrationId)}/documents/purchase_invoices.json${
      query ? `?${query}` : ""
    }`;
    const raw = await this.requestJson<unknown[]>(path);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (row): row is Record<string, unknown> =>
          Boolean(row) && typeof row === "object" && !Array.isArray(row),
      )
      .map(mapMoneybirdPurchaseInvoice);
  }

  async getContact(contactId: string): Promise<{
    id: string;
    chamberOfCommerce: string | null;
    taxNumber: string | null;
    address1: string | null;
    address2: string | null;
    zipcode: string | null;
    city: string | null;
    country: string | null;
    phone: string | null;
    email: string | null;
  }> {
    const administrationId = this.requireAdministrationId();
    const path = `/${encodeURIComponent(administrationId)}/contacts/${encodeURIComponent(contactId)}.json`;
    const raw = await this.requestJson<Record<string, unknown>>(path);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new MoneybirdApiError(404, "", "Moneybird contact not found");
    }
    const id = asStringId(raw.id);
    if (!id) {
      throw new MoneybirdApiError(404, "", "Moneybird contact missing id");
    }
    return {
      id,
      chamberOfCommerce: asOptionalString(raw.chamber_of_commerce),
      taxNumber: asOptionalString(raw.tax_number),
      address1: asOptionalString(raw.address1),
      address2: asOptionalString(raw.address2),
      zipcode: asOptionalString(raw.zipcode),
      city: asOptionalString(raw.city),
      country: asOptionalString(raw.country),
      phone: asOptionalString(raw.phone),
      email: asOptionalString(raw.email),
    };
  }

  private async fetchSalesInvoiceRaw(
    invoiceId: string,
  ): Promise<Record<string, unknown>> {
    const administrationId = this.requireAdministrationId();
    const path = `/${encodeURIComponent(administrationId)}/sales_invoices/${encodeURIComponent(invoiceId)}.json`;
    const raw = await this.requestJson<Record<string, unknown>>(path);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new MoneybirdApiError(404, "", "Moneybird sales invoice not found");
    }
    return raw;
  }

  async getSalesInvoice(invoiceId: string): Promise<MoneybirdSalesInvoiceDetail> {
    return mapMoneybirdSalesInvoiceDetail(await this.fetchSalesInvoiceRaw(invoiceId));
  }

  async getSalesInvoiceEvents(
    invoiceId: string,
  ): Promise<MoneybirdSalesInvoiceEvent[]> {
    return mapMoneybirdSalesInvoiceEvents(
      await this.fetchSalesInvoiceRaw(invoiceId),
    );
  }

  async getIdentity(identityId: string): Promise<MoneybirdIdentity> {
    const administrationId = this.requireAdministrationId();
    const path = `/${encodeURIComponent(administrationId)}/identities/${encodeURIComponent(identityId)}.json`;
    const raw = await this.requestJson<Record<string, unknown>>(path);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new MoneybirdApiError(404, "", "Moneybird identity not found");
    }
    return mapMoneybirdIdentity(raw);
  }

  async listTaxRates(): Promise<MoneybirdTaxRate[]> {
    const administrationId = this.requireAdministrationId();
    const path = `/${encodeURIComponent(administrationId)}/tax_rates.json`;
    const raw = await this.requestJson<unknown[]>(path);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (row): row is Record<string, unknown> =>
          Boolean(row) && typeof row === "object" && !Array.isArray(row),
      )
      .map(mapMoneybirdTaxRate);
  }

  async listFinancialAccounts(): Promise<MoneybirdFinancialAccount[]> {
    const administrationId = this.requireAdministrationId();
    const path = `/${encodeURIComponent(administrationId)}/financial_accounts.json`;
    const raw = await this.requestJson<unknown[]>(path);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (row): row is Record<string, unknown> =>
          Boolean(row) && typeof row === "object" && !Array.isArray(row),
      )
      .map(mapMoneybirdFinancialAccount);
  }

  /**
   * Paginated ledger accounts — used to map financial_account_id → ledger id
   * when reading balance-sheet values.
   */
  async listLedgerAccounts(options?: {
    stopWhenFinancialAccountId?: string;
  }): Promise<
    Array<{ id: string; financialAccountId: string | null; name: string }>
  > {
    const administrationId = this.requireAdministrationId();
    const stopId = options?.stopWhenFinancialAccountId?.trim() || null;
    const out: Array<{
      id: string;
      financialAccountId: string | null;
      name: string;
    }> = [];
    for (let page = 1; page <= 100; page += 1) {
      const path = `/${encodeURIComponent(administrationId)}/ledger_accounts.json?per_page=100&page=${page}`;
      const raw = await this.requestJson<unknown[]>(path);
      if (!Array.isArray(raw) || raw.length === 0) break;
      for (const row of raw) {
        if (!row || typeof row !== "object" || Array.isArray(row)) continue;
        const id = asStringId((row as Record<string, unknown>).id);
        if (!id) continue;
        const financialAccountId = asStringId(
          (row as Record<string, unknown>).financial_account_id,
        );
        out.push({
          id,
          financialAccountId,
          name:
            asOptionalString((row as Record<string, unknown>).name) ??
            "Ledger account",
        });
        if (stopId && financialAccountId === stopId) {
          return out;
        }
      }
      if (raw.length < 100) break;
    }
    return out;
  }

  /**
   * Trial / balance-sheet report values keyed by ledger_account_id.
   * Moneybird's bank UI saldo matches these — not always the raw mutation sum
   * (e.g. provider interest / opening differences).
   */
  async getBalanceSheetLedgerValues(options?: {
    period?: string;
  }): Promise<Map<string, number>> {
    const administrationId = this.requireAdministrationId();
    const period = options?.period?.trim() || "this_year";
    const params = new URLSearchParams();
    params.set("period", period);
    const path = `/${encodeURIComponent(administrationId)}/reports/balance_sheet.json?${params.toString()}`;
    const raw = await this.requestJson<Record<string, unknown>>(path);
    const values = new Map<string, number>();
    const walk = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) walk(child);
        return;
      }
      const row = node as Record<string, unknown>;
      const ledgerId = asStringId(row.ledger_account_id);
      const valueRaw = row.value;
      if (ledgerId && valueRaw != null) {
        const n =
          typeof valueRaw === "number"
            ? valueRaw
            : typeof valueRaw === "string"
              ? Number(valueRaw)
              : NaN;
        if (Number.isFinite(n)) {
          values.set(ledgerId, Math.round(n * 100));
        }
      }
      for (const child of Object.values(row)) walk(child);
    };
    walk(raw);
    return values;
  }

  async listFinancialMutationSyncIds(options?: {
    financialAccountId?: string;
    period?: string;
    state?: string;
  }): Promise<MoneybirdFinancialMutationSyncId[]> {
    const administrationId = this.requireAdministrationId();
    const filterParts: string[] = [];
    filterParts.push(`period:${options?.period?.trim() || "this_year"}`);
    if (options?.state?.trim()) {
      filterParts.push(`state:${options.state.trim()}`);
    } else {
      filterParts.push("state:all");
    }
    if (options?.financialAccountId?.trim()) {
      filterParts.push(
        `financial_account_id:${options.financialAccountId.trim()}`,
      );
    }
    const params = new URLSearchParams();
    params.set("filter", filterParts.join(","));
    const path = `/${encodeURIComponent(administrationId)}/financial_mutations/synchronization.json?${params.toString()}`;
    const raw = await this.requestJson<unknown[]>(path);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (row): row is Record<string, unknown> =>
          Boolean(row) && typeof row === "object" && !Array.isArray(row),
      )
      .map(mapMoneybirdFinancialMutationSyncId);
  }

  /**
   * Fetch mutation details for the given ids (max 100 per Moneybird request).
   * Callers should chunk larger sets.
   */
  async fetchFinancialMutationsByIds(
    ids: string[],
  ): Promise<MoneybirdFinancialMutation[]> {
    const administrationId = this.requireAdministrationId();
    if (ids.length === 0) return [];
    if (ids.length > 100) {
      throw new Error(
        "Moneybird fetchFinancialMutationsByIds accepts at most 100 ids",
      );
    }
    const path = `/${encodeURIComponent(administrationId)}/financial_mutations/synchronization.json`;
    const raw = await this.requestJson<unknown[]>(path, {
      method: "POST",
      body: JSON.stringify({ ids }),
    });
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (row): row is Record<string, unknown> =>
          Boolean(row) && typeof row === "object" && !Array.isArray(row),
      )
      .map(mapMoneybirdFinancialMutation);
  }

  /**
   * Download endpoints return 302 to a short-lived storage URL. Follow the
   * Location without forwarding the Moneybird bearer token.
   */
  private async requestRedirectDownload(
    path: string,
  ): Promise<MoneybirdDownloadedFile> {
    return enqueueMoneybirdRequest(async () => {
      const url = `${MONEYBIRD_API_BASE}${path}`;
      const response = await this.fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        headers: {
          Accept: "*/*",
          Authorization: `Bearer ${this.apiToken}`,
        },
      });
      if (response.status !== 301 && response.status !== 302) {
        const body = await response.text();
        throw new MoneybirdApiError(
          response.status,
          body,
          `Moneybird download failed (${response.status}) for ${path}`,
        );
      }
      const location = response.headers.get("Location");
      if (!location) {
        throw new MoneybirdApiError(
          response.status,
          "",
          `Moneybird download missing Location for ${path}`,
        );
      }
      const fileResponse = await this.fetchImpl(location, {
        method: "GET",
        headers: { Accept: "*/*" },
      });
      if (!fileResponse.ok) {
        const body = await fileResponse.text();
        throw new MoneybirdApiError(
          fileResponse.status,
          body,
          `Moneybird storage download failed (${fileResponse.status})`,
        );
      }
      const buffer = new Uint8Array(await fileResponse.arrayBuffer());
      const contentType =
        fileResponse.headers.get("content-type")?.split(";")[0]?.trim() ||
        "application/octet-stream";
      const disposition = fileResponse.headers.get("content-disposition");
      const filenameMatch = disposition?.match(
        /filename\*?=(?:UTF-8''|")?([^\";]+)"?/i,
      );
      const filename = filenameMatch?.[1]
        ? decodeURIComponent(filenameMatch[1].trim())
        : null;
      return { bytes: buffer, contentType, filename };
    });
  }

  async listAttachableAttachments(
    invoiceType: string,
    invoiceId: string,
  ): Promise<MoneybirdAttachmentMeta[]> {
    const administrationId = this.requireAdministrationId();
    const collection = moneybirdAttachableCollectionPath(invoiceType);
    if (!collection) return [];
    const path = `/${encodeURIComponent(administrationId)}/${collection}/${encodeURIComponent(invoiceId)}.json`;
    const raw = await this.requestJson<Record<string, unknown>>(path);
    const attachments = Array.isArray(raw.attachments) ? raw.attachments : [];
    const out: MoneybirdAttachmentMeta[] = [];
    for (const row of attachments) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const mapped = mapMoneybirdAttachmentMeta(row as Record<string, unknown>);
      if (mapped) out.push(mapped);
    }
    return out;
  }

  async downloadAttachableAttachment(
    invoiceType: string,
    invoiceId: string,
    attachmentId: string,
  ): Promise<MoneybirdDownloadedFile> {
    const administrationId = this.requireAdministrationId();
    const collection = moneybirdAttachableCollectionPath(invoiceType);
    if (!collection) {
      throw new MoneybirdApiError(
        400,
        "",
        `Unsupported Moneybird attachable type: ${invoiceType}`,
      );
    }
    const path = `/${encodeURIComponent(administrationId)}/${collection}/${encodeURIComponent(invoiceId)}/attachments/${encodeURIComponent(attachmentId)}/download`;
    return this.requestRedirectDownload(path);
  }

  /** Moneybird-rendered sales invoice PDF (not an uploaded attachment). */
  async downloadSalesInvoicePdf(
    invoiceId: string,
  ): Promise<MoneybirdDownloadedFile> {
    const administrationId = this.requireAdministrationId();
    const path = `/${encodeURIComponent(administrationId)}/sales_invoices/${encodeURIComponent(invoiceId)}/download_pdf`;
    return this.requestRedirectDownload(path);
  }
}

/**
 * Moneybird list endpoints never return a total count. Probe with exponential
 * growth + binary search to find the last non-empty page.
 *
 * `probe(page)` must return the number of rows on that page.
 * `knownFullPage` is the highest page already known to contain a full page
 * (`length === perPage`), so the current list response can skip a re-fetch.
 */
export async function findLastInvoicePageNumber(options: {
  perPage: number;
  knownFullPage?: number;
  maxPage?: number;
  probe: (page: number) => Promise<number>;
}): Promise<number> {
  const perPage = Math.max(1, options.perPage);
  const maxPage = Math.max(1, options.maxPage ?? 10_000);
  let low = Math.max(0, options.knownFullPage ?? 0);

  if (low < 1) {
    const firstLength = await options.probe(1);
    if (firstLength === 0) return 1;
    if (firstLength < perPage) return 1;
    low = 1;
  }

  let high = Math.min(Math.max(low * 2, low + 1), maxPage);
  for (;;) {
    const length = await options.probe(high);
    if (length === 0) break;
    if (length < perPage) return high;
    low = high;
    if (high >= maxPage) return high;
    const next = Math.min(high * 2, maxPage);
    if (next === high) return high;
    high = next;
  }

  let left = low + 1;
  let right = high - 1;
  let lastNonEmpty = low;
  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    const length = await options.probe(mid);
    if (length === 0) {
      right = mid - 1;
      continue;
    }
    lastNonEmpty = mid;
    if (length < perPage) return mid;
    left = mid + 1;
  }
  return Math.max(1, lastNonEmpty);
}
