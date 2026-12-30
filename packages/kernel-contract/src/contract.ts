// SPDX-License-Identifier: AGPL-3.0-only
import { coreContractParts } from './contract-core.ts';
import { crmContract, hrContract } from './contract-crm-hr.ts';
import { meetingsContract, notesContract } from './contract-meetings-notes.ts';
import { socialContract } from './contract-social.ts';
import { financeContractParts } from './contract-finance.ts';
import { adsContract, emailContract, projectsContract } from './contract-ads-projects-sign.ts';
import { signContract } from './contract-sign.ts';
import { analyticsContract } from './contract-analytics.ts';
import { messengerContract } from './contract-messenger.ts';
import { mailContract } from './contract-mail.ts';
import { inboxContractParts } from './contract-inbox.ts';
import { automationFlowsContract } from './automation-flows.ts';
import { mailHostedContract } from './contract-mail-hosted.ts';

export { zProposalPolicy } from './contract-core.ts';

// An AI draft from the post's photos (#1191): 1 to AI_DRAFT_IMAGES_MAX of the org's Social images (SOCIAL_PHOTO_TYPES), each
// of at most AI_IMAGE_MAX_BYTES, as the writer in @ludy/agent takes them (DRAFT_IMAGES_MAX, ALT_TEXT_IMAGE_MAX_BYTES).
export { AI_DRAFT_IMAGES_MAX, AI_IMAGE_MAX_BYTES } from './contract-social.ts';

// The org for org-scoped procedures comes from the `x-ludy-org` header (slug), never from input.
export type ContractRouter = {
  financeDocumentRequests: typeof financeContractParts.documentRequests;
  financeBalanceConfirmations: typeof financeContractParts.balanceConfirmations;
  financePeriodReview: typeof financeContractParts.periodReview;
  me: typeof coreContractParts.me;
  today: typeof coreContractParts.today;
  overview: typeof coreContractParts.overview;
  navPrefs: typeof coreContractParts.navPrefs;
  org: typeof coreContractParts.org;
  legalEntities: typeof coreContractParts.legalEntities;
  calendar: typeof coreContractParts.calendar;
  meetingPlatform: typeof coreContractParts.meetingPlatform;
  taxRegistry: typeof coreContractParts.taxRegistry;
  invites: typeof coreContractParts.invites;
  sessions: typeof coreContractParts.sessions;
  mcp: typeof coreContractParts.mcp;
  extension: typeof coreContractParts.extension;
  channels: typeof coreContractParts.channels;
  externalMcp: typeof coreContractParts.externalMcp;
  vy: typeof coreContractParts.vy;
  crm: typeof crmContract;
  hr: typeof hrContract;
  notes: typeof notesContract;
  meetings: typeof meetingsContract;
  social: typeof socialContract;
  inbox: typeof inboxContractParts.inbox;
  inbound: typeof inboxContractParts.inbound;
  files: typeof inboxContractParts.files;
  parties: typeof inboxContractParts.parties;
  documents: typeof inboxContractParts.documents;
  notifications: typeof inboxContractParts.notifications;
  savedViews: typeof inboxContractParts.savedViews;
  conversations: typeof inboxContractParts.conversations;
  search: typeof inboxContractParts.search;
  adInvoicePosting: typeof financeContractParts.adInvoicePosting;
  journalVoucher: typeof financeContractParts.journalVoucher;
  journal: typeof financeContractParts.journal;
  vouchers: typeof financeContractParts.vouchers;
  openingBalance: typeof financeContractParts.openingBalance;
  openingInvoice: typeof financeContractParts.openingInvoice;
  accounts: typeof financeContractParts.accounts;
  misaGoodsCodes: typeof financeContractParts.misaGoodsCodes;
  bankPartyRules: typeof financeContractParts.bankPartyRules;
  bankAccountRules: typeof financeContractParts.bankAccountRules;
  household: typeof financeContractParts.household;
  supplierBank: typeof financeContractParts.supplierBank;
  supplierPayment: typeof financeContractParts.supplierPayment;
  disbursement: typeof financeContractParts.disbursement;
  paymentCollection: typeof financeContractParts.paymentCollection;
  paymentReminders: typeof financeContractParts.paymentReminders;
  einvoice: typeof financeContractParts.einvoice;
  originals: typeof financeContractParts.originals;
  marketplace: typeof financeContractParts.marketplace;
  misaAmis: typeof financeContractParts.misaAmis;
  stock: typeof financeContractParts.stock;
  accountRules: typeof financeContractParts.accountRules;
  vat: typeof financeContractParts.vat;
  portalList: typeof financeContractParts.portalList;
  portalSync: typeof financeContractParts.portalSync;
  missingInvoices: typeof financeContractParts.missingInvoices;
  cashCount: typeof financeContractParts.cashCount;
  financeCashForecast: typeof financeContractParts.financeCashForecast;
  financeAskBooks: typeof financeContractParts.financeAskBooks;
  financeBooksHealth: typeof financeContractParts.financeBooksHealth;
  financeOverview: typeof financeContractParts.financeOverview;
  financeWorkbench: typeof financeContractParts.financeWorkbench;
  financeRiskControl: typeof financeContractParts.financeRiskControl;
  financeRecovery: typeof financeContractParts.financeRecovery;
  advanceRequests: typeof financeContractParts.advanceRequests;
  expenseClaims: typeof financeContractParts.expenseClaims;
  financeHomeMoney: typeof financeContractParts.financeHomeMoney;
  financeMonthClose: typeof financeContractParts.financeMonthClose;
  financeCloseAutopilot: typeof financeContractParts.financeCloseAutopilot;
  financeVyLy: typeof financeContractParts.financeVyLy;
  financeCfoFlash: typeof financeContractParts.financeCfoFlash;
  financeCloseIntelligence: typeof financeContractParts.financeCloseIntelligence;
  financeClosingDossier: typeof financeContractParts.financeClosingDossier;
  financeExpenseCatRules: typeof financeContractParts.financeExpenseCatRules;
  financeMonthEnd: typeof financeContractParts.financeMonthEnd;
  financeCustoms: typeof financeContractParts.financeCustoms;
  financeHtkkDraft: typeof financeContractParts.financeHtkkDraft;
  financePeriodic: typeof financeContractParts.financePeriodic;
  financeCosting: typeof financeContractParts.financeCosting;
  financeWorkingCapital: typeof financeContractParts.financeWorkingCapital;
  financeInventoryHealth: typeof financeContractParts.financeInventoryHealth;
  financeYearEnd: typeof financeContractParts.financeYearEnd;
  financeBadDebtProvision: typeof financeContractParts.financeBadDebtProvision;
  financeFxRevaluation: typeof financeContractParts.financeFxRevaluation;
  financeFxRates: typeof financeContractParts.financeFxRates;
  financeExpenseVariance: typeof financeContractParts.financeExpenseVariance;
  financeExpenseBudgets: typeof financeContractParts.financeExpenseBudgets;
  financeUnusualEntries: typeof financeContractParts.financeUnusualEntries;
  financeQuarterSummary: typeof financeContractParts.financeQuarterSummary;
  financeCitEstimate: typeof financeContractParts.financeCitEstimate;
  financeTax: typeof financeContractParts.financeTax;
  financeReceivableReview: typeof financeContractParts.financeReceivableReview;
  financeSalesOrders: typeof financeContractParts.financeSalesOrders;
  financeStaffAdvances: typeof financeContractParts.financeStaffAdvances;
  financeDebtOffset: typeof financeContractParts.financeDebtOffset;
  financeIntake: typeof financeContractParts.financeIntake;
  financeLy: typeof financeContractParts.financeLy;
  ledger: typeof financeContractParts.ledger;
  bookEntities: typeof financeContractParts.bookEntities;
  periodLock: typeof financeContractParts.periodLock;
  booksRegime: typeof financeContractParts.booksRegime;
  tt58: typeof financeContractParts.tt58;
  fixedAssets: typeof financeContractParts.fixedAssets;
  yearArchive: typeof financeContractParts.yearArchive;
  periodArchive: typeof financeContractParts.periodArchive;
  bank: typeof financeContractParts.bank;
  bankFeeds: typeof financeContractParts.bankFeeds;
  bankAccountNumbers: typeof financeContractParts.bankAccountNumbers;
  exportTemplates: typeof financeContractParts.exportTemplates;
  financeMisaCatalog: typeof financeContractParts.financeMisaCatalog;
  integrationProbes: typeof financeContractParts.integrationProbes;
  financePartnerConnect: typeof financeContractParts.financePartnerConnect;
  financeEinvoicePull: typeof financeContractParts.financeEinvoicePull;
  financeEinvoiceLifecycle: typeof financeContractParts.financeEinvoiceLifecycle;
  ads: typeof adsContract;
  email: typeof emailContract;
  chart: typeof inboxContractParts.chart;
  agents: typeof inboxContractParts.agents;
  ai: typeof inboxContractParts.ai;
  tasks: typeof inboxContractParts.tasks;
  projects: typeof projectsContract;
  sign: typeof signContract;
  analytics: typeof analyticsContract;
  messenger: typeof messengerContract;
  mail: typeof mailContract;
  mailHosted: typeof mailHostedContract;
  flows: typeof automationFlowsContract;
};

export const contract: ContractRouter = {
  me: coreContractParts.me,
  today: coreContractParts.today,
  overview: coreContractParts.overview,
  navPrefs: coreContractParts.navPrefs,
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
  externalMcp: coreContractParts.externalMcp,
  vy: coreContractParts.vy,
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
  financeDocumentRequests: financeContractParts.documentRequests,
  financeBalanceConfirmations: financeContractParts.balanceConfirmations,
  financePeriodReview: financeContractParts.periodReview,
  adInvoicePosting: financeContractParts.adInvoicePosting,
  journalVoucher: financeContractParts.journalVoucher,
  journal: financeContractParts.journal,
  vouchers: financeContractParts.vouchers,
  openingBalance: financeContractParts.openingBalance,
  openingInvoice: financeContractParts.openingInvoice,
  accounts: financeContractParts.accounts,
  misaGoodsCodes: financeContractParts.misaGoodsCodes,
  bankPartyRules: financeContractParts.bankPartyRules,
  bankAccountRules: financeContractParts.bankAccountRules,
  household: financeContractParts.household,
  supplierBank: financeContractParts.supplierBank,
  supplierPayment: financeContractParts.supplierPayment,
  disbursement: financeContractParts.disbursement,
  paymentCollection: financeContractParts.paymentCollection,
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
  cashCount: financeContractParts.cashCount,
  financeCashForecast: financeContractParts.financeCashForecast,
  financeAskBooks: financeContractParts.financeAskBooks,
  financeBooksHealth: financeContractParts.financeBooksHealth,
  financeOverview: financeContractParts.financeOverview,
  financeWorkbench: financeContractParts.financeWorkbench,
  financeRiskControl: financeContractParts.financeRiskControl,
  financeRecovery: financeContractParts.financeRecovery,
  advanceRequests: financeContractParts.advanceRequests,
  expenseClaims: financeContractParts.expenseClaims,
  financeHomeMoney: financeContractParts.financeHomeMoney,
  financeMonthClose: financeContractParts.financeMonthClose,
  financeCloseAutopilot: financeContractParts.financeCloseAutopilot,
  financeVyLy: financeContractParts.financeVyLy,
  financeCfoFlash: financeContractParts.financeCfoFlash,
  financeCloseIntelligence: financeContractParts.financeCloseIntelligence,
  financeClosingDossier: financeContractParts.financeClosingDossier,
  financeExpenseCatRules: financeContractParts.financeExpenseCatRules,
  financeMonthEnd: financeContractParts.financeMonthEnd,
  financeCustoms: financeContractParts.financeCustoms,
  financeHtkkDraft: financeContractParts.financeHtkkDraft,
  financePeriodic: financeContractParts.financePeriodic,
  financeCosting: financeContractParts.financeCosting,
  financeWorkingCapital: financeContractParts.financeWorkingCapital,
  financeInventoryHealth: financeContractParts.financeInventoryHealth,
  financeYearEnd: financeContractParts.financeYearEnd,
  financeBadDebtProvision: financeContractParts.financeBadDebtProvision,
  financeFxRevaluation: financeContractParts.financeFxRevaluation,
  financeFxRates: financeContractParts.financeFxRates,
  financeExpenseVariance: financeContractParts.financeExpenseVariance,
  financeExpenseBudgets: financeContractParts.financeExpenseBudgets,
  financeUnusualEntries: financeContractParts.financeUnusualEntries,
  financeQuarterSummary: financeContractParts.financeQuarterSummary,
  financeCitEstimate: financeContractParts.financeCitEstimate,
  financeTax: financeContractParts.financeTax,
  financeReceivableReview: financeContractParts.financeReceivableReview,
  financeSalesOrders: financeContractParts.financeSalesOrders,
  financeStaffAdvances: financeContractParts.financeStaffAdvances,
  financeDebtOffset: financeContractParts.financeDebtOffset,
  financeIntake: financeContractParts.financeIntake,
  financeLy: financeContractParts.financeLy,
  ledger: financeContractParts.ledger,
  bookEntities: financeContractParts.bookEntities,
  periodLock: financeContractParts.periodLock,
  booksRegime: financeContractParts.booksRegime,
  tt58: financeContractParts.tt58,
  fixedAssets: financeContractParts.fixedAssets,
  yearArchive: financeContractParts.yearArchive,
  periodArchive: financeContractParts.periodArchive,
  bank: financeContractParts.bank,
  bankFeeds: financeContractParts.bankFeeds,
  bankAccountNumbers: financeContractParts.bankAccountNumbers,
  exportTemplates: financeContractParts.exportTemplates,
  financeMisaCatalog: financeContractParts.financeMisaCatalog,
  integrationProbes: financeContractParts.integrationProbes,
  financePartnerConnect: financeContractParts.financePartnerConnect,
  financeEinvoicePull: financeContractParts.financeEinvoicePull,
  financeEinvoiceLifecycle: financeContractParts.financeEinvoiceLifecycle,
  ads: adsContract,
  email: emailContract,
  chart: inboxContractParts.chart,
  agents: inboxContractParts.agents,
  ai: inboxContractParts.ai,
  tasks: inboxContractParts.tasks,
  projects: projectsContract,
  sign: signContract,
  analytics: analyticsContract,
  messenger: messengerContract,
  mail: mailContract,
  mailHosted: mailHostedContract,
  flows: automationFlowsContract,
};

export type Contract = typeof contract;
