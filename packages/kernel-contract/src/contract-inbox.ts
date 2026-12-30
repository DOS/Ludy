// SPDX-License-Identifier: AGPL-3.0-only
import { oc } from '@orpc/contract';
import { z } from 'zod';
import { zAgentPlaybookUpsertInput, zAgentPlaybookView, zAgentProfile, zAgentProfileInput } from './agent-profile.ts';
import { zPartyBalanceConfirmation, zPartyBalanceConfirmationInput } from './party-balance-confirmation.ts';
import { zAdvanceRefundPrepareInput, zAdvanceRequestPrepareInput, zExpenseClaimPrepareInput } from './finance-employee-advances.ts';
import {
  zPartyTaxLookupInput,
  zPartyTaxLookupResult,
  zPartyTaxLookupSwitch,
  zPartyTaxLookupSwitchInput,
} from './tax-lookup.ts';
import {
  TASK_COMMENT_MENTIONS_MAX,
  zBulkApproveItems,
  zAgentBudget,
  zAiMeter,
  zAiUsageReport,
  zAgentRisk,
  zAgentRoleKey,
  zAgentScope,
  zAgentStatus,
  zAgentTemplate,
  zAiAmount,
  zChart,
  zJobDescription,
  zPositionLeScope,
  zModuleId,
  zPositionStatus,
  zTask,
  zTaskChecklist,
  zTaskDetail,
  zTaskStatus,
  zAccountCode,
  zLineAccount,
  MAX_BATCH_FILES,
  zBatchFile,
  zFileStatus,
  zFilesStagedInput,
  zId,
  zStagedStatementsPage,
  zInboxDetail,
  zInboxItem,
  zJournalReversal,
  zLocalDate,
  zParty,
  zCustomerCursor,
  zCustomerPage,
  zVendorCursor,
  zVendorPage,
  zDuplicateHint,
  zDuplicateHintsInput,
  zProposalStatus,
  zPurchaseDocument,
  zDocumentExport,
  zSearchResult,
  zNativePushRegister,
  zNativePushStatus,
  zNativePushUnregister,
  zDesktopNotifications,
  zNotificationKind,
  zNotifications,
  zPushStatus,
  zPushSubscribe,
  zRaisedInboxItems,
  zOriginalNeededItems,
  zExchangeRate,
} from './schemas.ts';
import { zMarketplaceFeeClearingRequest, zMarketplacePayoutRequest, zMarketplaceSettlementRequest } from './marketplace.ts';
import { zStockCloseRequest, zStockCountIdInput } from './stock.ts';
import { zSupplierPaymentPrepare, zSupplierPaymentSettlePrepare } from './supplier-payment.ts';
import { zPartyCreate, zPartyKind } from './contacts.ts';
import {
  zFilterAstShape,
  zSavedView,
  zSavedViewDelete,
  zSavedViewList,
  zSavedViewRename,
  zSavedViewSaveShape,
  zSavedViewSetShared,
  zSavedViewSortShape,
} from './saved-view.ts';
import {
  zConversationAssign,
  zConversationAvatars,
  zConversationAvatarsResult,
  zConversationBulkAssign,
  zConversationBulkResolve,
  zConversationBulkResult,
  zConversationCounted,
  zConversationCounts,
  zConversationInboxFacets,
  zConversationInboxFacetsInput,
  zConversationPostCounted,
  zConversationPostCounts,
  zConversationDetail,
  zConversationGet,
  zConversationHide,
  zConversationId,
  zConversationLinkContact,
  zConversationIntent,
  zConversationSetIntent,
  zConversationIntentSuggest,
  zConversationIntentSuggested,
  zConversationContactMatches,
  zConversationContactMatched,
  zConversationList,
  zConversationListed,
  zConversationMarkRead,
  zConversationComposing,
  zConversationComposed,
  zAvailability,
  zAvailabilityEntry,
  zAvailabilitySet,
  zConversationNoteAdd,
  zConversationFollowUp,
  zConversationFollowedUp,
  zConversationTaskList,
  zConversationTaskTitleSuggestInput,
  zConversationTaskTitleSuggestOutput,
  zConversationPrivateReplied,
  zConversationPrivateReply,
  zConversationReplied,
  zConversationReply,
  zConversationRequestInfo,
  zConversationRequestInfoResult,
  zConversationSharePhoneResolve,
  zConversationSharePhoneResolved,
  zZaloShareInfoSetting,
  zZaloShareInfoSettingSet,
  zConversationRetention,
  zConversationRetentionSet,
  zConversationEraseContact,
  zConversationEraseChannel,
  zConversationChannelErased,
  zConversationChannelCounts,
  zConversationErased,
  zConversationPersonalDataResult,
  zConversationSandboxComment,
  zConversationSandboxQueued,
  zConversationSettle,
  zConversationAutoAttachmentAi,
  zConversationAutoAttachmentAiSet,
  zConversationAttachmentAiRequest,
  zConversationAutoAssign,
  zConversationAutoAssigned,
  zConversationAutoDraft,
  zConversationAutoDraftSet,
  zConversationAwayReply,
  zConversationAwayReplyApprove,
  zConversationAwayReplySet,
  zConversationFaqMineInput,
  zConversationFaqMineResult,
  zConversationFaqRuleApprove,
  zConversationFaqRuleCreate,
  zConversationFaqRuleDelete,
  zConversationFaqRuleList,
  zConversationFaqRuleUpdate,
  zConversationFaqRuleView,
  zConversationFaqSettings,
  zConversationFaqSettingsSet,
  zConversationFaqSuggestionApprove,
  zConversationFaqSuggestionDismiss,
  zConversationFaqSuggestionList,
  zConversationFaqTestMatchInput,
  zConversationFaqTestMatchResult,
  zConversationRoutingRuleCreate,
  zConversationRoutingRuleDelete,
  zConversationRoutingRuleList,
  zConversationRoutingRuleReorder,
  zConversationRoutingRuleUpdate,
  zConversationRoutingRuleView,
  zConversationRoutingSettings,
  zConversationWorkloadDigest,
  zConversationWorkloadDigestAiResult,
  zConversationWorkloadDigestInput,
  zYoutubeCommentsSet,
  zYoutubeCommentsStatusList,
  zConversationDraftDiscard,
  zConversationDraftOutcomes,
  zConversationDraftOutcomesInput,
  zConversationDraftRequest,
  zSavedReplyId,
  zSavedReplyInput,
  zSavedReplyList,
  zSavedReplyListed,
  zSavedReplyUpdate,
} from './conversations.ts';
import {
  zConversationCommentLeadDecide,
  zConversationCommentLinkTargets,
  zConversationCommentLogList,
  zConversationCommentLogListInput,
  zConversationCommentMineInput,
  zConversationCommentMineResult,
  zConversationCommentOptOutList,
  zConversationCommentOptOutRemove,
  zConversationCommentRuleApprove,
  zConversationCommentRuleCreate,
  zConversationCommentRuleDelete,
  zConversationCommentRuleList,
  zConversationCommentRuleUpdate,
  zConversationCommentRuleView,
  zConversationCommentSettings,
  zConversationCommentSettingsSet,
  zConversationCommentSuggestionApprove,
  zConversationCommentSuggestionDismiss,
  zConversationCommentSuggestionList,
  zConversationCommentTestMatchInput,
  zConversationCommentTestMatchResult,
} from './conversation-comment-automation.ts';
import { zEngageWakeRules, zEngageWakeRulesView } from './engage-wake.ts';
import { zWebChatWidgetRotateKey, zWebChatWidgetSave, zWebChatWidgetView } from './web-chat.ts';
import {
  zZaloBroadcastConfigSet,
  zZaloBroadcastConfigView,
  zZaloBroadcastDraftSave,
  zZaloBroadcastDraftSaved,
  zZaloBroadcastOptOutAdd,
  zZaloBroadcastOverview,
  zZaloBroadcastOverviewInput,
  zZaloBroadcastSend,
  zZaloBroadcastSent,
} from './zalo-broadcast.ts';
import { zCashVoucherRequest } from './cash-voucher.ts';
import {
  zDepreciationRequest,
  zJournalVoucherRequest,
  zSurplusResolutionRequest,
  zCitProposalRequest,
  zCitTrueUpRequest,
  zCarryResultProposalRequest,
  zAdInvoicePostingRequest,
  zVatOffsetProposalRequest,
  zFctProposalRequest,
  zYearClosingRequest,
} from './journal-voucher.ts';
import { zHrPaymentRequest, zHrPostingRequest } from './hr-payroll.ts';
import { zTimeline } from './timeline.ts';
import { zPersonalDataQuery } from './personal-data.ts';

export const inboxContractParts = {
  inbox: {
    list: oc
      .input(z.object({ status: zProposalStatus.optional(), sourceFlowId: zId.optional(), fromFlowOnly: z.boolean().optional() }))
      .output(z.array(zInboxItem)),
    // How many waiting things the list leaves out because their app is switched off for the org (ADR-0053, slice e).
    hidden: oc.input(z.object({})).output(z.object({ count: z.number().int().nonnegative() })),
    get: oc.input(z.object({ id: zId })).output(zInboxDetail),
    // Every member who can open the proposal (issue #672): what happened to it, its file and the records it touched.
    timeline: oc.input(z.object({ id: zId })).output(zTimeline),
    approve: oc
      .input(
        z.object({
          id: zId,
          revision: z.number().int().positive(),
          lineAccounts: z.array(zLineAccount).optional(),
          note: z.string().max(500).optional(),
          acceptFailedChecks: z.boolean().optional(),
          // The approver confirmed this revision of an invoice whose digital signature is unverified (#674); required for one.
          acceptUnverifiedSignature: z.boolean().optional(),
          // A purchase invoice dated in a locked month (#478): the date its journal entry is posted on, in an open month,
          // chosen by the approver. Omitted, the entry is dated on the invoice date.
          postingDate: zLocalDate.optional(),
          idempotencyKey: zId,
        }),
      )
      // A purchase returns its document, and the posting date when it was posted later than its invoice date (#478); a
      // reversal (#138) returns the entry it reversed and, when that entry recorded a purchase, the document it voided
      // (#165); a cash or bank voucher (#327) returns the voucher; an ads proposal (#2294) posts nothing, so it returns none of these.
      .output(
        z.object({
          documentId: zId.optional(),
          postingDate: zLocalDate.optional(),
          journalEntryId: zId.optional(),
          reversedEntryId: zId.optional(),
          voidedDocumentId: zId.optional(),
          voucherId: zId.optional(),
        }),
      ),
    // Approves many pending proposals in one action (issue #315): owners and admins, R3 with one fresh step-up for the
    // whole batch (a stale one refuses all of it). Each item gets the same four-eyes (P10) and eligibility (P12)
    // decision and its own audit row as approving it alone; a refused item is reported with its code and the others
    // are still approved. revision: the one the caller saw in the list. At most 50 items, each once. A retry with the
    // same idempotencyKey returns the first result.
    approveMany: oc
      .input(
        z.object({
          items: zBulkApproveItems,
          idempotencyKey: zId,
        }),
      )
      .output(
        z.object({
          results: z.array(
            z.discriminatedUnion('outcome', [
              z.object({
                id: zId,
                outcome: z.literal('approved'),
                journalEntryId: zId.optional(),
                documentId: zId.optional(),
                reversedEntryId: zId.optional(),
                voidedDocumentId: zId.optional(),
                voucherId: zId.optional(),
              }),
              z.object({ id: zId, outcome: z.literal('refused'), code: z.string(), rule: z.string().nullable() }),
            ]),
          ),
        }),
      ),
    // Saves changed line accounts, the exchange rate of a foreign-currency invoice read without one (#918), or a
    // purchase invoice's payment due date (#4395) as a new revision authored by the caller (who then cannot approve it,
    // P10); it never approves. RATE_NOT_EDITABLE (422): the invoice is in VND or already has its rate.
    edit: oc
      .input(
        z.object({
          id: zId,
          revision: z.number().int().positive(),
          lineAccounts: z.array(zLineAccount).min(1).max(1000).optional(),
          exchangeRate: zExchangeRate.optional(),
          // The legal entity whose books a purchase or sale invoice is recorded in (#1280); approval then posts it there.
          legalEntityId: zId.optional(),
          // Optional payment due date for purchase invoices (#4395); null clears it, undefined keeps current value.
          dueDate: zLocalDate.nullable().optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ revision: z.number().int(), changed: z.boolean() })),
    reject: oc.input(z.object({ id: zId, reason: z.string().max(500).optional() })).output(z.object({ ok: z.literal(true) })),
    // Asks again for a proposal that expired (#876; owners, admins and members who wrote it): a new pending proposal from
    // the same source, approved like any other. A retry with the same idempotencyKey returns the first one.
    resubmit: oc.input(z.object({ id: zId, idempotencyKey: zId })).output(z.object({ proposalId: zId })),
    // Owners and admins (#1720): the open items the system raised, a job that failed its last retry among them,
    // newest first (50 at most; total counts them all), and dismissing one. Members and viewers get an empty list.
    raised: oc.input(z.object({})).output(zRaisedInboxItems),
    dismiss: oc.input(z.strictObject({ id: zId })).output(z.object({ ok: z.literal(true) })),
    // Owners, admins and members whose scope is the whole org (#2286): the mails with no invoice attachment whose text held
    // the seller's lookup link or code, one item per hint, newest first (50 at most; total counts them all), and
    // dismissing one. Viewers and members limited to some legal entities get an empty list.
    originals: oc.input(z.object({})).output(zOriginalNeededItems),
    dismissOriginal: oc.input(z.strictObject({ id: zId })).output(z.object({ ok: z.literal(true) })),
    // Asks for a proposal that no file produced (kernel.proposal.request; owners, admins and members): reversing a
    // posted journal entry (#138, #165), or a cash or bank voucher entered by hand (#327). It posts nothing; the
    // proposal is approved like any other (R3, P10 four-eyes, P11 step-up). Reversing a purchase entry also voids
    // Ludy's record of the document on approval; approving a voucher numbers it and posts it. A retry with the same
    // idempotencyKey returns the first proposal.
    request: oc
      .input(
        z.discriminatedUnion('command', [
          z.object({ command: z.literal('finance.journal.reverse'), input: zJournalReversal, idempotencyKey: zId }),
          z.object({ command: z.literal('finance.voucher.record'), input: zCashVoucherRequest, idempotencyKey: zId }),
          // A general journal voucher (NVK, #888) entered by hand.
          // A voucher as entered, or the resolution of a count's surplus (#3712 slice 2a): a count and an account, the lines and the amount come from the books; or the year-end CIT entry (#6710) or prior-year CIT true-up (#6774); or carrying last year's retained earnings from 4212 to 4211 (#6765); or the period-end offset of the input VAT against the output VAT (#6766), a filed period.
          z.object({ command: z.literal('finance.journal_voucher.record'), input: z.union([zJournalVoucherRequest, zSurplusResolutionRequest, zCitProposalRequest, zCitTrueUpRequest, zCarryResultProposalRequest, zVatOffsetProposalRequest, zFctProposalRequest, zAdInvoicePostingRequest]), idempotencyKey: zId }),
          // The year-end closing (#889): the server builds the lines from the ledger.
          z.object({ command: z.literal('finance.closing.record'), input: zYearClosingRequest, idempotencyKey: zId }),
          // A month's depreciation and allocation (#919): the server builds the lines from the register.
          z.object({ command: z.literal('finance.depreciation.record'), input: zDepreciationRequest, idempotencyKey: zId }),
          // A sales e-invoice draft asked to be issued (#2502, ADR-0044 point 3): the server checks the draft and hashes what it is issued from; an owner or an admin approves.
          // EINVOICE_DRAFT_INVALID, EINVOICE_DRAFT_MISMATCH, EINVOICE_NOT_DRAFT (409/422), EINVOICE_ISSUE_PENDING (409) while a request for the same content is open.
          z.object({ command: z.literal('finance.einvoice.issue'), input: z.strictObject({ draftId: zId }), idempotencyKey: zId }),
          // The close of a month of stock (#2513): the server builds the cost of goods sold of the month from the stock moves; an owner or an admin approves.
          // STOCK_CLOSE_NOT_ENDED, STOCK_CLOSE_NEGATIVE, STOCK_CLOSE_UNPRICED, STOCK_CLOSE_NO_COST (422), STOCK_CLOSE_DONE, STOCK_CLOSE_ORDER, PERIOD_LOCKED (409).
          z.object({ command: z.literal('finance.stock.close_period'), input: zStockCloseRequest, idempotencyKey: zId }),
          // The confirmation of a count of stock (#2513): the server works out the differences from the books and builds the entry; an owner or an admin approves, and approving writes
          // the adjustment moves. STOCK_COUNT_NOT_DRAFT, STOCK_COUNT_CLOSED, PERIOD_LOCKED, STOCK_COUNT_STALE (409), STOCK_COUNT_UNPRICED, STOCK_COUNT_NO_DIFFERENCE (422).
          z.object({ command: z.literal('finance.stock.count_confirm'), input: zStockCountIdInput, idempotencyKey: zId }),
          // The posting of an approved pay run (#2532, ADR-0046): the server builds one line per account from the frozen run, with the account map of the entity's chart; an owner or an admin
          // approves it. HR_RUN_NOT_FOUND (404), HR_RUN_NOT_APPROVED, HR_POSTING_OPEN, HR_POSTING_DONE, PERIOD_LOCKED (409), HR_POSTING_ADJUSTMENTS, HR_POSTING_MISMATCH (422).
          z.object({ command: z.literal('finance.payroll_posting.record'), input: zHrPostingRequest, idempotencyKey: zId }),
          // The payment of a pay run's net pay or one remittance (#2532): the server builds the voucher from the frozen run; an owner or an admin approves. HR_RUN_NOT_FOUND (404),
          // HR_RUN_NOT_APPROVED, HR_PAYMENT_NOT_POSTED, HR_PAYMENT_POSTING_REVERSED, HR_PAYMENT_DONE, HR_PAYMENT_OPEN (409), HR_PAYMENT_NOTHING_DUE, HR_POSTING_MISMATCH, VOUCHER_INVALID (422).
          z.object({ command: z.literal('finance.payroll_payment.record'), input: zHrPaymentRequest, idempotencyKey: zId }),
          // The payment of a received invoice to its supplier's bank account (#3113 S4b): the server builds the request from the invoice and the supplier's one active account; an owner or an admin approves (four-eyes,
          // or a fresh second factor and a 24 hour hold on a new account). SUPPLIER_PAYMENT_INVOICE_NOT_FOUND (404), SUPPLIER_PAYMENT_NO_ACCOUNT, _ACCOUNT_AMBIGUOUS, _EXISTS, _PENDING (409).
          z.object({ command: z.literal('finance.supplier_payment.record'), input: zSupplierPaymentPrepare, idempotencyKey: zId }),
          // The settlement of an approved supplier payment by its bank line (#3700 S3c): the server builds the voucher (Dr 331 / Cr the bank) from the payment and the line; an owner or an admin (or the chief
          // accountant) approves. SUPPLIER_PAYMENT_NOT_FOUND (404), SUPPLIER_PAYMENT_NOT_APPROVED, _HELD, _ACCOUNT_CHANGED, _DOCUMENT, _NOT_EXPORTED, _ACCOUNT_MISMATCH, _SETTLE_PENDING (409), _CURRENCY, _LINE_MISMATCH, _LINE_BEFORE_FILE (422).
          z.object({ command: z.literal('finance.supplier_payment.settle.record'), input: zSupplierPaymentSettlePrepare, idempotencyKey: zId }),
          // The posting of a stored marketplace settlement (#2516): the server builds one journal voucher from its lines; an owner or an admin approves. Refused until the accountant has confirmed
          // the account map. MARKETPLACE_POSTING_MAP_UNCONFIRMED, MARKETPLACE_SETTLEMENT_POSTED, PERIOD_LOCKED (409), MARKETPLACE_SETTLEMENT_NOT_POSTABLE (422), MARKETPLACE_SETTLEMENT_NOT_FOUND (404).
          z.object({ command: z.literal('finance.marketplace_settlement.record'), input: zMarketplaceSettlementRequest, idempotencyKey: zId }),
          // The posting of a platform's payout (#2516): the server builds one journal voucher from the settlement's lines, and the bank line only has to match the net; an owner or an admin approves. Refused
          // until the accountant has confirmed the account map, and while the settlement is not posted. MARKETPLACE_PAYOUT_SETTLEMENT_NOT_POSTED, MARKETPLACE_PAYOUT_BANK_LINE, MARKETPLACE_PAYOUT_POSTED (409).
          z.object({ command: z.literal('finance.marketplace_payout.record'), input: zMarketplacePayoutRequest, idempotencyKey: zId }),
          // The clearing of the fees on 1388 by the platform's fee invoice (#2516): one journal voucher Dr 331 / Cr 1388 built from a posted purchase document; an owner or an admin approves. Refused until the
          // accountant has confirmed the account map. MARKETPLACE_FEE_DOCUMENT (422), MARKETPLACE_FEE_NOTHING_TO_CLEAR (409), PERIOD_LOCKED (409).
          z.object({ command: z.literal('finance.marketplace_fee_clearing.record'), input: zMarketplaceFeeClearingRequest, idempotencyKey: zId }),
          // Standalone TK 141 employee advance disbursement (#10102, Wave 5C-B1): posts Nợ 141 / Có 111* or 112* cash/bank voucher under lockBooks.
          z.object({ command: z.literal('finance.advance_request.approve'), input: zAdvanceRequestPrepareInput, idempotencyKey: zId }),
          // Return-only TK 141 employee advance cash refund (#11438): posts Nợ 111*|112* / Có 141 cash/bank receipt voucher under lockBooks.
          z.object({ command: z.literal('finance.advance_request.refund_approve'), input: zAdvanceRefundPrepareInput, idempotencyKey: zId }),
          // Standalone expense claim / advance settlement or direct reimbursement (#10102, Wave 5C-B1): posts expense/VAT/141/331 ledger + optional delta cash/bank voucher with 5M VND non-cash VAT gate.
          z.object({ command: z.literal('finance.expense_claim.approve'), input: zExpenseClaimPrepareInput, idempotencyKey: zId }),
        ]),
      )
      .output(z.object({ proposalId: zId })),
  },
  // Mails forwarded to the org's inbound address (#779), newest first, for the Inbox's *Soạn bài đăng từ thư này*:
  // owners, admins and members.
  inbound: {
    recent: oc.output(
      z.array(z.object({ id: zId, from: z.string().nullable(), subject: z.string().nullable(), attachmentCount: z.number().int().min(0), receivedAt: z.string(), hasText: z.boolean() })),
    ),
  },
  files: {
    recent: oc.output(z.array(zFileStatus)),
    // Every role: the bank statements read from files that wait for a member to import or skip them (#2142, #2187), newest first,
    // however many files came since (recent lists only the newest). Callers omitting cursor and limit receive the legacy
    // newest-100 array; passing cursor or limit returns a keyset page with nextCursor and totalCount.
    staged: oc.input(zFilesStagedInput.optional()).output(z.union([z.array(zFileStatus), zStagedStatementsPage])),
    // Every role: the status of the given files of the org, in the order asked (ids it cannot see are left out), and
    // for a ZIP archive the entries it was opened into, each with its own file's status (bulk intake, #314).
    batch: oc.input(z.object({ ids: z.array(zId).min(1).max(MAX_BATCH_FILES) })).output(z.array(zBatchFile)),
    // Owners, admins and members: reads the file again (issue #40). The result is a new extraction version and,
    // when it reads an invoice, a new revision of the file's pending proposal (or a new proposal after a rejected
    // one). Refused while a run is in flight and once the invoice is booked. A retry with the same idempotencyKey
    // returns the first result.
    reextract: oc.input(z.object({ fileId: zId, idempotencyKey: zId })).output(z.object({ fileId: zId, version: z.number().int() })),
  },
  parties: {
    // Vendors by default; all: true lists customers too (the party picker of vouchers, #327).
    list: oc.input(z.object({ q: z.string().max(100).optional(), all: z.boolean().optional() })).output(z.array(zParty)),
    // Every role (#8549): vendors by name, a page at a time (after: the last vendor shown; more: others follow).
    // q searches the name and the tax code of the vendor or any of its duplicates.
    vendors: oc.input(z.object({ q: z.string().max(100).optional(), all: z.boolean().optional(), after: zVendorCursor.optional() })).output(zVendorPage),
    // The party pickers of vouchers (#8167): the same parties and the same `q` filter as list, with `truncated` when more matched than the 500 shown, and the parties of `include` (the one already chosen) added when they are
    // outside the first 500. Every role reads.
    pick: oc
      .input(z.object({ q: z.string().max(100).optional(), all: z.boolean().optional(), include: z.array(zId).max(5).optional() }))
      .output(z.object({ items: z.array(zParty), truncated: z.boolean() })),
    // Owners and admins (R1, #319, #12850): the debit account proposed first for a vendor's invoices, validated
    // against the legal entity's active books regime (TT133 + active sub-account, TT99, or Global); null clears it.
    setDefaultAccount: oc
      .input(z.object({ partyId: zId, accountCode: zAccountCode.nullable(), legalEntityId: zId.optional() }))
      .output(z.object({ partyId: zId, accountCode: zAccountCode.nullable() })),
    // Every role (#670): the customers, by name, a page at a time (after: the last customer shown; more: others
    // follow), each with its receivable on 131 and its last invoice date. q searches the name and the tax code.
    // The customers of one legal entity (#1534): legalEntityId as in zLegalEntityChoice.
    customers: oc.input(z.object({ q: z.string().max(100).optional(), after: zCustomerCursor.optional(), legalEntityId: zId.optional() })).output(zCustomerPage),
    // Owners, admins and members (R1, audited, #6815): balance confirmation letter (bien ban doi chieu cong no)
    // for one customer (131) or supplier (331) over a date range, returning opening/turnover/closing balances,
    // open invoices as of the confirmation date, signature blocks, and practice wording.
    balanceConfirmation: oc.input(zPartyBalanceConfirmationInput).output(zPartyBalanceConfirmation),
    // Owners, admins and members (R1, CRM K4 #2228): a person or a company by hand, validated as an edit is; a tax code
    // another party uses refuses (409) and names it.
    create: oc.input(zPartyCreate).output(z.object({ partyId: zId, version: z.number().int() })),
    // Owners, admins and members (R1, #887): the party's name and contact details, from the version the editor read.
    // A tax code can be added, never changed or removed.
    update: oc
      .input(
        z.object({
          partyId: zId,
          version: z.number().int().min(1),
          name: z.string().max(1000),
          taxCode: z.string().max(40).nullable(),
          address: z.string().max(2000).nullable(),
          email: z.string().max(1000).nullable(),
          phone: z.string().max(100).nullable(),
          jobTitle: z.string().max(500).nullable().optional(),
          website: z.string().max(1000).nullable().optional(),
          // The kind, when it changes (#2438): only for a party nothing points at (PARTY_KIND_LOCKED), and a person with a company clears the link first.
          kind: zPartyKind.optional(),
        }),
      )
      .output(z.object({ partyId: zId, version: z.number().int() })),
    // Owners and admins (R1, #887): partyId becomes a duplicate of keepId, hidden from lists and search and reported
    // under it; nothing is deleted. unmarkDuplicate undoes it.
    markDuplicate: oc.input(z.object({ partyId: zId, keepId: zId })).output(z.object({ partyId: zId, keepId: zId })),
    unmarkDuplicate: oc.input(z.object({ partyId: zId })).output(z.object({ partyId: zId })),
    // Owners, admins and members (R1, #2438): the company a person works at, set, changed or cleared (companyId null), from the version the editor read. The company
    // is an organization of the org that is not merged into another; only a person has one.
    setCompany: oc.input(z.object({ partyId: zId, companyId: zId.nullable(), version: z.number().int().min(1) })).output(z.object({ partyId: zId, version: z.number().int() })),
    // Every role (K4, #2228): what happened to a contact, oldest first (fixed text, never a name or contact detail).
    timeline: oc.input(z.object({ partyId: zId })).output(zTimeline),
    // Owners, admins and members: pairs of parties that look like duplicates, strongest first.
    duplicateHints: oc.input(zDuplicateHintsInput).output(z.array(zDuplicateHint)),
    // TC1 (#4988): pluggable enterprise tax-code lookup (10 or 10-3 digits, writes nothing to party, refuses 12-digit citizen IDs)
    // and its per-org opt-in switch (off by default; owner or admin changes it; enabling acknowledges tax codes go to the configured provider).
    taxLookup: oc.input(zPartyTaxLookupInput).output(zPartyTaxLookupResult),
    taxLookupSwitch: {
      get: oc.input(z.strictObject({})).output(zPartyTaxLookupSwitch),
      set: oc.input(zPartyTaxLookupSwitchInput).output(zPartyTaxLookupSwitch),
    },
  },
  documents: {
    list: oc.input(z.object({ from: zLocalDate.optional(), to: zLocalDate.optional(), legalEntityId: zId.optional() })).output(z.array(zPurchaseDocument)),
    // Keyset-paginated list with LIMIT + 1 truncation detection (#8361, #8504).
    listPage: oc
      .input(
        z.object({
          from: zLocalDate.optional(),
          to: zLocalDate.optional(),
          legalEntityId: zId.optional(),
          before: zId.optional(),
          limit: z.number().int().positive().max(1000).optional(),
        }),
      )
      .output(
        z.object({
          items: z.array(zPurchaseDocument),
          truncated: z.boolean(),
          nextCursor: zId.nullable(),
        }),
      ),
    // Every role (issue #878): the exports a recorded document went out in, for its history.
    exports: oc.input(z.object({ documentId: zId })).output(z.array(zDocumentExport)),
  },
  // In-app notifications of the kernel and finance (#671): each member reads, marks and turns off only their own.
  notifications: {
    list: oc.input(z.object({})).output(zNotifications),
    desktopFeed: oc.input(z.strictObject({})).output(zDesktopNotifications),
    read: oc.input(z.union([z.strictObject({ ids: z.array(zId).min(1).max(100) }), z.strictObject({ all: z.literal(true) })])).output(z.object({ read: z.number().int() })),
    mute: oc.input(z.strictObject({ kind: zNotificationKind, muted: z.boolean() })).output(z.object({ kind: zNotificationKind, muted: z.boolean() })),
    // Browser push (#1238, the kernel's since #3736), per device: whether the deployment offers it (VAPID keys set) with the key browsers subscribe with, the viewer's devices and whether the asking browser
    // (its endpoint) is one; subscribe answers PUSH_DISABLED without the keys. Each member sees and changes only their own; no endpoint or key comes back. One subscription serves every app's notices.
    push: {
      status: oc.input(z.strictObject({ endpoint: z.string().max(2048).nullable() })).output(zPushStatus),
      subscribe: oc.input(zPushSubscribe).output(z.object({ id: zId })),
      unsubscribe: oc.input(z.union([z.strictObject({ endpoint: z.string().min(1).max(2048) }), z.strictObject({ id: zId })])).output(z.object({ removed: z.number().int() })),
    },
    // Mobile native push (#4883, ADR-0059): APNs/FCM device registration bound to the signed-in session.
    // register answers NATIVE_PUSH_DISABLED when the deployment leaves the native push sender interface unset.
    nativePush: {
      status: oc.input(z.object({})).output(zNativePushStatus),
      register: oc.input(zNativePushRegister).output(z.object({ id: zId })),
      unregister: oc.input(zNativePushUnregister).output(z.object({ removed: z.number().int() })),
    },
  },
  // Saved views of a list (CRM plan 4.3, #2227), the kernel's: named filters and a sort, private or shared with the org, at
  // most 30 per member per scope. Members see their own and the shared ones; the owner changes and deletes a view, and
  // owners and admins a shared one. The input is checked against the scope registry by the command (422).
  savedViews: {
    list: oc.input(zSavedViewList).output(z.array(zSavedView)),
    save: oc.input(zSavedViewSaveShape).output(z.object({ viewId: zId })),
    rename: oc.input(zSavedViewRename).output(z.object({ viewId: zId })),
    setShared: oc.input(zSavedViewSetShared).output(z.object({ viewId: zId })),
    remove: oc.input(zSavedViewDelete).output(z.object({ viewId: zId })),
  },
  // The conversation core (#2303): comments under the org's posts and private messages, one store. Every role reads what the
  // database lets it read (a comment thread of a channel it may use; a private message only owners, admins and holders of
  // kernel.conversation.direct.read); owners, admins and members answer, hide, assign, resolve and note; a viewer only reads. A reply
  // carries the last seq its sender saw (409 CONVERSATION_MOVED when a newer message exists).
  conversations: {
    list: oc.input(zConversationList).output(zConversationListed),
    avatars: oc.input(zConversationAvatars).output(zConversationAvatarsResult),
    counts: oc.input(zConversationCounts).output(zConversationCounted),
    inboxFacets: oc.input(zConversationInboxFacetsInput).output(zConversationInboxFacets),
    // The comment threads still New under each of the posts a screen shows, in one read (#3298).
    postCounts: oc.input(zConversationPostCounts).output(zConversationPostCounted),
    get: oc.input(zConversationGet).output(zConversationDetail),
    reply: oc.input(zConversationReply).output(zConversationReplied),
    replyPrivately: oc.input(zConversationPrivateReply).output(zConversationPrivateReplied),
    // A refused or unclear reply: send it again as a new attempt, or record that it did go out.
    settle: oc.input(zConversationSettle).output(z.object({ messageId: zId, state: z.string() })),
    hide: oc.input(zConversationHide).output(z.object({ messageId: zId })),
    assign: oc.input(zConversationAssign).output(z.object({ conversationId: zId })),
    resolve: oc.input(zConversationId).output(z.object({ conversationId: zId })),
    reopen: oc.input(zConversationId).output(z.object({ conversationId: zId })),
    bulkResolve: oc.input(zConversationBulkResolve).output(zConversationBulkResult),
    bulkAssign: oc.input(zConversationBulkAssign).output(zConversationBulkResult),
    note: oc.input(zConversationNoteAdd).output(z.object({ noteId: zId })),
    linkContact: oc.input(zConversationLinkContact).output(z.object({ conversationId: zId })),
    // "Create task" (CV3, #3295, #6577): Dy suggests an editable tainted title from caller-readable thread facts; a person edits and clicks Save.
    followUp: oc.input(zConversationFollowUp.extend({ idempotencyKey: zId })).output(zConversationFollowedUp),
    tasks: oc.input(zConversationId).output(zConversationTaskList),
    suggestTaskTitle: oc.input(zConversationTaskTitleSuggestInput).output(zConversationTaskTitleSuggestOutput),
    // The intent (CV3, #2306): a person applies, changes or clears it (the only thing stored). The AI coworker's suggestion and the likely contacts of a
    // customer are read apart: a model call through the AI budget meter, never stored, and with the model off, spent or failing the answer is no suggestion.
    setIntent: oc.input(zConversationSetIntent).output(z.object({ conversationId: zId, intent: zConversationIntent.nullable() })),
    suggestIntents: oc.input(zConversationIntentSuggest).output(zConversationIntentSuggested),
    contactMatches: oc.input(zConversationContactMatches).output(zConversationContactMatched),
    markRead: oc.input(zConversationMarkRead).output(z.object({ conversationId: zId })),
    // The inbox (CV3, #2306): the "you are replying" marker (at most one write in 20 seconds per thread and member), and the member's availability
    // for new conversations (every staff member reads the team's, a member sets their own).
    composing: oc.input(zConversationComposing).output(zConversationComposed),
    availability: oc.input(z.strictObject({})).output(zAvailability),
    setAvailability: oc.input(zAvailabilitySet).output(zAvailabilityEntry),
    // A demo comment on a post of a sandbox connection (owners and admins): it goes through the same intake a platform's notice takes.
    sandboxComment: oc.input(zConversationSandboxComment).output(zConversationSandboxQueued),
    // The retention of the org's threads (every member reads it; owners and admins set it), and the erasure of one customer (owners and
    // admins, with a fresh second factor).
    retention: oc.input(z.strictObject({})).output(zConversationRetention),
    setRetention: oc.input(zConversationRetentionSet).output(zConversationRetention),
    // Engage's wake rules (#3862): the org's N for the three rules that have one (every member reads, owners and admins set; set in Settings, never on the inbox screen).
    wakeRules: oc.input(z.strictObject({})).output(zEngageWakeRulesView),
    setWakeRules: oc.input(zEngageWakeRules).output(zEngageWakeRulesView),
    // Finding customer conversation identities matching a typed email or phone (#3669): owners and admins only, every search audited.
    personalDataFind: oc.input(zPersonalDataQuery).output(zConversationPersonalDataResult),
    eraseContact: oc.input(zConversationEraseContact.extend({ idempotencyKey: zId })).output(zConversationErased),
    // Deleting a disconnected channel's conversations too (#3299): the counts the confirmation names, then the erasure (owners and admins, a fresh
    // second factor; the channel must be disconnected first).
    channelCounts: oc.input(z.strictObject({ connectionId: zId })).output(zConversationChannelCounts),
    eraseChannel: oc.input(zConversationEraseChannel.extend({ idempotencyKey: zId })).output(zConversationChannelErased),
    // Vy's drafts (CV8, #2310): a member asks for one ("Vy soạn": the draft arrives in the thread's detail within seconds, written by the worker) or sets
    // one aside; owners and admins switch the drafting of new conversations on or off (a customer's message goes to the AI endpoint for it).
    draftRequest: oc.input(zConversationDraftRequest).output(z.object({ draftId: zId, queued: z.boolean() })),
    draftDiscard: oc.input(zConversationDraftDiscard).output(z.object({ discarded: z.boolean() })),
    draftOutcomes: oc.input(zConversationDraftOutcomesInput).output(zConversationDraftOutcomes),
    autoDraft: oc.input(z.strictObject({})).output(zConversationAutoDraft),
    setAutoDraft: oc.input(zConversationAutoDraftSet).output(zConversationAutoDraft),
    // Dy voice-note transcript and PDF/Office file summary (#9833): member on-demand trigger and owner/admin auto-run switch.
    attachmentAiRequest: oc.input(zConversationAttachmentAiRequest).output(z.object({ attachmentId: zId, queued: z.boolean() })),
    autoAttachmentAi: oc.input(z.strictObject({})).output(zConversationAutoAttachmentAi),
    setAutoAttachmentAi: oc.input(zConversationAutoAttachmentAiSet).output(zConversationAutoAttachmentAi),
    // Fixed away message outside working hours (#6830): Messenger & Zalo OA only; text approved once by owner/admin; any edit resets approval.
    awayReply: oc.input(z.strictObject({})).output(zConversationAwayReply),
    setAwayReply: oc.input(zConversationAwayReplySet).output(zConversationAwayReply),
    approveAwayReply: oc.input(zConversationAwayReplyApprove).output(zConversationAwayReply),
    // YouTube comments (#3134): the connections' opt-in and the day's quota units, and the owner or admin's switch (reading comments spends the project's quota).
    youtubeComments: oc.input(z.strictObject({})).output(zYoutubeCommentsStatusList),
    setYoutubeComments: oc.input(zYoutubeCommentsSet).output(z.object({ enabled: z.boolean() })),
    // The org's saved replies: every member reads them; owners, admins and members write them.
    savedReplies: oc.input(zSavedReplyList).output(zSavedReplyListed),
    createSavedReply: oc.input(zSavedReplyInput).output(z.object({ id: zId })),
    updateSavedReply: oc.input(zSavedReplyUpdate).output(z.object({ id: zId })),
    deleteSavedReply: oc.input(zSavedReplyId).output(z.object({ id: zId })),
    // Zalo OA share-info card (#8183): fixed template request inside free window, owner settings, and pending phone suggestion resolution.
    requestInfo: oc.input(zConversationRequestInfo).output(zConversationRequestInfoResult),
    zaloShareInfoSetting: oc.input(z.strictObject({})).output(zZaloShareInfoSetting),
    setZaloShareInfoSetting: oc.input(zZaloShareInfoSettingSet).output(zZaloShareInfoSetting),
    resolveSharePhone: oc.input(zConversationSharePhoneResolve).output(zConversationSharePhoneResolved),
    // Zalo OA follower broadcast (#8182): live counts, monthly VND cap (default 0.00), drafts, direct send, and manual opt-out.
    zaloBroadcastOverview: oc.input(zZaloBroadcastOverviewInput).output(zZaloBroadcastOverview),
    zaloBroadcastConfigSet: oc.input(zZaloBroadcastConfigSet).output(zZaloBroadcastConfigView),
    zaloBroadcastDraftSave: oc.input(zZaloBroadcastDraftSave).output(zZaloBroadcastDraftSaved),
    zaloBroadcastSend: oc.input(zZaloBroadcastSend).output(zZaloBroadcastSent),
    zaloBroadcastOptOutAdd: oc.input(zZaloBroadcastOptOutAdd).output(z.strictObject({ optedOut: z.literal(true) })),
    // Smart routing & team auto-assignment rules + Uy workload bottleneck digest (#12124, Wave D4).
    routingSettings: oc.input(z.strictObject({})).output(zConversationRoutingSettings),
    setRoutingSettings: oc.input(zConversationRoutingSettings).output(zConversationRoutingSettings),
    routingRules: oc.input(z.strictObject({})).output(zConversationRoutingRuleList),
    createRoutingRule: oc.input(zConversationRoutingRuleCreate).output(zConversationRoutingRuleView),
    updateRoutingRule: oc.input(zConversationRoutingRuleUpdate).output(zConversationRoutingRuleView),
    deleteRoutingRule: oc.input(zConversationRoutingRuleDelete).output(z.strictObject({ id: zId })),
    reorderRoutingRules: oc.input(zConversationRoutingRuleReorder).output(zConversationRoutingRuleList),
    autoAssign: oc.input(zConversationAutoAssign).output(zConversationAutoAssigned),
    workloadDigest: oc.input(zConversationWorkloadDigestInput).output(zConversationWorkloadDigest),
    workloadDigestAi: oc.input(zConversationWorkloadDigestInput).output(zConversationWorkloadDigestAiResult),
    // Owner-approved fixed keyword/FAQ auto-replies + Uy/Dy weekly repeated-question mining (#12306, Wave E4).
    faqSettings: oc.input(z.strictObject({})).output(zConversationFaqSettings),
    setFaqSettings: oc.input(zConversationFaqSettingsSet).output(zConversationFaqSettings),
    faqRules: oc.input(z.strictObject({})).output(zConversationFaqRuleList),
    createFaqRule: oc.input(zConversationFaqRuleCreate).output(zConversationFaqRuleView),
    updateFaqRule: oc.input(zConversationFaqRuleUpdate).output(zConversationFaqRuleView),
    approveFaqRule: oc.input(zConversationFaqRuleApprove).output(zConversationFaqRuleView),
    deleteFaqRule: oc.input(zConversationFaqRuleDelete).output(z.strictObject({ id: zId })),
    testFaqMatch: oc.input(zConversationFaqTestMatchInput).output(zConversationFaqTestMatchResult),
    faqSuggestions: oc.input(z.strictObject({})).output(zConversationFaqSuggestionList),
    mineFaqSuggestions: oc.input(zConversationFaqMineInput).output(zConversationFaqMineResult),
    approveFaqSuggestion: oc.input(zConversationFaqSuggestionApprove).output(zConversationFaqRuleView),
    dismissFaqSuggestion: oc.input(zConversationFaqSuggestionDismiss).output(z.strictObject({ id: zId })),
    // Facebook/Instagram comment anti-sniping auto-hide and keyword comment-to-DM funnel (#12845, Wave I1).
    commentSettings: oc.input(z.strictObject({})).output(zConversationCommentSettings),
    setCommentSettings: oc.input(zConversationCommentSettingsSet).output(zConversationCommentSettings),
    commentRules: oc.input(z.strictObject({})).output(zConversationCommentRuleList),
    createCommentRule: oc.input(zConversationCommentRuleCreate).output(zConversationCommentRuleView),
    updateCommentRule: oc.input(zConversationCommentRuleUpdate).output(zConversationCommentRuleView),
    approveCommentRule: oc.input(zConversationCommentRuleApprove).output(zConversationCommentRuleView),
    deleteCommentRule: oc.input(zConversationCommentRuleDelete).output(z.strictObject({ id: zId })),
    commentLinkTargets: oc.input(z.strictObject({})).output(zConversationCommentLinkTargets),
    testCommentMatch: oc.input(zConversationCommentTestMatchInput).output(zConversationCommentTestMatchResult),
    commentLogs: oc.input(zConversationCommentLogListInput).output(zConversationCommentLogList),
    decideCommentLead: oc.input(zConversationCommentLeadDecide).output(z.strictObject({ logId: zId, status: z.enum(['followed_up', 'dismissed']) })),
    commentOptOuts: oc.input(z.strictObject({})).output(zConversationCommentOptOutList),
    removeCommentOptOut: oc.input(zConversationCommentOptOutRemove).output(z.strictObject({ id: zId })),
    commentSuggestions: oc.input(z.strictObject({})).output(zConversationCommentSuggestionList),
    mineCommentSuggestions: oc.input(zConversationCommentMineInput).output(zConversationCommentMineResult),
    approveCommentSuggestion: oc.input(zConversationCommentSuggestionApprove).output(zConversationCommentRuleView),
    dismissCommentSuggestion: oc.input(zConversationCommentSuggestionDismiss).output(z.strictObject({ id: zId })),
    // Website live chat widget (#12307, Wave E5): zero-setup embed for /p/<slug>, /b/<slug>, and allowed external origins.
    webChatWidget: oc.input(z.strictObject({})).output(zWebChatWidgetView),
    saveWebChatWidget: oc.input(zWebChatWidgetSave).output(zWebChatWidgetView),
    rotateWebChatWidgetKey: oc.input(zWebChatWidgetRotateKey).output(zWebChatWidgetView),
  },
  // Every role (#673): parties by name or tax code, documents by series, number or party, journal entries by
  // description or amount. Vietnamese marks and case are ignored, and each word matches the start of a word.
  search: {
    query: oc.input(z.object({ q: z.string().trim().min(2).max(100), legalEntityId: zId.optional() })).output(zSearchResult),
  },
  // The org chart (ADR-0029): positions shared by members and AI agents. Every member reads it; changing it is the
  // owner's (R3: role keys, holders and reporting lines decide what agents may do). A retry with the same
  // idempotencyKey returns the first result.
  chart: {
    get: oc.output(zChart),
    createPosition: oc
      .input(
        z.object({
          title: z.string().trim().min(1).max(200),
          module: zModuleId,
          roleKey: zAgentRoleKey,
          reportsTo: zId.nullable().optional(),
          jobDescription: zJobDescription.optional(),
          leScope: zPositionLeScope.optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ positionId: zId })),
    updatePosition: oc
      .input(
        z.object({
          id: zId,
          title: z.string().trim().min(1).max(200).optional(),
          reportsTo: zId.nullable().optional(),
          status: zPositionStatus.optional(),
          leScope: zPositionLeScope.optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ positionId: zId })),
    // Gives the position to a member or an active agent of a matching template, or vacates it (holder null).
    assign: oc
      .input(
        z.object({
          id: zId,
          holder: z.discriminatedUnion('type', [z.object({ type: z.literal('user'), userId: zId }), z.object({ type: z.literal('agent'), agentId: zId })]).nullable(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ positionId: zId })),
    // The agent templates modules declare; moduleEnabled false means installing it answers MODULE_DISABLED.
    templates: oc.output(z.array(zAgentTemplate)),
    // Owner (R3): an agent and the position it holds, from a template. MODULE_DISABLED when the deployment does not
    // enable the template's module.
    installTemplate: oc
      .input(
        z.object({
          templateKey: z.string().min(1).max(100),
          reportsTo: zId.nullable().optional(),
          displayName: z.string().trim().min(1).max(200).optional(),
          leScope: zPositionLeScope.optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ agentId: zId, positionId: zId })),
  },
  agents: {
    // 6-Section AI Coworker Employee Profile (#13441): every member reads; budget amounts are owner/admin only.
    profile: oc.input(zAgentProfileInput).output(zAgentProfile),
    // Owners and admins: save per-org Company Playbook / SOP for a coworker (subordinate to R2/R3 guardrails).
    upsertPlaybook: oc.input(zAgentPlaybookUpsertInput).output(zAgentPlaybookView),
    // Owner (R3): status (pausing or retiring stops its runs at once), max_risk, name and daily run cap.
    update: oc
      .input(
        z.object({
          id: zId,
          status: zAgentStatus.optional(),
          maxRisk: zAgentRisk.optional(),
          displayName: z.string().trim().min(1).max(200).optional(),
          dailyRunCap: z.number().int().min(1).max(10000).optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ agentId: zId })),
    // Owners and admins: the monthly budgets and this month's spend.
    budgets: oc.output(z.array(zAgentBudget)),
    // Owner (R3): sets the monthly budget of the org (target '*'), a module or an agent.
    setBudget: oc
      .input(
        z.object({
          scope: zAgentScope,
          target: z.string().min(1).max(100),
          monthlyLimit: zAiAmount,
          warnPercent: z.number().int().min(1).max(100).optional(),
          hardStop: z.boolean().optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ budgetId: zId })),
    // "Stop AI": owners and admins, R1, so it never waits for a second factor. Engaging a switch that is already on
    // is a no-op that returns it.
    stop: oc
      .input(z.object({ scope: zAgentScope, target: z.string().min(1).max(100), reason: z.string().max(500).optional(), idempotencyKey: zId }))
      .output(z.object({ killSwitchId: zId, stoppedRuns: z.number().int() })),
    // Owner (R3, fresh MFA): turns a kill switch off again.
    release: oc.input(z.object({ id: zId, idempotencyKey: zId })).output(z.object({ ok: z.literal(true) })),
  },
  // The AI budget meter (#2382). Raising a budget is agents.setBudget: R3, owner only, a fresh second factor.
  ai: {
    // Every member: where the tightest org or module budget stands (the small meter beside Vy's panels).
    meter: oc.input(z.object({ module: z.string().max(40).optional() })).output(zAiMeter),
    // Owners and admins: this month's use by feature and by agent.
    usage: oc.output(zAiUsageReport),
  },
  // Work given to positions, held by members or agents (ADR-0029). Every member reads; owners, admins and members
  // create, comment and change status.
  tasks: {
    list: oc
      .input(
        z.object({
          positionId: zId.optional(),
          mine: z.boolean().optional(),
          status: z.array(zTaskStatus).max(6).optional(),
          filters: zFilterAstShape.optional(),
          sort: zSavedViewSortShape.nullable().optional(),
        }),
      )
      .output(z.array(zTask)),
    get: oc.input(z.object({ id: zId })).output(zTaskDetail),
    create: oc
      .input(
        z.object({
          title: z.string().trim().min(1).max(300),
          description: z.string().max(10000).optional(),
          assigneePositionId: zId.nullable(),
          due: z.iso.datetime().optional(),
          checklist: zTaskChecklist.optional(),
          // Optional proposal link verified server-side under RLS so Reply-to-task on a standalone proposal
          // creates a deterministic review task when AI is off (#13279).
          proposalId: zId.optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ taskId: zId })),
    update: oc
      .input(
        z.object({
          id: zId,
          title: z.string().trim().min(1).max(300).optional(),
          description: z.string().max(10000).nullable().optional(),
          assigneePositionId: zId.nullable().optional(),
          due: z.iso.datetime().nullable().optional(),
          checklist: zTaskChecklist.optional(),
          expectedRevision: z.number().int().positive().optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ taskId: zId, revision: z.number().int().positive().optional() })),
    comment: oc
      .input(
        z.object({
          id: zId,
          body: z.string().trim().min(1).max(10000),
          mentionedUserIds: z.array(zId).max(TASK_COMMENT_MENTIONS_MAX).optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ commentId: zId })),
    setStatus: oc.input(z.object({ id: zId, status: zTaskStatus, idempotencyKey: zId })).output(z.object({ taskId: zId, status: zTaskStatus })),
  },
};
