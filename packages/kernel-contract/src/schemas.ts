import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';
import { zInternationalStatementsPayload } from './finance-intl-reports.ts';
import { NAMED_COWORKER_KEYS } from './coworkers.ts';
import { ACCOUNT_CODE_PATTERN } from './accounts.ts';
import { VAT_FILING_PERIODS } from './vat-deadline.ts';
import { zTaxDueView } from './tax-calendar.ts';
import { zBankReconciliationBrief } from './finance-bank-reconciliation.ts';

export * from './finance-intl-reports.ts';

// Wire conventions: snake_case is not used on the wire for the MVP API; decimals are strings,
// accounting dates are YYYY-MM-DD, ids are UUIDs.
export const zId = z.uuid();
// At most 16 integer digits, the size of the numeric(20,4) money columns.
export const zMoney = z.string().regex(/^-?\d{1,16}(\.\d{1,8})?$/, 'decimal string');
// VND per unit of a foreign currency (#918): positive, up to 10 decimals (FX_RATE_SCALE in @ludy/mod-finance).
export const zExchangeRate = z
  .string()
  .regex(/^\d{1,13}(\.\d{1,10})?$/, 'decimal string')
  .refine((v) => /[1-9]/.test(v), 'positive');
// YYYY-MM-DD that names a real day, year 0001 or later (PostgreSQL rejects year 0000 in date input).
// Never throws (toISOString() does on an Invalid Date).
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  if (value < '0001-01-01') return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}
// Same rule as isCalendarDate in @ludy/l10n-vn, which does not depend on this package.
export const zLocalDate = z.string().refine(isCalendarDate, 'YYYY-MM-DD calendar date');
// Failed checks that make an invoice impossible to post as-is; confirming them does not help.
// amount_scale: a VND invoice with an amount below one dong that cannot be rounded (#1282, rounding rule #1308, #2235).
export const BLOCKING_CHECK_IDS: readonly string[] = ['currency', 'lines_sum', 'total', 'amount_scale'];
// A TT133 account code or one of the org's sub-accounts (11211, 1121.VCB; see accounts.ts).
export const zAccountCode = z.string().regex(ACCOUNT_CODE_PATTERN);
export const zRole = z.enum(['owner', 'admin', 'member', 'viewer']);
export const zSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/);

// The outcomes of the deterministic invoice checks (@ludy/l10n-vn checkInvoice, issue #677), one code per wording.
// A check stores its code and parameters, and the SPA renders the sentence in the reader's language from them. The
// Vietnamese `message` is kept: it is what payloads written before #677 carry, and what the SPA falls back to for a
// code it does not know.
export const INVOICE_CHECK_CODES = [
  'currency.unsupported',
  'currency.converted',
  'currency.rate_entered',
  'lines_sum.ok',
  'lines_sum.mismatch',
  'total.ok',
  'total.mismatch',
  // A VND invoice with an amount below one dong, which the ledger refuses (#1282): fraction when it cannot be rounded
  // (blocking); rounded and rounded_even, warnings, when it was rounded to the dong with the difference on its largest
  // line (#1308, #2235), rounded_even when the rounded lines already add up.
  'amount_scale.fraction',
  'amount_scale.rounded',
  'amount_scale.rounded_even',
  'vat_breakdown.ok',
  'vat_breakdown.mismatch',
  'seller_tax_code.unreadable',
  'seller_tax_code.checksum',
  'seller_tax_code.ok',
  // Buyer tax code on a purchase invoice does not belong to this org/entity or its branches (#899): non-blocking warning.
  'buyer_tax_code.other',
  'issue_date.invalid',
  'issue_date.future',
  'issue_date.ok',
  'tax_authority_code.present',
  'tax_authority_code.non_coded',
  'tax_authority_code.missing',
  'signature.unverified',
  'signature.missing',
  // The signature verification in crove-extract (#674): verified (params.signer when a certificate names one), or the
  // reason it is unverified or not applicable (SIGNATURE_REASONS in @ludy/l10n-vn; missing is signature.missing).
  'signature.verified',
  'signature.malformed',
  'signature.ambiguous',
  'signature.not_covering',
  'signature.digest_mismatch',
  'signature.bad_signature',
  'signature.unsupported_algorithm',
  'signature.no_certificate',
  'signature.untrusted_certificate',
  'signature.certificate_expired',
  'signature.signer_mismatch',
  'signature.tax_authority_missing',
  'signature.tax_authority_invalid',
  'signature.tax_authority_untrusted',
  'signature.cash_register',
  'signature.too_large',
  'source.ai',
  'duplicate.found',
  // A replacement or an adjustment invoice (#916): its original in the books, or not found.
  'related.replaces',
  'related.adjusts',
  'related.replaces_missing',
  'related.adjusts_missing',
  // The account of every line (#2091): a warning naming the lines no rule matched, a pass once each has its account.
  'accounts.unclassified',
  'accounts.classified',
  // Anomaly flags against the vendor's own history (#2380), warnings that never block: its bank account is not one it used
  // before, its amount is far from its usual, a unit price jumped. The check ids are anomaly_bank, anomaly_amount and
  // anomaly_price: a proposal with one of them is approved one by one, never in bulk.
  'anomaly_bank.changed',
  'anomaly_amount.unusual',
  'anomaly_price.jump',
  // First invoice from a seller with no earlier in-force purchase document, without a verified signature, naming a bank account (#6772).
  'anomaly_new_seller.unverified_bank',
  // The payment of a pay run in cash while a net pay is 5 million or more (#2532): a warning, approved one by one like the other anomaly flags.
  'anomaly_cash.payroll_limit',
  // A cash payment voucher to a supplier or on 331/15x/6xx at or above the dated non-cash threshold (#6644).
  'anomaly_cash.supplier_limit',
  // A cash payment voucher that takes a cash account (111) below zero on its date or on a later day (#6769): a warning that never blocks and is not an anomaly flag (bulk approval stays), asked of a cash book that has had money paid in.
  'cash_balance.negative',
  // An ordinary payment voucher debiting a payroll payable while a pay-run payment of that liability is pending or recorded (#2793).
  'anomaly_payroll.active_payment',
] as const;
export type InvoiceCheckCode = (typeof INVOICE_CHECK_CODES)[number];
// The ids of the anomaly flags start with this (#2380): a proposal that carries one is approved one by one.
export const ANOMALY_CHECK_PREFIX = 'anomaly';

export const zCheck = z.object({
  id: z.string().max(50),
  status: z.enum(['pass', 'warn', 'fail']),
  message: z.string().max(1000),
  // Absent on payloads written before #677. Any string is kept, so a newer code still parses in an older reader.
  code: z.string().max(80).optional(),
  params: z.record(z.string().max(40), z.string().max(200)).optional(),
});
export type Check = z.infer<typeof zCheck>;

// The longest bank account a party reference carries; a longer one on an invoice is dropped, not refused (#2380).
export const PARTY_BANK_ACCOUNT_MAX = 100;
export const zPartyRef = z.object({
  name: z.string().max(500),
  taxCode: z.string().max(20).nullable(),
  address: z.string().max(1000).nullable(),
  email: z.string().max(320).nullable(),
  phone: z.string().max(50).nullable(),
  // The bank account the invoice names for this party (#2380), the history the vendor's next invoice is compared with.
  bankAccount: z.string().max(PARTY_BANK_ACCOUNT_MAX).nullable().optional(),
});

// 'unclassified' (#2091): no rule matched the line, so it has no account yet and cannot be approved as it is.
// The placeholder account of such a line, in no chart; the same value as UNCLASSIFIED_ACCOUNT in @ludy/l10n-vn, which
// does not depend on this package (modules/finance/test checks they stay equal).
export const UNCLASSIFIED_ACCOUNT_CODE = '000';
export const ACCOUNT_RULE_SOURCES = ['learned', 'vendor_default', 'builtin', 'user', 'unclassified'] as const;
export const RULE_MATCH_KINDS = ['description', 'keyword'] as const;
export const zRuleMatchKind = z.enum(RULE_MATCH_KINDS);
export const zAccountRule = z.object({
  source: z.enum(ACCOUNT_RULE_SOURCES),
  ruleId: zId.optional(),
  scope: z.enum(['vendor', 'org']).optional(),
  matchKind: zRuleMatchKind.optional(),
  // On a line a person changed (source 'user', #2379): the learned rule that had proposed another account. A learned rule's
  // corrections are the lines of approved invoices that name it here.
  correctedRuleId: zId.optional(),
});
export type AccountRule = z.infer<typeof zAccountRule>;

// A purchase invoice (the org is the buyer) or a sales invoice (the org is the seller, issue #313).
export const DOCUMENT_DIRECTIONS = ['purchase', 'sale'] as const;
export const zDocumentDirection = z.enum(DOCUMENT_DIRECTIONS);
export type DocumentDirection = z.infer<typeof zDocumentDirection>;

// A learned account rule as Settings lists it (#1399, #1452): what it matches (matchText in normalized form, label as
// people wrote it), whether it is for purchases or sales, for which vendor or customer (null: every vendor/customer),
// the account, and its provenance: who confirmed it (their name while they are a member), when, and the invoice whose
// approval taught it (null for a rule added in Settings).
export const zCategorizationRule = z.object({
  id: zId,
  direction: zDocumentDirection,
  vendor: z.object({ partyId: zId, name: z.string() }).nullable(),
  matchKind: zRuleMatchKind,
  matchText: z.string(),
  label: z.string().nullable(),
  accountCode: zAccountCode,
  confirmedBy: z.string().nullable(),
  confirmedAt: z.string(),
  sourceDocument: z.object({ documentId: zId, series: z.string(), number: z.string(), invoiceDate: zLocalDate }).nullable(),
  // How many lines of approved invoices a person gave another account than this rule proposed (#2379): a rule that is
  // often corrected stands out.
  corrections: z.number().int().nonnegative(),
});
export type CategorizationRule = z.infer<typeof zCategorizationRule>;

// Optional costing dimension tag attached to ledger lines, vouchers, expense claim lines, and invoice lines (#13187).
export const COST_OBJECT_KINDS = ['project', 'contract', 'department'] as const;
export const zCostObjectKind = z.enum(COST_OBJECT_KINDS);
export type CostObjectKind = z.infer<typeof zCostObjectKind>;

export const zCostObjectCode = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((s) => {
    for (let i = 0; i < s.length; i += 1) {
      const code = s.charCodeAt(i);
      if (code <= 0x1f || code === 0x7f) return false;
    }
    return true;
  }, 'no control characters')
  .transform((s) => s.toUpperCase())
  .refine((s) => s !== 'UNASSIGNED' && s !== 'OTHER_ASSIGNED', 'reserved cost object code');

export const zCostObjectTag = z.strictObject({
  kind: zCostObjectKind,
  code: zCostObjectCode,
  id: zId.nullable().optional(),
});
export type CostObjectTag = z.infer<typeof zCostObjectTag>;

// What a list row says of a cost tag (#13204): its kind and code, never the id it points at.
export const zCostObjectSummary = zCostObjectTag.omit({ id: true });
export type CostObjectSummary = z.infer<typeof zCostObjectSummary>;
// The most distinct cost tags one Inbox row carries: every line of the longest journal voucher with a tag of its own.
export const INBOX_COST_OBJECTS_MAX = 50;

const zProposedLineFields = z.object({
  lineNo: z.number().int().positive(),
  description: z.string().max(2000),
  unit: z.string().max(100).nullable(),
  quantity: zMoney.nullable(),
  unitPrice: zMoney.nullable(),
  amount: zMoney,
  vatRate: z.string().max(20).nullable(),
  reason: z.string().max(500),
  // What chose account (#1399): a learned rule (ludy_finance.categorization_rule, with its id and whether it is
  // the vendor's/customer's own or every vendor's/customer's), the vendor's default account, the built-in keyword list,
  // or a user who picked it on a revision. Absent on proposals made before #1399.
  accountRule: zAccountRule.optional(),
  // Optional costing dimension tag for project/contract/department P&L (#13187).
  costObject: zCostObjectTag.nullable().optional(),
});
type ProposedLineOutput = z.infer<typeof zProposedLineFields> & { account: string };

export const zProposedLine = zProposedLineFields
  .extend({
    // The account the line is posted to (#430): the debit (cost or asset) account of a purchase line, or the credit
    // (revenue) account of a sale line. Stored payloads written before #430 carry `debitAccount`, which is read
    // compatibly and normalized to `account`.
    account: zAccountCode.optional(),
    // Legacy name on stored proposals written before #430; stripped on parse in favor of `account`.
    debitAccount: zAccountCode.optional(),
  })
  .superRefine((line, ctx) => {
    if (line.account === undefined && line.debitAccount === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'account is required',
        path: ['account'],
      });
    } else if (line.account !== undefined && line.debitAccount !== undefined && line.account !== line.debitAccount) {
      ctx.addIssue({
        code: 'custom',
        message: 'account and debitAccount must match when both are present',
        path: ['account'],
      });
    }
  })
  .transform(({ debitAccount, account, ...rest }): ProposedLineOutput => ({
    ...rest,
    account: (account ?? debitAccount) as string,
  }));

// One line's account override in kernel.proposal.edit and kernel.proposal.approve (#430): prefers direction-neutral
// `account` and accepts legacy `debitAccount` for backward compatibility, refusing mismatched values.
export const zLineAccount = z
  .union([
    z.object({ lineNo: z.number().int().positive(), account: zAccountCode, debitAccount: zAccountCode.optional(), costObject: zCostObjectTag.nullable().optional() }),
    z.object({ lineNo: z.number().int().positive(), account: z.undefined().optional(), debitAccount: zAccountCode, costObject: zCostObjectTag.nullable().optional() }),
  ])
  .superRefine((line, ctx) => {
    if (line.account !== undefined && line.debitAccount !== undefined && line.account !== line.debitAccount) {
      ctx.addIssue({
        code: 'custom',
        message: 'account and debitAccount must match when both are present',
        path: ['account'],
      });
    }
  })
  .transform((line) => ({
    lineNo: line.lineNo,
    account: (line.account ?? line.debitAccount) as string,
    ...(line.costObject !== undefined ? { costObject: line.costObject } : {}),
  }));
export type LineAccountInput = z.input<typeof zLineAccount>;
export type LineAccount = z.infer<typeof zLineAccount>;

export const zJournalLineDraft = z.object({
  lineNo: z.number().int().positive(),
  accountCode: zAccountCode,
  debit: zMoney,
  credit: zMoney,
  memo: z.string().max(1000),
});

// The digital signature verification of an e-invoice XML (#674), as crove-extract reported it: verified, unverified
// (a reason says why) or not applicable (an invoice read by AI, an unsigned cash register invoice). An unverified
// signature is a warning; the Inbox asks the approver to confirm it.
export const SIGNATURE_STATUSES = ['verified', 'unverified', 'not_applicable'] as const;
export const zSignatureStatus = z.enum(SIGNATURE_STATUSES);
export type SignatureStatus = z.infer<typeof zSignatureStatus>;
export const zProposalSignature = z.object({ status: zSignatureStatus, reason: z.string().max(50).nullable() });

export const CORRECTION_KINDS = ['replacement', 'adjustment'] as const;
export const zRelatedInvoiceRef = z.object({
  kind: z.enum(CORRECTION_KINDS),
  template: z.string().max(50).nullable(),
  series: z.string().min(1).max(50),
  number: z.string().min(1).max(50),
  issueDate: zLocalDate.nullable(),
  documentId: zId.nullable(),
});
export type RelatedInvoiceRef = z.infer<typeof zRelatedInvoiceRef>;

// Where the seller's original XML can be looked up (#2267, plan docs/plan/einvoice-lookup.md): the provider, an https link on
// one of its lookup hosts and the lookup code, as read from the invoice's PDF text. Each part may be absent (a code
// with no link, a link with no code). The list of providers is LOOKUP_PROVIDERS in @ludy/l10n-vn, which this package
// does not depend on; a finance test compares them. The code is invoice data (class pii): kept with the proposal, never
// in a log, an audit row or an error text.
export const LOOKUP_PROVIDER_IDS = ['misa', 'viettel', 'vnpt', 'bkav', 'easyinvoice', 'fpt'] as const;
export const zLookupHint = z.object({
  provider: z.enum(LOOKUP_PROVIDER_IDS).nullable(),
  url: z
    .string()
    .max(400)
    // Printable ASCII after the host: what the reader writes (the URL serializer percent-encodes the rest) and what the
    // database CHECK of an original-needed item's detail accepts (#2286).
    .regex(/^https:\/\/[a-z0-9.-]+(?:[/?][!-~]*)?$/)
    .nullable(),
  code: z
    .string()
    .regex(/^[A-Za-z0-9]{6,40}$/)
    .nullable(),
});
export type LookupHint = z.infer<typeof zLookupHint>;

// Payload stored on a finance.purchase proposal and executed by finance.purchase.record. direction 'sale' (issue #313):
// the seller is the org itself (its tax code), the buyer is the customer, and the journal is Dr 131, Cr revenue, Cr
// 3331. Absent on purchases, including every proposal raised before sales existed.
export const zPurchaseProposal = z.object({
  direction: z.literal('sale').optional(),
  // The books regime a sale is posted under on its issue date ('tt133', 'tt99'), for the Inbox preview of the journal (#3712 slice 4: a Circular 99 sale debits its revenue deductions to 521). Display
  // only: the posting reads the books again. Absent on purchases and on proposals raised before it existed (read as Circular 133).
  regime: z.string().max(20).optional(),
  // The version of the chart of accounts the regime was in on that date ('2026.1'), carried with the regime so an approval refuses a proposal when the books moved to another version
  // of the same regime. Absent where the regime is absent, and on proposals raised before it existed (those are held to the regime alone).
  chartVersion: z.string().max(20).optional(),
  seller: zPartyRef,
  buyer: zPartyRef,
  invoice: z.object({
    template: z.string().max(50).nullable(),
    series: z.string().max(50),
    number: z.string().max(50),
    issueDate: zLocalDate,
    // Payment due date (YYYY-MM-DD, #4395), read from e-invoice XML or set/cleared by a revision; null or absent means
    // the forecast falls back to +30 days from issueDate as an estimate.
    dueDate: zLocalDate.nullable().optional(),
    // Marks 'entered' when a person sets or clears dueDate via finance.purchase.revise, so later XML upgrades do not
    // overwrite it silently (#5257).
    dueDateSource: z.enum(['invoice', 'entered']).optional(),
    currency: z.string().max(10),
    paymentMethod: z.string().max(100).nullable(),
    taxAuthorityCode: z.string().max(100).nullable(),
    subtotal: zMoney,
    vatTotal: zMoney,
    total: zMoney,
    // The invoice's own VAT table (THTTLTSuat, #685): for each rate as the invoice writes it, the taxable value and the
    // VAT. Only from e-invoice XML; absent on proposals read from a PDF or an image, and on those raised before #685.
    taxBreakdown: z
      .array(z.object({ rate: z.string().max(20), taxableAmount: zMoney, vatAmount: zMoney }))
      .max(100)
      .optional(),
    // The invoice this one corrects (#916), from the e-invoice's TTHDLQuan: a replacement (thay thế) or an adjustment
    // (điều chỉnh). documentId is the original's document when extraction found it in force; recording looks it up
    // again. Absent on every other invoice.
    related: zRelatedInvoiceRef.optional(),
    // A foreign-currency invoice booked in VND (#918): currency stays the invoice's, every amount above, the lines and
    // the journal are in VND at this rate, and these are the invoice's own totals. rate comes from the e-invoice XML
    // (source 'invoice') or from the accountant's revision (source 'entered'). Absent on VND invoices, and on a
    // foreign-currency proposal still waiting for its rate (its amounts are then the invoice's, and it cannot be
    // recorded).
    foreign: z
      .object({
        currency: z.string().regex(/^[A-Z]{3}$/),
        rate: zExchangeRate,
        source: z.enum(['invoice', 'entered']),
        subtotal: zMoney,
        vatTotal: zMoney,
        total: zMoney,
      })
      .optional(),
  }),
  lines: z.array(zProposedLine).min(1).max(1000),
  journal: z.array(zJournalLineDraft).min(2).max(1010),
  checks: z.array(zCheck).max(50),
  sourceFileId: zId,
  extractionMethod: z.enum(['einvoice_xml', 'pdf_text_ai', 'image_ai']),
  // Absent on proposals read before #674.
  signature: zProposalSignature.optional(),
  // The legal entity whose books the invoice is recorded in (#1280), set by a revision (inbox.edit legalEntityId).
  // Absent: the entity resolved for the approver as in zLegalEntityChoice (the org's default entity for an owner).
  legalEntityId: zId.optional(),
  // Lookup links and codes read from the invoice's PDF text, at most three (#2267). Only on a proposal read from a PDF,
  // and only when the text held any.
  lookupHints: z.array(zLookupHint).max(3).optional(),
});
export type PurchaseProposal = z.infer<typeof zPurchaseProposal>;

// Global Mode v1 (#11155): org localization pack, ISO 3166-1 alpha-2 country code, and ISO 4217 base currency.
export const LOCALIZATION_PACKS = ['vn', 'global'] as const;
export const zLocalizationPack = z.enum(LOCALIZATION_PACKS);
export type LocalizationPack = z.infer<typeof zLocalizationPack>;
export const zCountryCode = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'ISO 3166-1 alpha-2 country code');

export const zOrgSummary = z.object({
  orgId: zId,
  slug: z.string(),
  name: z.string(),
  role: zRole,
  countryCode: zCountryCode.optional(),
  localizationPack: zLocalizationPack.optional(),
  baseCurrency: z.string().optional(),
  // True when this org is linked to an external OIDC directory via ludy_kernel.org_external_link (ADR-0068).
  externallySynced: z.boolean().optional(),
});
export const zMe = z.object({
  userId: zId,
  email: z.string(),
  displayName: z.string().nullable(),
  orgs: z.array(zOrgSummary),
  // Resolved Ludy orgId matching the verified JWT's active_org_id claim when EXTERNAL_ORG_SYNC_MODE=jwt (ADR-0068).
  activeOrgId: zId.nullable().optional(),
});

// The per-org toggleable modules (ADR-0053, #3313; wire/table names keep `org.apps` / `apps_off` for compatibility):
// `id` is a wire string (`ModuleId` names the canonical shipped set, not a closed schema constraint so custom or legacy
// module IDs remain compatible). Each entry reports deployment availability (LUDY_MODULES), org entitlement,
// org switch state, and effective availability. Settings groups canonical switchable modules under their parent Apps.
export const zOrgApp = z.object({ id: z.string(), deployment: z.boolean(), entitled: z.boolean(), enabled: z.boolean(), effective: z.boolean() });
export const zOrgApps = z.object({ apps: z.array(zOrgApp), version: z.number().int().positive(), canChange: z.boolean() });
export const zOrgAppSet = z.object({ module: z.string().regex(/^[a-z][a-z0-9_]{0,49}$/), enabled: z.boolean() });
export const zOrgAppSetResult = z.object({ module: z.string(), enabled: z.boolean(), version: z.number().int().positive() });

// How often an org files its VAT return (issue #318).
export const zVatFilingPeriod = z.enum(VAT_FILING_PERIODS);

export const zOrgDetail = z.object({
  orgId: zId,
  slug: z.string(),
  name: z.string(),
  role: zRole,
  countryCode: zCountryCode,
  localizationPack: zLocalizationPack,
  baseCurrency: z.string(),
  // The org's own tax code (MST), normalized; null until an owner or admin sets it. An e-invoice whose seller has this
  // tax code is a sale (issue #313).
  taxCode: z.string().nullable(),
  // How often the org files its VAT return (issue #318); null until an owner or admin chooses.
  vatFilingPeriod: zVatFilingPeriod.nullable(),
  // The org's address as the tax registry records it (issue #324); null until an owner or admin sets it.
  address: z.string().nullable(),
  // Where the org's own mail goes, such as a request for missing invoices (issue #669); null until an owner or admin
  // sets it.
  contactEmail: z.string().nullable(),
  inboundAddress: z.string().nullable(),
  // The org's conversation address, where customers write to reach the Inbox (#2439): the inbound address with the conversation tag; null when inboundAddress is.
  conversationAddress: z.string().nullable().optional(),
  // Messages to the org's addresses retired in the last 30 days that were dropped (#139); null when inboundAddress is.
  inboundDroppedCount: z.number().int().nonnegative().nullable(),
  members: z.array(z.object({ userId: zId, email: z.string(), displayName: z.string().nullable(), role: zRole, avatarFileId: zId.nullable().optional() })),
  // The permissions the signed-in member holds through org-wide role assignments (issue #1279), such as
  // finance.proposal.approve for a chief accountant, sorted. The screens use it to show what the server would allow;
  // the server checks again on every command.
  permissions: z.array(z.string()),
  // The org's approval policy preset (issue #1402): founder or accountant (only the chief accountant approves the
  // ledger's proposals), and the version of the org's choice. Only an owner changes it.
  approvalPreset: z.string(),
  approvalPolicyVersion: z.number().int().positive(),
  // True when the caller's sealed context covers every legal entity of the org ('*'). Screens use it to hide
  // org-wide authoring controls (for example org note templates) for branch-scoped writers; the server enforces it too.
  wholeOrgScope: z.boolean().optional(),
  // True when this org is linked to an external OIDC directory via ludy_kernel.org_external_link (ADR-0068).
  externallySynced: z.boolean().optional(),
});

// An org's Social figures on the multi-client home (#1261), read as the member in that org, each as the Social screen it
// links to counts it (at most 200 for the post lists): posts in review (the Review tab), of those the ones waiting only
// for the client's approval, posts needing attention (the Attention tab), channels to reconnect (expired or broken),
// posts going out in the next 7 days, and when a post last went out.
export const zSocialClientFigures = z.object({
  review: z.number().int().nonnegative(),
  waitingClient: z.number().int().nonnegative(),
  attention: z.number().int().nonnegative(),
  reconnect: z.number().int().nonnegative(),
  upcoming: z.number().int().nonnegative(),
  lastPostAt: z.string().nullable(),
});

// An org's figures (issue #318), read in its own context: on the multi-client home screen for each org, and on the
// org's overview (#1249). pendingProposals: proposals waiting in the Inbox. failedFiles: files that could not be read
// among the ones the Inbox lists. lastActivityAt: the newest entry of the org's activity feed. vatDeadline: the next
// VAT return due, from the org's filing period (null while none is chosen). modules: the figures of the modules this
// deployment enables (#1261), with no key for a module it leaves out.
export const zOrgOverview = z.object({
  pendingProposals: z.number().int().nonnegative(),
  failedFiles: z.number().int().nonnegative(),
  lastActivityAt: z.string().nullable(),
  vatFilingPeriod: zVatFilingPeriod.nullable(),
  vatDeadline: z
    .object({
      period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2]|Q[1-4])$/),
      dueDate: zLocalDate,
      daysLeft: z.number().int().nonnegative(),
    })
    .nullable(),
  // The tax calendar (#921): what is due in the next 30 days, or overdue and not marked done, by due date.
  taxDues: z.array(zTaxDueView),
  // Social's figures are checked; another module's contribution passes as it is, so a new one needs no contract change
  // to reach the app.
  modules: z.object({ social: zSocialClientFigures.optional() }).catchall(z.unknown()),
});
// One org on the multi-client home screen (issue #318): the org as me.get lists it, and its figures; or, for an org
// whose figures could not be read, overview null and the error's code (#495), so the other orgs still show.
export const zClientOverview = zOrgSummary.extend({ overview: zOrgOverview.nullable(), error: z.string().nullable() });
// The home screen's answer (#495): at most 200 orgs, and how many the user has, so a cut list says so.
export const zClientOverviews = z.object({ clients: z.array(zClientOverview), total: z.number().int().nonnegative() });
// What the public tax registry says about a tax code (issue #324), to prefill a new org: the normalized tax code, the
// registered name and the address (null when the registry has none).
export const zTaxRegistryEntry = z.object({ taxCode: z.string(), name: z.string(), address: z.string().nullable() });

// Org offboarding and its export (issue #38, #212). Each table downloads as NDJSON (one row per line) from
// GET /api/org-export/<table>, and the manifest (the parts with their sha256 and row counts) as JSON from
// GET /api/org-export/manifest, until expiresAt.
export const zOrgStatus = z.enum(['active', 'offboarding', 'closed']);
export const zOrgExport = z.object({
  status: zOrgStatus,
  requestedAt: z.string().nullable(),
  // The tables the owner downloads live while the org is closing (#2676), apart from the export job's tables.
  ownerRunTables: z.array(z.string()),
  export: z
    .object({
      createdAt: z.string(),
      expiresAt: z.string(),
      expired: z.boolean(),
      encryption: z.enum(['aes-256-gcm', 'none']),
      manifestSha256: z.string(),
      fileCount: z.number().int().nonnegative(),
      tables: z.array(
        z.object({ table: z.string(), rows: z.number().int().nonnegative(), bytes: z.number().int().nonnegative(), chunks: z.number().int().nonnegative() }),
      ),
    })
    .nullable(),
});

// Member invites (issue #35). The token is 32 random bytes in base64url; only its SHA-256 is stored.
export const zInviteToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'invite token');
export const zInviteRole = zRole.exclude(['owner']);
// The legal entities an invite scopes its invitee to (issue #1281): on accept, one external_accountant assignment per
// entity, so the invitee sees only those. 1 to 20 distinct entities of the org; only an owner sends such an invite, for
// a member or a viewer.
export const zInviteLegalEntityIds = z
  .array(zId)
  .min(1)
  .max(20)
  .refine((ids) => new Set(ids).size === ids.length, 'legal entities must be distinct');
export const zInviteStatus = z.enum(['pending', 'expired', 'accepted', 'revoked']);

// What the inviter gets back. Never says whether the email has an account. acceptPath (a path on this server,
// with the token in the fragment so it stays out of server logs and Referer headers) is shown once, to the inviter.
export const zInviteCreated = z.object({
  inviteId: zId,
  email: z.string(),
  role: zInviteRole,
  expiresAt: z.string(),
  acceptPath: z.string(),
});

// What became of an invite's mail (#538, #539), from its mail_message row: null when no row exists (an invite made
// before mail was logged).
export const zInviteMailStatus = z.enum(['queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'suppressed', 'failed', 'ambiguous']);

export const zInvite = z.object({
  id: zId,
  email: z.string(),
  role: zInviteRole,
  status: zInviteStatus,
  invitedBy: z.string().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
  mail: zInviteMailStatus.nullable(),
  // The legal entities the invitee will be limited to (#1281), or null for an invite to the whole org.
  legalEntityIds: z.array(zId).nullable(),
  // The department role the invitee gets on accepting (#2611), or null: a key of the role catalog (roles.ts), a plain string here so
  // this file does not import roles.ts.
  roleKey: z.string().nullable(),
});

// What the invitee consents to before accepting.
export const zInvitePreview = z.object({
  orgName: z.string(),
  role: zInviteRole,
  // The department role the invite carries (#2611), or null.
  roleKey: z.string().nullable(),
  invitedBy: z.string(),
  expiresAt: z.string(),
});

// A connected channel account (ADR-0025). Never carries a credential.
export const zChannelConnection = z.object({
  id: zId,
  provider: z.string(),
  externalAccountId: z.string(),
  displayName: z.string(),
  scopes: z.array(z.string()),
  status: z.enum(['active', 'expired', 'revoked', 'error']),
  statusReason: z.string().nullable(),
  connectedBy: zId,
  expiresAt: z.string().nullable(),
  connectedAt: z.string(),
  // Whether the connection also answers customers' private chats (Telegram bot chats, #3132), and the code of the last attempt that failed.
  chatState: z.enum(['off', 'enabling', 'on', 'disabling']),
  chatError: z.string().nullable(),
  // When the state last changed (a switch standing for minutes was lost), or null.
  chatChangedAt: z.string().nullable(),
  // The business accounts a Telegram bot is connected to (#3191): the account's name and @username, whether the connection is on, the bot may reply and an
  // owner or admin allowed it, and a `ref` to name it by when allowing or stopping it; never the platform's id.
  chatBusiness: z.array(z.strictObject({ ref: z.string(), name: z.string().nullable(), username: z.string().nullable(), enabled: z.boolean(), canReply: z.boolean(), approved: z.boolean() })).max(10),
  // Last sanitized refresh failure code, consecutive failure count, and next retry timestamp when in backoff (#4251).
  refreshError: z.string().nullable(),
  refreshFailures: z.number().int().min(0),
  refreshNextAt: z.string().nullable(),
});

// Providers connected through an OAuth dialog (Social plan S6), and the attempt's state: 32 random bytes, base64url.
export const OAUTH_CHANNEL_PROVIDERS = ['facebook_page', 'instagram', 'zalo_oa', 'threads', 'linkedin', 'youtube', 'tiktok', 'x', 'google_business', 'pinterest', 'linkedin_page'] as const;
// Social and Meta Ads OAuth providers where one user grant can cover multiple pages/accounts and uses an explicit picker (#9012, #9890).
export const OAUTH_MULTI_ACCOUNT_PROVIDERS = ['facebook_page', 'instagram', 'linkedin_page', 'google_business', 'meta_ads', 'metawrite_ads'] as const;
export type OAuthMultiAccountProvider = (typeof OAUTH_MULTI_ACCOUNT_PROVIDERS)[number];
export const zOAuthMultiAccountProvider = z.enum(OAUTH_MULTI_ACCOUNT_PROVIDERS);
export function isOAuthMultiAccountProvider(provider: string): provider is OAuthMultiAccountProvider {
  return (OAUTH_MULTI_ACCOUNT_PROVIDERS as readonly string[]).includes(provider);
}
// Accounts one OAuth grant connects in a request, one command each (#375): a Meta user may manage hundreds of Pages.
export const OAUTH_MAX_ACCOUNTS_PER_GRANT = 100;
// The ad platforms connected the same way (ADR-0040, #2218, #2220): the Ads screen offers them, never the Social channels one.
// metawrite_ads, googlewrite_ads, tiktokwrite_ads, and xwrite_ads are the write connections of ad accounts (ADR-0043, W0b, #8082, #8084, #8085): the owner connects them while the org's switch is on.
export const OAUTH_AD_PROVIDERS = ['meta_ads', 'google_ads', 'linkedin_ads', 'tiktok_ads', 'x_ads', 'metawrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads'] as const;
export const zOAuthProvider = z.enum([...OAUTH_CHANNEL_PROVIDERS, ...OAUTH_AD_PROVIDERS]);
// All third-party OAuth callback providers eligible for dual-domain APP_URL_ALIASES bounce and cross-tab orgSlug recovery (#13286, #13595).
export const OAUTH_ATTEMPT_PROVIDERS = [
  ...OAUTH_CHANNEL_PROVIDERS,
  ...OAUTH_AD_PROVIDERS,
  'github_app',
  'google_calendar',
  'microsoft_calendar',
  'mail_gmail',
  'mail_outlook',
  'rep_mailbox_gmail',
  'rep_mailbox_outlook',
  'google_meet',
  'zoom',
  'microsoft_teams',
  'bank_gocardless',
  'marketplace_lazada',
  'marketplace_tiktok_shop',
  'marketplace_shopee',
] as const;
export type OAuthAttemptProvider = (typeof OAUTH_ATTEMPT_PROVIDERS)[number];
export const zOAuthAttemptProvider = z.enum(OAUTH_ATTEMPT_PROVIDERS);
export const zOAuthState = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const zOAuthConnectionResult = z.object({
  connectionId: zId,
  displayName: z.string(),
  reconnected: z.boolean(),
});

export const zOAuthFailedAccount = z.object({
  displayName: z.string(),
  code: z.string(),
});

export const OAUTH_CANDIDATE_BILLING_WARNINGS = ['missing_payment_method', 'payment_unsettled', 'account_disabled'] as const;
export type OAuthCandidateBillingWarning = (typeof OAUTH_CANDIDATE_BILLING_WARNINGS)[number];

export const zOAuthSelectionCandidate = z.object({
  externalAccountId: z.string(),
  displayName: z.string(),
  alreadyConnected: z.boolean(),
  hasPaymentMethod: z.boolean().optional(),
  billingWarning: z.enum(OAUTH_CANDIDATE_BILLING_WARNINGS).optional(),
  // The platform gave a picture for this account: the picker loads it from the same-origin selection avatar route (#12694). The
  // platform's own address never leaves the server.
  hasAvatar: z.boolean().optional(),
});
export type OAuthSelectionCandidate = z.infer<typeof zOAuthSelectionCandidate>;

export const zOAuthFinishResult = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('connected'),
    connections: z.array(zOAuthConnectionResult),
    // Accounts of the grant that did not connect, with the error code; the others stay connected.
    failed: z.array(zOAuthFailedAccount),
    // Accounts of the grant beyond what one request connects.
    skipped: z.number().int().min(0),
  }),
  z.object({
    status: z.literal('select'),
    selectionId: zId,
    expiresAt: z.iso.datetime({ offset: true }),
    candidates: z.array(zOAuthSelectionCandidate),
    connections: z.array(zOAuthConnectionResult),
    failed: z.array(zOAuthFailedAccount),
    skipped: z.number().int().min(0),
  }),
]);

export const zOAuthSelectInput = z.object({
  provider: zOAuthMultiAccountProvider,
  selectionId: zId,
  externalAccountIds: z
    .array(z.string().trim().min(1).max(200))
    .min(1)
    .max(OAUTH_MAX_ACCOUNTS_PER_GRANT)
    .refine((ids) => new Set(ids).size === ids.length, 'each account once'),
});

export const zOAuthSelectResult = z.object({
  connections: z.array(zOAuthConnectionResult),
  failed: z.array(zOAuthFailedAccount),
  skipped: z.number().int().min(0),
});

// 1-click Facebook Page discovery & reconnect via existing OAuth Hub grant (#13678).
// Never carries hubConnectionId, raw Hub credentials, Meta access tokens, or external avatar URLs.
export const zFacebookHubPageCandidate = z.strictObject({
  externalAccountId: z.string().regex(/^\d{1,32}$/),
  displayName: z.string().min(1).max(200),
  status: z.enum(['connected', 'expired', 'error', 'not_connected']),
  connectionId: zId.nullable(),
  sourceConnectionId: zId,
  hasCommentsScope: z.boolean(),
});
export type FacebookHubPageCandidate = z.infer<typeof zFacebookHubPageCandidate>;

export const zFacebookHubPagesInput = z.strictObject({
  sourceConnectionId: zId.optional(),
  hubConnectionId: zId.optional(),
});

export const zFacebookHubPagesResult = z.strictObject({
  available: z.boolean(),
  reason: z.enum(['ok', 'hub_not_configured', 'no_hub_grant', 'reauth_required', 'provider_error']),
  pages: z.array(zFacebookHubPageCandidate),
});
export type FacebookHubPagesResult = z.infer<typeof zFacebookHubPagesResult>;

export const zFacebookHubConnectInput = z.strictObject({
  externalAccountId: z.string().regex(/^\d{1,32}$/),
  sourceConnectionId: zId.optional(),
  hubConnectionId: zId.optional(),
  // true: require inbox scopes (fallback missing_scopes if missing); false: publish-only (strip inbox scopes);
  // undefined: keep scopes granted on the existing Hub connection.
  requireComments: z.boolean().optional(),
});

export const zFacebookHubConnectResult = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('connected'),
    connectionId: zId,
    displayName: z.string(),
    reconnected: z.boolean(),
    webhookStatus: z.enum(['subscribed', 'not_needed', 'failed']),
  }),
  z.strictObject({
    status: z.literal('fallback_oauth'),
    reason: z.enum(['hub_not_configured', 'no_hub_grant', 'reauth_required', 'page_not_in_grant', 'missing_scopes', 'provider_error']),
  }),
]);
export type FacebookHubConnectResult = z.infer<typeof zFacebookHubConnectResult>;

// A Supabase Auth session as Ludy tracks it (ADR-0028).
export const zSession = z.object({
  sessionId: zId,
  status: z.enum(['active', 'revoked']),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  revokedAt: z.string().nullable(),
});

// Revoke one session (device) of a user, or every session with all: true.
export const zSessionRevoke = z
  .object({
    userId: zId,
    sessionId: zId.optional(),
    all: z.literal(true).optional(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .refine((input) => (input.sessionId === undefined) !== (input.all === undefined), {
    message: 'Chọn một phiên (sessionId) hoặc tất cả (all)',
  });

// 'approved' is not committed today: kernel.proposal.approve moves a proposal through it and ends 'executed' in the
// same transaction (plan §8.3 states; P13 will keep approved proposals for system execution). 'expired' (#876) is
// terminal: the proposal waited past its org's expiry and nobody may decide it any more.
export const zProposalStatus = z.enum(['pending', 'approved', 'executed', 'rejected', 'failed', 'expired']);

export const zExtractionStatus = z.enum(['pending', 'done', 'failed']);

// The most proposals one bulk approval takes (issue #315); the Inbox sends a larger selection in several batches.
export const MAX_BULK_APPROVE = 50;

// The proposals of one bulk approval, each named once with the revision the caller saw. Shared by the RPC contract
// and kernel.proposal.approve_many, so the route and the command accept the same input.
export const zBulkApproveItems = z
  // acceptUnverifiedSignature: the approver confirmed this revision of an invoice whose signature is unverified (#674).
  .array(z.object({ id: zId, revision: z.number().int().positive(), acceptUnverifiedSignature: z.boolean().optional() }))
  .min(1)
  .max(MAX_BULK_APPROVE)
  .refine((items) => new Set(items.map((i) => i.id)).size === items.length, 'each proposal once');

// The most learned rule ids an Inbox item lists; a proposal with more is not grouped by them.
export const LEARNED_RULE_IDS_MAX = 50;

// Deterministic 3-tier confidence triage (#8837): matches CONFIDENCE_TIERS and CONFIDENCE_REASON_CODES in @ludy/l10n-vn.
export const CONFIDENCE_TIERS = ['high', 'medium', 'low'] as const;
export const zConfidenceTier = z.enum(CONFIDENCE_TIERS);
export type ConfidenceTier = z.infer<typeof zConfidenceTier>;

export const CONFIDENCE_REASON_CODES = [
  'xml_signature_verified',
  'xml_signature_unverified',
  'ai_extracted_pdf',
  'ai_extracted_image',
  'non_invoice_proposal',
  'rule_vendor_exact',
  'rule_learned_keyword',
  'rule_vendor_default',
  'rule_builtin',
  'rule_user_chosen',
  'rule_unclassified',
  'rule_history_overridden',
  'high_value_amount',
  'failed_checks',
  'warn_checks',
  'anomaly_checks',
  'possible_duplicate',
  'bank_match_strong',
  'bank_match_learned',
  'bank_match_weak',
  'bank_match_ambiguous',
  'bank_match_none',
  'bank_account_learned',
  'bank_account_keyword',
  'bank_account_ai_suggested',
] as const;
export const zConfidenceReasonCode = z.enum(CONFIDENCE_REASON_CODES);
export type ConfidenceReasonCode = z.infer<typeof zConfidenceReasonCode>;
export const zConfidenceScore = z.string().regex(/^0\.\d{2}$/, 'confidence score 0.00..0.99');

export const zInboxItem = z.object({
  id: zId,
  kind: z.string(),
  status: zProposalStatus,
  title: z.string(),
  // An invoice proposal's direction (a sale or a purchase, issue #313); null for other kinds.
  direction: zDocumentDirection.nullable(),
  revision: z.number().int().positive(),
  sellerName: z.string().nullable(),
  // The customer of a sale (the seller is the org itself); null otherwise.
  buyerName: z.string().nullable(),
  // The legal entity the proposal is recorded in: the one its revision names (#1543), else the proposal's own (#1538,
  // the entity of its reading or of its request), which an edit never changes (#1764). Null only for a list row whose
  // stored value is not an id.
  legalEntityId: zId.nullable(),
  total: zMoney.nullable(),
  issueDate: zLocalDate.nullable(),
  failedChecks: z.number().int(),
  warnChecks: z.number().int(),
  // How many of its checks are anomaly flags against the vendor's history (#2380): such a proposal is not bulk approved.
  anomalyChecks: z.number().int().nonnegative().optional(),
  // How many lines of an invoice proposal still wait for an account because no rule matched them (#2091); 0 for any
  // other kind. The Inbox's "Chưa phân loại" filter lists the proposals with at least one.
  unclassifiedLines: z.number().int().nonnegative(),
  // The learned rules (#1399) that set the accounts of an invoice proposal's lines, each once, and how many lines no
  // learned rule set (#2379): what the Inbox groups clean proposals by. Empty and 0 for any other kind.
  learnedRuleIds: z.array(zId).max(LEARNED_RULE_IDS_MAX),
  otherRuleLines: z.number().int().nonnegative(),
  // The distinct cost tags (project, contract, department) an approval would post on the lines of an invoice, a cash or bank voucher
  // or a journal voucher (#13204), so the approver sees them before a bulk approval. Absent when no line is tagged.
  costObjects: z.array(zCostObjectSummary).max(INBOX_COST_OBJECTS_MAX).optional(),
  // The invoice's signature verification (#674); null for other kinds and for invoices read before it.
  signatureStatus: zSignatureStatus.nullable(),
  duplicateOf: zId.nullable(),
  createdAt: z.string(),
  // The AI agent that asked for the proposal (#435); null for a proposal a person or an upload made.
  requestedByAgent: z.object({ id: zId, name: z.string() }).nullable(),
  // The outside AI app (connected over MCP) that asked for the proposal (ADR-0051 decision 10): its self-declared name and the host it returns to, stamped from its grant; coworker is set only when an owner or admin linked that company grant to an org coworker (#8293).
  requestedByMcp: z.object({ client: z.string(), host: z.string(), coworker: z.enum(NAMED_COWORKER_KEYS).nullable().optional() }).nullable(),
  // Whether an extraction run read the proposal's source (so its invoice checks ran); an agent's proposal has none.
  extracted: z.boolean(),
  // An expired proposal (#876): the whole days it waited for approval before it expired by org timeout, its reason;
  // null when it was superseded by a newer proposal (#8317) or is not expired.
  expiredAfterDays: z.number().int().nonnegative().nullable(),
  // The newer proposal in the same org that replaced this expired proposal (#8317); null for timed-out or active proposals.
  supersededBy: zId.nullable().optional(),
  // An executed invoice (a purchase or a sale) whose document was voided by reversing its journal entry (#165): no longer in the books, so the
  // list does not show it as posted (#2054), and its file may be read again and the invoice recorded anew. False for any
  // other proposal.
  voided: z.boolean(),
  // Deterministic 3-tier confidence triage (#8837): 'high' never auto-posts or bypasses R3/MFA/four-eyes approval.
  confidenceTier: zConfidenceTier.optional(),
  confidenceScore: zConfidenceScore.optional(),
  confidenceReasons: z.array(zConfidenceReasonCode).optional(),
  // Ludy Flows provenance (#13408, #13542): set when a cross-app automation flow enqueued this proposal.
  sourceFlowId: zId.nullable().optional(),
  sourceFlowRunId: zId.nullable().optional(),
  sourceFlowName: z.string().nullable().optional(),
});
export type InboxItem = z.infer<typeof zInboxItem>;

// Cash and bank vouchers (issue #327; cash-voucher.ts has the rest).
// cash_receipt: phiếu thu (money into the cash box, 111); cash_payment: phiếu chi (out of it); bank_credit: giấy báo
// Có (money into a bank account, 112); bank_debit: giấy báo Nợ (out of it).
export const VOUCHER_TYPES = ['cash_receipt', 'cash_payment', 'bank_credit', 'bank_debit'] as const;
export const zVoucherType = z.enum(VOUCHER_TYPES);
export type VoucherType = z.infer<typeof zVoucherType>;

export const VOUCHER_MAX_LINES = 20;

// A positive book-currency amount, at most 15 integer digits and up to 4 decimals (numeric(20,4)).
// Per-currency minor-unit scale (e.g. whole VND) is enforced in handlers via checkAmount(amt, bookCurrency).
export const zVoucherAmount = z
  .string()
  .regex(/^\d{1,15}(?:\.\d{1,4})?$/, 'book-currency amount')
  .refine((v) => /[1-9]/.test(v), 'amount above zero');

// A non-negative book-currency amount, at most 15 integer digits and up to 4 decimals; 0 allowed.
export const zJournalAmount = z.string().regex(/^\d{1,15}(?:\.\d{1,4})?$/, 'book-currency amount');

// ISO 4217 minor units matching ludy_kernel.currency (#963, #11155). VND, JPY and KRW have none.
export const CURRENCY_MINOR_UNITS: Readonly<Record<string, number>> = {
  VND: 0,
  JPY: 0,
  KRW: 0,
  USD: 2,
  EUR: 2,
  GBP: 2,
  CNY: 2,
  SGD: 2,
  THB: 2,
  AUD: 2,
  CAD: 2,
  HKD: 2,
  AED: 2,
  NZD: 2,
  INR: 2,
  KWD: 3,
  BHD: 3,
  CLF: 4,
};

export const zBaseCurrency = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, 'ISO 4217 currency code')
  .refine((code) => CURRENCY_MINOR_UNITS[code] !== undefined, 'unsupported currency');

export const zOrgLocaleSetInput = z
  .object({
    countryCode: zCountryCode.optional(),
    localizationPack: zLocalizationPack.optional(),
  })
  .refine(
    (v) => v.countryCode !== undefined || v.localizationPack !== undefined,
    'at least one locale field is required',
  );
export type OrgLocaleSetInput = z.infer<typeof zOrgLocaleSetInput>;

export const zOrgLocaleSetResult = z.object({
  countryCode: zCountryCode,
  localizationPack: zLocalizationPack,
  baseCurrency: z.string(),
});
export type OrgLocaleSetResult = z.infer<typeof zOrgLocaleSetResult>;

// Positive foreign-currency amount, up to 4 decimals (numeric(20,4)).
export const zForeignAmount = z
  .string()
  .regex(/^\d{1,16}(\.\d{1,4})?$/, 'positive foreign decimal string')
  .refine((v) => /[1-9]/.test(v), 'positive');

// Request details when a voucher line settles a foreign-currency invoice (#963).
export const zVoucherFxSettlementRequest = z.object({
  documentId: zId,
  foreignAmount: zForeignAmount,
  exchangeRate: zExchangeRate,
});
export type VoucherFxSettlementRequest = z.infer<typeof zVoucherFxSettlementRequest>;

// Server-computed snapshot of a foreign-currency settlement line stored on the proposal and voucher view (#963).
export const zVoucherFxSettlement = z.object({
  documentId: zId,
  invoiceSeries: z.string().max(50),
  invoiceNumber: z.string().max(50),
  currency: z.string().regex(/^[A-Z]{3}$/),
  foreignAmount: zForeignAmount,
  bookRate: zExchangeRate,
  settlementRate: zExchangeRate,
  bookVnd: zVoucherAmount,
  paidVnd: zVoucherAmount,
  fxDiffAccount: z.enum(['515', '635', '7050', '7150']).nullable(),
  fxDiffVnd: zJournalAmount,
});
export type VoucherFxSettlement = z.infer<typeof zVoucherFxSettlement>;

// One line of the voucher: the account the money settles (131 a customer's debt, 331 a vendor's, 6422 an expense, ...)
// and how much of the voucher's total goes to it.
export const zVoucherLine = z.object({
  account: zAccountCode,
  amount: zVoucherAmount,
  // Diễn giải of the line; the voucher's reason when empty.
  memo: z.string().trim().max(300).optional(),
  // Optional costing dimension tag overriding voucher-level costObject (#13187).
  costObject: zCostObjectTag.nullable().optional(),
});
export type VoucherLine = z.infer<typeof zVoucherLine>;

// A request line may optionally settle a foreign-currency invoice (#963).
export const zVoucherLineRequest = zVoucherLine.extend({
  fxSettlement: zVoucherFxSettlementRequest.optional(),
});
export type VoucherLineRequest = z.infer<typeof zVoucherLineRequest>;

// A proposal line carries the server-verified FX settlement snapshot (#963).
export const zVoucherProposalLine = zVoucherLine.extend({
  fxSettlement: zVoucherFxSettlement.optional(),
});
export type VoucherProposalLine = z.infer<typeof zVoucherProposalLine>;

// Why a party is suggested for a statement line, strongest first (finance domain/bank-match.ts): the transfer note is the code of a payment reminder the org sent it (`reminder`, #6709); its tax code is in the
// description; an invoice of the line's amount is named there; its name is there; its open balance equals the amount.
// `learned` (#2402): the line's words point at a party a person matched by hand before.
// `account` (#2402): the line's counterparty account number is one a person matched to the party by hand before; a hint like
// `learned`, weaker than the invoice the text names.
// `invoice_amount` and `invoices_sum` (#6649), the weakest, after `balance`: the amount is the total of exactly one invoice the org still has open (no number needed in the text), or of two to four of one party's oldest open
// invoices. They are only read for the one line a person opens (the voucher form), never in bulk. Values were only ever added to this list; a stored proposal names one of the earlier values or a later one, and a build that
// does not know a later value refuses that proposal until it is deployed again (rollback only).
export const BANK_MATCH_REASONS = ['reminder', 'tax_code', 'invoice', 'account', 'learned', 'name', 'balance', 'invoice_amount', 'invoices_sum'] as const;
export type BankMatchReason = (typeof BANK_MATCH_REASONS)[number];

// How a voucher from a bank line came to name its party (#2385): the matcher's suggestion that the person took (`suggested`:
// the deterministic matcher, never a model's read), or the person's own choice
// (`manual`). The server checks a claimed `suggested` against the matcher before it keeps it. `reason` and the invoice are what
// the matcher found, so the review page can say why in words.
export const zBankMatchedBy = z.object({
  kind: z.enum(['suggested', 'manual']),
  reason: z.enum(BANK_MATCH_REASONS).optional(),
  invoice: z.object({ series: z.string().max(50), number: z.string().max(50) }).optional(),
});
export type BankMatchedBy = z.infer<typeof zBankMatchedBy>;

// A learned bank-line rule as Settings lists it (#2402, #6432): the party its key points at, the masked counterparty
// account tail for an account rule (when recorded), who confirmed it (their name while they are a member), when, and the
// voucher whose approval taught it. The key itself is never returned: only its keyed hash is stored.
export const BANK_PARTY_RULE_KINDS = ['text', 'account'] as const;
export const zBankPartyRule = z.object({
  id: zId,
  kind: z.enum(BANK_PARTY_RULE_KINDS),
  accountMask: z.string().nullable(),
  party: z.object({ partyId: zId, name: z.string() }),
  confirmedBy: z.string().nullable(),
  confirmedAt: z.string(),
  voucher: z.object({ voucherId: zId, code: z.string() }),
});
export type BankPartyRule = z.infer<typeof zBankPartyRule>;

// A learned bank-line account rule as Settings lists it (#5427): the chart account its key points at, who confirmed it
// (their name while they are a member), when, and the voucher whose approval taught it. Only the keyed hash is stored,
// so no statement text is kept or returned.
export const zBankAccountRule = z.object({
  id: zId,
  accountCode: zAccountCode,
  accountName: z.string().nullable(),
  confirmedBy: z.string().nullable(),
  confirmedAt: z.string(),
  voucher: z.object({ voucherId: zId, code: z.string() }),
});
export type BankAccountRule = z.infer<typeof zBankAccountRule>;

// One VND invoice allocation carried on a cash/bank voucher proposal (#9193): names the invoice and whole-dong amount
// settled by the voucher so approval can re-check open amounts under lock and namedReceiptsByDocument can attribute it.
export const zVoucherInvoiceAllocation = z.strictObject({
  documentId: zId,
  amount: zVoucherAmount,
});
export type VoucherInvoiceAllocation = z.infer<typeof zVoucherInvoiceAllocation>;

// Optional net-of-fee bank settlement metadata carried on a bank voucher proposal (#10432, Wave 6B-1):
// lets finance.voucher.record post a balanced 3-line entry (AR: Dr 112x net + Dr feeAccount = Cr 131 full open;
// AP: Dr 331 full open + Dr feeAccount = Cr 112x gross) while linking cash_voucher.bank_line_id natively.
export const zVoucherBankFeeSettlement = z.strictObject({
  documentId: zId,
  feeAccount: zAccountCode,
  feeAmount: zVoucherAmount,
  invoiceOpenAmount: zVoucherAmount,
});
export type VoucherBankFeeSettlement = z.infer<typeof zVoucherBankFeeSettlement>;

// The payload of a finance.cash_voucher proposal, built by the server from the request (the party as found, the total
// computed). finance.voucher.record checks it all again when the proposal is approved.
export const zCashVoucherProposal = z.object({
  type: zVoucherType,
  date: zLocalDate,
  cashAccount: zAccountCode,
  party: z.object({ id: zId, name: z.string().max(500), taxCode: z.string().max(20).nullable() }).nullable(),
  personName: z.string().max(200).nullable(),
  description: z.string().min(1).max(300),
  lines: z.array(zVoucherProposalLine).min(1).max(VOUCHER_MAX_LINES),
  total: zVoucherAmount,
  // Optional per-invoice VND allocations (e.g. from multi-invoice bank reconciliation, #9193), re-checked at approval.
  invoiceAllocations: z.array(zVoucherInvoiceAllocation).min(1).max(VOUCHER_MAX_LINES).optional(),
  // Optional net-of-fee bank settlement split (#10432, Wave 6B-1), re-checked under lock at approval.
  feeSettlement: zVoucherBankFeeSettlement.optional(),
  // The bank statement line the voucher settles (#326); absent on vouchers entered by hand.
  bankLineId: zId.optional(),
  // Optional paired statement line on another bank account of the same legal entity for an internal transfer (#6764).
  counterBankLineId: zId.optional(),
  // How the voucher's party was found when it was made from a bank line (#2385): the matcher's suggestion or the person's
  // own choice, as the server checked it when the voucher was asked for.
  matchedBy: zBankMatchedBy.optional(),
  // Masked counterparty account tail shown before approval when approving teaches an `account` rule (#6432).
  counterpartyAccountMask: z.string().regex(/^[*]{4,8}[0-9]{2,4}$/).optional(),
  // The warnings the server raised when the voucher was asked for (#2419): an unusual amount of a payment. Absent when
  // there is none; an anomaly flag keeps the proposal out of a bulk approval, as on an invoice (#2380).
  checks: z.array(zCheck).max(10).optional(),
  // The legal entity whose books the voucher is posted in (#1280), resolved when it was asked for. Absent on proposals
  // made before #1280: the entity resolved for the approver.
  legalEntityId: zId.optional(),
  // The posted ad invoice (#9174): written by prepare, checked at approval.
  adInvoicePosting: z.strictObject({ adInvoiceId: zId }).optional(),
  // Optional voucher-level costing dimension tag (#13187), inherited by lines without their own tag.
  costObject: zCostObjectTag.nullable().optional(),
  // The books the voucher was prepared under (#1403), set only when they are not TT133 2026.1, as on a purchase: the regime and the chart version of the entity on the voucher's date. It is posted only while the
  // books are still those; one with none was prepared under TT133 and is refused under other books only if a line is on a code the two circulars use for different things (211, 3386, 6421, 6422).
  regime: z.string().max(20).optional(),
  chartVersion: z.string().max(20).optional(),
});
export type CashVoucherProposal = z.infer<typeof zCashVoucherProposal>;

// General journal vouchers (issue #888; journal-voucher.ts has the rest). A whole number of VND, at most 15 digits; 0
// on the side a line does not use.
export const JOURNAL_VOUCHER_MAX_LINES = 50;
// A single month of a marketplace settlement writes at most 8 lines (131, 521, 511, 33311, plus withheld VAT and PIT for a household). The combined settlement proposal carries every month's lines
// across the calendar range the marketplace importers accept (2000-01 to 2100-12 = 1,212 months) while each posted voucher stays at most 8 lines (#4341).
export const MARKETPLACE_SETTLEMENT_MAX_MONTHS = 1212;
export const MARKETPLACE_SETTLEMENT_MAX_LINES = MARKETPLACE_SETTLEMENT_MAX_MONTHS * 8;

export const zJournalVoucherLine = z.object({
  account: zAccountCode,
  party: z.object({ id: zId, name: z.string().max(500), taxCode: z.string().max(20).nullable() }).nullable(),
  debit: zJournalAmount,
  credit: zJournalAmount,
  memo: z.string().max(300).optional(),
  // Optional costing dimension tag for project/contract/department P&L (#13187).
  costObject: zCostObjectTag.nullable().optional(),
});
export type JournalVoucherLine = z.infer<typeof zJournalVoucherLine>;

// Deferred end of an open fixed asset attached to its R3 disposal voucher proposal (#8506):
// minted exclusively by finance.fixed_asset.end (never accepted on manual journal voucher requests)
// and finalized atomically inside finance.journal_voucher.record on approval.
export const zFixedAssetEndTag = z.object({
  assetId: zId,
  month: z.string().regex(/^(20\d{2}|2100)-(0[1-9]|1[0-2])$/, 'YYYY-MM'),
  reason: z.string().trim().min(1).max(500),
  disposal: z.enum(['disposed', 'written_off']),
  requestedBy: zId,
});
export type FixedAssetEndTag = z.infer<typeof zFixedAssetEndTag>;

// The payload of a finance.journal_voucher proposal, built by the server from the request (each party as found, the
// total of the debits). finance.journal_voucher.record checks it all again when the proposal is approved.
export const zJournalVoucherProposal = z.object({
  date: zLocalDate,
  description: z.string().min(1).max(300),
  lines: z.array(zJournalVoucherLine).min(2).max(JOURNAL_VOUCHER_MAX_LINES),
  total: zJournalAmount,
  // The legal entity whose books the voucher is posted in (#1280), resolved when it was asked for. Absent on proposals
  // made before #1280: the entity resolved for the approver.
  legalEntityId: zId.optional(),
  // The confirmed count of stock whose surplus (3381) this voucher resolves (#3712 slice 2a): written only by finance's own preparer, never by a requester, and
  // checked again at approval (modules/finance/src/stock-surplus.ts).
  surplusCountId: zId.optional(),
  // Deferred fixed-asset end finalized atomically when this disposal voucher is approved (#8506):
  // written only via finance.fixed_asset.end's internal grant, never accepted from manual requests.
  fixedAssetEnd: zFixedAssetEndTag.optional(),
  // The posted ad invoice (#9174): written by prepare, checked at approval.
  adInvoicePosting: z.strictObject({ adInvoiceId: zId }).optional(),
  // Optional voucher-level costing dimension tag (#13187), inherited by lines without their own tag.
  costObject: zCostObjectTag.nullable().optional(),
  // The books the voucher was prepared under (#1403), set only when they are not TT133 2026.1, as on a purchase: the regime and the chart version of the entity on the voucher's date. It is posted only while the
  // books are still those; one with none was prepared under TT133 and is refused under other books only if a line is on a code the two circulars use for different things (211, 3386, 6421, 6422).
  regime: z.string().max(20).optional(),
  chartVersion: z.string().max(20).optional(),
});
export type JournalVoucherProposal = z.infer<typeof zJournalVoucherProposal>;

// A reversed month of an ended asset held back from a depreciation proposal (#6909, follow-up to #6715):
// re-posting it could double-count depreciation against the asset's disposal voucher.
export const zDepreciationHeldBack = z.object({
  assetId: zId,
  name: z.string().min(1).max(500),
  month: z.string().regex(/^(20\d{2}|2100)-(0[1-9]|1[0-2])$/, 'YYYY-MM'),
});
export type DepreciationHeldBack = z.infer<typeof zDepreciationHeldBack>;

// A journal voucher shown in the Inbox detail: accepts multi-month marketplace settlement proposals up to MARKETPLACE_SETTLEMENT_MAX_LINES (#4341)
// and optional held-back ended assets on depreciation proposals (#6909).
export const zInboxJournalVoucherProposal = zJournalVoucherProposal.extend({
  lines: z.array(zJournalVoucherLine).min(2).max(MARKETPLACE_SETTLEMENT_MAX_LINES),
  heldBack: z.array(zDepreciationHeldBack).max(2000).optional(),
});
export type InboxJournalVoucherProposal = z.infer<typeof zInboxJournalVoucherProposal>;

// Payload of a finance.journal_reversal proposal (#138), asked for with inbox.request and executed by
// finance.journal.reverse on approval.
export const zJournalReversal = z.object({
  entryId: zId,
  // The reversal's own date: on or after the original's, usually the day the mistake is corrected.
  entryDate: zLocalDate,
  reason: z.string().trim().min(1).max(500),
});
export type JournalReversal = z.infer<typeof zJournalReversal>;

// An original XML kept as the evidence of a posted invoice (#2320); see zInboxDetail.originals.
export const zInboxOriginal = z.object({
  fileId: zId,
  filename: z.string(),
  receivedAt: z.string(),
  differs: z.boolean(),
  signature: zProposalSignature.nullable(),
});
export type InboxOriginal = z.infer<typeof zInboxOriginal>;

// What an AI coworker asks for in the Engage lines (E4 #3863), as the card shows it: the twin's command and the stored payload's fields, in order, each a name and a text. Every value is the AI's and is not
// trusted: the card marks it so and renders it as plain text. The proposal's own `requestedByMcp` says which app asked.
export const zEngageProposalField = z.object({ key: z.string(), value: z.string(), long: z.boolean() });
// `about` says who and what the ask is about, read from the records themselves (the channel, the customer, the customer's message, the guest and time of a booking, the quote and its customer, the post and its channels, the launch and its budget, the Email campaign with its audience), so an approver does not have to read ids.
export const zEngageProposalAbout = z.object({
  label: z.enum([
    'channel',
    'contact',
    'customerMessage',
    'guest',
    'guestEmail',
    'eventType',
    'bookingLink',
    'bookingTime',
    'quote',
    'quoteStatus',
    'quoteTotal',
    'party',
    'partyEmail',
    'post',
    'channels',
    'launch',
    'adAccount',
    'launchState',
    'launchBudget',
    'launchEnds',
    'changeKind',
    'changeState',
    'changeTo',
    'assignee',
    'assigneeState',
    'campaign',
    'campaignSubject',
    'order',
    'carrier',
    'quotedFee',
    'shipmentRecipient',
    'shipmentPhone',
    'shipmentAddress',
    'shipmentCod',
    'shipmentWeight',
    'noticeType',
    'znsConsent',
    'znsCost',
    'whatsappNoticeType',
    'whatsappTemplate',
    'whatsappTemplatePreview',
    'whatsappConsent',
    'whatsappPayment',
    'whatsappCost',
    'campaignState',
    'campaignRevision',
    'campaignAudience',
    'campaignTopic',
    'campaignAi',
    'sequenceName',
    'sequenceState',
    'sequenceStepCount',
    'zaloBroadcastText',
    'zaloBroadcastImage',
    'zaloBroadcastButton',
    'zaloBroadcastAudience',
    'zaloBroadcastCost',
    'zaloBroadcastCap',
    'zaloBroadcastCooldown',
    'giftCard',
    'giftCardBalance',
    'giftCardExpiresAt',
    'affiliatePartner',
    'statementMonth',
    'lifecycleKind',
    'dueOn',
    'product',
    'promoCode',
    'checkoutPath',
    'restockItem',
    'restockPage',
    'restockWaitlistStatus',
    'conversionDestination',
    'conversionPlatform',
    'conversionStatus',
    'conversionFailures',
    'citationState',
    'recipientMismatch',
    'requiresDiscountApproval',
    'conversationMoved',
    'targetComment',
    'packPosts',
    'packNotes',
    'packIdeas',
    'shareInfoTitle',
    'shareInfoSubtitle',
    'contactEmailTrust',
    'contactPhoneTrust',
    'threadLinkState',
    'fillEvidence',
    'suppressionDetector',
    'itemFiguresCheck',
    'stockPromiseFlag',
    'orderItems',
    'orderTotal',
    'orderStockLinks',
    'paymentStatus',
    'paymentCode',
    'customFieldTarget',
    'customFieldUpdates',
    'retainerTitle',
    'retainerCadence',
    'renewalDate',
    'renewalDeal',
    'renewalLines',
    'renewalCheckin',
    'servicePack',
    'servicePackRemaining',
    'servicePackExpiresAt',
    'groupSession',
    'groupSessionStartsAt',
    'groupSessionCapacity',
    'title',
    'template',
    'sourceEnvelope',
    'amount',
    'renewalBrief',
  ]),
  value: z.string(),
});
export const zEngageProposalView = z.object({ command: z.string(), fields: z.array(zEngageProposalField).max(40), about: z.array(zEngageProposalAbout).max(10) });
export type EngageProposalView = z.infer<typeof zEngageProposalView>;

export const zInboxFile = z.object({ id: zId, filename: z.string(), contentType: z.string(), sizeBytes: z.string() });
export type InboxFile = z.infer<typeof zInboxFile>;

// Safe bank preview for a supplier payment proposal (kind finance.supplier_payment, #3113 S2, #5121):
// only the bank name, last 4 digits, account added date, and invoice reference, never the full account number or holder.
export const zInboxSupplierPaymentPreview = z.object({
  purchaseDocumentId: zId,
  partyId: zId,
  partyName: z.string().nullable(),
  bankName: z.string().min(1).max(100),
  last4: z.string().regex(/^[0-9]{4}$/),
  accountAddedOn: zLocalDate,
  amount: zMoney,
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export type InboxSupplierPaymentPreview = z.infer<typeof zInboxSupplierPaymentPreview>;

// Safe preview for a standalone TK 141 employee advance request proposal (kind finance.advance_request, #10103, Wave 5C-B2).
export const zInboxAdvanceRequestPreview = z.object({
  advanceId: zId,
  legalEntityId: zId,
  partyId: zId,
  partyName: z.string().min(1).max(300),
  date: zLocalDate,
  dueDate: zLocalDate.nullable(),
  amount: zMoney,
  total: zMoney,
  currency: zBaseCurrency,
  payoutAccount: zAccountCode,
  purpose: z.string().min(1).max(500),
  regime: z.string().min(1).max(40).optional(),
});
export type InboxAdvanceRequestPreview = z.infer<typeof zInboxAdvanceRequestPreview>;

// Safe preview for a return-only TK 141 employee advance cash refund proposal (kind finance.advance_refund, #11438).
export const zInboxAdvanceRefundPreview = z.object({
  advanceId: zId,
  legalEntityId: zId,
  partyId: zId,
  partyName: z.string().min(1).max(300),
  date: zLocalDate,
  amount: zMoney,
  total: zMoney,
  currency: zBaseCurrency,
  receiptAccount: zAccountCode,
  note: z.string().min(1).max(300),
  regime: z.string().min(1).max(40).optional(),
});
export type InboxAdvanceRefundPreview = z.infer<typeof zInboxAdvanceRefundPreview>;

export const zInboxExpenseClaimLyFlag = z.object({
  code: z.enum(['non_cash_vat_risk_5m', 'missing_vat_invoice', 'overdue_advance_141']),
  severity: z.enum(['warning', 'blocker']),
  lineNos: z.array(z.number().int().min(1).max(50)).max(50).optional(),
  count: z.number().int().min(0).optional(),
  threshold: zMoney.optional(),
  daysOverdue: z.number().int().min(0).optional(),
});

// Safe preview for a standalone expense claim / advance settlement proposal (kind finance.expense_claim, #10103, Wave 5C-B2).
export const zInboxExpenseClaimPreview = z.object({
  claimId: zId,
  legalEntityId: zId,
  partyId: zId,
  partyName: z.string().min(1).max(300),
  kind: z.enum(['advance_settlement', 'direct_reimbursement']),
  advanceId: zId.nullable(),
  date: zLocalDate,
  title: z.string().min(1).max(300),
  totalNet: zMoney,
  totalVat: zMoney,
  totalAmount: zMoney,
  total: zMoney,
  deltaAmount: zMoney,
  deltaMode: z.enum(['none', 'keep_open', 'refund_now', 'payout_now']),
  payoutAccount: zAccountCode.nullable(),
  hasVatNonCashRisk: z.boolean(),
  hasMissingInvoice: z.boolean(),
  acknowledgeNonCashVatRisk: z.boolean(),
  lyFlags: z.array(zInboxExpenseClaimLyFlag),
  lineCount: z.number().int().min(1).max(50),
  regime: z.string().min(1).max(40).optional(),
});
export type InboxExpenseClaimPreview = z.infer<typeof zInboxExpenseClaimPreview>;

// Safe preview for Vy -> Ly draft-only action proposals (kind finance.vy_ly_action_draft, #13376).
// Exposed strictly to owner/admin reviewers; approval records review/acknowledgment only (zero send, transfer, or posting).
export const zInboxVyLyDraftArItem = z.object({
  partyId: zId,
  partyName: z.string().min(1).max(300).nullable(),
  stage: z.enum(['pre_due_3d', 'due', 'overdue']),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  invoiceCount: z.number().int().positive(),
  total: zMoney,
  currency: z.string().regex(/^[A-Z]{3}$/),
  note: z.string().max(240).nullable(),
});

export const zInboxVyLyDraftApItem = z.object({
  supplierPaymentId: zId,
  purchaseDocumentId: zId,
  partyId: zId,
  partyName: z.string().min(1).max(300).nullable(),
  invoiceNumber: z.string().max(120),
  dueDate: zLocalDate.nullable(),
  amount: zMoney,
  currency: z.string().regex(/^[A-Z]{3}$/),
});

export const zInboxVyLyDraftTaxRiskItem = z.object({
  pair: z.enum([
    'invoices_vat',
    'vat_ledger',
    'bank_cash_arap',
    'payroll_ledger',
    'stock_ledger',
    'cash_threshold_unusual',
    'cit_deductibility_provisional',
  ]),
  code: z.string().min(1).max(80).regex(/^[a-z0-9_]+$/),
  severity: z.enum(['high', 'medium', 'low']),
  hardBlocker: z.boolean(),
  count: z.number().int().nonnegative(),
  amount: zMoney.nullable(),
  explanationDraft: z.string().max(1200).nullable(),
  checklist: z.array(z.string().max(220)).max(4),
});

export const zInboxVyLyDraftRecurringItem = z.object({
  templateId: zId,
  expenseAccount: z.string().min(1).max(20),
  cashAccount: z.string().min(1).max(20),
  voucherType: z.enum(['cash_payment', 'bank_debit']),
  voucherDate: zLocalDate,
  expectedAmount: zMoney,
  postedAmount: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
  varianceAmount: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
  varianceStatus: z.enum(['missing_bill', 'price_spike', 'on_track', 'inactive']),
  generationStatus: z.enum(['not_generated', 'pending_approval', 'approved', 'rejected']),
  currency: z.string().regex(/^[A-Z]{3}$/),
});

export const zInboxVyLyDraftVatTieSide = z.object({
  working: zMoney,
  ledger: zMoney,
  difference: zMoney,
});

export const zInboxVyLyDraftVatFlaggedItem = z.object({
  documentId: zId,
  direction: z.enum(['purchase', 'sale']),
  series: z.string().max(40),
  number: z.string().max(60),
  issueDate: zLocalDate,
  vatAmount: zMoney,
  warnings: z.array(z.enum(['rate_unknown', 'rate_split', 'reduced_rate_outside_period', 'lines_mismatch', 'vat_mismatch', 'declared_late', 'check_payment', 'late_sale'])).max(10),
});

export const zInboxVyLyDraftBankTriageItem = z.object({
  bankLineId: zId,
  bankAccount: zAccountCode,
  date: zLocalDate,
  direction: z.enum(['in', 'out']),
  amount: zMoney,
  currency: z.string().regex(/^[A-Z]{3}$/),
  ambiguous: z.boolean(),
  regime: z.enum(['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme']).nullable(),
  suggestionSource: z.enum(['learned', 'keyword', 'party_match', 'none']),
  suggestedAccountCode: zAccountCode.nullable(),
  suggestedAccountName: z.string().max(160).nullable(),
  confidenceTier: zConfidenceTier.nullable(),
  confidenceScore: zConfidenceScore.nullable(),
});

export const zInboxVyLyDraftBooksHealthCheckItem = z.object({
  key: z.enum([
    'unmatched_bank_lines',
    'missing_purchase_invoices',
    'pending_proposals',
    'tax_risk_blockers',
    'month_close_readiness',
    'bank_balance_breaks',
    'negative_cash_days',
    'overdue_doc_requests',
  ]),
  count: z.number().int().nonnegative(),
  severity: z.enum(['ok', 'warning', 'critical']),
  weightDeducted: z.number().int().nonnegative().max(100),
  maxWeight: z.number().int().nonnegative().max(100),
  recoverablePoints: z.number().int().nonnegative().max(100),
});

export const zInboxVyLyDraftUnusualEntryItem = z.object({
  rule: z.enum(['duplicate_invoice', 'control_manual', 'amount_outlier', 'new_account', 'off_day']),
  entryId: zId,
  entryDate: zLocalDate,
  sourceKind: z.enum(['invoice', 'cash_bank', 'payroll', 'manual', 'other']),
  amount: zMoney,
  accountCode: z.string().max(20).nullable(),
  accountName: z.string().max(160).nullable(),
  groupAmount: zMoney.nullable(),
  usual: zMoney.nullable(),
  historyCount: z.number().int().nonnegative().nullable(),
  ratio: z.string().max(24).nullable(),
  direction: z.enum(['high', 'low']).nullable(),
  basis: z.enum(['party', 'kind']).nullable(),
  day: z.enum(['weekend', 'holiday']).nullable(),
  control: z.enum(['receivable', 'payable', 'input_vat', 'tax', 'employee']).nullable(),
  otherEntryId: zId.nullable(),
  otherEntryDate: zLocalDate.nullable(),
});

const zInboxVyLyDraftBadDebtBucketItem = z.object({
  band: z.enum(['not_due', 'under_6_months', 'months_6_to_12', 'years_1_to_2', 'years_2_to_3', 'years_3_plus']),
  invoiceCount: z.number().int().nonnegative(),
  amountDue: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
  referencePercent: z.string().regex(/^(?:100(?:\.0{1,2})?|\d{1,2}(?:\.\d{1,2})?)$/).nullable(),
  requiredProvision: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
});

const zInboxVyLyDraftCashShortfallWeekItem = z.object({
  week: z.number().int().min(1).max(13),
  startDate: zLocalDate,
  endDate: zLocalDate,
  minBalance: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
  minDate: zLocalDate,
  shortfall: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
});

const zInboxVyLyDraftCitEvidenceCategoryItem = z.object({
  category: z.enum([
    'non_cash_over_threshold',
    'fixed_asset_or_tool',
    'services_consulting_marketing',
    'office_rent_individual_landlord',
    'import_goods',
    'cross_period_accrual',
  ]),
  invoiceCount: z.number().int().nonnegative(),
});

const zInboxVyLyDraftExpenseVarianceItem = z.object({
  accountCode: z.string().min(1).max(20),
  accountName: z.string().max(160).nullable(),
  amount: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
  basisAmount: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
  changeAmount: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
  percent: z.string().regex(/^\d{1,24}(?:\.\d{1,4})?$/).nullable(),
  direction: z.enum(['up', 'down']),
  against: z.enum(['previous', 'average']),
  isNew: z.boolean(),
  vouchers: z.number().int().nonnegative(),
});

export const zInboxVyLyDraftPreview = z.discriminatedUnion('draftType', [
  z.object({
    draftType: z.literal('ar_reminder_drafts'),
    legalEntityId: zId,
    dispatchKey: z.string().min(1).max(128),
    stage: z.enum(['pre_due_3d', 'due', 'overdue']),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    totalAmount: zMoney,
    itemCount: z.number().int().positive(),
    taintedAiInput: z.boolean(),
    items: z.array(zInboxVyLyDraftArItem).min(1).max(20),
  }),
  z.object({
    draftType: z.literal('ap_payout_batch_draft'),
    legalEntityId: zId,
    dispatchKey: z.string().min(1).max(128),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    totalAmount: zMoney,
    itemCount: z.number().int().positive(),
    taintedAiInput: z.boolean(),
    items: z.array(zInboxVyLyDraftApItem).min(1).max(50),
  }),
  z.object({
    draftType: z.literal('tax_risk_audit_brief'),
    legalEntityId: zId,
    dispatchKey: z.string().min(1).max(128),
    month: z.string().regex(/^(20\d\d|2100)-(0[1-9]|1[0-2])$/),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    hasData: z.boolean(),
    score: z.number().int().min(0).max(100),
    riskBand: z.enum(['low_risk', 'needs_review', 'high_risk', 'no_data']),
    highCount: z.number().int().nonnegative(),
    mediumCount: z.number().int().nonnegative(),
    lowCount: z.number().int().nonnegative(),
    hardBlockers: z.number().int().nonnegative(),
    totalAmount: zMoney,
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
    items: z.array(zInboxVyLyDraftTaxRiskItem).max(30),
  }),
  z.object({
    draftType: z.literal('recurring_expense_draft_pack'),
    legalEntityId: zId,
    dispatchKey: z.string().min(1).max(128),
    month: z.string().regex(/^(20\d\d|2100)-(0[1-9]|1[0-2])$/),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    totalAmount: zMoney,
    itemCount: z.number().int().positive(),
    missingBillCount: z.number().int().nonnegative(),
    priceSpikeCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
    items: z.array(zInboxVyLyDraftRecurringItem).min(1).max(50),
  }),
  z.object({
    draftType: z.literal('vat_tie_audit_brief'),
    legalEntityId: zId,
    dispatchKey: z.string().min(1).max(128),
    period: z.string().regex(/^(20\d{2}|2100)-(0[1-9]|1[0-2]|Q[1-4])$/),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    hasData: z.boolean(),
    indicator22: zMoney,
    indicator24: zMoney,
    indicator35: zMoney,
    inputTie: zInboxVyLyDraftVatTieSide,
    outputTie: zInboxVyLyDraftVatTieSide,
    hasMismatch: z.boolean(),
    inputInvoiceCount: z.number().int().nonnegative(),
    outputInvoiceCount: z.number().int().nonnegative(),
    flaggedCount: z.number().int().nonnegative(),
    lateSalesCount: z.number().int().nonnegative(),
    totalAmount: zMoney,
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
    items: z.array(zInboxVyLyDraftVatFlaggedItem).max(30),
  }),
  z.object({
    draftType: z.literal('bank_unmatched_triage_pack'),
    legalEntityId: zId,
    dispatchKey: z.string().min(1).max(128),
    bankAccount: zAccountCode.nullable(),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    totalAmount: zMoney,
    itemCount: z.number().int().positive(),
    totalOpenCount: z.number().int().nonnegative().optional(),
    suggestedCount: z.number().int().nonnegative(),
    ambiguousCount: z.number().int().nonnegative(),
    reconciliation: zBankReconciliationBrief.optional(),
    taintedAiInput: z.boolean(),
    items: z.array(zInboxVyLyDraftBankTriageItem).min(1).max(50),
  }),
  z.object({
    draftType: z.literal('books_health_and_unusual_entries_pack'),
    legalEntityId: zId,
    dispatchKey: z.string().min(1).max(128),
    month: z.string().regex(/^(20\d\d|2100)-(0[1-9]|1[0-2])$/),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    localizationPack: zLocalizationPack,
    hasData: z.boolean(),
    score: z.number().int().min(0).max(100),
    band: z.enum(['healthy', 'attention', 'critical', 'no_data']),
    priorityHintCode: z.enum([
      'healthy',
      'no_data',
      'unmatched_bank_lines',
      'missing_purchase_invoices',
      'pending_proposals',
      'tax_risk_blockers',
      'month_close_readiness',
      'bank_balance_breaks',
      'negative_cash_days',
      'overdue_doc_requests',
    ]),
    priorityHintText: z.string().max(300),
    receivedPendingReview: z.number().int().nonnegative(),
    overdueCount: z.number().int().nonnegative(),
    checks: z.array(zInboxVyLyDraftBooksHealthCheckItem).max(10),
    unusualMoreHits: z.number().int().nonnegative(),
    unusualReviewedCount: z.number().int().nonnegative(),
    totalAmount: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
    items: z.array(zInboxVyLyDraftUnusualEntryItem).max(30),
  }),
  z.object({
    draftType: z.literal('bad_debt_and_cash_forecast_pack'),
    legalEntityId: zId,
    dispatchKey: z.string().min(1).max(128),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    regime: z.enum(['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme']),
    badDebt: z.object({
      expenseAccount: zAccountCode,
      provisionAccount: zAccountCode,
      ruleSource: z.string().max(120),
      ruleExpired: z.boolean(),
      overdueTotal: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      undatedReceivables: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      requiredProvision: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      bookedProvision: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      provisionDifference: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      provisionKind: z.enum(['top_up', 'release', 'none']),
      truncated: z.boolean(),
      buckets: z.array(zInboxVyLyDraftBadDebtBucketItem).max(6),
    }),
    cashForecast: z.object({
      openingCash: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      day30Balance: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      day60Balance: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      day90Balance: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      lowDate: zLocalDate,
      lowBalance: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      shortfallAmount: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      overdueReceiptsNotCounted: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      unlinkedReceivablesNotCounted: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      includeTaxEstimates: z.boolean(),
      hasDipAlert: z.boolean(),
      truncated: z.boolean(),
      shortfallWeeks: z.array(zInboxVyLyDraftCashShortfallWeekItem).max(13),
    }),
    reviewBrief: z.string().max(600).nullable(),
    totalAmount: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
  }),
  z.object({
    draftType: z.literal('cit_evidence_and_expense_variance_pack'),
    legalEntityId: zId,
    dispatchKey: z.string().min(1).max(128),
    period: z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2]|Q[1-4])$/),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    regime: z.enum(['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme']),
    citEvidence: z.object({
      monthsCovered: z.array(z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])$/)).min(1).max(3),
      scannedDocumentCount: z.number().int().nonnegative(),
      flaggedInvoiceCount: z.number().int().nonnegative(),
      completeInvoiceCount: z.number().int().nonnegative(),
      pendingReviewInvoiceCount: z.number().int().nonnegative(),
      waitingClientInvoiceCount: z.number().int().nonnegative(),
      incompleteInvoiceCount: z.number().int().nonnegative(),
      totalRequiredItems: z.number().int().nonnegative(),
      uploadedItemCount: z.number().int().nonnegative(),
      receivedPendingReviewItemCount: z.number().int().nonnegative(),
      waitingClientItemCount: z.number().int().nonnegative(),
      missingItemCount: z.number().int().nonnegative(),
      totalCitExposure: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      citRate: z.string().regex(/^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/),
      sourceTruncated: z.boolean(),
      categories: z.array(zInboxVyLyDraftCitEvidenceCategoryItem).max(6),
    }),
    expenseVariance: z.object({
      month: z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])$/),
      previousMonth: z.string().regex(/^(?:1999|20\d{2})-(?:0[1-9]|1[0-2])$/),
      thresholdAmount: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      thresholdPercent: z.string().regex(/^\d{1,3}(?:\.\d{1,2})?$/),
      missingPrevious: z.boolean(),
      missingAverage: z.boolean(),
      moreFlagged: z.number().int().nonnegative(),
      lines: z.array(zInboxVyLyDraftExpenseVarianceItem).max(10),
    }),
    reviewBrief: z.string().max(600).nullable(),
    totalAmount: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
  }),
  z.object({
    draftType: z.literal('working_capital_and_inventory_health_pack'),
    legalEntityId: zId,
    dispatchKey: z.string().min(1).max(128),
    period: z.string().regex(/^(20\d{2})(?:-(0[1-9]|1[0-2]|Q[1-4]))?$/),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    regime: z.enum(['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme']),
    workingCapital: z.object({
      periodDays: z.number().int().positive(),
      dsoDays: z.string().max(32).nullable(),
      dpoDays: z.string().max(32).nullable(),
      dioDays: z.string().max(32).nullable(),
      netWorkingCapitalGapDays: z.string().max(32).nullable(),
      cashConversionCycleDays: z.string().max(32).nullable(),
      cccIncludesInventory: z.boolean(),
      dpoDenominatorSource: z.enum(['cogs', 'purchases', 'none']),
      closingAr: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      closingAp: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      arOverdueTotal: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      arOverdueSharePct: z.string().max(24),
      apOverdueTotal: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      apOverdueSharePct: z.string().max(24),
      concentration: z.object({
        customerArTop1SharePct: z.string().max(24),
        customerArTop3SharePct: z.string().max(24),
        customerArFlagReason: z.enum(['none', 'single_party_50pct', 'top3_75pct', 'both']),
        customerArPartyCount: z.number().int().nonnegative(),
        customerRevenueTop1SharePct: z.string().max(24),
        customerRevenueTop3SharePct: z.string().max(24),
        customerRevenueFlagReason: z.enum(['none', 'single_party_50pct', 'top3_75pct', 'both']),
        customerRevenuePartyCount: z.number().int().nonnegative(),
        supplierApTop1SharePct: z.string().max(24),
        supplierApTop3SharePct: z.string().max(24),
        supplierApFlagReason: z.enum(['none', 'single_party_50pct', 'top3_75pct', 'both']),
        supplierApPartyCount: z.number().int().nonnegative(),
        anyHighConcentration: z.boolean(),
      }),
      watchlist: z.object({
        totalCount: z.number().int().nonnegative(),
        criticalCount: z.number().int().nonnegative(),
        marginPressureCount: z.number().int().nonnegative(),
        totalOverdue: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
        truncated: z.boolean(),
      }),
      truncated: z.boolean(),
    }),
    inventoryHealth: z.object({
      costingMethod: z.enum(['monthly_weighted_average', 'moving_average', 'fifo']),
      glInventoryGross: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      glInventoryNet: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      existingProvision: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      negative2294Anomaly: z.boolean(),
      glSubledgerMismatch: z.boolean(),
      reconciliationGap156: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      waitingShortage1381: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      dioDays: z.string().max(32).nullable(),
      positiveSkuCount: z.number().int().nonnegative(),
      positiveStockValue: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      slowDeadTotalCount: z.number().int().nonnegative(),
      slowDeadTotalValue: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      stagnantAndDeadValue: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      dead180PlusValue: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      neverSoldCount: z.number().int().nonnegative(),
      neverSoldValue: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      slow6089Count: z.number().int().nonnegative(),
      slow6089Value: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      stagnant90179Count: z.number().int().nonnegative(),
      stagnant90179Value: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      dead180PlusCount: z.number().int().nonnegative(),
      cogsHealthStatus: z.enum(['healthy', 'warning', 'critical']),
      negativeStockCount: z.number().int().nonnegative(),
      unpricedCount: z.number().int().nonnegative(),
      estimatedUnderstatedCogs: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      unpostedProvisionalCogs: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      unclosedMonthCount: z.number().int().nonnegative(),
      provision: z.object({
        legalCitationId: z.string().max(64).nullable(),
        proposalTag: z.string().min(1).max(40),
        hasPendingProposal: z.boolean(),
        expenseAccount: z.enum(['632', '5000']),
        provisionAccount: z.enum(['2294', '1290']),
        existingBalance: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
        stagnantAndDeadValue: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
        dead180PlusValue: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
        readyForProposal: z.boolean(),
        periodLockedForAsOf: z.boolean(),
        hasNegativeStock: z.boolean(),
        hasUnpricedMoves: z.boolean(),
        hasUnclosedPriorPeriods: z.boolean(),
        hasWaitingShortage1381: z.boolean(),
        negative2294Anomaly: z.boolean(),
      }),
      itemsScanned: z.number().int().nonnegative(),
      itemsTruncated: z.boolean(),
    }),
    reviewBrief: z.string().max(600).nullable(),
    totalAmount: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
  }),
  z.object({
    draftType: z.literal('tax_filing_and_purchase_reconcile_pack'),
    legalEntityId: zId,
    dispatchKey: z.string().min(1).max(128),
    period: z.string().regex(/^(20\d{2}|2100)-(0[1-9]|1[0-2]|Q[1-4])$/),
    citQuarter: z.string().regex(/^(20\d{2}|2100)-Q[1-4]$/),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    localizationPack: z.enum(['vn', 'global']),
    regime: z.enum(['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme']),
    vnTaxScanSkipped: z.boolean(),
    missingInvoices: z.object({
      skippedReason: z.enum(['non_vn_or_non_vnd']).nullable(),
      periodsScanned: z.number().int().nonnegative(),
      periodsSkippedTooLarge: z.number().int().nonnegative(),
      listDoneCount: z.number().int().nonnegative(),
      missingCount: z.number().int().nonnegative(),
      missingTotal: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      missingTotalUnknownCount: z.number().int().nonnegative(),
    }),
    citEstimate: z.object({
      skippedReason: z
        .enum([
          'non_vn_or_non_vnd',
          'household',
          'tt58_percentage_method',
          'non_calendar_fiscal_year',
          'year_unsupported',
          'quarter_not_started',
        ])
        .nullable(),
      quarterEnded: z.boolean().nullable(),
      profitYtd: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      profitQuarter: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      ratePercent: z.string().max(16).nullable(),
      estimateYtd: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      estimateQuarter: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      booked3334YearCredit: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      booked3334Balance: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      priorYearTrueUps: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      toBook: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
    }),
    fct: z.object({
      skippedReason: z.enum(['non_vn_or_non_vnd']).nullable(),
      draftCount: z.number().int().nonnegative(),
      postedCount: z.number().int().nonnegative(),
      voidedCount: z.number().int().nonnegative(),
      assessedTaxTotal: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      assessedCitTotal: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      assessedVatTotal: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      unassessedCandidateCount: z.number().int().nonnegative(),
      unassessedCandidateTotal: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      filingStatus: z.enum(['not_filed', 'filed', 'receipt_stored']),
    }),
    receipts: z.object({
      storedKindCount: z.number().int().min(0).max(7),
      totalKindCount: z.literal(7),
      statuses: z
        .array(
          z.object({
            returnKind: z.enum([
              'vat_01_gtgt',
              'vat_01_cnkd',
              'pit_05_kk',
              'pit_05_qtt',
              'cit_03_tndn',
              'fs_annual',
              'fct_01_ntnn',
            ]),
            basisPeriod: z.string().regex(/^(20\d{2}|2100)(?:-(0[1-9]|1[0-2]|Q[1-4]))?$/),
            status: z.enum(['not_filed', 'filed', 'receipt_stored']),
            receiptCount: z.number().int().nonnegative(),
            latestSubmittedOn: zLocalDate.nullable(),
          }),
        )
        .length(7),
    }),
    reviewBrief: z.string().max(600).nullable(),
    totalAmount: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
  }),
  z.object({
    draftType: z.literal('close_intelligence_and_cap_guard_pack'),
    legalEntityId: zId,
    dispatchKey: z.string().min(1).max(128),
    month: z.string().regex(/^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])$/),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    localizationPack: z.enum(['vn', 'global']),
    regime: z.enum(['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme']),
    varianceMemo: z.object({
      status: z.enum(['ok', 'no_data']),
      hasData: z.boolean(),
      skippedReason: z.enum(['period_too_large']).nullable(),
      materialCount: z.number().int().nonnegative(),
      moderateCount: z.number().int().nonnegative(),
      alignedCount: z.number().int().nonnegative(),
      zeroBaselineCount: z.number().int().nonnegative(),
      missingSourceCount: z.number().int().nonnegative(),
      totalCount: z.number().int().nonnegative(),
      maxAbsDeltaAmount: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      flaggedItems: z
        .array(
          z.object({
            lineKey: z.enum([
              'vat_input',
              'vat_output',
              'revenue',
              'pit',
              'cit',
              'bank_cash',
              'mom_revenue',
              'mom_expense',
              'yoy_revenue',
              'yoy_expense',
            ]),
            category: z.enum([
              'vat_input',
              'vat_output',
              'revenue',
              'pit',
              'cit',
              'bank_cash',
              'flux_mom',
              'flux_yoy',
            ]),
            materiality: z.enum(['material', 'moderate', 'aligned', 'missing_source', 'zero_baseline']),
            sourceStatus: z.enum(['compared', 'missing_source', 'zero_baseline']),
            taxOrBaselineAmount: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
            glOrCurrentAmount: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
            deltaAmount: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
            deltaPct: z.string().max(24).nullable(),
          }),
        )
        .max(12),
    }),
    cashflowTaxTrends: z.object({
      status: z.enum(['ok', 'no_data']),
      hasData: z.boolean(),
      lookbackMonths: z.union([z.literal(3), z.literal(4), z.literal(5), z.literal(6)]),
      windowStartPeriod: z.string().regex(/^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])$/),
      windowEndPeriod: z.string().regex(/^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])$/),
      periodsInWindow: z.number().int().min(3).max(6),
      periodsWithData: z.number().int().nonnegative(),
      highCount: z.number().int().nonnegative(),
      mediumCount: z.number().int().nonnegative(),
      lowCount: z.number().int().nonnegative(),
      totalAlertCount: z.number().int().nonnegative(),
      maxNegativeNetStreak: z.number().int().nonnegative(),
      currentNegativeNetStreak: z.number().int().nonnegative(),
      latestEndingCash: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      totalNetCashflow: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      totalVatPayable: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      latestDsoDays: z.string().max(32).nullable(),
      latestDpoDays: z.string().max(32).nullable(),
      alertCodes: z
        .array(
          z.enum([
            'NEGATIVE_CASHFLOW_STREAK',
            'NEGATIVE_ENDING_CASH',
            'VAT_PAYABLE_SPIKE',
            'INVOICE_VAT_DIFF_SPIKE',
            'INPUT_TO_OUTPUT_VAT_HIGH',
            'INPUT_TO_OUTPUT_VAT_LOW',
            'EFFECTIVE_VAT_RATE_SHIFT',
            'DSO_SPIKE',
            'DPO_SPIKE',
            'MISSING_PERIOD_DATA',
          ]),
        )
        .max(10),
    }),
    closeSummary: z.object({
      dataCompleteness: z.enum(['complete', 'partial', 'no_data']),
      skippedReason: z.enum(['period_too_large']).nullable(),
      revenueTotal: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      otherIncomeTotal: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      cogsOrExpenseTotal: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      interimProfitLoss: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      vatPayable: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      vatCreditCarriedForward: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      pitPayable: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      citPayable: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      fctPayable: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      totalTaxPayable: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/).nullable(),
      periodLocked: z.boolean(),
      riskBand: z.enum(['low_risk', 'needs_review', 'high_risk', 'no_data']),
      hardBlockers: z.number().int().nonnegative(),
      highCount: z.number().int().nonnegative(),
      mediumCount: z.number().int().nonnegative(),
      filingStatus: z.enum(['not_filed', 'filed', 'receipt_stored']),
      missingSourceCount: z.number().int().nonnegative(),
      internalWarningCount: z.number().int().nonnegative(),
      draftSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
    }),
    capitalizationGuard: z.object({
      totalCandidates: z.number().int().nonnegative(),
      tscdCount: z.number().int().nonnegative(),
      prepaidCount: z.number().int().nonnegative(),
      totalAtRisk: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      tscdExposure: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      prepaidExposure: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      tscdThreshold: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      prepaidMinThreshold: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      truncated: z.boolean(),
    }),
    tbRollForward: z.object({
      trackedAccountCount: z.number().int().nonnegative(),
      completeCount: z.number().int().nonnegative(),
      carriedForwardCount: z.number().int().nonnegative(),
      needsEvidenceCount: z.number().int().nonnegative(),
      needsNewEvidenceCount: z.number().int().nonnegative(),
      partialSettlementCheckCount: z.number().int().nonnegative(),
      settledCount: z.number().int().nonnegative(),
      noBalanceCount: z.number().int().nonnegative(),
      attentionRequiredCount: z.number().int().nonnegative(),
      totalEvidenceCount: z.number().int().nonnegative(),
      anyTruncated: z.boolean(),
      attentionAccounts: z
        .array(
          z.object({
            accountCode: z.enum(['131', '141', '242', '244', '331', '335', '341']),
            displayAccountCode: z.string().min(1).max(32),
            folderStatus: z.enum([
              'complete',
              'carried_forward',
              'needs_evidence',
              'needs_new_evidence',
              'partial_settlement_check',
              'settled',
              'no_balance',
            ]),
            balanceChange: z.enum([
              'unchanged',
              'increased',
              'decreased',
              'settled_zero',
              'new_balance',
            ]),
            currentClosingNet: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
            deltaNet: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
          }),
        )
        .max(7),
    }),
    stockClose1381: z.object({
      balance1381: z.string().regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
      applies: z.boolean(),
    }),
    reviewBrief: z.string().max(600).nullable(),
    totalAmount: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
  }),
  z.object({
    draftType: z.literal('reconciliation_requests_and_sync_health_pack'),
    legalEntityId: zId,
    dispatchKey: z.string().min(1).max(128),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    localizationPack: z.enum(['vn', 'global']),
    regime: z.enum(['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme']),
    balanceConfirmations: z.object({
      totalCount: z.number().int().nonnegative(),
      draftCount: z.number().int().nonnegative(),
      sentCount: z.number().int().nonnegative(),
      viewedCount: z.number().int().nonnegative(),
      confirmedCount: z.number().int().nonnegative(),
      disputedCount: z.number().int().nonnegative(),
      cancelledCount: z.number().int().nonnegative(),
      triageNoneCount: z.number().int().nonnegative(),
      triagePendingCount: z.number().int().nonnegative(),
      triageCompletedCount: z.number().int().nonnegative(),
      triageFailedCount: z.number().int().nonnegative(),
      agedOver7dCount: z.number().int().nonnegative(),
    }),
    documentRequests: z.object({
      totalCount: z.number().int().nonnegative(),
      openCount: z.number().int().nonnegative(),
      overdueCount: z.number().int().nonnegative(),
      reminderDueCount: z.number().int().nonnegative(),
      completedCount: z.number().int().nonnegative(),
      cancelledCount: z.number().int().nonnegative(),
      totalItemCount: z.number().int().nonnegative(),
      pendingItemCount: z.number().int().nonnegative(),
      receivedPendingReviewCount: z.number().int().nonnegative(),
      matchedItemCount: z.number().int().nonnegative(),
      waivedItemCount: z.number().int().nonnegative(),
    }),
    einvoiceNotices: z.object({
      applies: z.boolean(),
      totalCount: z.number().int().nonnegative(),
      pendingAnyCount: z.number().int().nonnegative(),
      buyerNoticeTodoCount: z.number().int().nonnegative(),
      formTodoCount: z.number().int().nonnegative(),
      completedCount: z.number().int().nonnegative(),
    }),
    misaAmisSync: z.object({
      totalCount: z.number().int().nonnegative(),
      queuedCount: z.number().int().nonnegative(),
      sendingCount: z.number().int().nonnegative(),
      sentCount: z.number().int().nonnegative(),
      acceptedCount: z.number().int().nonnegative(),
      refusedCount: z.number().int().nonnegative(),
      ambiguousCount: z.number().int().nonnegative(),
      failedCount: z.number().int().nonnegative(),
      agedAmbiguousOver3dCount: z.number().int().nonnegative(),
    }),
    reviewBrief: z.string().max(600).nullable(),
    totalAmount: z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/),
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
  }),
]);
export type InboxVyLyDraftPreview = z.infer<typeof zInboxVyLyDraftPreview>;

export const zInboxDetail = zInboxItem.extend({
  revision: z.number().int(),
  // Parsed by kind: a purchase (kind finance.purchase), a reversal (kind finance.journal_reversal) or a cash or bank
  // voucher (kind finance.cash_voucher, #327); the others are null.
  payload: zPurchaseProposal.nullable(),
  reversal: zJournalReversal.nullable(),
  voucher: zCashVoucherProposal.nullable(),
  // A general journal voucher (kind finance.journal_voucher, #888).
  journalVoucher: zInboxJournalVoucherProposal.nullable(),
  // A supplier payment approval (kind finance.supplier_payment, #3113 S2, #5121); null for any other kind.
  supplierPayment: zInboxSupplierPaymentPreview.nullable().optional(),
  // Standalone TK 141 employee advance request (kind finance.advance_request, #10103, Wave 5C-B2); null for any other kind.
  advanceRequest: zInboxAdvanceRequestPreview.nullable().optional(),
  // Return-only TK 141 employee advance cash refund (kind finance.advance_refund, #11438); null for any other kind.
  advanceRefund: zInboxAdvanceRefundPreview.nullable().optional(),
  // Standalone expense claim / advance settlement (kind finance.expense_claim, #10103, Wave 5C-B2); null for any other kind.
  expenseClaim: zInboxExpenseClaimPreview.nullable().optional(),
  // Vy -> Ly draft-only action proposal preview (kind finance.vy_ly_action_draft, #13376); owner/admin only, null otherwise.
  vyLyDraft: zInboxVyLyDraftPreview.nullable().optional(),
  // The ask of an AI coworker in an Engage line (a reply, a quote, a booking change, a post, an ad change), for its card; null for every other proposal.
  engage: zEngageProposalView.nullable(),
  error: z.string().nullable(),
  file: zInboxFile.nullable(),
  // When an original XML revised a proposal first read from a PDF or photo (#2269, #2326), `file` stays the initial
  // source file and `readFromFile` is the file the current revision was read from; null when both are the same file.
  readFromFile: zInboxFile.nullable(),
  decidedAt: z.string().nullable(),
  decisionNote: z.string().nullable(),
  // A purchase returns its document, and the posting date when its invoice month was locked and the approver posted
  // it in an open month (#478); a reversal returns the entry it reversed and, for a purchase entry, the document it
  // voided (#165); a voucher returns the voucher and the code it was given (PC00001 and the like; #327).
  result: z
    .object({
      documentId: zId.optional(),
      postingDate: zLocalDate.optional(),
      journalEntryId: zId,
      reversedEntryId: zId.optional(),
      voidedDocumentId: zId.optional(),
      voucherId: zId.optional(),
      voucherCode: z.string().optional(),
    })
    .nullable(),
  // The server's approval decision for the caller (plan §4.7 P10, P12): 'four_eyes' means the caller wrote
  // part of this revision and another eligible approver must approve it.
  canApprove: z.boolean(),
  approveReason: z.enum(['ok', 'not_pending', 'not_eligible', 'four_eyes']),
  // The caller is a co-author of this proposal (#2736): the person it rests on besides its writer, such as the approver of the pay run a posting is built from. Four-eyes holds them back too, so the
  // screen says why in its own words, not "you entered this voucher".
  coAuthor: z.boolean(),
  canEdit: z.boolean(),
  canReject: z.boolean(),
  // An expired proposal (#876): whether the caller may ask for it again (inbox.resubmit), the proposal asked for again
  // from it, and for a proposal asked for again, the expired one it came from.
  canResubmit: z.boolean(),
  resubmittedAs: zId.nullable(),
  resubmittedFrom: zId.nullable(),
  // The newest extraction run of the file the current revision was read from (the original XML after a PDF->XML
  // upgrade #2269/#2326, otherwise `file`; issue #40). inFlight: a re-extraction of either file is running, so approve,
  // edit and reject wait for it. proposalVersion: the run on that same file this revision was read from; a newer failed
  // run left it unchanged.
  extraction: z
    .object({
      version: z.number().int(),
      status: zExtractionStatus,
      error: z.string().nullable(),
      inFlight: z.boolean(),
      proposalVersion: z.number().int().nullable(),
    })
    .nullable(),
  // The caller may ask for the source file to be read again (files.reextract).
  canReextract: z.boolean(),
  // The sellers' original XML files that arrived after this invoice was posted from a PDF or a photo (#2320), kept as its
  // evidence. differs: the original's amounts are not the posted document's, a warning for a person to look at (the books
  // are never changed by it). signature: the result of checking the original's seal, null when it carries none.
  originals: z.array(zInboxOriginal),
});
export type InboxDetail = z.infer<typeof zInboxDetail>;

// Rows below the header whose date cell held no digit yet carried an amount (#2188): kept bounded on the summary
// so the Inbox card and file list stay small while `skippedRowCount` gives the full count.
export const BANK_STATEMENT_SKIPPED_MAX = 20;
export const zSkippedStatementRow = z.object({
  rowNo: z.number().int().positive(),
  // Signed decimal string (money in positive, money out negative), or null when both sides carry an amount or the value exceeds zMoney.
  amount: zMoney.nullable(),
});
export type SkippedStatementRow = z.infer<typeof zSkippedStatementRow>;

export const PDF_BANK_CODE_VALUES = ['VCB', 'TCB', 'ACB', 'MB', 'GENERIC'] as const;
export const zPdfBankCode = z.enum(PDF_BANK_CODE_VALUES);
export type PdfBankCodeContract = z.infer<typeof zPdfBankCode>;

// What the Inbox shows of a bank statement read from a file (#2142): the bank account its account number is mapped to, the
// lines it holds (newLines and duplicateLines as checked against the account when it was read, then as stored when a member
// imported it), its period and its totals. state: staged (waiting for a member), imported, rejected (skipped).
export const zStatementSummary = z.object({
  state: z.enum(['staged', 'imported', 'rejected']),
  bankAccount: z.string(),
  // The account number the file names, masked (#2191): all but its last four digits are hidden, so an approver can tell
  // which account the file says it is for without the Inbox spelling the number out. Null for a statement read before.
  accountMask: z.string().nullable().default(null),
  filename: z.string(),
  lines: z.number().int().nonnegative(),
  // Lines a member's import stores: the new ones, those flagged to look at, and conflicts.
  newLines: z.number().int().nonnegative(),
  duplicateLines: z.number().int().nonnegative(),
  // Of those, lines whose bank reference the account already holds with another date or amount (#2191): stored flagged,
  // never taken for a duplicate.
  conflictLines: z.number().int().nonnegative().default(0),
  // Set when the account is fed from a cut-over day on (#4218, #4223): the file's lines on or after `from` are
  // skipped (not booked twice), `leftOut` of them, kept apart from `duplicateLines` already in the books.
  feed: z.object({ from: zLocalDate, leftOut: z.number().int().nonnegative() }).nullable().default(null),
  // Rows with an amount and no date left out when reading the file (#2188): never filled down because totals rows also
  // lack a date; dated lines are still staged and imported.
  skippedRows: z.array(zSkippedStatementRow).max(BANK_STATEMENT_SKIPPED_MAX).default([]),
  skippedRowCount: z.number().int().nonnegative().default(0),
  // Detected bank code and running-balance verification metadata for PDF bank statements (#10904, #10905).
  bankCode: zPdfBankCode.optional(),
  balanceVerified: z.boolean().optional(),
  balanceMismatchCount: z.number().int().nonnegative().optional(),
  from: zLocalDate.nullable(),
  to: zLocalDate.nullable(),
  totalIn: zMoney,
  totalOut: zMoney,
});
export type StatementSummary = z.infer<typeof zStatementSummary>;

export const zFileStatus = z.object({
  id: zId,
  filename: z.string(),
  contentType: z.string(),
  // expanded: a ZIP archive whose entries were filed as documents of their own (#314). waiting: kept unread because
  // the org used its daily extraction limit (#675); it is read once the org is back under it.
  // A bank statement read from a file (#2142) has no proposal: staged is a statement waiting for a member to import it
  // (nothing is stored until then), imported one whose lines were stored, dismissed one a member skipped.
  status: z.enum(['processing', 'waiting', 'proposed', 'failed', 'duplicate', 'expanded', 'staged', 'imported', 'dismissed']),
  // The newest run's error, when that run failed.
  error: z.string().nullable(),
  // The bank statement of a staged, imported or dismissed file (#2142), null for any other file.
  // decidedBy: who imported or skipped it and when, from the audit row of the decision (null while it waits, or when the
  // row is not visible to the reader); name is null for a person who is no longer a member.
  // origin (#2191): how the file reached the org, for the member who decides it: by email (the org's inbound address,
  // which anyone who knows it may write to), or uploaded by a member (name null once they are no longer a member).
  // entity: the legal entity the lines would go to, with its name as it is now (null when the reader cannot see it).
  statement: zStatementSummary
    .extend({
      decidedBy: z.object({ name: z.string().nullable(), at: z.string() }).nullable(),
      // from: the sender address of the mail an emailed file came in (#2196), only for members who may read mails; null for
      // an upload, for a file received before the link existed, for an erased address, and for any other reader.
      origin: z.object({ channel: z.enum(['email', 'upload']), by: z.string().nullable(), from: z.string().nullable() }),
      entity: z.object({ id: zId, name: z.string() }).nullable(),
    })
    .nullable(),
  proposalId: zId.nullable(),
  // That proposal's status (#2009): a proposed file waiting for a person, posted or rejected, so the Inbox tells them
  // apart (DESIGN.md principle 2). Null when the file has no proposal.
  proposalStatus: zProposalStatus.nullable(),
  // That proposal was posted, then its document voided by a reversal (#2032): no longer in the books, so not shown as
  // posted. False for any other file.
  voided: z.boolean(),
  // The newest extraction run's number (1 for the first read), null while the file has not been read yet.
  version: z.number().int().nullable(),
  canReextract: z.boolean(),
  createdAt: z.string(),
});
export type FileStatus = z.infer<typeof zFileStatus>;

// Maximum number of staged bank statements returned in one page (#2142, #2187).
export const STAGED_STATEMENTS_LIMIT = 100;

// PostgreSQL timestamptz rejects year 0000 and UTC offsets beyond +/-15:59, while Zod's iso.datetime accepts them.
const PG_STAGED_TIMESTAMPTZ_RANGE = /^(?!0000-)\d{4}-.+(?:Z|[+-](?:0\d|1[0-5])(?::?[0-5]\d)?)$/i;

export const zStagedStatementCursor = z.strictObject({
  createdAt: z.iso
    .datetime({ offset: true })
    .max(64)
    .refine((v) => PG_STAGED_TIMESTAMPTZ_RANGE.test(v), 'Timestamp must be within PostgreSQL timestamptz range (year >= 0001, offset within +/-15:59)'),
  id: zId,
});
export type StagedStatementCursor = z.infer<typeof zStagedStatementCursor>;

export const zFilesStagedInput = z
  .strictObject({
    cursor: zStagedStatementCursor.optional(),
    limit: z.number().int().min(1).max(STAGED_STATEMENTS_LIMIT).optional(),
    countOnly: z.boolean().optional(),
  })
  .refine((v) => !(v.countOnly === true && (v.cursor !== undefined || v.limit !== undefined)), {
    message: 'countOnly cannot be combined with cursor or limit',
  });
export type FilesStagedInput = z.infer<typeof zFilesStagedInput>;

export const zStagedStatementsPage = z.strictObject({
  items: z.array(zFileStatus),
  nextCursor: zStagedStatementCursor.nullable(),
  totalCount: z.number().int().nonnegative(),
});
export type StagedStatementsPage = z.infer<typeof zStagedStatementsPage>;

// Why an entry of a ZIP archive was not filed (#314): what the sandbox refused (encrypted, a compression other than
// stored or deflate, an archive inside the archive, larger than a document may be, bytes that do not match the
// archive's directory), or what the server refused (not XML, PDF, JPG, PNG or WEBP; empty).
// email_limit: past the documents an emailed ZIP files (MAX_EMAIL_ARCHIVE_DOCUMENTS, #432).
export const ARCHIVE_ENTRY_REASONS = ['encrypted', 'unsupported_method', 'nested_archive', 'too_large', 'corrupt', 'unsupported_type', 'empty', 'email_limit'] as const;
export type ArchiveEntryReason = (typeof ARCHIVE_ENTRY_REASONS)[number];

// One entry of an opened archive: filed as a new document (stored, with that file's status), the same bytes as a
// document the org already has (duplicate, with that file), or not filed (rejected, with the reason).
export const zArchiveEntry = z.object({
  name: z.string(),
  outcome: z.enum(['stored', 'duplicate', 'rejected']),
  reason: z.enum(ARCHIVE_ENTRY_REASONS).nullable(),
  file: zFileStatus.nullable(),
});
export type ArchiveEntry = z.infer<typeof zArchiveEntry>;

// A file of an upload batch (#314): its status and, for a ZIP archive that has been opened, its entries.
// entryCount: how many entries the archive was opened into (null for any other file). An answer holds a bounded number
// of entries in all; an archive past it comes with its first entries only and entriesTruncated, to be asked about alone.
export const zBatchFile = zFileStatus.extend({
  entries: z.array(zArchiveEntry).nullable(),
  entryCount: z.number().int().nonnegative().nullable(),
  entriesTruncated: z.boolean(),
});
// Entries of opened archives one batch answer holds in all (four full archives of 500).
export const MAX_BATCH_ENTRIES = 2000;
export type BatchFile = z.infer<typeof zBatchFile>;
// Files one batch query may ask about (the SPA asks about the files of its current upload batch).
export const MAX_BATCH_FILES = 500;

export const zParty = z.object({
  id: zId,
  name: z.string(),
  taxCode: z.string().nullable(),
  address: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  // The version an edit sends back (kernel.party.update, #887): a save made meanwhile by someone else refuses it.
  version: z.number().int(),
  documentCount: z.number().int(),
  // The debit account proposed first for this vendor's invoices (set by approving one, or by hand), or null.
  defaultAccount: z.string().nullable(),
  // The parties marked as duplicates of this one (#887): hidden from lists and search, their documents counted here.
  duplicates: z.array(z.object({ id: zId, name: z.string(), taxCode: z.string().nullable() })),
});
export type Party = z.infer<typeof zParty>;

const zPartyName = z.object({ id: zId, kind: z.enum(['organization', 'person']), name: z.string(), taxCode: z.string().nullable() });
// Optional server-side filters applied before the 50-pair cap (#13855); omitting all keeps existing org-wide vendor behavior.
export const zDuplicateHintsInput = z.object({
  partyId: zId.optional(),
  sameKindOnly: z.boolean().optional(),
  kind: z.enum(['organization', 'person']).optional(),
});
// Two parties that look like one (#887), and why: one enterprise's tax codes, the same phone, or names alike. keep is
// the one to keep (the one with a tax code, else the older).
export const zDuplicateHint = z.object({ keep: zPartyName, duplicate: zPartyName, reasons: z.array(z.enum(['tax_code', 'phone', 'name'])) });

// An export a recorded document went out in (issue #878): the journal, or the MISA file of its direction, whose date
// range took in the document's entry date; from and to are null for an open end.
export const zDocumentExport = z.object({
  id: zId,
  at: z.string(),
  format: z.enum(['journal', 'misa_sme_purchases', 'misa_sme_goods_purchases', 'misa_sme_sales']),
  from: zLocalDate.nullable(),
  to: zLocalDate.nullable(),
  actorName: z.string().nullable(),
});
export type DocumentExport = z.infer<typeof zDocumentExport>;

// Customers (#670): the parties on the org's sales documents, and any party with a line on 131 (an opening balance or
// a receipt). The list goes by name, CUSTOMER_PAGE_SIZE at a time; a page starts after the last customer shown.
export const CUSTOMER_PAGE_SIZE = 50;
export const zCustomerCursor = z.object({ name: z.string().max(2000), id: zId });
export type CustomerCursor = z.infer<typeof zCustomerCursor>;
// A customer is a party (with its contact details, version and duplicates, for the editor shared with vendors) and
// its sales: the documents still in the books (a voided one, #165, no longer counts) and the latest invoice date among
// them, and what it owes today: debit minus credit of every posted line on 131 and its sub-accounts naming it or one
// of its duplicates (#887). Negative when the customer paid ahead.
export const zCustomer = zParty.omit({ documentCount: true, defaultAccount: true }).extend({
  invoiceCount: z.number().int(),
  lastInvoiceDate: zLocalDate.nullable(),
  receivable: zMoney,
});
export type Customer = z.infer<typeof zCustomer>;
export const zCustomerPage = z.object({ items: z.array(zCustomer), more: z.boolean() });
export type CustomerPage = z.infer<typeof zCustomerPage>;

// Vendors (#8549): the vendors list, VENDOR_PAGE_SIZE at a time; a page starts after the last vendor shown.
export const VENDOR_PAGE_SIZE = 50;
export const zVendorCursor = z.object({ name: z.string().max(2000), id: zId });
export type VendorCursor = z.infer<typeof zVendorCursor>;
export const zVendorPage = z.object({ items: z.array(zParty), more: z.boolean() });
export type VendorPage = z.infer<typeof zVendorPage>;

// One link between a replacement or an adjustment invoice and the invoice it corrects (#916), seen from either side.
export const zDocumentCorrection = z.object({
  kind: z.enum(CORRECTION_KINDS),
  series: z.string(),
  number: z.string(),
  documentId: zId.nullable(),
});
export type DocumentCorrection = z.infer<typeof zDocumentCorrection>;

export const zPurchaseDocument = z.object({
  id: zId,
  // A purchase (partyId is the supplier) or a sale (partyId is the customer), issue #313.
  direction: zDocumentDirection,
  partyId: zId,
  partyName: z.string(),
  series: z.string(),
  number: z.string(),
  issueDate: zLocalDate,
  dueDate: zLocalDate.nullable().optional(),
  subtotal: zMoney,
  vatAmount: zMoney,
  total: zMoney,
  journalEntryId: zId.nullable(),
  sourceFileId: zId.nullable(),
  // Voided by reversing its journal entry (#165): Ludy's record no longer counts; the supplier's invoice is untouched.
  voided: z.object({ reversalEntryId: zId, reason: z.string(), voidedAt: z.string() }).nullable(),
  // The voided document of the same invoice that this one replaces, when the invoice was recorded again.
  replacesDocumentId: zId.nullable(),
  // An invoice in a foreign currency (#918): the amounts above are in VND at this rate; total is the invoice's own.
  foreign: z.object({ currency: z.string(), rate: z.string(), source: z.enum(['invoice', 'entered']), total: zMoney }).nullable(),
  // A replacement or an adjustment invoice (#916): the invoice it corrects, and that invoice's document when it is in
  // the books; and, the other way, the documents that correct this one.
  corrects: zDocumentCorrection.nullable(),
  correctedBy: z.array(zDocumentCorrection.extend({ documentId: zId })),
});

const zEntryRef = z.object({ id: zId, entryDate: zLocalDate });

export const zJournalEntry = z.object({
  id: zId,
  entryDate: zLocalDate,
  description: z.string(),
  sourceType: z.string(),
  sourceId: zId,
  lines: z.array(
    z.object({
      lineNo: z.number().int(),
      accountCode: z.string(),
      accountName: z.string(),
      debit: zMoney,
      credit: zMoney,
      // The line's cost tag (#13187), so a copy of the voucher keeps it (#13204). Absent on an untagged line.
      costObject: zCostObjectTag.optional(),
    }),
  ),
  // The reversal link, both ways (#138): the entry this one reverses, and the entry that reversed this one.
  reverses: zEntryRef.nullable(),
  reversedBy: zEntryRef.nullable(),
  // The reversal proposal of this entry waiting for approval, if any (#204); another request is refused meanwhile.
  pendingReversalId: zId.nullable(),
  // The purchase document this entry records, when it does (absent otherwise).
  document: z
    .object({
      id: zId,
      direction: zDocumentDirection,
      series: z.string(),
      number: z.string(),
      issueDate: zLocalDate,
      partyName: z.string(),
      voided: z.boolean(),
      // The correction links of the document, both ways (#916), as on zPurchaseDocument.
      corrects: zDocumentCorrection.nullable().optional(),
      correctedBy: z.array(zDocumentCorrection.extend({ documentId: zId })).optional(),
    })
    .optional(),
  // The cash or bank voucher this entry posts, when it does (#327; absent otherwise).
  voucher: z.object({ id: zId, type: zVoucherType, code: z.string(), partyName: z.string().nullable() }).optional(),
});

// The viewer's in-app notifications (#671), newest first, of every module but Social (which has its own, #637). kind is
// '<module>.<kind>'; subjectType and subjectId name what it is about, detail the few words the line shows. unread is
// capped at 100 (the app shows 99+).
export const zNotificationKind = z.string().max(64).regex(/^[a-z]+\.[a-z0-9_]+$/);
export const zNotifications = z.object({
  items: z.array(
    z.object({
      id: zId,
      kind: zNotificationKind,
      subjectType: z.string().nullable(),
      subjectId: zId.nullable(),
      // The legal entity this notification belongs to (#1280, #2157), so links open the right entity's books.
      legalEntityId: zId.optional(),
      detail: z.record(z.string(), z.string()),
      // True when the title in `detail` is a task title an AI coworker wrote (a person approved the ask): the screen marks its invisible characters (#4421). Absent for any other notice.
      tainted: z.boolean().optional(),
      createdAt: z.string(),
      read: z.boolean(),
    }),
  ),
  unread: z.number().int().nonnegative(),
  // `unread` without the notices that a finance proposal waits for the viewer's approval: Home's list counts those proposals, so the bell and
  // Home's own notice row show this number and one thing is not counted by two. Counted on its own, with the same cap as `unread`.
  unreadWork: z.number().int().nonnegative(),
  muted: z.array(zNotificationKind),
});
export type Notifications = z.infer<typeof zNotifications>;

// Content-free desktop notification feed (#4886, ADR-0059): only opaque metadata matching web-push privacy parity
// (never titles, filenames, customer names, message text, amounts, or free-text details).
export const DESKTOP_FEED_KINDS = [
  'kernel.conversation_new',
  'kernel.approval_waiting',
  'meetings.summary_ready',
  'meetings.tracker_alert',
  'meetings.morning',
  'meetings.weekly',
] as const;
export type DesktopFeedKind = (typeof DESKTOP_FEED_KINDS)[number];
export const zDesktopNotificationKind = z.enum(DESKTOP_FEED_KINDS);
export const zDesktopNotificationItem = z.strictObject({
  id: zId,
  kind: zDesktopNotificationKind,
  subjectType: z.string().nullable(),
  subjectId: zId.nullable(),
  createdAt: z.string(),
  read: z.literal(false),
});
export type DesktopNotificationItem = z.infer<typeof zDesktopNotificationItem>;
export const zDesktopNotifications = z.strictObject({
  items: z.array(zDesktopNotificationItem),
});
export type DesktopNotifications = z.infer<typeof zDesktopNotifications>;

// Inbox items the system raised (#1720), open ones only: work of the org that failed its last retry, named by the
// queue it ran on, one item per queue and day (#1747). failures counts that day's failed jobs since the item was
// raised; jobId, retries and lastAt are the latest one's. Neither a job's data nor its error is part of it. total
// counts every open item.
export const zRaisedInboxItem = z.object({
  id: zId,
  kind: z.literal('kernel.job.dead_lettered'),
  queue: z.string().max(100),
  jobId: zId,
  retries: z.number().int().min(0),
  failures: z.number().int().min(1),
  raisedAt: z.string(),
  lastAt: z.string(),
});
export type RaisedInboxItem = z.infer<typeof zRaisedInboxItem>;
export const zRaisedInboxItems = z.object({ items: z.array(zRaisedInboxItem), total: z.number().int().min(0) });

// An Inbox item "the original invoice is needed" (#2286): a mail with no invoice attachment whose text held the seller's
// lookup link or code. One item per hint; it carries the hint and nothing of the mail (no text, sender or subject). The
// lookup code opens the invoice for anyone who has it, so only members of the org list these, and the code stays out of
// audit events, logs and error texts. total counts every open item.
export const ORIGINAL_NEEDED_KIND = 'finance.invoice.original_needed';
export const zOriginalNeededItem = zLookupHint.extend({ id: zId, raisedAt: z.string() });
export type OriginalNeededItem = z.infer<typeof zOriginalNeededItem>;
export const zOriginalNeededItems = z.object({ items: z.array(zOriginalNeededItem), total: z.number().int().min(0) });

// What the command palette's search found (#673): at most 8 rows per group. A party that is customerOnly (a customer of
// sales that never sold to the org) is not among the vendors. A document's proposalId opens it in the Inbox.
export const zSearchResult = z.object({
  parties: z.array(z.object({ id: zId, name: z.string(), taxCode: z.string().nullable(), customerOnly: z.boolean() })),
  documents: z.array(
    z.object({
      id: zId,
      direction: zDocumentDirection,
      series: z.string(),
      number: z.string(),
      issueDate: zLocalDate,
      partyName: z.string(),
      total: zMoney,
      proposalId: zId.nullable(),
      voided: z.boolean(),
    }),
  ),
  entries: z.array(z.object({ id: zId, entryDate: zLocalDate, description: z.string(), amount: zMoney })),
});

// One account of the org's chart: a TT133 account (custom false, always active) or one of the org's sub-accounts
// (#319). rootCode is the TT133 account it rolls up to (its own code for a TT133 account).
export const zAccount = z.object({
  code: z.string(),
  name: z.string(),
  parentCode: z.string().nullable(),
  rootCode: z.string(),
  active: z.boolean(),
  custom: z.boolean(),
});

// VAT working for a month ("2026-09") or a quarter ("2026-Q3") (issue #316): the period's input and output invoices
// by VAT rate and the form 01/GTGT indicators they feed. The rules are in @ludy/mod-finance (domain/vat-return.ts).
// The year is bounded (2000 to 2100) here, at the edge, so an out-of-range period is a 4xx, never a server error.
export const VAT_PERIOD_PATTERN = /^(20\d{2}|2100)-(0[1-9]|1[0-2]|Q[1-4])$/;
export const zVatPeriod = z.string().regex(VAT_PERIOD_PATTERN, 'YYYY-MM or YYYY-Qn');
export const VAT_RATES = ['0', '5', '8', '10', 'KCT', 'KKKNT', 'other'] as const;
export const zVatRate = z.enum(VAT_RATES);
// declared_late (#478): a purchase invoice of an earlier period, recorded late (its own month was locked), so it is
// declared in the period of its posting date. check_payment (#917): a purchase at or above the non-cash payment
// threshold of its date, not shown as paid by bank and not marked by the accountant yet.
export const VAT_WARNINGS = ['rate_unknown', 'rate_split', 'reduced_rate_outside_period', 'lines_mismatch', 'vat_mismatch', 'declared_late', 'check_payment', 'late_sale'] as const;
export const zVatWarning = z.enum(VAT_WARNINGS);
const zRateAmounts = z.object({ rate: zVatRate, taxable: zMoney, vat: zMoney });
// A replacement or an adjustment invoice in the VAT working (#916): the invoice it corrects, and the date its period follows: the posting date of its entry for a purchase (as every purchase
// is counted, since input VAT may be declared in a later period than the invoice date), the date of its own invoice for a sale. The working says which, so the accountant can see and question it.
const zVatCorrection = z.object({
  kind: z.enum(['replacement', 'adjustment']),
  series: z.string(),
  number: z.string(),
  basis: z.enum(['issue_date', 'posting_date']),
});
export const zVatInvoice = z.object({
  id: zId,
  issueDate: zLocalDate,
  // The date of the sale when it is of an earlier day than the invoice (#3535): a sales invoice is declared in the period of this date, not of its issue date. Null for an
  // invoice with no sale date of its own, and for every purchase.
  saleDate: zLocalDate.nullable().default(null),
  // The date its journal entry is posted on: the issue date, or a later date in an open month for a purchase invoice
  // whose own month was locked (#478). The period is chosen by this date.
  postingDate: zLocalDate,
  series: z.string(),
  number: z.string(),
  partyName: z.string(),
  partyTaxCode: z.string().nullable(),
  subtotal: zMoney,
  vatAmount: zMoney,
  total: zMoney,
  rates: z.array(zRateAmounts),
  warnings: z.array(zVatWarning),
  // Why this invoice has VAT in the 'other' rate bucket (#8166): a KHAC rate or one Ludy cannot read. Absent when it has none.
  otherRate: z.enum(['khac', 'unreadable']).optional(),
  correction: zVatCorrection.nullable().default(null),
});
const zVatSide = z.object({
  // false: Ludy has no source for this side yet (sales invoices); documents and totals are empty.
  available: z.boolean(),
  documents: z.array(zVatInvoice),
  totals: z.object({ byRate: z.array(zRateAmounts), taxable: zMoney, vat: zMoney, documents: z.number().int().nonnegative() }),
});
// Input invoices that need proof of non-cash payment before their VAT is deducted (#917): at or above the threshold of
// their invoice date (5 million VND from 2025-07-01, 20 million before), VAT included, and not shown as paid by bank.
// The accountant marks each one paid_by_bank (optionally with its bank voucher) or not_deductible; cleared takes a mark
// back. suggested25 is [24] minus the VAT marked not deductible.
export const INPUT_VAT_CHECK_OUTCOMES = ['paid_by_bank', 'not_deductible', 'cleared'] as const;
export const zInputVatCheckOutcome = z.enum(INPUT_VAT_CHECK_OUTCOMES);
export const PAYMENT_METHOD_KINDS = ['bank', 'cash', 'unknown'] as const;
export const zVatSuggestedVoucher = z.object({
  id: zId,
  code: z.string(),
  date: zLocalDate,
  amount: zMoney,
  description: z.string(),
});
export type VatSuggestedVoucher = z.infer<typeof zVatSuggestedVoucher>;
export const PAYMENT_CHECK_REASONS = ['single', 'same_day_total'] as const;
export const zVatPaymentCheck = z.object({
  documentId: zId,
  partyId: zId.optional(),
  paymentMethod: z.string().nullable(),
  methodKind: z.enum(PAYMENT_METHOD_KINDS),
  threshold: zMoney,
  total: zMoney,
  vatAmount: zMoney,
  reason: z.enum(PAYMENT_CHECK_REASONS),
  mark: z
    .object({
      outcome: z.enum(['paid_by_bank', 'not_deductible']),
      voucherId: zId.nullable(),
      note: z.string().nullable(),
      markedAt: z.string(),
    })
    .nullable(),
  suggestedVoucher: zVatSuggestedVoucher.nullable().optional(),
});
export const zVatPaymentChecks = z.object({
  items: z.array(zVatPaymentCheck),
  // VAT of the invoices not marked paid by bank: unchecked or not deductible.
  vatAtRisk: zMoney,
  notDeductibleVat: zMoney,
  unchecked: z.number().int().nonnegative(),
  suggested25: zMoney,
});
// The VAT return of a period marked filed (#1400), with [22], [25] and [43] as filed, in whole dong. source: 'entered'
// (typed or confirmed by the accountant on the VAT screen) or 'computed' (marked done from the tax calendar: Ludy's
// working, [22] carried from the return before and [25] the suggested deduction).
export const VAT_RETURN_SOURCES = ['entered', 'computed'] as const;
export const zVatWholeDong = z.string().regex(/^\d{1,14}$/, 'whole dong, at most 14 digits');
export const zVatFiledReturn = z.object({
  period: zVatPeriod,
  source: z.enum(VAT_RETURN_SOURCES),
  carriedIn: zVatWholeDong,
  deductible: zVatWholeDong,
  carriedOut: zVatWholeDong,
  markedAt: z.string(),
});
// [22] of the period: the [43] of the return filed for the period just before (lookedFor, the same kind first). No
// such return leaves [22] at 0 (previous null), and the screen warns.
export const zVatCarryForward = z.object({
  amount: zVatWholeDong,
  previous: zVatFiledReturn.nullable(),
  lookedFor: z.array(zVatPeriod),
});
// A sales invoice issued in this period for a sale of an earlier one (#3535), with that period. `supplementary` says the earlier period is already locked or its return filed, so
// the sale is shown there as an item to declare in a supplementary return ("cần kê khai bổ sung") and is in no main total of either period.
export const zVatLateSale = z.object({
  documentId: zId,
  series: z.string(),
  number: z.string(),
  partyName: z.string(),
  issueDate: zLocalDate,
  saleDate: zLocalDate,
  originalPeriod: zVatPeriod,
  total: zMoney,
  vatAmount: zMoney,
  supplementary: z.boolean(),
});
// The tie-out of the VAT working to the ledger (#6766): per side, what the working says (the VAT of the period's invoices), what the ledger holds for the period and the difference (ledger less working), whole
// dong. Input: 133 (1331, 1332); output: 3331 (not 33312, the VAT on imports). The entries in force of the period count, an invoice's entry net (a credit note posts on the other side of the account, as the working
// nets it) and every other entry on one side only (the debit side of 133, the credit side of 3331). A difference is a manual journal on the account, an invoice posted to a wrong VAT account, a marketplace settlement
// (posted through a journal voucher, not in the working), an opening balance, or a date that differs between the invoice and its entry; the screen links to the entries of the period. The period-end offset
// (Dr 3331 / Cr 133) is on the other side of each account and is in neither figure. Read only; answered by finance.vat.ledger_tie, a read of its own beside the working.
export const zVatLedgerTieLine = z.object({ working: zMoney, ledger: zMoney, difference: zMoney });
export const zVatLedgerTie = z.object({ input: zVatLedgerTieLine, output: zVatLedgerTieLine });
export type VatLedgerTie = z.infer<typeof zVatLedgerTie>;
// What the period-end offset leaves on 133 beside what the filed return carries out ([43]) (#6838): read only, `differs` is a warning for the accountant and changes nothing. `offset` is what the proposal would offset
// (or, once it is posted, 0: the balances already hold it), `inputAfter` what 133 holds after it, `carriedOut` the filed return's [43] (null while the return is not marked filed).
export const zVatOffsetCheck = z.object({ period: zVatPeriod, filed: z.boolean(), offset: zMoney, inputAfter: zMoney, carriedOut: zMoney.nullable(), differs: z.boolean() });
export type VatOffsetCheck = z.infer<typeof zVatOffsetCheck>;
export const zVatReport = z.object({
  period: z.object({ period: zVatPeriod, kind: z.enum(['month', 'quarter']), from: zLocalDate, to: zLocalDate }),
  input: zVatSide,
  output: zVatSide,
  // The sales of this period that were issued after it was locked or its return filed (#3535): to declare in a supplementary return, not part of `output`.
  supplementary: z.object({ documents: z.array(zVatInvoice), totals: z.object({ byRate: z.array(zRateAmounts), taxable: zMoney, vat: zMoney, documents: z.number().int().nonnegative() }) }),
  // The sales issued in this period for a sale of an earlier period (#3535): counted there, listed here so none goes unseen.
  lateSales: z.array(zVatLateSale),
  indicators: z.array(z.object({ code: z.string(), label: z.string(), amount: zMoney })),
  paymentChecks: zVatPaymentChecks,
  carryForward: zVatCarryForward,
  // This period's return as marked filed, or null.
  filed: zVatFiledReturn.nullable(),
  // Whether the signed-in member may mark this entity's return filed (#1508): an owner or an admin, or a chief
  // accountant for the entity. Answered by finance.vat.period; the server checks again.
  filable: z.boolean().optional(),
});
// Gaps in the org's own sales e-invoice number series (#2140): per template, series and year, the runs of numbers missing
// between the lowest and the highest recorded. Each run carries the invoice dates of the recorded numbers on either side
// of it (the missing invoice was most likely issued between them). More than 100 runs in a series: ranges holds the first.
export const zSalesNumberGapRange = z.object({
  from: z.string(),
  to: z.string(),
  count: z.number().int().positive(),
  afterDate: zLocalDate,
  beforeDate: zLocalDate,
});
export const zSalesNumberGapGroup = z.object({
  template: z.string().nullable(),
  series: z.string(),
  year: z.number().int(),
  firstNumber: z.string(),
  lastNumber: z.string(),
  recorded: z.number().int().positive(),
  missingCount: z.number().int().positive(),
  ranges: z.array(zSalesNumberGapRange).min(1),
  truncated: z.boolean(),
});
export const zSalesNumberGaps = z.object({
  groups: z.array(zSalesNumberGapGroup),
  missingCount: z.number().int().nonnegative(),
});
// Marks the period's VAT return filed (done) with its figures, or takes the mark back (#1400).
export const zVatReturnMark = z.strictObject({
  period: zVatPeriod,
  done: z.boolean(),
  figures: z.strictObject({ carriedIn: zVatWholeDong, deductible: zVatWholeDong, carriedOut: zVatWholeDong }).optional(),
  // The legal entity whose return it is (#1280), as in zLegalEntityChoice; its tax calendar done mark comes with it.
  legalEntityId: zId.optional(),
});

// Ledger reports for a month ("2026-09"), a quarter ("2026-Q3") or a year ("2026") (issue #321): the trial balance,
// the general ledger of one account, and the receivables (131) and payables (331) per party. The rules are in
// @ludy/mod-finance (domain/ledger-reports.ts). Balances of the general ledger are signed: debit minus credit.
export const LEDGER_PERIOD_PATTERN = /^(20\d{2})(?:-(0[1-9]|1[0-2]|Q[1-4]))?$/;
export const zLedgerPeriod = z.string().regex(LEDGER_PERIOD_PATTERN, 'YYYY-MM, YYYY-Qn or YYYY');
const zLedgerPeriodRange = z.object({ period: zLedgerPeriod, kind: z.enum(['month', 'quarter', 'year']), from: zLocalDate, to: zLocalDate });
const zTrialBalanceAmounts = z.object({
  openingDebit: zMoney,
  openingCredit: zMoney,
  debit: zMoney,
  credit: zMoney,
  closingDebit: zMoney,
  closingCredit: zMoney,
});
export const zTrialBalanceRow = zTrialBalanceAmounts.extend({
  accountCode: z.string(),
  accountName: z.string(),
  parentCode: z.string().nullable(),
  // 0 for an account at the top of the chart, 1 for its sub-accounts, and so on.
  level: z.number().int().nonnegative(),
});
export const zPartyBalance = z.object({
  partyId: zId.nullable(),
  partyName: z.string().nullable(),
  partyTaxCode: z.string().nullable(),
  opening: zMoney,
  increase: zMoney,
  decrease: zMoney,
  closing: zMoney,
});
const zPartyLedger = z.object({
  accountCode: z.string(),
  rows: z.array(zPartyBalance),
  totals: z.object({ opening: zMoney, increase: zMoney, decrease: zMoney, closing: zMoney }),
});
export const zLedgerReport = z.object({
  period: zLedgerPeriodRange,
  trialBalance: z.object({ rows: z.array(zTrialBalanceRow), totals: zTrialBalanceAmounts, balanced: z.boolean() }),
  receivables: zPartyLedger,
  payables: zPartyLedger,
});
// Period lock (issue #329): the org's books are locked from lockedFrom to lockedThrough (YYYY-MM-DD, both null when
// nothing is locked). Months are YYYY-MM; nextMonth is the only month a lock may name (null: any month that has
// ended), lastMonth the only one an unlock may name. updatedBy and updatedAt describe the last lock or unlock
// (updatedBy null once that person left the org).
export const zPeriodMonth = z.string().regex(/^(20\d{2})-(0[1-9]|1[0-2])$/, 'YYYY-MM');
// The legal entity whose books a finance call is for (#1280). Omitted: the org's default entity when the caller may see
// it, else the only entity the caller may see; LEGAL_ENTITY_REQUIRED (422) when the caller sees several and none is the
// default, LEGAL_ENTITY_NOT_ALLOWED (403) for an entity the caller may not see or that is not the org's.
export const zLegalEntityChoice = z.object({ legalEntityId: zId.optional() });
export type LegalEntityChoice = z.infer<typeof zLegalEntityChoice>;
// Each legal entity locks its own months (#1280); the books of one entity per call.
export const zPeriodLockInput = z.object({ month: zPeriodMonth, legalEntityId: zId.optional() });
export const zPeriodUnlockInput = z.object({ month: zPeriodMonth, reason: z.string().trim().min(1).max(500), legalEntityId: zId.optional() });
export const zPeriodLockState = z.object({
  // The entity the state is for.
  legalEntityId: zId,
  lockedFrom: zLocalDate.nullable(),
  lockedThrough: zLocalDate.nullable(),
  nextMonth: zPeriodMonth.nullable(),
  lastMonth: zPeriodMonth.nullable(),
  updatedBy: z.string().nullable(),
  updatedAt: z.string().nullable(),
  // The date of the org's opening entry in force (#366): no other entry posts on or before it.
  openingDate: zLocalDate.nullable(),
  // Whether the signed-in member may unlock this entity's months: an owner, or finance.period.unlock org-wide or for
  // this entity (#1507). The server checks again. Absent from a response stored before #1507 (an idempotent replay):
  // false.
  unlockable: z.boolean().default(false),
});
export type PeriodLockState = z.infer<typeof zPeriodLockState>;

// The regime of an entity's books (issue #1403, slice B1; #5310 switchback). An owner chooses Circular 99 or switches back to Circular 133 from the first day of a fiscal year (R3, fresh MFA) after saying the tax authority has been told; Ludy sends nothing to it,
// the acknowledgement is kept in the audit row. An owner or an admin takes back a choice for a year nobody has posted in yet. Both name the entity as in zLegalEntityChoice.
export const zBooksRegimeCode = z.enum(['tt99', 'tt133']);
export type BooksRegimeCode = z.infer<typeof zBooksRegimeCode>;
export const zBooksRegimeSetInput = z.object({
  legalEntityId: zId.optional(),
  effectiveFrom: zLocalDate,
  taxAuthorityNotified: z.literal(true),
  regime: zBooksRegimeCode.optional(),
});
export const zBooksRegimeCancelInput = z.object({ legalEntityId: zId.optional(), effectiveFrom: zLocalDate });
export const zBooksRegimeResult = z.object({ legalEntityId: zId, regime: z.string(), chartVersion: z.string(), effectiveFrom: zLocalDate });
export type BooksRegimeResult = z.infer<typeof zBooksRegimeResult>;
// Why a switch is not offered, or only from a later year. FISCAL_YEAR_UNSUPPORTED: kept in the contract for older-server rollback compatibility; current servers support any fiscal year. ALREADY_TT99: a Circular 99 choice is scheduled for a year to
// come; effectiveFrom is its date. MIN_PERIOD_REQUIRED: Circular 99 Art. 31(3) requires applying a regime for at least one full annual accounting period before switching back; earliestSwitchDate is the first fiscal year start that satisfies it. ENTRIES_ON_OR_AFTER: the entity has entries up to lastEntryDate, so only a fiscal year starting after it can be chosen (nextSwitchDate). OPENING_ENTRY_BLOCKS: an opening entry dated
// the day before a fiscal year start (reversed or not) keeps that year on the old chart; entryId, entryDate and reversed name it, nextSwitchDate is the earliest fiscal year start that can be chosen.
export const BOOKS_SWITCH_BLOCKERS = ['FISCAL_YEAR_UNSUPPORTED', 'ALREADY_TT99', 'MIN_PERIOD_REQUIRED', 'ENTRIES_ON_OR_AFTER', 'OPENING_ENTRY_BLOCKS', 'PENDING_PROPOSALS'] as const;
export const zBooksBlocker = z.object({
  code: z.enum(BOOKS_SWITCH_BLOCKERS),
  fiscalYearEndMonth: z.number().int().min(1).max(12).optional(),
  regime: zBooksRegimeCode.optional(),
  effectiveFrom: zLocalDate.optional(),
  earliestSwitchDate: zLocalDate.optional(),
  lastEntryDate: zLocalDate.optional(),
  entryId: zId.optional(),
  entryDate: zLocalDate.optional(),
  reversed: z.boolean().optional(),
  // PENDING_PROPOSALS: the posting proposals (as many as the caller may see, up to 20) that wait for approval dated from nextSwitchDate (or a scheduled choice's effectiveFrom) on, or with no date; they are approved or rejected before switching or taking a scheduled choice back.
  proposalIds: z.array(zId).max(20).optional(),
  nextSwitchDate: zLocalDate.nullable().optional(),
});
export type BooksBlocker = z.infer<typeof zBooksBlocker>;
export const zBooksRegimeEntity = z.object({
  legalEntityId: zId,
  name: z.string(),
  isDefault: z.boolean(),
  // The books in force today and since when (null: no row, TT133 as before the rows existed).
  regime: z.string(),
  chartVersion: z.string(),
  since: zLocalDate.nullable(),
  // A regime switch row for a year to come, and whether it can still be taken back (no entry falls under it yet).
  scheduled: z.object({ regime: zBooksRegimeCode, effectiveFrom: zLocalDate, cancellable: z.boolean() }).nullable(),
  // The first day of a fiscal year a switch can start from and which regime it switches to, null when none is offered (see the blockers).
  nextSwitchDate: zLocalDate.nullable(),
  nextSwitchRegime: zBooksRegimeCode.nullable(),
  blockers: z.array(zBooksBlocker),
});
export type BooksRegimeEntity = z.infer<typeof zBooksRegimeEntity>;
export const zBooksRegimeState = z.object({ entities: z.array(zBooksRegimeEntity) });
export type BooksRegimeState = z.infer<typeof zBooksRegimeState>;

// A fiscal year's archive package (issue #922, plan §7.9). The fiscal year follows tax_profile.fiscal_year_end_month
// (12: calendar year). Owners ask for it once every month of the fiscal year is locked; the worker builds it once,
// and it is kept for the legal retention period.
export const zArchiveYear = z.number().int().min(2000).max(2100);
export const ARCHIVE_PART_KINDS = ['journal', 'ledger', 'statements', 'vat_working', 'vat_xml', 'tax_brief', 'manifest'] as const;
const zArchiveSha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const zYearArchive = z.object({
  year: zArchiveYear,
  // requested: asked for, the worker has not recorded it yet; built: recorded, with its manifest.
  state: z.enum(['requested', 'built']),
  requestedAt: z.string().nullable(),
  builtAt: z.string().nullable(),
  manifestSha256: zArchiveSha256.nullable(),
  parts: z.number().int().nullable(),
  documents: z.number().int().nullable(),
});
export type YearArchive = z.infer<typeof zYearArchive>;
export const zYearArchives = z.object({
  // Every month up to this date is locked: fiscal years whose last day (and final VAT quarter when filing quarterly) is on or before it can be archived.
  lockedThrough: zLocalDate.nullable(),
  fiscalYearEndMonth: z.number().int().min(1).max(12).optional(),
  vatFilingPeriod: z.enum(['month', 'quarter']).nullable().optional(),
  archives: z.array(zYearArchive),
});
export type YearArchives = z.infer<typeof zYearArchives>;
// What a verification found. A part or document that is missing or whose bytes no longer match the manifest is a
// problem; `name` is the part's name or the document's file name.
export const zYearArchiveVerification = z.object({
  year: zArchiveYear,
  ok: z.boolean(),
  checked: z.number().int(),
  problems: z.array(z.object({ code: z.enum(['manifest_changed', 'missing', 'changed']), name: z.string() })),
});
export type YearArchiveVerification = z.infer<typeof zYearArchiveVerification>;

// Locked-month SHA-256 WORM archive package (#8733, BRIEF-2): built by owners (R2) for a locked month and stored
// create-only under archive/<org_id>/period/<YYYY-MM>/<sha256>.
const zArchiveMonth = z.string().regex(/^(20\d{2}|2100)-(0[1-9]|1[0-2])$/, 'YYYY-MM');
export const zPeriodArchive = z.object({
  period: zArchiveMonth,
  legalEntityId: zId,
  builtAt: z.string(),
  manifestKey: z.string(),
  manifestSha256: zArchiveSha256,
  manifestGeneration: z.string(),
  briefSha256: zArchiveSha256,
  ledgerFingerprint: zArchiveSha256,
  parts: z.number().int().min(0),
  taxFilingReceipts: z.number().int().min(0),
  documents: z.number().int().min(0),
});
export type PeriodArchive = z.infer<typeof zPeriodArchive>;

export const zPeriodArchiveVerification = z.object({
  period: zArchiveMonth,
  legalEntityId: zId,
  ok: z.boolean(),
  checked: z.number().int(),
  problems: z.array(z.object({ code: z.enum(['manifest_changed', 'missing', 'changed']), name: z.string() })),
});
export type PeriodArchiveVerification = z.infer<typeof zPeriodArchiveVerification>;

// Financial statements for a period (issue #154): B01-DNN at its last day and B02-DNN for the period, with the DRAFT
// TT133 line codes and mapping an accountant has not verified. `unmapped` lists balances no line reads (the statement
// is then incomplete); `balanced` is whether B01's total assets equal its total sources.
const zStatementLine = z.object({ code: z.string(), label: z.string(), amount: zMoney, total: z.boolean() });
const zUnmappedRow = z.object({ accountCode: z.string(), accountName: z.string().nullable(), partyName: z.string().nullable(), amount: zMoney });
// The comparison columns (#2090): the line amounts of another period by line code. `startOfYear` is B01 at the end of
// the previous year, `lastYear` is B02 for the same period a year earlier and `previous` is B02 for the month or quarter
// right before (null for a year). Each is null where there is no earlier period (before the year 2000). `unmapped`
// counts the balances of that period no line reads, and `balanced` is B01's total assets equal to its total sources:
// the warnings of the period's own statement, kept for the column.
const zColumnAmounts = z.record(z.string(), zMoney);
const zComparedPeriod = z.object({ period: zLedgerPeriod, from: zLocalDate, to: zLocalDate, amounts: zColumnAmounts, unmapped: z.number().int().nonnegative() });
// `regime` is the chart the income statement (B02) is read under, the entity's books on the period's last day (#5187; TT133 when left out), and `mixedCharts` says a part of the period or of a comparison column was booked under the other chart.
// B01 keeps the TT133 layout under both until the TT99 B01-DN map exists (#5204).
const zB03Statement = z.object({
  method: z.enum(['direct']),
  from: zLocalDate,
  to: zLocalDate,
  lines: z.array(zStatementLine),
  lastYear: z.object({ period: zLedgerPeriod, from: zLocalDate, to: zLocalDate, amounts: zColumnAmounts }).nullable(),
});
const zB09AccountLine = z.object({ accountCode: z.string(), label: z.string(), opening: zMoney, increase: zMoney, decrease: zMoney, closing: zMoney });
const zB09MovementTotal = z.object({ opening: zMoney, increase: zMoney, decrease: zMoney, closing: zMoney });
const zB09PartyLine = z.object({
  partyId: zId.nullable(),
  partyName: z.string().nullable(),
  partyTaxCode: z.string().nullable(),
  openingDebit: zMoney,
  openingCredit: zMoney,
  debit: zMoney,
  credit: zMoney,
  closingDebit: zMoney,
  closingCredit: zMoney,
});
const zB09PartyTotal = z.object({ openingDebit: zMoney, openingCredit: zMoney, debit: zMoney, credit: zMoney, closingDebit: zMoney, closingCredit: zMoney });
const zB09Notes = z.object({
  cash: z.object({ rows: z.array(zB09AccountLine), total: zB09MovementTotal }),
  receivables: z.object({ rows: z.array(zB09PartyLine), total: zB09PartyTotal }),
  inventories: z.object({ rows: z.array(zB09AccountLine), total: zB09MovementTotal }),
  fixedAssets: z.object({
    cost: zB09AccountLine,
    accumulatedDepreciation: zB09AccountLine,
    netBookValue: z.object({ opening: zMoney, closing: zMoney }),
  }),
  payables: z.object({ rows: z.array(zB09PartyLine), total: zB09PartyTotal }),
  equity: z.object({ rows: z.array(zB09AccountLine), total: zB09MovementTotal }),
});
const zDeltaMoneyInline = z.string().regex(/^-?\d{1,17}(\.\d{1,4})?$/, 'decimal delta string');
export const zStatementLineVarianceInline = z.object({
  prior: zMoney,
  deltaVnd: zDeltaMoneyInline,
  deltaPct: z.string().regex(/^-?\d+\.\d{2}$/, 'decimal percentage string').nullable(),
  direction: z.enum(['up', 'down', 'flat']),
  material: z.boolean(),
});
const zStatementVarianceMapInline = z.record(z.string(), zStatementLineVarianceInline);
const zStatementTopMoverInline = z.object({
  statement: z.enum(['b01', 'b02', 'b03']),
  code: z.string(),
  label: z.string(),
  category: z.enum([
    'revenue',
    'cogs',
    'margin',
    'operating_expense',
    'financial',
    'profit',
    'cash',
    'receivables',
    'inventory',
    'fixed_assets',
    'payables',
    'loans',
    'equity',
    'cash_flow',
    'other',
  ]),
  total: z.boolean(),
  current: zMoney,
  prior: zMoney,
  deltaVnd: zDeltaMoneyInline,
  deltaPct: z.string().regex(/^-?\d+\.\d{2}$/, 'decimal percentage string').nullable(),
  direction: z.enum(['up', 'down']),
  isNew: z.boolean(),
});
const zStatementsVarianceInline = z.object({
  b01StartOfYear: zStatementVarianceMapInline.nullable(),
  b02LastYear: zStatementVarianceMapInline.nullable(),
  b02Previous: zStatementVarianceMapInline.nullable(),
  b03LastYear: zStatementVarianceMapInline.nullable(),
  topMovers: z.object({
    b01: z.array(zStatementTopMoverInline),
    b02: z.array(zStatementTopMoverInline),
    b02Basis: z.enum(['previous', 'lastYear']).nullable(),
    b03: z.array(zStatementTopMoverInline),
    combined: z.array(zStatementTopMoverInline),
  }),
});
export const zFinancialStatements = z.object({
  legalEntityId: zId.optional(),
  currency: zBaseCurrency.optional(),
  period: zLedgerPeriodRange,
  regime: zAccountingRegime.optional(),
  mixedCharts: z.boolean().optional(),
  b01: z.object({ asOf: zLocalDate, lines: z.array(zStatementLine), unmapped: z.array(zUnmappedRow), balanced: z.boolean() }),
  b02: z.object({ from: zLocalDate, to: zLocalDate, lines: z.array(zStatementLine), unmapped: z.array(zUnmappedRow) }),
  b03: zB03Statement.optional(),
  b09: zB09Notes.optional(),
  international: zInternationalStatementsPayload.optional(),
  comparison: z.object({
    startOfYear: z.object({ asOf: zLocalDate, amounts: zColumnAmounts, balanced: z.boolean(), unmapped: z.number().int().nonnegative() }).nullable(),
    lastYear: zComparedPeriod.nullable(),
    previous: zComparedPeriod.nullable(),
  }),
  variance: zStatementsVarianceInline.optional(),
});

export const zAccountLedger = z.object({
  period: zLedgerPeriodRange,
  account: z.object({ code: z.string(), name: z.string() }),
  opening: zMoney,
  lines: z.array(
    z.object({
      entryId: zId,
      entryDate: zLocalDate,
      reference: z.string().nullable(),
      description: z.string(),
      reversal: z.boolean(),
      accountCode: z.string(),
      counterAccounts: z.array(z.string()),
      partyName: z.string().nullable(),
      debit: zMoney,
      credit: zMoney,
      balance: zMoney,
    }),
  ),
  debit: zMoney,
  credit: zMoney,
  closing: zMoney,
  // The lines of the whole account and where `lines` starts in them (#8172): `lines` is the window asked for with `offset` and `limit`, every line when no `limit` is given.
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
});

// AI agents as org members (ADR-0029): the chart, the agents, their tasks, budgets and the "Stop AI" kill switch.
export const zModuleId = z.string().regex(/^[a-z][a-z0-9_]*$/).max(50);
export const zAgentRoleKey = z.string().regex(/^[a-z][a-z0-9_.]*$/).max(100);
export const zAgentRisk = z.enum(['R0', 'R1', 'R2']);
export const zAgentStatus = z.enum(['active', 'paused', 'retired']);
export const zPositionStatus = z.enum(['active', 'paused', 'archived']);
export const zAgentScope = z.enum(['org', 'module', 'agent']);
export const zTaskStatus = z.enum(['todo', 'in_progress', 'waiting', 'in_review', 'done', 'cancelled']);
export type TaskStatus = z.infer<typeof zTaskStatus>;
// A non-negative amount with up to 6 decimals (ai_run cost), as a decimal string.
export const zAiAmount = z.string().regex(/^\d{1,12}(\.\d{1,6})?$/, 'decimal string');
export const zJobDescription = z.record(z.string(), z.unknown());
// The legal entities a position's agent works in (#1538, #1763): every entity ('*' alone) or some of the org's, by id.
// A new position whose owner names none gets the org's default entity.
export const zPositionLeScope = z.union([z.tuple([z.literal('*')]), z.array(zId).min(1).max(50)]);

// Who holds a position: a member, or an agent, which the chart always labels as AI (ADR-0029 section 9).
export const zPositionHolder = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('user'), userId: zId, email: z.string().nullable(), displayName: z.string().nullable(), ai: z.literal(false) }),
    z.object({ type: z.literal('agent'), agentId: zId, name: z.string().nullable(), status: z.string().nullable(), ai: z.literal(true) }),
  ])
  .nullable();

export const zChart = z.object({
  // The owners, at the root of the chart: positions without reportsTo report to them.
  root: z.array(z.object({ userId: zId, email: z.string().nullable(), displayName: z.string().nullable() })),
  positions: z.array(
    z.object({
      id: zId,
      title: z.string(),
      module: z.string(),
      roleKey: z.string(),
      reportsTo: zId.nullable(),
      status: zPositionStatus,
      jobDescription: z.unknown(),
      holder: zPositionHolder,
      // Its legal entities: ['*'], or the ids of those the reader may see (#1763).
      leScope: z.array(z.string()),
    }),
  ),
  agents: z.array(
    z.object({ id: zId, templateKey: z.string(), displayName: z.string(), status: zAgentStatus, maxRisk: zAgentRisk, dailyRunCap: z.number().int() }),
  ),
  // Kill switches that are on.
  killSwitches: z.array(z.object({ id: zId, scope: zAgentScope, target: z.string(), reason: z.string().nullable(), engagedAt: z.string() })),
});

export const zAgentTemplate = z.object({
  key: z.string(),
  module: z.string(),
  title: z.string(),
  roleKey: z.string(),
  maxRisk: zAgentRisk,
  dailyRunCap: z.number().int(),
  jobDescription: z.unknown(),
  // false: this deployment does not enable the template's module (LUDY_MODULES), so installing it answers MODULE_DISABLED.
  moduleEnabled: z.boolean(),
});

export const AI_PRICE_CURRENCIES = ['VND', 'USD'] as const;
export const zAiPriceCurrency = z.enum(AI_PRICE_CURRENCIES);
export type AiPriceCurrency = z.infer<typeof zAiPriceCurrency>;

export const zAgentBudget = z.object({
  id: zId,
  scope: zAgentScope,
  target: z.string(),
  monthlyLimit: z.string(),
  warnPercent: z.number().int(),
  hardStop: z.boolean(),
  // What this month's model calls it covers cost so far (the AI budget meter's ledger, #2382).
  spent: z.string(),
  updatedAt: z.string(),
  // Currency unit of the deployment's AI_PRICE_* table (#7351); null when unset (self-hosted default).
  currency: zAiPriceCurrency.nullable().optional(),
});

// The small meter beside Vy's panels (#2382), for every member: where the tightest org or module AI budget stands, in
// whole percent, with no amounts. aiOn is false when the deployment has no AI endpoint: the core works without it.
export const zAiMeter = z.object({
  aiOn: z.boolean(),
  state: z.enum(['none', 'ok', 'warn', 'stop']),
  percent: z.number().int().min(0).max(100).nullable(),
  scope: zAgentScope.nullable(),
  resetAt: z.string(),
});
export type AiMeter = z.infer<typeof zAiMeter>;

// This month's AI use for Settings, owners and admins (#2382): the estimated cost (a decimal string in the deployment's price
// unit) by feature and by agent. Ids, keys and counts only: never a prompt, a document's text or an answer.
export const zAiUsageReport = z.object({
  aiOn: z.boolean(),
  month: z.string(),
  resetAt: z.string(),
  spent: z.string(),
  calls: z.number().int(),
  // Currency unit of the deployment's AI_PRICE_* table (#7351); null when unset (self-hosted default).
  currency: zAiPriceCurrency.nullable().optional(),
  byFeature: z.array(z.object({ feature: z.string(), module: z.string(), calls: z.number().int(), inputTokens: z.number().int(), outputTokens: z.number().int(), cost: z.string() })),
  byAgent: z.array(z.object({ agentId: zId, name: z.string().nullable(), calls: z.number().int(), cost: z.string() })),
});
export type AiUsageReport = z.infer<typeof zAiUsageReport>;

export const TASK_CHECKLIST_STEPS_MAX = 50;
export const TASK_CHECKLIST_STEP_MAX = 300;
export const zTaskChecklistStep = z.strictObject({
  text: z.string().trim().min(1).max(TASK_CHECKLIST_STEP_MAX),
  done: z.boolean(),
});
export type TaskChecklistStep = z.infer<typeof zTaskChecklistStep>;
export const zTaskChecklist = z.array(zTaskChecklistStep).max(TASK_CHECKLIST_STEPS_MAX);
export const zTaskChecklistStepView = z.object({ text: z.string(), done: z.boolean() });

/** Parses a stored task checklist jsonb column into clean step objects. */
export function parseTaskChecklist(raw: unknown): TaskChecklistStep[] {
  if (!Array.isArray(raw)) return [];
  const steps: TaskChecklistStep[] = [];
  for (const item of raw) {
    if (
      typeof item === 'object' &&
      item !== null &&
      typeof (item as { text?: unknown }).text === 'string' &&
      typeof (item as { done?: unknown }).done === 'boolean'
    ) {
      steps.push({ text: (item as { text: string }).text, done: (item as { done: boolean }).done });
    }
  }
  return steps;
}

/** Serializes task checklist steps with only { text, done } keys for jsonb writes. */
export function serializeTaskChecklist(steps: readonly TaskChecklistStep[]): string {
  return JSON.stringify(steps.map((s) => ({ text: s.text, done: s.done })));
}

/** Counts completed and total steps in a stored or parsed task checklist. */
export function countTaskChecklistSteps(raw: unknown): { done: number; total: number } {
  const steps = parseTaskChecklist(raw);
  let done = 0;
  for (const step of steps) {
    if (step.done) done += 1;
  }
  return { done, total: steps.length };
}

export const zTask = z.object({
  id: zId,
  title: z.string(),
  kind: z.string(),
  status: zTaskStatus,
  assigneePositionId: zId.nullable(),
  parentTaskId: zId.nullable(),
  source: z.string(),
  sourceRef: z.unknown(),
  requestDepth: z.number().int(),
  // Made from untrusted content (an email, an AI run that read one).
  tainted: z.boolean(),
  createdByType: z.string(),
  due: z.string().nullable(),
  checklist: z.array(zTaskChecklistStepView),
  revision: z.number().int().positive().optional(),
  createdAt: z.string(),
});

export const TASK_COMMENT_MENTIONS_MAX = 20;

export const zTaskDetail = z.object({
  task: zTask.extend({ description: z.string().nullable(), fence: z.string(), checkedOut: z.boolean() }),
  comments: z.array(
    z.object({
      id: zId,
      body: z.string(),
      authorType: z.string(),
      authorId: zId.nullable(),
      tainted: z.boolean(),
      mentionedUserIds: z.array(zId).max(TASK_COMMENT_MENTIONS_MAX).optional(),
      createdAt: z.string(),
    }),
  ),
  // The proposal a review task is about, with what its deterministic checks found (null when none are readable).
  proposal: z.object({ id: zId, title: z.string(), status: z.string(), checks: z.array(zCheck).nullable() }).nullable(),
});

// ---------------------------------------------------------------------------------------------------------------------
// Ludy Social (Social plan §3.3). The commands in @ludy/mod-social check every input again, strictly: time zones
// (IANA names), channel rules and the choice of a time or the queue are checked there, not here.
// ---------------------------------------------------------------------------------------------------------------------

export const SOCIAL_VARIANT_STATUSES = [
  'draft',
  'in_review',
  'changes_requested',
  'rejected',
  'approved',
  'scheduled',
  'publishing',
  'processing',
  'published',
  'failed',
  'ambiguous',
  'needs_attention',
  'paused',
  'cancelled',
  // Taken down from its platform (#860).
  'removed',
] as const;
export const SOCIAL_POST_STATUSES = ['draft', 'scheduled', 'publishing', 'published', 'partially_published', 'failed', 'cancelled'] as const;
export const SOCIAL_DECISIONS = ['approved', 'changes_requested', 'rejected'] as const;
// The palette a label's colour comes from (#639).
export const SOCIAL_LABEL_COLORS = ['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'] as const;
// The corner of an image the org's logo watermark goes in (#834); the same list as ludy_social.watermark's CHECK.
export const SOCIAL_WATERMARK_CORNERS = ['top_left', 'top_right', 'bottom_left', 'bottom_right'] as const;
// An org's white-label branding of its client reports (#1053), as the settings and the public views return it. The
// command checks the logo (PNG, WebP or JPEG data URL, at most 64 KB, its magic number) and the accent's contrast.
export const zSocialReportBrand = z.object({ name: z.string().nullable(), logo: z.string().nullable(), accent: z.string().nullable(), hideCrove: z.boolean() });
// The same limits as the save command's input in modules/social (BRAND_NAME_MAX, BRAND_LOGO_INPUT_MAX,
// BRAND_ACCENT_INPUT_MAX); modules/social/test/report-branding.test.ts checks they stay equal.
export const SOCIAL_BRAND_NAME_MAX = 100;
export const SOCIAL_BRAND_LOGO_INPUT_MAX = 'data:image/jpeg;base64,'.length + Math.ceil((64 * 1024) / 3) * 4 + 1024;
export const SOCIAL_BRAND_ACCENT_INPUT_MAX = 16;
export const zSocialReportBrandingSave = z.strictObject({
  name: z.string().max(SOCIAL_BRAND_NAME_MAX).nullable().optional(),
  logo: z.string().max(SOCIAL_BRAND_LOGO_INPUT_MAX).nullable().optional(),
  accent: z.string().max(SOCIAL_BRAND_ACCENT_INPUT_MAX).nullable().optional(),
  hideCrove: z.boolean(),
});
// The org's team chat for Social alerts (#863): where it is, and the kinds of alert it may get; the same lists as
// ludy_social.chat_alert's CHECKs.
export const SOCIAL_CHAT_ALERT_TARGETS = ['telegram', 'discord'] as const;
export const SOCIAL_CHAT_ALERT_KINDS = ['needs_approval', 'failed', 'published', 'client_answered'] as const;
// The stages of an idea on the ideas board (#701).
export const SOCIAL_IDEA_STAGES = ['new', 'planned', 'drafted', 'archived'] as const;
// Where an idea came from (#1181): a person, or an AI suggestion the member kept.
export const SOCIAL_IDEA_ORIGINS = ['human', 'ai'] as const;

const zSocialText = z.string().max(100_000);
const zSocialTitle = z.string().max(500);
const zSocialLink = z.url({ protocol: /^https?$/ }).max(2000);
const zSocialSettings = z.record(z.string().max(100), z.json());
const zInstant = z.iso.datetime({ offset: true });

// A post's images in order (#372): files uploaded with purpose=social.
export const zSocialMediaInput = z.array(z.strictObject({ fileId: zId, altText: z.string().trim().max(1000).nullable().optional() })).max(20);
export const zSocialChannelInput = z.strictObject({
  connectionId: zId,
  body: zSocialText.nullable().optional(),
  title: zSocialTitle.nullable().optional(),
  linkUrl: zSocialLink.nullable().optional(),
  settings: zSocialSettings.optional(),
  // The channel's own images or video instead of the post's (#581).
  media: zSocialMediaInput.nullable().optional(),
});

// filename: a PDF's name, for its document card (#1119); null for images and videos.
export const zSocialMedia = z.object({ fileId: zId, altText: z.string().nullable(), mime: z.string(), sizeBytes: z.number().int(), durationMs: z.number().int().nullable(), width: z.number().int().nullable(), height: z.number().int().nullable(), filename: z.string().nullable().optional() });

export const zSocialPostCreate = z.strictObject({
  body: zSocialText,
  title: zSocialTitle.nullable().optional(),
  linkUrl: zSocialLink.nullable().optional(),
  timeZone: z.string().min(1).max(64).optional(),
  scheduledAt: zInstant.nullable().optional(),
  media: zSocialMediaInput.optional(),
  channels: z.array(zSocialChannelInput).min(1).max(20),
  // The member accepted an AI rewrite into the text (#583): the post is tainted. Never cleared.
  aiAssisted: z.literal(true).optional(),
  // The idea the post is made from (#701): linked to it, its labels copied, moved to drafted.
  ideaId: zId.optional(),
  // Optional campaign and content tags attached on creation (#10271).
  labelIds: z
    .array(zId)
    .max(10)
    .refine((ids) => new Set(ids).size === ids.length, 'labels repeat')
    .optional(),
});

export const zSocialPostUpdate = z.strictObject({
  postId: zId,
  revision: z.number().int().positive(),
  body: zSocialText.optional(),
  title: zSocialTitle.nullable().optional(),
  linkUrl: zSocialLink.nullable().optional(),
  timeZone: z.string().min(1).max(64).optional(),
  scheduledAt: zInstant.nullable().optional(),
  media: zSocialMediaInput.optional(),
  aiAssisted: z.literal(true).optional(),
});

export const zSocialVariantUpdate = z.strictObject({
  variantId: zId,
  revision: z.number().int().positive(),
  aiAssisted: z.literal(true).optional(),
  body: zSocialText.nullable().optional(),
  title: zSocialTitle.nullable().optional(),
  linkUrl: zSocialLink.nullable().optional(),
  settings: zSocialSettings.optional(),
  // The channel's own images or video (#581); null goes back to the post's.
  media: zSocialMediaInput.nullable().optional(),
});

// The org's review checklist (#1105): at most 10 items in all, org-wide (connectionId null) or for one channel.
export const SOCIAL_REVIEW_CHECKS_MAX = 10;
export const SOCIAL_REVIEW_CHECK_LABEL_MAX = 120;
export const zSocialReviewCheck = z.object({ id: zId, connectionId: zId.nullable(), position: z.number().int(), label: z.string() });
// An item's label as the person typed it, in NFC with its white space collapsed; at most SOCIAL_REVIEW_CHECK_LABEL_MAX
// characters, counted in code points as the database counts them (#1113), so the contract and the module take the same
// labels.
export const zSocialReviewCheckLabel = z
  .string()
  .transform((s) => s.normalize('NFC').replace(/\s+/gu, ' ').trim())
  .pipe(z.string().min(1))
  .refine((s) => [...s].length <= SOCIAL_REVIEW_CHECK_LABEL_MAX, `at most ${SOCIAL_REVIEW_CHECK_LABEL_MAX} characters`);
// Replaces the whole list; the items' order is the order reviewers see them in. An empty list removes the checklist.
export const zSocialReviewChecklistSet = z.strictObject({
  items: z.array(z.strictObject({ connectionId: zId.nullable(), label: zSocialReviewCheckLabel })).max(SOCIAL_REVIEW_CHECKS_MAX),
});
// An item an approval was given with, as the database copied it then.
export const zSocialTickedCheck = z.object({ id: zId, label: z.string() });

export const zSocialDecide = z.strictObject({
  postId: zId,
  decision: z.enum(SOCIAL_DECISIONS),
  comment: z.string().trim().max(2000).optional(),
  variants: z
    .array(
      z.strictObject({
        variantId: zId,
        revision: z.number().int().positive(),
        contentHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
        // The checklist items the reviewer ticked (#1105), by id; an approval needs every item of the channel's list.
        checks: z.array(zId).max(SOCIAL_REVIEW_CHECKS_MAX).optional(),
      }),
    )
    .min(1)
    .max(20),
});

export const zSocialSchedule = z.strictObject({
  postId: zId,
  variantIds: z.array(zId).min(1).max(20).optional(),
  at: zInstant.optional(),
  queue: z.literal(true).optional(),
  // Exactly this open slot of the queue (#1158), with queue and one variant: refused as SLOT_NOT_IN_QUEUE, SLOT_TAKEN
  // or SLOT_KEPT_FOR_LABEL when it is not one the variant may take.
  slotAt: zInstant.optional(),
  // A time per channel (#576), instead of variantIds and at.
  times: z
    .array(z.strictObject({ variantId: zId, at: zInstant }))
    .min(1)
    .max(20)
    .optional(),
});

// The most slots a channel's queue holds (#1172): social.queue.set refuses more, and the queue editor's helpers stop there.
export const SOCIAL_QUEUE_SLOTS_MAX = 100;
export const zSocialQueueSet = z.strictObject({
  connectionId: zId,
  timeZone: z.string().min(1).max(64),
  paused: z.boolean().optional(),
  // Warn the team when a posting day in the next N days has no post (#1079); null turns it off, left out keeps it.
  lowDays: z.number().int().min(1).max(30).nullable().optional(),
  slots: z
    .array(z.strictObject({ weekday: z.number().int().min(1).max(7), minute: z.number().int().min(0).max(1439), label: z.string().trim().max(100).optional(), labelId: zId.nullable().optional() }))
    .max(SOCIAL_QUEUE_SLOTS_MAX),
});

// Reordering a channel's queue (#1020): the posts trade the slot times they hold. A shuffle takes the posts of the
// queue, or of a range; moving to the front takes one post, with the slot time the person saw (refused when it changed).
export const zSocialQueueShuffle = z
  .strictObject({ connectionId: zId, from: zInstant.optional(), to: zInstant.optional() })
  .refine((x) => !x.from || !x.to || Date.parse(x.from) < Date.parse(x.to), 'the range ends after it starts');
export const zSocialQueueMoveToFront = z.strictObject({ variantId: zId, expectedAt: zInstant.optional() });
export const zSocialQueueReorder = z.object({
  queueId: zId,
  moved: z.array(z.object({ variantId: zId, postId: zId, from: z.string(), at: z.string() })),
});

export const zSocialIssue = z.object({ code: z.string(), field: z.string(), limit: z.number().nullable(), actual: z.number().nullable() });

// A banned or sensitive word of the org (#1055): warn shows it, block refuses submit, approval and scheduling.
// connectionIds: the channels it applies to, every channel when empty.
export const zSocialBannedWord = z.object({
  id: zId,
  phrase: z.string(),
  level: z.enum(['warn', 'block']),
  reason: z.string().nullable(),
  connectionIds: z.array(zId),
  createdBy: zId,
  createdAt: z.string(),
});
// One of them in a variant's content: the field it is in and where (UTF-16 offsets, end exclusive).
export const zSocialBannedMatch = z.object({ wordId: zId, phrase: z.string(), level: z.enum(['warn', 'block']), reason: z.string().nullable(), field: z.string(), start: z.number().int(), end: z.number().int() });
export const zSocialBannedWordAdd = z.strictObject({
  phrase: z.string().trim().min(1).max(100),
  level: z.enum(['warn', 'block']),
  reason: z.string().trim().max(200).nullable().optional(),
  connectionIds: z.array(zId).max(50).optional(),
});

// A member's channels (#1081): with any listed they use those only; members without a list are not listed.
export const zSocialChannelAccess = z.object({ userId: zId, connectionIds: z.array(zId) });
// Replaces a member's list; an empty list lets them use every channel again.
export const zSocialChannelAccessSet = z.strictObject({
  userId: zId,
  channelConnectionIds: z
    .array(zId)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, 'each channel once'),
});

const zContent = z.object({ body: z.string(), title: z.string().nullable(), linkUrl: z.string().nullable() });

export const zSocialVariant = z.object({
  id: zId,
  connectionId: zId,
  provider: z.string(),
  position: z.number().int(),
  overrides: z.object({ body: z.string().nullable(), title: z.string().nullable(), linkUrl: z.string().nullable() }),
  // The channel keeps its own images or video (#581), not the post's.
  ownMedia: z.boolean(),
  effective: zContent,
  media: z.array(zSocialMedia),
  settings: z.record(z.string(), z.unknown()),
  revision: z.number().int(),
  contentHash: z.string(),
  status: z.enum(SOCIAL_VARIANT_STATUSES),
  effectiveAt: z.string().nullable(),
  queueSlotAt: z.string().nullable(),
  // The first comment of a published channel (#587): pending, posted, failed, unknown; null without one.
  commentStatus: z.enum(['pending', 'posted', 'failed', 'reconnect', 'unknown']).nullable(),
  // The pin of a published Telegram channel (#982): not_allowed when the bot may not pin there; null without one.
  pinStatus: z.enum(['pending', 'pinned', 'failed', 'not_allowed', 'unknown']).nullable(),
  // Who may reply to and quote a published Bluesky post that limits either (#1102): applied, or failed or unknown (the
  // post is out either way); null without a limit.
  gateStatus: z.enum(['pending', 'applied', 'failed', 'unknown']).nullable(),
  // The playlists of a published YouTube video (#1018): how many took it, of how many, and the state of the rest
  // (missing: a playlist is gone; reconnect: the channel lacks the scope); null without any.
  playlistStatus: z.object({ state: z.enum(['pending', 'added', 'failed', 'missing', 'reconnect', 'unknown']), added: z.number().int().min(0), total: z.number().int().min(1) }).nullable(),
  // The thread of a published channel (#742): parts out (the post is one) of the total, and the next part's state.
  threadStatus: z.object({ state: z.enum(['pending', 'posted', 'failed', 'unknown']), posted: z.number().int().min(1), total: z.number().int().min(2) }).nullable(),
  // Waiting on a slot of a queue a person paused.
  queuePaused: z.boolean(),
  attempt: z.number().int(),
  externalUrl: z.string().nullable(),
  // The platform's own id of the published post, which the conversation core's comment threads are under (#2303).
  externalPostId: z.string().nullable(),
  publishedAt: z.string().nullable(),
  // Reached the deterministic >=2x channel median threshold (#1132, #10272).
  outperforming: z.boolean(),
  // Taken down from its platform (#860): when, who asked and why; removal: where an ask on a published channel stands.
  removedAt: z.string().nullable(),
  removedBy: zId.nullable(),
  removeReason: z.string().nullable(),
  removal: z.object({ state: z.enum(['pending', 'failed', 'unknown']), code: z.string().nullable() }).nullable(),
  // A correction of the published text a person asked for (#1223), until the platform confirms it: where it stands, the
  // channel's new own text, who asked and when.
  liveEdit: z.object({ state: z.enum(['pending', 'failed', 'unknown']), code: z.string().nullable(), body: z.string(), requestedBy: zId.nullable(), requestedAt: z.string() }).nullable(),
  error: z
    .object({ kind: z.string().nullable(), code: z.string().nullable(), action: z.string().nullable(), message: z.string().nullable(), retryAt: z.string().nullable() })
    .nullable(),
  issues: z.array(zSocialIssue),
  // The org's banned or sensitive words in its effective content (#1055), one per word and field.
  bannedWords: z.array(zSocialBannedMatch),
  // checked; not_checked (lists do not check them); too_complex (over the check's budget, so bannedWords is empty).
  bannedWordsStatus: z.enum(['checked', 'not_checked', 'too_complex']),
  // The newest other post on the same channel with the same text (#1156): published in the last 30 days, scheduled or
  // queued, with its time; null without one, and on reads that do not check (lists).
  duplicateOf: z.object({ at: z.string().nullable(), status: z.enum(['published', 'scheduled', 'queued']) }).nullable(),
  latestDecision: z
    .object({ decision: z.enum(SOCIAL_DECISIONS), comment: z.string().nullable(), decidedBy: zId, at: z.string(), revision: z.number().int(), current: z.boolean() })
    .nullable(),
  // The review checklist of its channel (#1105): the org-wide items and the channel's, in order; empty without one.
  checklist: z.array(zSocialReviewCheck),
  // Approvals the channel needs (S9) and who approved the current content in the open review round.
  // client: the channel also waits for the client's approval on a review link (#770); clientVerdict: the client's
  // standing answer for the content as it is now.
  review: z.object({ required: z.number().int(), approvedBy: z.array(zId), fourEyes: z.boolean(), client: z.boolean(), clientVerdict: z.enum(['approved', 'changes_requested']).nullable() }),
});

// A recurring post's rule (#979): every 1 to 4 weeks on these weekdays (0 = Sunday ... 6 = Saturday) at a local
// "HH:mm" in the post's time zone, until a local date and/or for a number of copies (null: no end of that kind).
export const SOCIAL_RECURRENCE_WEEKS_MAX = 4;
export const SOCIAL_RECURRENCE_TIMES_MAX = 500;
export const zSocialRecurrence = z.strictObject({
  everyWeeks: z.number().int().min(1).max(SOCIAL_RECURRENCE_WEEKS_MAX),
  weekdays: z
    .array(z.number().int().min(0).max(6))
    .min(1)
    .max(7)
    .refine((days) => new Set(days).size === days.length, 'each weekday once'),
  time: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, 'a time HH:mm'),
  // The database takes years from 2000 (ludy_social.recurrence_valid).
  until: zLocalDate.refine((d) => d >= '2000-01-01', 'a date from 2000').nullable(),
  times: z.number().int().min(1).max(SOCIAL_RECURRENCE_TIMES_MAX).nullable(),
});
export type SocialRecurrence = z.infer<typeof zSocialRecurrence>;

// Text variations (#1260): up to 5 other texts of an evergreen or series post, in order; each evergreen repost or
// recurring copy takes the next one in turn as its text. ai marks one AI wrote (#583). ludy_social.text_variations_valid
// holds the same shape.
export const SOCIAL_TEXT_VARIATIONS_MAX = 5;
export const SOCIAL_TEXT_VARIATION_CHARS_MAX = 100_000;
export const zSocialTextVariation = z.strictObject({ text: z.string().trim().min(1).max(SOCIAL_TEXT_VARIATION_CHARS_MAX), ai: z.boolean() });
export const zSocialTextVariations = z
  .array(zSocialTextVariation)
  .max(SOCIAL_TEXT_VARIATIONS_MAX)
  .refine((list) => new Set(list.map((v) => v.text)).size === list.length, 'each text once');

export const zSocialPost = z.object({
  id: zId,
  body: z.string(),
  title: z.string().nullable(),
  linkUrl: z.string().nullable(),
  media: z.array(zSocialMedia),
  evergreenDays: z.number().int().nullable(),
  repostOf: zId.nullable(),
  // A series post's rule and the copies made in this run of it; on a copy, the series post it was made for (#979).
  recurrence: z.object({ everyWeeks: z.number().int(), weekdays: z.array(z.number().int()), time: z.string(), until: z.string().nullable(), times: z.number().int().nullable() }).nullable(),
  recurrenceCount: z.number().int(),
  recurrenceSourceId: zId.nullable(),
  // Its text variations and the position of the one the next copy takes (#1260).
  textVariations: z.array(z.object({ text: z.string(), ai: z.boolean() })),
  textVariationNext: z.number().int(),
  timeZone: z.string(),
  scheduledAt: z.string().nullable(),
  revision: z.number().int(),
  status: z.enum(SOCIAL_POST_STATUSES),
  origin: z.string(),
  tainted: z.boolean(),
  authorUserId: zId.nullable(),
  assigneeUserId: zId.nullable(),
  dueAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  variants: z.array(zSocialVariant),
  // The post's labels (#639), by label name.
  labelIds: z.array(zId),
  // Its internal comments not resolved yet (#1168), on the whole post or a channel the caller may use.
  openComments: z.number().int().min(0),
  // The idea it was made from (#701); on a single post's read only.
  idea: z.object({ id: zId, title: z.string() }).nullable().optional(),
  // When and by whom it was archived (#1299); null while it is not.
  archivedAt: z.string().nullable(),
  archivedBy: zId.nullable(),
});

// What a variant says, as the review diff compares it (#944); a media file's mime is null when the org no longer has it.
const zSocialReviewContent = z.object({
  body: z.string(),
  title: z.string().nullable(),
  linkUrl: z.string().nullable(),
  media: z.array(z.object({ fileId: zId, altText: z.string().nullable(), mime: z.string().nullable() })),
  settings: z.record(z.string(), z.unknown()),
});

// Per variant, the content of its last decision next to its content now (#944); lastDecision is null before the first.
// changed: the content is no longer the one decided on.
export const zSocialReviewDiff = z.object({
  postId: zId,
  variants: z.array(
    z.object({
      variantId: zId,
      current: zSocialReviewContent,
      lastDecision: z
        .object({ decision: z.enum(SOCIAL_DECISIONS), at: z.string(), decidedBy: zId, decidedByName: z.string().nullable(), revision: z.number().int(), changed: z.boolean(), content: zSocialReviewContent })
        .nullable(),
    }),
  ),
});

// What the deterministic checks of social.post.pre_review found for the channels waiting for review (#799), shown in
// the post page's review panel (#1193): channels still waiting, and each finding as a sentence (at most 30).
export const zSocialPreReview = z.object({
  postId: zId,
  waiting: z.number().int().nonnegative(),
  findings: z.array(z.string()),
});

// A post's saved versions, newest first (#1021): who saved each and when, and per channel of the version what it showed.
// createdBy is null for the content a post had before its first saved version.
export const zSocialPostVersions = z.object({
  postId: zId,
  versions: z.array(
    z.object({
      id: zId,
      number: z.number().int(),
      revision: z.number().int(),
      createdAt: z.string(),
      createdBy: zId.nullable(),
      createdByName: z.string().nullable(),
      // approvals: the approvals given to this content of the channel, oldest first, with the checklist items each
      // reviewer ticked (#1105); checklist null for an approval without a checklist.
      variants: z.array(
        z.object({
          variantId: zId,
          content: zSocialReviewContent,
          approvals: z.array(z.object({ decidedBy: zId, decidedByName: z.string().nullable(), at: z.string(), checklist: z.array(zSocialTickedCheck).nullable() })),
        }),
      ),
    }),
  ),
});

// The latest metrics of a published variant (S8): counts by normalized name; absent when the platform does not say.
// A media library item (S9): an image of the org uploaded for posts, how many posts show it and its tags (#904), and
// when it was archived (#1302).
// A stock photo's credit (#1106): the photographer and the photo's page on Pexels, and its description as alt text.
export const zSocialMediaCredit = z.object({ provider: z.literal('pexels'), photographer: z.string(), photographerUrl: z.string(), sourceUrl: z.string(), altText: z.string().nullable() });
export const zSocialLibraryItem = z.object({ fileId: zId, filename: z.string(), mime: z.string(), sizeBytes: z.number().int(), durationMs: z.number().int().nullable(), width: z.number().int().nullable(), height: z.number().int().nullable(), createdAt: z.string(), usedIn: z.number().int(), tags: z.array(z.string()), credit: zSocialMediaCredit.nullable(), archivedAt: z.string().nullable() });
// The CSV import's media (#1258): library files by name or id (social.media.resolve, up to 200 a call), and image URLs
// the API fetches into the library through the egress guard (social.media.fetchUrls, up to SOCIAL_MEDIA_URLS_MAX a call,
// https only, JPEG, PNG or WEBP up to MAX_UPLOAD_BYTES), each with the reason it was refused.
export const SOCIAL_MEDIA_URLS_MAX = 10;
export const SOCIAL_MEDIA_REF_PROBLEMS = ['UNKNOWN_FILE', 'AMBIGUOUS_FILE', 'FILE_NOT_ALLOWED'] as const;
export const SOCIAL_MEDIA_URL_PROBLEMS = ['MEDIA_URL_INVALID', 'MEDIA_URL_BLOCKED', 'MEDIA_URL_TOO_LARGE', 'MEDIA_URL_NOT_IMAGE', 'MEDIA_URL_UNREACHABLE', 'MEDIA_URL_DOCUMENT', 'MEDIA_URL_BUSY'] as const;
export const zSocialResolvedMedia = z.object({ fileId: zId, filename: z.string(), mime: z.string(), sizeBytes: z.number().int(), durationMs: z.number().int().nullable(), width: z.number().int().nullable(), height: z.number().int().nullable() });
export const zSocialMediaResolve = z.strictObject({ refs: z.array(z.string().trim().min(1).max(255)).min(1).max(200) });
export const zSocialMediaResolved = z.array(z.object({ ref: z.string(), file: zSocialResolvedMedia.nullable(), problem: z.enum(SOCIAL_MEDIA_REF_PROBLEMS).nullable() }));
export const zSocialMediaFetchUrls = z.strictObject({ urls: z.array(z.string().max(2000)).min(1).max(SOCIAL_MEDIA_URLS_MAX) });
export const zSocialMediaFetched = z.object({
  results: z.array(z.object({ url: z.string(), file: zSocialResolvedMedia.nullable(), problem: z.enum(SOCIAL_MEDIA_URL_PROBLEMS).nullable(), retryAfterSeconds: z.number().int().optional() })),
});
// Stock photos from Pexels (#1106): a search (a page of up to 40 photos in the language of the page), its results, and
// the photo to save at one of Pexels' sizes (large2x by default: up to 1880 by 1300 pixels, enough for every channel).
export const STOCK_PHOTO_SIZES = ['large2x', 'large', 'original'] as const;
export const zSocialStockSearch = z.strictObject({
  query: z.string().trim().min(1).max(100),
  page: z.number().int().min(1).max(100).optional(),
  perPage: z.number().int().min(1).max(40).optional(),
  orientation: z.enum(['landscape', 'portrait', 'square']).optional(),
  locale: z.enum(['vi-VN', 'en-US']).optional(),
});
export const zSocialStockPhoto = z.object({
  id: z.number().int(),
  width: z.number().int(),
  height: z.number().int(),
  // The photo's page on Pexels, and its photographer's.
  pageUrl: z.string(),
  photographer: z.string(),
  photographerUrl: z.string(),
  alt: z.string().nullable(),
  avgColor: z.string().nullable(),
  // A small copy as a data: URL, relayed by the server; null when it could not be fetched.
  thumb: z.string().nullable(),
});
export const zSocialStockResults = z.object({ photos: z.array(zSocialStockPhoto), page: z.number().int(), total: z.number().int(), more: z.boolean() });
export const zSocialStockSave = z.strictObject({ photoId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), size: z.enum(STOCK_PHOTO_SIZES).optional() });
// The saved file, for the composer to add to a post with the photo's description as alt text; credited false: the
// same bytes were in the library already with a credit of their own.
export const zSocialStockSaved = z.object({
  fileId: zId,
  duplicate: z.boolean(),
  credited: z.boolean(),
  filename: z.string(),
  mime: z.string(),
  sizeBytes: z.number().int(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  altText: z.string().nullable(),
});
// A tag of the library and how many files carry it (#904).
export const zSocialMediaTagCount = z.object({ tag: z.string(), files: z.number().int() });
// Archive or restore library files (#1302): up to SOCIAL_MEDIA_ARCHIVE_MAX at once, each once.
export const SOCIAL_MEDIA_ARCHIVE_MAX = 100;
export const zSocialMediaArchive = z.strictObject({
  fileIds: z
    .array(zId)
    .min(1)
    .max(SOCIAL_MEDIA_ARCHIVE_MAX)
    .refine((ids) => new Set(ids).size === ids.length, 'each file once'),
});
// A saved snippet (#584): hashtags, a signature, or a whole post to start from (isTemplate).
export const zSocialSnippet = z.object({
  id: zId,
  name: z.string(),
  body: z.string(),
  provider: z.string().nullable(),
  isTemplate: z.boolean(),
  createdBy: zId,
  updatedAt: z.string(),
  mine: z.boolean(),
});
const zSnippetFields = { name: z.string().trim().min(1).max(100), body: z.string().trim().min(1).max(10_000), provider: z.string().min(1).max(32).nullable(), isTemplate: z.boolean() };
export const zSocialSnippetCreate = z.strictObject({ ...zSnippetFields, provider: zSnippetFields.provider.optional(), isTemplate: z.boolean().optional() });
export const zSocialSnippetUpdate = z.strictObject({ snippetId: zId, ...zSnippetFields });
// Whose posts (#1300): the viewer ("me") or a member by id; the list refuses an id that is not a member of the org.
export const zSocialMemberFilter = z.union([z.literal('me'), zId]);
// The Social home's tabs a saved view may open (#1300): the post lists, the calendar and the board.
export const SOCIAL_VIEW_TABS = ['upcoming', 'calendar', 'board', 'review', 'attention', 'drafts', 'done', 'archived'] as const;
// The Social calendar's view modes (#580, #9891): month grid, full week, and condensed 7-column week.
export const SOCIAL_CALENDAR_VIEWS = ['month', 'week', 'week-condensed'] as const;
export type SocialCalendarView = (typeof SOCIAL_CALENDAR_VIEWS)[number];
// A saved view's filters (#1300), as the Social home's link carries them: the tab, the channel, the label, the text,
// the list's days, whose posts (assignee, author) and the calendar's view mode. Never the calendar's date: a view
// opens on today.
export const zSocialViewFilters = z.strictObject({
  tab: z.enum(SOCIAL_VIEW_TABS).optional(),
  channel: zId.optional(),
  label: zId.optional(),
  campaign: zId.optional(),
  tags: z
    .array(zId)
    .max(5)
    .refine((ids) => new Set(ids).size === ids.length, 'tags repeat')
    .optional(),
  q: z.string().trim().min(1).max(200).optional(),
  from: zLocalDate.optional(),
  to: zLocalDate.optional(),
  assignee: zSocialMemberFilter.optional(),
  author: zSocialMemberFilter.optional(),
  view: z.enum(SOCIAL_CALENDAR_VIEWS).optional(),
});
// A saved view of the posts (#1300): the viewer's own (mine) or one shared with the org by another member (ownerId);
// canChange: the viewer may rename, change or delete it (their own, or a shared one for an owner or admin).
export const zSocialSavedView = z.object({
  id: zId,
  name: z.string(),
  filters: zSocialViewFilters,
  shared: z.boolean(),
  ownerId: zId,
  mine: z.boolean(),
  canChange: z.boolean(),
  updatedAt: z.string(),
});
// A new view (no viewId) or a change of one: its name (unique per owner), filters and whether the org sees it.
export const zSocialSavedViewSave = z.strictObject({
  viewId: zId.optional(),
  name: z.string().trim().min(1).max(60),
  filters: zSocialViewFilters,
  shared: z.boolean(),
});
// What works (#705): a group of a channel's posts and its median engagement against the channel's; a format group also
// the median average watch time in milliseconds of its posts that report one (#1147, Reels). A group and a channel carry
// their engagement rate (#1157) when their posts report reach or impressions.
const zEngagementRate = z.object({ rate: z.number(), basis: z.enum(['reach', 'impressions']), engagement: z.number(), denominator: z.number() });
const zInsightGroup = z.object({ key: z.string(), posts: z.number().int(), median: z.number(), ratio: z.number().nullable(), avgWatchTimeMs: z.number().optional(), rate: zEngagementRate.optional() });
const zInsightPost = z.object({ variantId: zId, postId: zId, excerpt: z.string(), publishedAt: z.string().nullable(), externalUrl: z.string().nullable(), engagement: z.number() });
export const zSocialChannelInsights = z.object({
  connectionId: zId,
  provider: z.string(),
  posts: z.number().int(),
  median: z.number(),
  rate: zEngagementRate.optional(),
  best: z.array(zInsightPost),
  worst: z.array(zInsightPost),
  byLabel: z.array(zInsightGroup),
  byFormat: z.array(zInsightGroup),
  byWeekday: z.array(zInsightGroup),
  byHour: z.array(zInsightGroup),
  byHashtag: z.array(zInsightGroup),
});
// An idea on the ideas board (#701), with the library files it still has.
export const zSocialIdea = z.object({
  id: zId,
  title: z.string(),
  note: z.string().nullable(),
  linkUrl: z.string().nullable(),
  media: z.array(z.object({ fileId: zId, mime: z.string(), sizeBytes: z.number().int(), durationMs: z.number().int().nullable(), width: z.number().int().nullable(), height: z.number().int().nullable() })),
  labelIds: z.array(zId),
  stage: z.enum(SOCIAL_IDEA_STAGES),
  origin: z.enum(SOCIAL_IDEA_ORIGINS),
  postId: zId.nullable(),
  createdBy: zId,
  createdAt: z.string(),
  updatedAt: z.string(),
});
const zIdeaFields = {
  title: z.string().trim().min(1).max(200),
  note: z.string().max(5000).nullable().optional(),
  linkUrl: zSocialLink.nullable().optional(),
  fileIds: z.array(zId).max(10).optional(),
  labelIds: z.array(zId).max(10).optional(),
};
// origin 'ai' (#1181): an idea kept from the AI's suggestions; it marks the idea, and nothing clears the mark.
export const zSocialIdeaCreate = z.strictObject({ ...zIdeaFields, stage: z.enum(['new', 'planned']).optional(), origin: z.literal('ai').optional() });
export const zSocialIdeaUpdate = z.strictObject({ ideaId: zId, ...zIdeaFields });
// An org's link-in-bio page (#707) and its clicks of the last 30 days, by button:<index> or post:<id>.
export const zSocialBioPage = z.object({
  id: zId,
  slug: z.string(),
  title: z.string(),
  about: z.string().nullable(),
  avatarFileId: zId.nullable(),
  buttons: z.array(z.object({ label: z.string(), url: z.string() })),
  showPosts: z.boolean(),
  published: z.boolean(),
  inquiryEnabled: z.boolean(),
  webChatEnabled: z.boolean(),
  updatedAt: z.string(),
  clicks: z.record(z.string(), z.number()),
});
export const zSocialBioSave = z.strictObject({
  slug: z.string().trim().min(3).max(40),
  title: z.string().trim().min(1).max(100),
  about: z.string().max(300).nullable().optional(),
  avatarFileId: zId.nullable().optional(),
  buttons: z.array(z.strictObject({ label: z.string().trim().min(1).max(60), url: z.url({ protocol: /^https?$/ }).max(2000) })).max(12),
  showPosts: z.boolean(),
  published: z.boolean(),
  inquiryEnabled: z.boolean().optional(),
  webChatEnabled: z.boolean().optional(),
});
// A blog feed an org drafts posts from (#708), and how its reads went.
export const zSocialFeed = z.object({
  id: zId,
  url: z.string(),
  title: z.string().nullable(),
  connectionIds: z.array(zId),
  paused: z.boolean(),
  failures: z.number().int(),
  lastCheckedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  drafts: z.number().int(),
  createdAt: z.string(),
});
// A label for posts (#639) and how many posts carry it; a campaign label (#1169) also has its first and last day
// (YYYY-MM-DD) and the UTM campaign and medium its posts' links should carry, null where it has none.
export const zSocialLabel = z.object({
  id: zId,
  name: z.string(),
  color: z.enum(SOCIAL_LABEL_COLORS),
  createdBy: zId,
  postCount: z.number().int(),
  // The posts that carry it and are not archived (the occasion pack's button counts these, #8177).
  livePostCount: z.number().int().optional(),
  startsOn: z.string().nullable(),
  endsOn: z.string().nullable(),
  utmCampaign: z.string().nullable(),
  utmMedium: z.string().nullable(),
});
const zLabelName = z.string().trim().min(1).max(50);
// Owners and admins only; absent leaves a field as it is, null (or an empty tag) clears it. The command checks the day
// and the UTM tag rule.
const zLabelCampaign = {
  startsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  endsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  utmCampaign: z.string().max(400).nullable().optional(),
  utmMedium: z.string().max(400).nullable().optional(),
};
export const zSocialLabelCreate = z.strictObject({ name: zLabelName, color: z.enum(SOCIAL_LABEL_COLORS).optional(), ...zLabelCampaign });
export const zSocialLabelUpdate = z.strictObject({ labelId: zId, name: zLabelName, color: z.enum(SOCIAL_LABEL_COLORS), ...zLabelCampaign });
// Labels and the assignee on many posts at once (#1057): at most SOCIAL_BULK_EDIT_MAX posts per command, each once,
// and why a post was left as it was: gone, published, not the caller's to change, already so, or over the ten labels a
// post may carry. A find and replace (#1144) also leaves out a post where nothing matches, one with a channel going out
// that the change would reach, one the change would take over a length or channel limit, one whose link would no longer
// be a link, and one the change would give a blocked word. Adding a channel (#1178) also leaves out a post already on
// that channel and one with as many channels as a post may have. Archiving (#1299) also leaves out a post with a channel
// scheduled or paused waiting to go out, one with a channel going out or waiting for a person, and one with a takedown
// from its platform on its way.
export const SOCIAL_BULK_EDIT_MAX = 100;
export const SOCIAL_BULK_SKIP_REASONS = [
  'not_found',
  'published',
  'not_allowed',
  'unchanged',
  'too_many_labels',
  'no_match',
  'in_flight',
  'over_limit',
  'invalid_link',
  'banned_words',
  'already_on',
  'too_many_channels',
  'scheduled',
  'removing',
  // Find and replace and adding a channel leave out an archived post (#1299): it is restored first. Archiving leaves out
  // an open copy of an evergreen or recurring post, which holds its source's next repeat back.
  'archived',
  'repeat_copy',
] as const;
export type SocialBulkSkipReason = (typeof SOCIAL_BULK_SKIP_REASONS)[number];
const unique = (ids: readonly string[]) => new Set(ids).size === ids.length;
const zBulkPostIds = z.array(zId).min(1).max(SOCIAL_BULK_EDIT_MAX).refine(unique, 'each post once');
// Ten, as many as one post may carry (social.post.set_labels).
const zBulkLabelIds = z.array(zId).max(10).refine(unique, 'labels repeat');
// Labels added to and taken off every post; at least one, and never the same label both ways.
export const zSocialBulkLabels = z
  .strictObject({ postIds: zBulkPostIds, add: zBulkLabelIds, remove: zBulkLabelIds })
  .refine((v) => v.add.length + v.remove.length > 0, 'nothing to change')
  .refine((v) => !v.add.some((id) => v.remove.includes(id)), 'a label both added and removed');
// The assignee (null: nobody) of every post; dueAt null clears the due date, left out keeps each post's own.
export const zSocialBulkAssign = z.strictObject({ postIds: zBulkPostIds, assigneeUserId: zId.nullable(), dueAt: z.iso.datetime({ offset: true }).nullable().optional() });
export const zSocialBulkResult = z.object({ done: z.array(zId), skipped: z.array(z.object({ postId: zId, reason: z.enum(SOCIAL_BULK_SKIP_REASONS) })) });
// Posts archived or restored (#1299): one, or up to SOCIAL_BULK_EDIT_MAX from the bulk bar with the bulk answer.
export const zSocialPostArchive = z.strictObject({ postId: zId });
export const zSocialPostArchived = z.object({ postId: zId, archived: z.boolean(), changed: z.boolean() });
export const zSocialBulkArchive = z.strictObject({ postIds: zBulkPostIds });
// One channel added to every post (#1178), as a draft with the post's content and planned time; the answer also says,
// per channel added, what its rules still miss (an empty list: it already fits them).
export const zSocialBulkAddChannel = z.strictObject({ postIds: zBulkPostIds, connectionId: zId });
export const zSocialBulkAddChannelResult = zSocialBulkResult.extend({ added: z.array(z.object({ postId: zId, variantId: zId, issues: z.array(zSocialIssue) })) });
// Find and replace across posts (#1144): literal text, never a pattern language, in at most SOCIAL_BULK_REPLACE_MAX
// posts per command (each post may take a change of its base content and of each channel's own), a search as long as
// the post list's search, a replacement as long as a link may be.
export const SOCIAL_BULK_REPLACE_MAX = 50;
export const SOCIAL_REPLACE_FIND_MAX = 200;
export const SOCIAL_REPLACE_WITH_MAX = 2000;
// Where a match is: the text, the title, the link, or a channel's first comment.
export const SOCIAL_REPLACE_FIELDS = ['body', 'title', 'link', 'first_comment'] as const;
export type SocialReplaceField = (typeof SOCIAL_REPLACE_FIELDS)[number];
// No lone surrogate, so a match never starts or ends inside a character.
const wellFormed = (s: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
export const zSocialBulkReplace = z.strictObject({
  postIds: z.array(zId).min(1).max(SOCIAL_BULK_REPLACE_MAX).refine(unique, 'each post once'),
  find: z.string().min(1).max(SOCIAL_REPLACE_FIND_MAX).refine(wellFormed, 'a broken character'),
  replace: z.string().max(SOCIAL_REPLACE_WITH_MAX).refine(wellFormed, 'a broken character'),
  caseSensitive: z.boolean().optional(),
  wholeWord: z.boolean().optional(),
});
// One field's matches: on the post (variantId null) or on a channel's own content, how many, and the first in its
// context, as the preview shows it.
export const zSocialReplaceMatch = z.object({
  variantId: zId.nullable(),
  connectionId: zId.nullable(),
  field: z.enum(SOCIAL_REPLACE_FIELDS),
  count: z.number().int(),
  before: z.string(),
  match: z.string(),
  after: z.string(),
});
// Per post, in the order the command changes them (by id): the matches, and why it would be left out (null: it changes).
export const zSocialBulkReplacePreview = z.object({ posts: z.array(z.object({ postId: zId, skip: z.enum(SOCIAL_BULK_SKIP_REASONS).nullable(), matches: z.array(zSocialReplaceMatch) })) });
// One draft per library file (#1080): at most SOCIAL_DRAFTS_FROM_MEDIA_MAX files, each once and in the order given,
// for the channels named or a saved channel set; the caption is nothing, the file's name or a snippet's text; with
// queue, each draft holds the next free slot of each channel's queue, in file order.
export const SOCIAL_DRAFTS_FROM_MEDIA_MAX = 50;
export const SOCIAL_DRAFT_CAPTIONS = ['none', 'filename', 'snippet'] as const;
export const zSocialDraftCaption = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('filename') }),
  z.strictObject({ kind: z.literal('snippet'), snippetId: zId }),
]);
// The fields without the check that ties them, so the RPC can add its idempotency key.
export const zSocialDraftsFromMediaFields = z.strictObject({
  fileIds: z.array(zId).min(1).max(SOCIAL_DRAFTS_FROM_MEDIA_MAX).refine(unique, 'each file once'),
  connectionIds: z.array(zId).min(1).max(20).refine(unique, 'each channel once').optional(),
  channelSetId: zId.optional(),
  caption: zSocialDraftCaption.optional(),
  queue: z.boolean().optional(),
});
// Channels or a channel set, exactly one of them.
export const channelsOrSet = (v: { connectionIds?: readonly string[] | undefined; channelSetId?: string | undefined }) => (v.connectionIds === undefined) !== (v.channelSetId === undefined);
export const zSocialDraftsFromMedia = zSocialDraftsFromMediaFields.refine(channelsOrSet, 'channels or a channel set');
// What a channel's rules say about one file (the issue codes of validateVariant, on the media fields).
export const zSocialDraftIssue = z.object({ connectionId: zId, provider: z.string(), code: z.string(), field: z.string(), limit: z.number().nullable(), actual: z.number().nullable() });
// created: one draft per file, in the order given. invalid: a file does not fit a channel, nothing was saved, and
// every file with a problem is listed with each one.
export const zSocialDraftsFromMediaResult = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('created'),
    posts: z.array(z.object({ fileId: zId, postId: zId, variants: z.array(z.object({ variantId: zId, connectionId: zId, queueSlotAt: z.string().nullable() })) })),
  }),
  z.object({ status: z.literal('invalid'), files: z.array(z.object({ fileId: zId, issues: z.array(zSocialDraftIssue) })) }),
]);
// A copy of a post as a new draft (#575), planned for a time in the future or undated (#1192). repeats: the copy's
// channels on X or LinkedIn whose text matches another post there (#1156), which those platforms would refuse.
export const zSocialPostDuplicate = z.strictObject({ postId: zId, scheduledAt: zInstant.nullable().optional() });
export const zSocialPostDuplicateResult = z.object({
  postId: zId,
  repeats: z.array(z.object({ variantId: zId, connectionId: zId, provider: z.string(), at: z.string().nullable(), status: z.enum(['published', 'scheduled', 'queued']) })),
});
// Client review links (#589): the team's view of a post's links and what clients said through them.
// A plan link (#902) the post is in is listed too, with the posts it covers and its own cap of answers per post.
export const zSocialReviewReply = z.object({ body: z.string(), by: zId, at: z.string() });
export const zSocialReviewFeedbackPin = z.object({
  fileId: zId,
  mime: z.string(),
  filename: z.string(),
  x: z.number().nullable(),
  y: z.number().nullable(),
  timestampMs: z.number().int().nullable(),
  current: z.boolean(),
});
export const zSocialReviewResolveResult = z.object({
  feedbackId: zId,
  postId: zId,
  resolvedAt: z.string().nullable(),
  resolvedBy: zId.nullable(),
});
export const zSocialReviewLinks = z.object({
  links: z.array(
    z.object({
      id: zId,
      kind: z.enum(['post', 'plan']),
      posts: z.number().int().min(1),
      answers: z.number().int().min(0),
      answersMax: z.number().int().min(1),
      createdBy: zId,
      createdAt: z.string(),
      expiresAt: z.string(),
      revokedAt: z.string().nullable(),
      changed: z.boolean(),
    }),
  ),
  feedback: z.array(
    z.object({
      id: zId,
      linkId: zId,
      name: z.string(),
      verdict: z.enum(['approved', 'changes_requested', 'comment']),
      body: z.string().nullable(),
      changed: z.boolean(),
      createdAt: z.string(),
      // The team's reply the client sees under their answer (#1301), or null; by is the member who wrote it last.
      reply: zSocialReviewReply.nullable(),
      // Optional media pin dropped by the client on the public review link (#9796), or null.
      pin: zSocialReviewFeedbackPin.nullable(),
      // Resolution state written by authenticated org editors+ (#9796).
      resolvedAt: z.string().nullable(),
      resolvedBy: zId.nullable(),
    }),
  ),
});
// social.review.reply (#1301): one editable team reply under a client's answer; null or empty text clears it.
export const zSocialReviewReplyInput = z.strictObject({ feedbackId: zId, body: z.string().max(4000).nullable() });
// One client review link for a content plan (#902): the posts picked in the posts list, or those going out in a
// date range [from, to) on the chosen channels (none: all).
export const zSocialReviewPlanCreate = z.strictObject({
  postIds: z.array(zId).min(1).max(50).optional(),
  range: z.strictObject({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }), connectionIds: z.array(zId).min(1).max(50).optional() }).optional(),
  days: z.number().int().min(1).max(30).optional(),
});
export const zSocialReviewPlanLink = z.object({
  id: zId,
  createdBy: zId,
  createdAt: z.string(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  posts: z.number().int().min(0),
  answered: z.number().int().min(0),
  gone: z.number().int().min(0),
});
// Keeping read (ADR-0053, #3361): live review links (ids and state only, owner/admin) for revocation while Social is off.
export const zSocialReviewLinkLive = z.object({
  id: zId,
  kind: z.enum(['post', 'plan']),
  postId: zId.nullable(),
  state: z.literal('live'),
  createdAt: z.string(),
  expiresAt: z.string(),
});

// A suggested edit (#1236): the words [start, end) of the post's own text ('post') or of the comment's channel's own
// text ('channel'), as the member selected them (offsets in UTF-16 code units, as the browser counts them), and the
// words suggested instead (empty: delete them).
export const SOCIAL_SUGGESTION_MAX = 4000;
export const zSocialSuggestion = z
  .strictObject({
    field: z.enum(['post', 'channel']),
    start: z.number().int().min(0).max(100_000),
    end: z.number().int().min(1).max(100_000),
    quote: z.string().min(1).max(SOCIAL_SUGGESTION_MAX),
    text: z.string().max(SOCIAL_SUGGESTION_MAX),
  })
  .refine((s) => s.end > s.start && s.end - s.start === s.quote.length, 'the range must hold the quote')
  .refine((s) => s.quote !== s.text, 'the suggestion changes nothing');
// A suggestion as the timeline shows it: where it stands; on an open one, whether it still applies (outdated: its words
// are no longer in the text), the words around it in the text now, whether the text can still be edited (frozen: the
// channel or every channel went out), and the revision of the text an accept names; decidable: the viewer may accept or
// skip it.
export const zSocialCommentSuggestion = z.object({
  field: z.enum(['post', 'channel']),
  quote: z.string(),
  text: z.string(),
  state: z.enum(['open', 'accepted', 'skipped', 'outdated']),
  outdated: z.boolean(),
  frozen: z.boolean(),
  before: z.string(),
  after: z.string(),
  revision: z.number().int().nullable(),
  decidable: z.boolean(),
});
// A suggestion after social.post_comment.accept or .skip. On an accept: the channels the edit changed and those of them
// sent back to review because they were in review or approved before it.
export const zSocialSuggestionDecided = z.object({
  commentId: zId,
  postId: zId,
  state: z.enum(['accepted', 'skipped', 'outdated']),
  changedVariants: z.array(zId),
  resubmitted: z.array(zId),
});

// One entry of a post's timeline (#582): a comment, a decision, or what happened to the post or one of its channels.
export const zSocialActivityItem = z.object({
  id: z.string(),
  kind: z.enum(['created', 'comment', 'edited', 'channels_added', 'submitted', 'decision', 'scheduled', 'rescheduled', 'evergreen', 'recurrence', 'published', 'failed', 'cancelled', 'auto_replied', 'auto_reply_failed', 'reposted', 'repost_failed', 'removed', 'live_edit', 'live_edited', 'live_edit_failed', 'queue_moved', 'restored', 'labeled', 'assigned', 'archived', 'unarchived']),
  at: z.string(),
  userId: zId.nullable(),
  name: z.string().nullable(),
  variantId: zId.nullable(),
  body: z.string().nullable(),
  decision: z.string().nullable(),
  editedAt: z.string().nullable(),
  editable: z.boolean(),
  url: z.string().nullable(),
  code: z.string().nullable(),
  // On an approval: the checklist items the reviewer ticked (#1105); null otherwise or without a checklist.
  checklist: z.array(zSocialTickedCheck).nullable(),
  // On a resolved comment (#1168): when and by whom; null while it is open. resolvable: the viewer may resolve or
  // reopen it.
  resolvedAt: z.string().nullable(),
  resolvedBy: zId.nullable(),
  resolvedByName: z.string().nullable(),
  resolvable: z.boolean(),
  // On a pinned comment (#1180): the file (its bytes through GET /api/files/:id, as the post's media), its type and
  // name, the spot (x, y in 0..1) on an image or the moment (atSeconds) in a video, and whether the file is still the
  // post's (current false: on an earlier image); null otherwise.
  pin: z
    .object({ fileId: zId, mime: z.string(), filename: z.string(), x: z.number().nullable(), y: z.number().nullable(), atSeconds: z.number().nullable(), current: z.boolean() })
    .nullable(),
  // On a suggested edit (#1236): the words, the suggestion and where it stands; null on any other entry.
  suggestion: zSocialCommentSuggestion.nullable(),
});

// Where a new internal comment is pinned (#1180): a spot on an image of the post or its channel (x and y in 0..1 from
// the top left), or a moment in a video, in seconds.
export const zSocialCommentPin = z.union([
  z.strictObject({ fileId: zId, x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
  z.strictObject({ fileId: zId, atSeconds: z.number().min(0).max(86400) }),
]);

// A comment after social.post_comment.resolve or .reopen (#1168).
export const zSocialCommentResolved = z.object({ commentId: zId, postId: zId, resolvedAt: z.string().nullable(), resolvedBy: zId.nullable() });

export const zSocialLibraryUse = z.object({ postId: zId, status: z.string(), excerpt: z.string(), updatedAt: z.string() });

export const zSocialMetricsRow = z.object({
  variantId: zId,
  postId: zId,
  provider: z.string(),
  connectionId: zId,
  excerpt: z.string(),
  publishedAt: z.string().nullable(),
  externalUrl: z.string().nullable(),
  metrics: z.record(z.string(), z.number()),
  capturedAt: z.string().nullable(),
  // Clicks on its short link (#706); null when it went out without one.
  clicks: z.number().int().nullable(),
});

// Maximum posts per batched social.metrics.forPosts read (#10272).
export const SOCIAL_POST_METRICS_MAX = 200;

export const zSocialPostPerformanceVariant = z.object({
  variantId: zId,
  connectionId: zId,
  provider: z.string(),
  channelName: z.string(),
  outperforming: z.boolean(),
  metrics: z.record(z.string(), z.number()),
  shortLinkClicks: z.number().int().nullable(),
  capturedAt: z.string().nullable(),
});

export const zSocialPostPerformance = z.object({
  postId: zId,
  impressions: z.number().int().nullable(),
  reach: z.number().int().nullable(),
  views: z.number().int().nullable(),
  reactions: z.number().int().nullable(),
  comments: z.number().int().nullable(),
  shares: z.number().int().nullable(),
  saves: z.number().int().nullable(),
  clicks: z.number().int().nullable(),
  shortLinkClicks: z.number().int().nullable(),
  engagement: z.number().int().nullable(),
  engagementRate: zEngagementRate.nullable(),
  outperforming: z.boolean(),
  capturedAt: z.string().nullable(),
  hasMetrics: z.boolean(),
  variants: z.array(zSocialPostPerformanceVariant),
});
export type SocialPostPerformanceVariant = z.infer<typeof zSocialPostPerformanceVariant>;
export type SocialPostPerformance = z.infer<typeof zSocialPostPerformance>;

// A post a channel published outside Ludy (#1054), brought in for its counts; url is its https page on the platform.
export const zSocialExternalPost = z.object({
  id: zId,
  connectionId: zId,
  provider: z.string(),
  excerpt: z.string(),
  publishedAt: z.string(),
  url: z.string().nullable(),
  metrics: z.record(z.string(), z.number()),
  capturedAt: z.string().nullable(),
});

// One channel post of a content plan export (#978), for the print layout.
export const zSocialPlanRow = z.object({
  postId: zId,
  variantId: zId,
  connectionId: zId,
  channel: z.string(),
  provider: z.string(),
  status: z.string(),
  at: z.string(),
  title: z.string().nullable(),
  body: z.string(),
  linkUrl: z.string().nullable(),
  labels: z.array(z.string()),
  assignee: z.string().nullable(),
});

// The team report (#1058): a row per member (name null and left true once they left the org), and the client review
// links' answers. Times are in seconds.
export const zSocialTeamMember = z.object({
  userId: zId,
  name: z.string().nullable(),
  left: z.boolean(),
  created: z.number().int(),
  submitted: z.number().int(),
  approved: z.number().int(),
  published: z.number().int(),
  assigned: z.number().int(),
  overdue: z.number().int(),
  decisions: z.number().int(),
  decisionSeconds: z.number().nullable(),
});
export const zSocialTeamReport = z.object({
  from: z.string(),
  to: z.string(),
  members: z.array(zSocialTeamMember),
  client: z.object({ answers: z.number().int(), approved: z.number().int(), changesRequested: z.number().int(), medianSeconds: z.number().nullable() }),
});

// A window's totals of published posts (#397): variants out, the sum of each count, and the clicks on their short
// links (null when none went out with one); and the same per channel, most posts first (#947). rateBases (#1164): the
// engagement and each rate denominator summed over the posts that report it, which the engagement rate is made of.
const zRateSums = z.object({ engagement: z.number(), denominator: z.number() });
export const zSocialRateBases = z.object({ reach: zRateSums.optional(), impressions: zRateSums.optional() });
const zSocialTotals = z.object({ posts: z.number().int(), metrics: z.record(z.string(), z.number()), clicks: z.number().nullable(), rateBases: zSocialRateBases });
export const zSocialWindowTotals = zSocialTotals.extend({ channels: z.array(zSocialTotals.extend({ connectionId: zId, provider: z.string() })) });

// A channel set's shared posting queue (#9256): a time zone and weekly slots (1 Monday ... 7 Sunday, minute of the local day).
export const zSocialSharedQueue = z.object({
  timeZone: z.string().min(1).max(64),
  slots: z.array(z.object({ weekday: z.number().int().min(1).max(7), minute: z.number().int().min(0).max(1439) })).max(SOCIAL_QUEUE_SLOTS_MAX),
});

export const zSocialQueue = z.object({
  connectionId: zId,
  queueId: zId.nullable(),
  timeZone: z.string().nullable(),
  paused: z.boolean(),
  slots: z.array(z.object({ weekday: z.number().int(), minute: z.number().int(), label: z.string().nullable(), labelId: zId.nullable(), active: z.boolean() })),
  nextFree: z.array(z.string()),
  // The low-queue warning (#1079): its number of days, and whether the queue is low by it now.
  lowDays: z.number().int().nullable(),
  low: z.boolean(),
  // The channel set whose shared queue this channel follows (#9256), or null: its own slots.
  followsSet: z.object({ id: zId, name: z.string() }).nullable().optional(),
});

// The open slots of a channel's queue in a range of at most 31 days (#1158), each with the label it is kept for (#745);
// capped: more than 500, the first 500 shown.
export const zSocialQueueOpenSlotsInput = z
  .strictObject({ connectionId: zId, from: zInstant, to: zInstant })
  .refine((x) => Date.parse(x.from) < Date.parse(x.to), 'the range ends after it starts')
  .refine((x) => Date.parse(x.to) - Date.parse(x.from) <= 31 * 86_400_000, 'at most 31 days');
export const zSocialQueueOpenSlots = z.object({
  connectionId: zId,
  timeZone: z.string().nullable(),
  paused: z.boolean(),
  slots: z.array(z.object({ at: z.string(), labelId: zId.nullable(), label: z.string().nullable() })),
  capped: z.boolean(),
});

// The sections of a client report (#1259), on a link and a schedule: the ones it shows, in the order the page shows
// them, each once; null (or left out) for every section as before. comparison (the period before), stories (the Story
// counts) and clicks (the clicks on Ludy's short links) have no place of their own. The best posts are 3 to 20 long.
export const SOCIAL_REPORT_SECTIONS = ['note', 'goals', 'totals', 'comparison', 'channels', 'top', 'reels', 'stories', 'audience', 'clicks'] as const;
export type SocialReportSection = (typeof SOCIAL_REPORT_SECTIONS)[number];
export const zSocialReportSections = z
  .array(z.enum(SOCIAL_REPORT_SECTIONS))
  .min(1)
  .max(SOCIAL_REPORT_SECTIONS.length)
  .refine((list) => new Set(list).size === list.length, 'each section at most once')
  // An extra alone (the period before, the Story counts, the short link clicks) would make an empty report.
  .refine((list) => list.some((s) => s !== 'comparison' && s !== 'stories' && s !== 'clicks'), 'at least one section of the page');
export const zSocialReportTopCount = z.number().int().min(3).max(20);

// A client report link of a period (#643); its token is in the create answer only.
export const zSocialReportLink = z.object({
  id: zId,
  title: z.string().nullable(),
  note: z.string().nullable(),
  periodStart: z.string(),
  periodEnd: z.string(),
  connectionIds: z.array(zId),
  createdBy: zId,
  createdAt: z.string(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  // Whether the report counts the posts published outside Ludy (#1054).
  includeExternal: z.boolean(),
  // The label whose posts alone the report counts (#1159), or null for every post; whether it shows who follows the
  // channels (#1155).
  labelId: zId.nullable(),
  includeAudience: z.boolean(),
  // The sections it shows (#1259), or null for every section; how many best posts, null for 10.
  sections: z.array(z.enum(SOCIAL_REPORT_SECTIONS)).nullable(),
  topCount: z.number().int().nullable(),
});
// Keeping read (ADR-0053, #3361): live report links (ids and state only, owner/admin) for revocation while Social is off.
export const zSocialReportLinkLive = z.object({
  id: zId,
  scheduled: z.boolean(),
  state: z.literal('live'),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export const zSocialReportLinkCreate = z.strictObject({
  periodStart: z.iso.datetime({ offset: true }),
  periodEnd: z.iso.datetime({ offset: true }),
  connectionIds: z.array(zId).max(50).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  days: z.number().int().min(1).max(90).optional(),
  includeExternal: z.boolean().optional(),
  // The agency's note on the report (#1056), plain text.
  note: z.string().max(2000).optional(),
  // Only the posts with this label (#1159), without outside posts; the audience shown unless false (#1155).
  labelId: zId.optional(),
  includeAudience: z.boolean().optional(),
  // The sections the report shows (#1259); every one when left out. Without audience, includeAudience is false.
  sections: zSocialReportSections.optional(),
  topCount: zSocialReportTopCount.optional(),
});

// Monthly goals (#1056): a scope's targets (the org's when connectionId is null), and how the month stands.
const GOAL_METRIC_NAMES = ['posts', 'reach', 'impressions', 'engagement', 'followersGained'] as const;
const zGoalTarget = z.number().int().min(1).max(1_000_000_000_000).nullable();
export const zSocialGoalTargets = z.object({
  posts: zGoalTarget,
  reach: zGoalTarget,
  impressions: zGoalTarget,
  engagement: zGoalTarget,
  followersGained: zGoalTarget,
});
export const zSocialGoalSet = z.strictObject({
  connectionId: zId.nullable(),
  targets: z.strictObject({
    posts: zGoalTarget.optional(),
    reach: zGoalTarget.optional(),
    impressions: zGoalTarget.optional(),
    engagement: zGoalTarget.optional(),
    followersGained: zGoalTarget.optional(),
  }),
  timeZone: z.string().min(1).max(64),
});
export const zSocialGoalProgress = z.object({
  metric: z.enum(GOAL_METRIC_NAMES),
  target: z.number(),
  actual: z.number().nullable(),
  projected: z.number().nullable(),
  ratio: z.number().nullable(),
  status: z.enum(['met', 'missed', 'on_track', 'behind', 'no_data']),
});
export const zSocialGoals = z.object({
  // null until an owner or admin sets a goal.
  timeZone: z.string().nullable(),
  month: z.string(),
  periodStart: z.string(),
  periodEnd: z.string(),
  goals: z.array(
    z.object({
      id: zId,
      connectionId: zId.nullable(),
      timeZone: z.string(),
      targets: zSocialGoalTargets,
      updatedBy: zId,
      updatedAt: z.string(),
      progress: z.array(zSocialGoalProgress),
    }),
  ),
});

// A schedule that mails the client report (#704), with its latest sends and each mail's delivery status.
export const zSocialReportSchedule = z.object({
  id: zId,
  name: z.string(),
  cadence: z.enum(['weekly', 'monthly']),
  weekday: z.number().int().nullable(),
  monthDay: z.number().int().nullable(),
  sendHour: z.number().int(),
  timeZone: z.string(),
  period: z.enum(['previous_week', 'previous_month', 'last_7_days', 'last_30_days']),
  connectionIds: z.array(zId),
  recipients: z.array(z.string()),
  // What each mail's report link carries (#1259), as a report link's: the note, one label's posts, the audience, the
  // sections (null for every one) and how many best posts (null for 10).
  note: z.string().nullable(),
  labelId: zId.nullable(),
  includeAudience: z.boolean(),
  sections: z.array(z.enum(SOCIAL_REPORT_SECTIONS)).nullable(),
  topCount: z.number().int().nullable(),
  paused: z.boolean(),
  nextRunAt: z.string(),
  lastRunAt: z.string().nullable(),
  runs: z.array(
    z.object({
      id: zId,
      kind: z.enum(['scheduled', 'test']),
      periodStart: z.string(),
      periodEnd: z.string(),
      createdAt: z.string(),
      mails: z.array(z.object({ to: z.string().nullable(), status: z.string(), errorCode: z.string().nullable() })),
    }),
  ),
});
export const zSocialReportScheduleSave = z.strictObject({
  scheduleId: zId.optional(),
  name: z.string().trim().min(1).max(120),
  cadence: z.enum(['weekly', 'monthly']),
  weekday: z.number().int().min(1).max(7).nullable().optional(),
  monthDay: z.number().int().min(1).max(28).nullable().optional(),
  sendHour: z.number().int().min(0).max(23),
  timeZone: z.string().min(1).max(64),
  period: z.enum(['previous_week', 'previous_month', 'last_7_days', 'last_30_days']),
  connectionIds: z.array(zId).max(50),
  recipients: z.array(z.email().max(320)).min(1).max(10),
  paused: z.boolean().optional(),
  // The link options (#1259): left out, a change keeps the schedule's own and a new schedule has none (every post, the
  // audience, every section); null clears one.
  note: z.string().max(2000).nullable().optional(),
  labelId: zId.nullable().optional(),
  includeAudience: z.boolean().optional(),
  sections: zSocialReportSections.nullable().optional(),
  topCount: zSocialReportTopCount.nullable().optional(),
});

// A link's preview card (#641): pending until the worker read the page; failed with why.
export const zSocialLinkPreview = z.object({
  url: z.string(),
  status: z.enum(['pending', 'ready', 'failed']),
  title: z.string().nullable(),
  description: z.string().nullable(),
  siteName: z.string().nullable(),
  error: z.string().nullable(),
  fetchedAt: z.string().nullable(),
});

// A channel's options for the composer (#1120): a Pinterest board's sections, a YouTube channel's playlists and a
// WordPress site's categories and tags, each with its taxonomy (#1131), and a TikTok account's creator options (#1497).
// Pending until the worker read them; failed with why. Options only once they are read; their names are the
// platform's text, shown as text.
export const zSocialChannelOptions = z.object({
  connectionId: zId,
  kind: z.enum(['pinterest_section', 'youtube_playlist', 'wordpress_term', 'tiktok_creator']),
  status: z.enum(['pending', 'ready', 'failed']),
  options: z.array(z.object({ id: z.string(), name: z.string(), taxonomy: z.enum(['category', 'tag']).optional() })),
  error: z.enum(['token_expired', 'permission', 'not_found', 'no_answer']).nullable(),
  fetchedAt: z.string().nullable(),
  // A failed read stays the answer this long; asking again before then returns it.
  retryAfterSeconds: z.number().int().min(0).nullable(),
});

// In-app notifications (#637): the viewer's newest, how many are unread, and the kinds they turned off.
export const SOCIAL_NOTIFICATION_KINDS = ['review_requested', 'decided', 'failed', 'needs_attention', 'channel_expired', 'comment', 'client_answer', 'assigned', 'review_reminder', 'feed_paused', 'mention', 'publishing_hold', 'queue_low', 'weekly_digest', 'post_outperforming', 'assignment_due', 'listening_urgent'] as const;
export const zSocialNotificationKind = z.enum(SOCIAL_NOTIFICATION_KINDS);
export const zSocialNotifications = z.object({
  items: z.array(
    z.object({
      id: zId,
      kind: zSocialNotificationKind,
      postId: zId.nullable(),
      postText: z.string().nullable(),
      connectionId: zId.nullable(),
      channel: z.string().nullable(),
      actorName: z.string().nullable(),
      detail: z.record(z.string(), z.string()),
      createdAt: z.string(),
      read: z.boolean(),
    }),
  ),
  unread: z.number().int(),
  muted: z.array(zSocialNotificationKind),
  // Social emails turned off by the viewer (#579).
  mailOff: z.boolean(),
});

// Browser push (#1238, the kernel's since #3736): the deployment's VAPID public key (null: push is off), the viewer's devices in the org and
// whether the asking browser is one of them.
export const zPushStatus = z.object({
  enabled: z.boolean(),
  publicKey: z.string().nullable(),
  subscribed: z.boolean(),
  devices: z.array(z.object({ id: zId, label: z.string().nullable(), createdAt: z.string(), lastUsedAt: z.string().nullable(), current: z.boolean() })),
});
// A browser's push subscription as PushSubscription.toJSON() gives it; the command checks the URL and the keys.
export const zPushSubscribe = z.strictObject({
  endpoint: z.string().min(12).max(2048),
  p256dh: z.string().min(1).max(128),
  auth: z.string().min(1).max(128),
  label: z.string().max(200).optional(),
});

// Mobile native push (#4883, ADR-0059): scoped APNs/FCM device registration bound to the signed-in session.
// Tokens are opaque device registration tokens (never returned by queries, never logged or audited).
export const NATIVE_PUSH_PLATFORMS = ['apns', 'fcm'] as const;
export const zNativePushPlatform = z.enum(NATIVE_PUSH_PLATFORMS);
export type NativePushPlatform = z.infer<typeof zNativePushPlatform>;

export const zNativePushDeviceSummary = z.object({
  id: zId,
  platform: zNativePushPlatform,
  label: z.string().nullable(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  current: z.boolean(),
});

export const zNativePushStatus = z.object({
  enabled: z.boolean(),
  registered: z.boolean(),
  devices: z.array(zNativePushDeviceSummary),
});

const noNulChar = (value: string) => !value.includes('\0');
const zNativePushToken = z.string().trim().min(16).max(4096).regex(/^\S+$/).refine(noNulChar, 'Invalid control character');

export const zNativePushRegister = z.strictObject({
  platform: zNativePushPlatform,
  token: zNativePushToken,
  label: z.string().trim().min(1).max(120).refine(noNulChar, 'Invalid control character').optional(),
});

export const zNativePushUnregister = z.union([
  z.strictObject({ id: zId }),
  z.strictObject({ platform: zNativePushPlatform, token: zNativePushToken }),
  z.strictObject({ current: z.literal(true) }),
]);

// Who follows a channel's account (#1146), as Instagram and Threads give it: shares of the followers by age bucket
// ("18-24"), gender ("F", "M", "U"), city as the platform names it, and country (ISO 3166-1 alpha-2), each with how
// many followers it holds. Cities and countries are the 10 largest. The bounds keep a snapshot well under the
// database's 16 KiB cap on the column.
const zAudienceSlices = (keyMax: number, max: number) =>
  z.array(z.strictObject({ key: z.string().min(1).max(keyMax), count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) })).max(max);
export const zSocialAudience = z.strictObject({
  age: zAudienceSlices(40, 12),
  gender: zAudienceSlices(40, 12),
  cities: zAudienceSlices(100, 10),
  countries: zAudienceSlices(40, 10),
});

// A channel's daily account snapshots (#645), oldest first, and the latest audience taken in the window (#1146), with
// the day it was taken; null when none was.
export const zSocialAccountTrend = z.object({
  connectionId: zId,
  provider: z.string(),
  points: z.array(z.object({ day: z.string(), followers: z.number().int().nullable(), reach: z.number().int().nullable() })),
  audience: zSocialAudience.extend({ day: z.string() }).nullable(),
  // A Google Business location's figures per day in the window (#1477): calls, direction requests, website clicks and
  // profile views, oldest first, each day as Google last gave it; empty on other channels.
  performance: z.array(z.object({ day: z.string(), calls: z.number().int(), directions: z.number().int(), websiteClicks: z.number().int(), views: z.number().int() })),
});

// Shared pre-save connector probe result (#8835, PROBE-1): stateless diagnostic returned before saving credentials.
export const CONNECTOR_PROBE_STATES = ['ok', 'auth_failed', 'unreachable', 'rate_limited', 'invalid_input'] as const;
export type ConnectorProbeState = (typeof CONNECTOR_PROBE_STATES)[number];
export const zConnectorProbeState = z.enum(CONNECTOR_PROBE_STATES);

export const zConnectorProbeMeta = z.strictObject({
  previewCount: z.number().int().min(0).optional(),
  accountLabel: z.string().trim().min(1).max(200).optional(),
});
export type ConnectorProbeMeta = z.infer<typeof zConnectorProbeMeta>;

export const zConnectorProbeResult = z.strictObject({
  ok: z.boolean(),
  state: zConnectorProbeState,
  latencyMs: z.number().int().min(0),
  detailVi: z.string().min(1).max(500),
  detailEn: z.string().min(1).max(500),
  meta: zConnectorProbeMeta.optional(),
});
export type ConnectorProbeResult = z.infer<typeof zConnectorProbeResult>;
