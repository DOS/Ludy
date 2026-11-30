// SPDX-License-Identifier: AGPL-3.0-only
import { coreContractParts } from './contract-core.ts';
import { crmContract, hrContract } from './contract-crm-hr.ts';
import { meetingsContract, notesContract } from './contract-meetings-notes.ts';
import { socialContract } from './contract-social.ts';
import { financeContractParts } from './contract-finance.ts';
import { adsContract, projectsContract, signContract } from './contract-ads-projects-sign.ts';
import { inboxContractParts } from './contract-inbox.ts';

export { zProposalPolicy } from './contract-core.ts';

// An AI draft from the post's photos (#1191): 1 to AI_DRAFT_IMAGES_MAX of the org's Social images (SOCIAL_PHOTO_TYPES), each
// of at most AI_IMAGE_MAX_BYTES, as the writer in @ludy/agent takes them (DRAFT_IMAGES_MAX, ALT_TEXT_IMAGE_MAX_BYTES).
export { AI_DRAFT_IMAGES_MAX, AI_IMAGE_MAX_BYTES } from './contract-social.ts';

// The org for org-scoped procedures comes from the `x-ludy-org` header (slug), never from input.
export const contract = {
  me: coreContractParts.me,
  today: coreContractParts.today,
  overview: coreContractParts.overview,
  org: coreContractParts.org,
  legalEntities: coreContractParts.legalEntities,
  calendar: coreContractParts.calendar,
  meetingPlatform: coreContractParts.meetingPlatform,
  taxRegistry: coreContractParts.taxRegistry,
  invites: coreContractParts.invites,
  sessions: coreContractParts.sessions,
  mcp: coreContractParts.mcp,
  extension: coreContractParts.extension,
  channels: coreContractParts.channels,
  crm: crmContract,
  hr: hrContract,
  notes: notesContract,
  meetings: meetingsContract,
  social: socialContract,
  inbox: inboxContractParts.inbox,
  inbound: inboxContractParts.inbound,
  files: inboxContractParts.files,
  parties: inboxContractParts.parties,
  documents: inboxContractParts.documents,
  notifications: inboxContractParts.notifications,
  savedViews: inboxContractParts.savedViews,
  conversations: inboxContractParts.conversations,
  search: inboxContractParts.search,
  journal: financeContractParts.journal,
  vouchers: financeContractParts.vouchers,
  openingBalance: financeContractParts.openingBalance,
  accounts: financeContractParts.accounts,
  misaGoodsCodes: financeContractParts.misaGoodsCodes,
  bankPartyRules: financeContractParts.bankPartyRules,
  bankAccountRules: financeContractParts.bankAccountRules,
  household: financeContractParts.household,
  supplierBank: financeContractParts.supplierBank,
  supplierPayment: financeContractParts.supplierPayment,
  paymentReminders: financeContractParts.paymentReminders,
  einvoice: financeContractParts.einvoice,
  originals: financeContractParts.originals,
  marketplace: financeContractParts.marketplace,
  misaAmis: financeContractParts.misaAmis,
  stock: financeContractParts.stock,
  accountRules: financeContractParts.accountRules,
  vat: financeContractParts.vat,
  portalList: financeContractParts.portalList,
  portalSync: financeContractParts.portalSync,
  missingInvoices: financeContractParts.missingInvoices,
  financeCashForecast: financeContractParts.financeCashForecast,
  financeAskBooks: financeContractParts.financeAskBooks,
  financeOverview: financeContractParts.financeOverview,
  financeHomeMoney: financeContractParts.financeHomeMoney,
  financeMonthClose: financeContractParts.financeMonthClose,
  financeYearEnd: financeContractParts.financeYearEnd,
  financeExpenseVariance: financeContractParts.financeExpenseVariance,
  financeUnusualEntries: financeContractParts.financeUnusualEntries,
  financeQuarterSummary: financeContractParts.financeQuarterSummary,
  ledger: financeContractParts.ledger,
  bookEntities: financeContractParts.bookEntities,
  periodLock: financeContractParts.periodLock,
  booksRegime: financeContractParts.booksRegime,
  fixedAssets: financeContractParts.fixedAssets,
  yearArchive: financeContractParts.yearArchive,
  bank: financeContractParts.bank,
  bankFeeds: financeContractParts.bankFeeds,
  bankAccountNumbers: financeContractParts.bankAccountNumbers,
  ads: adsContract,
  chart: inboxContractParts.chart,
  agents: inboxContractParts.agents,
  ai: inboxContractParts.ai,
  tasks: inboxContractParts.tasks,
  projects: projectsContract,
  sign: signContract,
};

export type Contract = typeof contract;
