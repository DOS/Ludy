// SPDX-License-Identifier: AGPL-3.0-only
// English copy of the Ludy CRM page (/en/crm), in the shape of crm-vi.ts.
// Example company names stay in Vietnamese (Gạo Sạch Mekong and its sample customers).
import type { CrmCopy } from './crm-vi';
import { N } from './roster';

export const crmEn: CrmCopy = {
  appName: 'Ludy CRM',
  meta: {
    title: 'Ludy CRM: unified inbox, customers, deal pipeline and bookings',
    description:
      `Ludy CRM brings customer messages, social comments, contacts, companies, deal pipelines and booking pages into one workspace. ${N.sales} drafts replies and syncs with Finance.`,
  },
  ogTitle: 'Unified inbox, customers and deal pipeline.',
  crumbLabel: 'Breadcrumb',
  hero: {
    title: 'Unified inbox, customers and deal pipeline.',
    lead: `Bring messages, social comments, customer profiles, deals and bookings into one workspace. ${N.sales} drafts replies, you approve.`,
    primary: 'Start free trial',
    secondary: 'Self-host for free',
    note: 'Start free on Ludy Cloud or self-host open source under AGPL-3.0.',
  },
  how: {
    title: 'From first message to closed deal',
    lead: 'Ready for small sales and support teams out of the box, even with AI off.',
    steps: [
      { name: 'Receive', body: `${N.sales} gathers Zalo OA threads and social comments and drafts a reply for review.`, outcome: 'Shared inbox', tone: 'accent' },
      { name: 'Link profile', body: 'Attach threads to contacts and companies shared with Ludy Finance.', outcome: 'Unified profile', tone: 'neutral' },
      { name: 'Open deals', body: 'Share your self-service booking link and move cards through Quote and Negotiation.', outcome: 'Clear pipeline', tone: 'neutral' },
      { name: 'Close', body: 'Mark deals Won and sync customer details straight to Finance for invoicing.', outcome: 'Deal closed', tone: 'ok' },
    ],
  },
  groups: {
    title: 'What Ludy CRM does today',
    lead: 'Three connected workflows for sales and customer care sharing one live record.',
    items: [
      {
        id: 'inbox',
        title: 'Unified inbox & social comments',
        lead: 'Reply together from one screen with zero duplicate answers or missed leads.',
        points: [
          'Track New, Pending and Done threads with owners and live collision alerts',
          'Link threads and comments to CRM profiles while keeping private messages role-gated',
        ],
      },
      {
        id: 'crm',
        title: 'Customer profiles & deal pipeline',
        lead: 'One customer directory shared with Ludy Finance and a stage-by-stage board.',
        points: [
          'CRM contacts sync directly with Ludy Finance counterparties for invoicing',
          'Import Excel/CSV with row validation and track live totals per stage',
        ],
      },
      {
        id: 'bookings',
        title: 'Self-service booking pages',
        lead: 'Customers pick open slots in their own timezone with zero login.',
        points: [
          'Two-way Google Calendar sync blocks busy times and holidays automatically',
          'Sends confirmations plus 24h and 1h reminders logged to the CRM timeline',
        ],
      },
    ],
  },
  soon: {
    title: 'Coming soon',
    lead: 'More customer channels flowing into the same shared inbox.',
    label: 'Coming soon',
    items: [
      { title: 'Facebook & Instagram in Inbox', body: 'Bring direct messages and comments into the same team inbox.' },
      { title: 'Customer email in Inbox', body: 'Receive and reply to customer emails beside CRM history.' },
    ],
  },
  coworker: {
    title: `What ${N.sales} does in Ludy CRM`,
    lead: `${N.sales} works the Unified Inbox, social comments and CRM under ${N.gm}. Core workflows run normally with AI off.`,
    doesTitle: `${N.sales} does`,
    does: [
      `${N.sales} detects customer intent (quote, booking, support) and drafts ready-to-review replies`,
      `${N.sales} suggests open booking slots and summarizes recent history on the customer profile`,
    ],
    doesNotTitle: `${N.sales} does not`,
    doesNot: [
      'Send messages, post comment replies or confirm bookings without human approval',
      'Modify customer profiles, deal amounts or invoicing details automatically',
    ],
  },
  audience: {
    title: 'Who it is for',
    lead: 'Built for small sales and customer care teams.',
    items: [
      { title: 'Small business owners', body: 'Replace scattered spreadsheets and chat apps with one connected workspace.' },
      { title: 'Sales & accounting teams', body: 'CRM customers match Ludy Finance counterparties so invoicing takes one click.' },
      { title: 'Self-hosters', body: 'Open source under AGPL-3.0, deployed with Docker Compose on your own server.' },
    ],
  },
  faq: {
    title: 'Frequently asked questions',
    items: [
      { q: 'Where did Ludy Engage go?', a: 'Ludy Engage split into two focused apps: Ludy CRM (/crm) for inbox, customers, deals and bookings, and Ludy Marketing (/marketing) for social publishing, ads and Email Marketing.' },
      { q: 'Which channels work in Inbox?', a: 'Zalo OA direct messages work today. Facebook, Instagram and customer email are coming soon.' },
      { q: 'Does AI reply to customers automatically?', a: `No. ${N.sales} only drafts suggestions for your approval. Core tools run normally with AI off.` },
      { q: 'Do contacts sync with Finance?', a: 'Yes. Contacts and companies share the same directory with Ludy Finance.' },
    ],
  },
  cta: {
    title: 'Start with Ludy CRM in one minute',
    body: 'Try free on Ludy Cloud or self-host the open-source stack with Docker Compose.',
    primary: 'Start free trial',
    secondary: 'See how to self-host',
  },
  fragments: {
    sample: 'Example data',
    hero: {
      label: 'Interactive Ludy CRM preview: AI inbox and sales deal pipeline',
      subtitle: 'Inbox · Customers · Pipeline',
      tablistLabel: 'Choose a CRM preview',
      liveHint: 'Try approving below',
      resetLabel: 'Reset',
      tabs: [
        { id: 'inbox', label: 'Inbox & AI' },
        { id: 'pipeline', label: 'CRM Funnel' },
      ],
      inbox: {
        customer: 'Nhà hàng Sen Vàng',
        incoming: 'Quote 10 tons of ST25 rice delivered this week?',
        draftLabel: `Draft by ${N.sales}`,
        sentLabel: 'Approved and sent via Zalo OA',
        intentBadge: 'Quote',
        draftReply: 'Wholesale ST25 for 10 tons is ₫25,000/kg (₫250M), delivered in 48h.',
        guardNote: 'AI drafts, humans approve',
        approveCta: 'Approve & send',
      },
      pipeline: {
        kpiOpenLabel: 'Open pipeline',
        kpiOpenBefore: '₫910M',
        kpiOpenAfter: '₫430M',
        kpiOpenDeltaBefore: '5 deals',
        kpiOpenDeltaAfter: '4 deals',
        kpiWonLabel: '30-day won',
        kpiWonBefore: '₫96M',
        kpiWonAfter: '₫576M',
        kpiWonDeltaBefore: '+6%',
        kpiWonDeltaAfter: '+₫480M',
        kpiReplyLabel: 'Avg reply',
        kpiReplyValue: '4 min',
        funnelTitle: 'Sales funnel',
        funnelSub: 'Q4 2026',
        funnelAria: 'Sales pipeline conversion funnel chart',
        stageLabels: ['New', 'Contacted', 'Quote', 'Negotiation', 'Won'],
        cardHeading: 'Deal ready to close',
        stageBefore: 'Negotiation',
        stageAfter: 'Won',
        dealTitle: 'Q4 supply contract',
        dealParty: 'Công ty Thực phẩm An Phát',
        dealAmount: '₫480M',
        syncHint: 'Syncs directly to Ludy Finance when won',
        syncDone: 'Revenue updated and synced to Finance',
        moveCta: 'Move to Won',
      },
    },
    inbox: {
      label: 'Shared inbox',
      tabs: ['New', 'Pending', 'Done'],
      channel: 'Zalo OA',
      intentLabel: 'Suggestion',
      draftPreview: 'Wholesale ST25 (10 tons): ₫25,000/kg, 48h delivery.',
      crmContext: '3 orders · ₫0 overdue',
      syncedBadge: 'Synced to Finance',
      rows: [
        { who: 'Nhà hàng Sen Vàng', preview: 'Asking price for 10 tons of ST25', state: 'New', tone: 'accent', intent: 'Quote request' },
        { who: 'Cửa hàng Bình An', preview: 'Warehouse visit on Thu?', state: 'Pending', tone: 'neutral', intent: 'Booking' },
        { who: 'Đại lý Phương Nam', preview: 'Thanks, shipment received', state: 'Done', tone: 'ok', intent: '' },
      ],
    },
    board: {
      label: 'Visual sales pipeline for Gạo Sạch Mekong',
      title: 'Sales deal pipeline',
      totalBadge: '5 open',
      barLabel: 'Total pipeline value',
      totalValue: '₫910,000,000',
      legend: ['New · ₫18M', 'Quote · ₫120M', 'Negotiation · ₫480M', 'Won · ₫96M'],
      stages: [
        { name: 'Quote', tone: 'accent', sum: '₫120M', deal: { title: 'Winter wholesale rice', party: 'Cửa hàng Hoa Mai', amount: '₫120M', tag: '60%' } },
        { name: 'Negotiation', tone: 'warn', sum: '₫480M', deal: { title: 'Q4 supply contract', party: 'Công ty Thực phẩm An Phát', amount: '₫480M', tag: '85%' } },
        { name: 'Won', tone: 'ok', sum: '₫96M', deal: { title: 'ST25 Oct batch', party: 'Đại lý Phương Nam', amount: '₫96M', tag: 'Closed' } },
      ],
      syncFrom: 'CRM contacts',
      syncTo: 'Ludy Finance invoices',
    },
    booking: {
      label: 'Self-service booking calendar and Google Calendar sync',
      title: 'Warehouse sample visit',
      timezone: 'GMT+7',
      badge: 'Blocks busy slots',
      monthLabel: 'Nov 2026',
      duration: '30 min',
      weekdays: ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'],
      syncTitle: 'Two-way sync',
      syncStatus: 'Connected',
      confirmedParty: 'Cửa hàng Bình An',
      confirmedTime: 'Thu, 12 Nov · 10:30',
      reminders: ['24h reminder', '1h reminder'],
    },
  },
};
