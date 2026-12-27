// SPDX-License-Identifier: AGPL-3.0-only
// Global English positioning copy for ludy.so (AI-native Business OS for solo founders
// and small businesses worldwide: operational apps + Vy at signup, with non-VND
// book-currency Core Multi-Currency Finance rolling out next under #11177).
import type { Edition } from '../lib/edition';
import type { Lang } from '../lib/language';
import { accountingEn } from './accounting-en';
import { accountingVi, type AccountingCopy } from './accounting-vi';
import { en } from './en';
import { N } from './roster';
import { vi, type Dictionary } from './vi';

export const globalEn: Dictionary = {
  ...en,
  meta: {
    title: 'Ludy: the AI-native Business OS for solo founders and small businesses worldwide',
    description: `${N.gm} coordinates your AI coworkers across CRM, Marketing, Teamwork, HR and eSign at signup, with multi-currency non-VND book-currency Finance rolling out next. Start free on Ludy Cloud or self-host under AGPL-3.0.`,
  },
  nav: {
    ...en.nav,
    mega: {
      ...en.nav.mega,
      subtitle: 'Teamwork, CRM, marketing, HR, eSign, messenger, analytics and Ludy AI live at signup; non-VND book-currency Finance is rolling out next.',
    },
  },
  hero: {
    ...en.hero,
    eyebrow: 'Built for solo founders and small businesses worldwide',
    tagline: `AI-native Business OS with all operational apps and ${N.gm} ready at signup, plus multi-currency Finance rolling out next.`,
  },
  appCards: {
    ...en.appCards,
    apps: en.appCards.apps.map((app) =>
      app.key === 'finance'
        ? {
            ...app,
            short: 'Core Multi-Currency Finance: double-entry ledgers and bank sync (non-VND book currency rolling out next).',
            bullets: [
              'VND-ledger books are live today; multi-currency non-VND book-currency Finance is rolling out next.',
              'Reconcile bank accounts, manage AR/AP and post double-entry ledgers only on approval.',
            ],
          }
        : app,
    ),
    previews: {
      ...en.appCards.previews,
      marketing: {
        ...en.appCards.previews.marketing,
        postMeta: 'Facebook, Instagram, TikTok, LinkedIn',
      },
    },
  },
  modules: {
    ...en.modules,
    finance: {
      ...en.modules.finance,
      body: 'Core Multi-Currency Finance for solo founders and small businesses: purchase and sales invoices, double-entry general journal and ledgers, draft financial statements, bank statements imported from Excel or CSV, fixed assets and monthly period locks. Non-VND book-currency Finance is rolling out next.',
      points: [
        `Operational apps (CRM, Marketing, Teamwork, HR, eSign) and ${N.gm} unlock immediately at signup; non-VND book-currency Finance is rolling out next`,
        'Double-entry general journal, AR/AP ledgers and draft financial statements from one source',
        'Import bank statements from Excel or CSV, reconcile cash flow and lock closed months',
        'Export clean Excel journals, ledgers and yearly archive packages anytime',
      ],
      soon: 'Non-VND book-currency Finance, live bank feed connections and direct accounting integrations',
    },
    crm: {
      ...en.modules.crm,
      points: [
        'Shared team inbox for customer messages and social comments across channels',
        'Contacts and companies shared with Ludy Finance, deal pipeline board and public booking pages',
      ],
    },
    marketing: {
      ...en.modules.marketing,
      points: [
        'Schedule posts across Facebook, Instagram, TikTok and LinkedIn with human approval',
        'Track Meta, Google and TikTok ad performance, Email Marketing and unified reports',
      ],
    },
    sign: {
      ...en.modules.sign,
      points: [
        'Convert Word (.docx) to A4 PDF cleanly, bundle 1-5 PDF packets and start from 6 SME templates',
        'Place signatures, stamps, one-click page initials, tax formulas and optional AI playbook checks',
        'Send via direct links or QR scan-to-sign with optional email OTP and custom branding',
        'Hand off from CRM quotes and meeting minutes, collect deposits and export audit packages',
      ],
      soon: 'Additional regional digital signature provider connections and e-contract workflows',
    },
  },
  trust: {
    ...en.trust,
    cards: en.trust.cards.map((card) =>
      card.key === 'vn'
        ? {
            ...card,
            title: 'Built for global small teams',
            body: `Global Mode unlocks all operational apps (CRM, Marketing, Teamwork, HR, eSign) and ${N.gm} immediately at signup. Multi-currency non-VND book-currency Finance is rolling out next.`,
          }
        : card,
    ),
  },
  pricing: {
    ...en.pricing,
    platformStrip: {
      ...en.pricing.platformStrip,
      note: `Operational apps and ${N.gm} unlock immediately at signup; non-VND book-currency Ludy Finance is rolling out next.`,
    },
    billing: {
      ...en.pricing.billing,
      pilotNotice: `Pilot notice: automatic billing is not live yet for paid plans, AI coworker add-ons, or top-ups. New accounts created today start free with all operational apps plus Messenger, Analytics, and ${N.gm} within a pilot AI allowance (non-VND book-currency Ludy Finance is rolling out next).`,
    },
    coworkers: {
      ...en.pricing.coworkers,
      items: en.pricing.coworkers.items.map((item) =>
        item.key === 'finance'
          ? {
              ...item,
              summary: 'Reviews payroll variances and Ludy HRM records today; non-VND book-currency Ludy Finance bookkeeping is rolling out next.',
            }
          : item,
      ),
    },
  },
  footer: {
    ...en.footer,
    tagline: 'AI-native Business OS for solo founders and small businesses worldwide. Open source under AGPL-3.0.',
  },
};

export const accountingGlobalEn: AccountingCopy = {
  ...accountingEn,
  meta: {
    title: 'Ludy Finance: Core Multi-Currency Finance drafted by AI, posted only on approval',
    description:
      `Ludy Finance drafts double-entry books with fixed rules and 2FA approval. Global Mode unlocks all operational apps and ${N.gm} at signup; non-VND book-currency Finance is rolling out next.`,
  },
  hero: {
    ...accountingEn.hero,
    title: 'Double-entry books drafted cleanly. You approve before posting.',
    lead: `Core Multi-Currency Finance for solo founders and small teams. Global Mode unlocks operational apps and ${N.gm} at signup; non-VND book-currency Finance is rolling out next.`,
  },
  how: {
    ...accountingEn.how,
    steps: [
      accountingEn.how.steps[0]!,
      accountingEn.how.steps[1]!,
      {
        name: 'Draft',
        body: 'A balanced double-entry journal lands in Pending approval with clear reasons, remembering each vendor account.',
        outcome: 'Not posted yet',
        tone: 'accent',
      },
      accountingEn.how.steps[3]!,
    ],
  },
  groups: {
    ...accountingEn.groups,
    lead: 'Invoices, expenses, bank statements, AR/AP, statements and period close. Non-VND book-currency Finance is rolling out next.',
    items: [
      accountingEn.groups.items[0]!,
      {
        ...accountingEn.groups.items[1]!,
        lead: 'Manage customers, vendors, items, receivables and double-entry journal entries on one shared ledger.',
      },
      {
        id: 'tax',
        title: 'Multi-currency roadmap, tax tracking and invoice reconciliation',
        lead: 'Compute sales and input tax from your ledger and follow deadlines. Non-VND book-currency support is rolling out next.',
        points: [
          'Record invoices and expenses with deterministic tax summaries; non-VND book-currency Finance is rolling out next',
          'Highlight missing numbers in your sales invoice sequence before closing a period',
          'Follow per-company filing deadlines and request missing vendor invoices early',
        ],
      },
      {
        id: 'books',
        title: 'Ledgers, bank statements, period locks and exports',
        lead: 'General journal, ledgers, cash vouchers, fixed assets, depreciation and monthly locks from one source.',
        points: [
          'Import bank statements from Excel or CSV, record vouchers, fixed assets and opening balances',
          'Lock months in order, run year-end closing with 2FA and build yearly archive packages',
          'Export general journals, ledgers, trial balances and financial statements to Excel or CSV',
        ],
      },
    ],
  },
  soon: {
    ...accountingEn.soon!,
    items: [
      {
        title: 'Non-VND book-currency Finance and export presets',
        body: 'Non-VND book-currency ledgers are rolling out next. Today you export clean Excel and CSV journals, ledgers and statements anytime.',
      },
      accountingEn.soon!.items[1]!,
      accountingEn.soon!.items[2]!,
    ],
  },
  audience: {
    ...accountingEn.audience,
    items: [
      accountingEn.audience.items[0]!,
      {
        title: 'Accountants and firms',
        body: 'Approve monthly documents from the keyboard, manage multiple companies with separate calendars and export clean Excel ledgers.',
      },
      accountingEn.audience.items[2]!,
    ],
  },
  faq: {
    ...accountingEn.faq,
    items: [
      accountingEn.faq.items[0]!,
      {
        q: 'Does Ludy file tax returns automatically?',
        a: 'No. Ludy computes tax summaries from your posted double-entry books so you or your accountant can review and file.',
      },
      accountingEn.faq.items[2]!,
      {
        q: 'When is non-VND book-currency Finance available?',
        a: `Global Mode unlocks all operational apps and ${N.gm} immediately at signup. Multi-currency non-VND book-currency Finance is rolling out next, while VND books and Excel/CSV ledger exports work today.`,
      },
      accountingEn.faq.items[4]!,
    ],
  },
  fragments: {
    ...accountingEn.fragments,
    hero: {
      ...accountingEn.fragments.hero,
      entryTitle: 'Proposed journal entry',
    },
    tax: {
      ...accountingEn.fragments.tax,
      returnTitle: 'Tax summary, Q4/2026',
      returnFile: 'Export summary CSV',
      returnNote: 'Pre-filled from posted double-entry books for your final review.',
    },
    books: {
      ...accountingEn.fragments.books,
      close: [
        { name: 'Year-end income close', state: 'Approved with 2FA', tone: 'ok' },
        accountingEn.fragments.books.close[1]!,
        accountingEn.fragments.books.close[2]!,
      ],
      exports: [
        { name: 'Multi-currency ledger', body: 'Invoices, bills, receipts and payments', format: 'Excel' },
        accountingEn.fragments.books.exports[1]!,
        { name: 'Tax summary report', body: 'Computed from posted double-entry books', format: 'CSV' },
        accountingEn.fragments.books.exports[3]!,
      ],
      draftNote: 'Export draft balance sheet and income statements anytime.',
    },
  },
};

export function getDictionary(lang: Lang, edition: Edition = 'vn'): Dictionary {
  if (lang === 'vi') return vi;
  return edition === 'global' ? globalEn : en;
}

export function getAccountingCopy(lang: Lang, edition: Edition = 'vn'): AccountingCopy {
  if (lang === 'vi') return accountingVi;
  return edition === 'global' ? accountingGlobalEn : accountingEn;
}
