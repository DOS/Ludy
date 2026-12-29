// SPDX-License-Identifier: AGPL-3.0-only
// English copy of the Ludy Finance page (/en/accounting), in the shape of accounting-vi.ts.
// Example company names, amounts and document numbers stay in Vietnamese (Gạo Sạch Mekong).
import type { AccountingCopy } from './accounting-vi';
import { N } from './roster';

export const accountingEn: AccountingCopy = {
  appName: 'Ludy Finance',
  meta: {
    title: 'Ludy Finance: invoices in, entries drafted, you approve before posting',
    description:
      'Ludy Finance reads e-invoices, checks every number with fixed rules, drafts Circular 133 entries, tracks VAT, locks periods and exports Excel in MISA SME layouts.',
  },
  ogTitle: 'Invoices in, entries drafted. You approve before anything posts.',
  crumbLabel: 'Breadcrumb',
  hero: {
    title: 'Invoices in, entries ready. You approve before posting.',
    lead: 'Read e-invoices, verify numbers with fixed rules and draft Circular 133 entries. Nothing posts until you confirm with two-factor approval.',
    primary: 'Start free trial',
    secondary: 'Self-host for free',
    note: 'Start free on Ludy Cloud with zero setup, or self-host open source under AGPL-3.0.',
  },
  how: {
    title: 'Four steps from invoice to ledger',
    lead: 'Ready out of the box for small businesses, even with AI switched off.',
    steps: [
      { name: 'Receive', body: `Upload XML, PDF, photos, ZIPs or forward invoice emails. ${N.finance} helps read PDFs and photos.`, outcome: 'Received', tone: 'neutral' },
      { name: 'Verify', body: 'Fixed rules check line totals, VAT, tax IDs and duplicates. Any total mismatch blocks approval.', outcome: 'Passed or held', tone: 'ok' },
      { name: 'Draft', body: 'A Circular 133 entry lands in Pending approval with clear reasons, remembering each vendor account.', outcome: 'Not posted yet', tone: 'accent' },
      { name: 'Approve', body: 'Review, adjust an account if needed and confirm with two-factor approval to post and log.', outcome: 'Posted', tone: 'ok' },
    ],
  },
  groups: {
    title: 'What Ludy Finance does today',
    lead: 'Complete SME bookkeeping: documents, sales and purchases, cash vouchers, bank statements, VAT and period close.',
    items: [
      {
        id: 'receive-and-check',
        title: 'Documents: fast intake and strict checks',
        lead: 'Invoices arrive by upload or forwarded email and pass deterministic checks before reaching approval.',
        points: [
          'Read e-invoice XML directly with zero AI; extract structured lines from PDFs and invoice photos',
          'Upload single files, ZIP archives or forward emails to your company invoice inbox',
          'Check totals, VAT rates, digital signatures, tax codes and duplicates; block approval on mismatches',
        ],
      },
      {
        id: 'post-with-control',
        title: 'Sales, Purchases and controlled posting',
        lead: 'Manage customers, vendors, items, receivables and Circular 133 journal entries on one ledger.',
        points: [
          'Approve entries with fresh two-factor confirmation; every change stays in an immutable audit log',
          'Remember accounts per vendor and item; draft overdue receivable reminders for you to review',
          'Link replacement and adjustment invoices to originals; track weighted-average stock per period',
        ],
      },
      {
        id: 'tax',
        title: 'VAT, tax calendar and invoice reconciliation',
        lead: 'Compute input and output VAT from your ledger, spot invoice sequence gaps and track filing due dates.',
        points: [
          'Track monthly or quarterly VAT and export 01/GTGT XML returns directly from posted entries',
          'Highlight missing numbers in your sales invoice sequence before filing',
          'Follow per-company tax deadlines and compare portal lists to request missing vendor invoices',
        ],
      },
      {
        id: 'books',
        title: 'Ledgers, bank statements, period locks and exports',
        lead: 'General journal, ledgers, cash vouchers, fixed assets, depreciation and monthly locks from one source.',
        points: [
          'Import bank statements from Excel or CSV, record vouchers, fixed assets and opening balances',
          'Lock months in order, run year-end closing to 911 and 4212 with 2FA and build yearly archives',
          'Export journals, ledgers, draft B01-DNN and B02-DNN statements and MISA SME Excel templates',
        ],
      },
    ],
  },
  soon: {
    title: 'Coming soon',
    lead: 'Direct automated connections with external providers are next.',
    label: 'Coming soon',
    items: [
      { title: 'Direct tax portal invoice sync', body: 'Today you upload the exported portal Excel file and Ludy reconciles it against your books.' },
      { title: 'Live bank feed connection', body: 'Today you import bank statements from Excel, CSV or forwarded emails.' },
      { title: 'Direct live e-invoice issuance', body: 'Today you draft and manage sales invoices directly inside Ludy Finance.' },
    ],
  },
  coworker: {
    title: `What ${N.finance} does in Ludy Finance`,
    lead: `${N.finance} is your AI CFO coworker coordinated by ${N.gm}. Core accounting runs normally even when AI is turned off.`,
    doesTitle: `${N.finance} does`,
    does: [
      'Reads PDF and photo invoices into structured line items',
      'Places AI-read drafts in Pending approval clearly labelled for human review',
      'Respects monthly AI budgets and stops immediately when Stop AI is pressed',
    ],
    doesNotTitle: `${N.finance} does not`,
    doesNot: [
      'Post to the ledger or approve entries on your behalf',
      'Decide whether numbers match: fixed rules always check the math',
      'Guess accounts silently for unclassified lines',
    ],
  },
  audience: {
    title: 'Who Ludy Finance is for',
    lead: 'One clear set of books for founders, accountants and self-hosters.',
    items: [
      {
        title: 'Small business owners',
        body: 'No accounting background needed. Upload an invoice photo or forward an email, check the summary and approve.',
      },
      {
        title: 'Accountants and firms',
        body: 'Approve monthly documents from the keyboard, manage multiple entities with separate calendars and export to MISA SME.',
      },
      {
        title: 'Self-hosters',
        body: 'Open source under AGPL-3.0, runs with Docker Compose and keeps every invoice and ledger row on your server.',
      },
    ],
  },
  faq: {
    title: 'Questions about Ludy Finance',
    items: [
      {
        q: 'Can I use it without knowing accounting?',
        a: 'Yes. Ludy explains why it suggested each account and flags missing fields. Invite your accountant anytime or export Excel.',
      },
      {
        q: 'Does Ludy file tax returns automatically?',
        a: 'No. Ludy prepares the 01/GTGT XML file from your posted books so you can review and file on the official portal.',
      },
      {
        q: 'Where do payroll and employee records live?',
        a: 'Draft payroll and HR live in Ludy HR (/nhan-su), keeping individual salaries private; aggregate handoff to Ludy Finance opens once final pay-run approval launches.',
      },
      {
        q: 'How does data export to MISA SME?',
        a: 'Ludy exports Excel files matching MISA SME import templates for purchases, sales, receipts and payments.',
      },
      {
        q: 'Where does my accounting data live?',
        a: 'Every company is strictly isolated. You can export journals, ledgers, Excel files and original invoices at any time.',
      },
    ],
  },
  cta: {
    title: 'Try Ludy Finance on your own invoices',
    body: 'Create a free Ludy Cloud trial in a minute, or self-host the open-source stack with Docker Compose.',
    primary: 'Start free trial',
    secondary: 'See how to self-host',
  },
  fragments: {
    sample: 'Example data',
    hero: {
      label: 'Financial overview and a purchase invoice read, checked and drafted into a proposed entry',
      invoiceTitle: 'Invoice as read',
      checksTitle: 'Checked by rules',
      entryTitle: 'Proposed entry, TT133',
      proposal: 'Proposed',
      learned: 'By a learned rule: the same item from this vendor',
      approveNote: 'Enter two-factor code to post',
    },
    intake: {
      title: 'Documents to approve',
      sub: 'Gạo Sạch Mekong',
      sourcesLabel: 'Documents arrive by',
      sources: [
        { label: 'Upload', body: 'XML, PDF, photo or ZIP file' },
        { label: 'Invoice email', body: 'Forward to the company receiving address' },
      ],
      held: {
        party: 'Hợp tác xã Tân Hồng',
        sub: 'Rice purchase slip',
        amount: '₫148,500,000',
        state: 'Held, cannot approve yet',
        failed: 'Line totals do not match the goods total',
        passed: 'Passed: VAT table, tax code, no duplicate',
      },
    },
    posting: {
      ruleTitle: 'Learned rule',
      ruleHead: ['Vendor', 'Item', 'Account'],
      rule: { party: 'Bao Bì Phú Thịnh', item: '5-ply cartons', account: '152', by: 'Approved by Lan at 16:05 on 14/10/2026' },
      unclassifiedTitle: 'Unclassified line',
      unclassified: { item: 'Other service fee', amount: '1,200,000', state: 'Pick an account before posting' },
      replaceTitle: 'Replacement invoice',
      replaceFrom: { name: 'Invoice 00001284', state: 'Voided, entry reversed' },
      replaceTo: { name: 'Invoice 00001301', state: 'Replaces invoice 00001284' },
    },
    tax: {
      calendarTitle: 'Tax calendar',
      calendarSub: 'Gạo Sạch Mekong',
      calendar: [
        { name: 'Provisional CIT, Q3/2026', due: '30/10/2026', note: '', state: 'Due soon', tone: 'warn' },
        { name: 'VAT return, Q3/2026', due: '02/11/2026', note: '31/10 is Saturday', state: 'Pending', tone: 'neutral' },
        { name: 'VAT return, Q2/2026', due: '31/07/2026', note: '', state: 'Filed', tone: 'ok' },
      ],
      dueLabel: 'Due',
      calendarNote: 'Automatic deadline reminders per filing period and entity.',
      returnTitle: '01/GTGT return, Q4/2026',
      returnFile: 'Export return XML',
      returnNote: 'Pre-filled from posted entries for your final review and filing.',
      mailTitle: 'Email asking for missing invoices',
      mailSub: 'Drafted from your uploaded portal list',
      mailSubject: 'Missing purchase invoices for September 2026',
      mailBody: 'Our reconciliation found 2 purchase invoices missing from the books. Please share copies:',
      mailRows: [
        ['Công ty CP Bao Bì Phú Thịnh, invoice 00001297', '₫4,320,000'],
        ['EVN, electricity bill for September', '₫1,946,780'],
      ],
    },
    books: {
      closeTitle: 'Year end 2025',
      closeSub: 'Gạo Sạch Mekong',
      close: [
        { name: 'Close to 911 and 4212', state: 'Approved with 2FA', tone: 'ok' },
        { name: 'Lock all 12 months', state: 'Locked', tone: 'ok' },
        { name: 'Financial-year archive', state: 'Includes original files', tone: 'neutral' },
      ],
      exportsTitle: 'Export files',
      exports: [
        { name: 'MISA SME import layouts', body: 'Purchases, sales, receipts and payments', format: 'Excel' },
        { name: 'General journal, ledger', body: 'For selected period and entity', format: 'Excel' },
        { name: '01/GTGT return', body: 'XML computed from posted books', format: 'XML' },
        { name: 'Fixed assets', body: 'Asset register and monthly depreciation', format: 'Excel' },
      ],
      draftNote: 'Export draft B01-DNN and B02-DNN statements anytime.',
    },
  },
};
