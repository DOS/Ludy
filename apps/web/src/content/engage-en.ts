// SPDX-License-Identifier: AGPL-3.0-only
// English copy of the Ludy Engage page (/en/engage), in the shape of engage-vi.ts.
// Example company names stay in Vietnamese (Gạo Sạch Mekong and its sample customers).
import type { EngageCopy } from './engage-vi';
import { N } from './roster';

export const engageEn: EngageCopy = {
  appName: 'Ludy Engage',
  meta: {
    title: 'Ludy Engage: inbox, CRM and marketing in one app',
    description:
      'Ludy Engage brings customer messages, CRM contacts, companies, deals, booking pages, social scheduling, ad tracking and reports together on one shared customer list.',
  },
  ogTitle: 'Inbox, CRM and marketing in one app.',
  crumbLabel: 'Breadcrumb',
  hero: {
    title: 'Customer inbox, CRM and marketing in one flow.',
    lead: `Bring messages, contacts, deals, bookings and posts into one workspace. ${N.sales} supports sales, ${N.marketing} drafts posts and you approve.`,
    primary: 'Start free trial',
    secondary: 'Self-host for free',
    note: 'Start free on Ludy Cloud with zero setup, or self-host open source under AGPL-3.0.',
  },
  how: {
    title: 'From first message to closed deal and report',
    lead: 'Ready for small sales and marketing teams out of the box, even with AI off.',
    steps: [
      { name: 'Receive', body: `Customer messages arrive in the shared Inbox. ${N.sales} detects intent and drafts a reply for review.`, outcome: 'In the Inbox', tone: 'accent' },
      { name: 'Capture & book', body: 'Link threads to contacts, open a deal or let customers pick an open slot on your booking page.', outcome: 'Synced to CRM', tone: 'neutral' },
      { name: 'Close deals', body: 'Move opportunities across pipeline stages from Quote and Negotiation through Won or Lost.', outcome: 'Won or Lost', tone: 'ok' },
      { name: 'Publish & measure', body: 'Schedule posts with clear human approval, monitor ad spend and review performance in Reports.', outcome: 'Measured', tone: 'ok' },
    ],
  },
  groups: {
    title: 'What Ludy Engage does today',
    lead: 'Five connected workflows: Shared Inbox, CRM, Bookings, Marketing and Reports on one customer database.',
    items: [
      {
        id: 'inbox',
        title: 'Shared inbox for customer support',
        lead: 'Manage Zalo OA customer messages together so replies stay fast, clear and never duplicated.',
        points: [
          'Organize threads across New, Pending and Done; filter by channel, owner, intent and fast search',
          'Assign owners, add internal notes, reuse saved replies and see live typing collision warnings',
          'Link conversations to contact records with full history and role-based private message access',
        ],
      },
      {
        id: 'crm',
        title: 'CRM: contacts, companies and deal pipeline',
        lead: 'One customer directory shared directly with Ludy Finance plus a drag-and-drop deal board.',
        points: [
          'Contacts and companies sync directly with Ludy Finance invoicing so you never re-enter details',
          'Import from Excel (.xlsx) or CSV with a line-by-line preview of new, duplicate and invalid rows',
          'Customize pipeline stages with card counts, deal totals, expected close dates and saved views',
        ],
      },
      {
        id: 'bookings',
        title: 'Self-service customer booking pages',
        lead: 'Let customers pick open time slots on a public page in their own timezone with zero login.',
        points: [
          'Create individual or team booking types respecting working hours, holidays and team availability',
          'Two-way Google Calendar sync: block busy times without reading private titles and write new bookings',
          'Send confirmation emails, 24h and 1h reminders and log every booking on the contact timeline',
        ],
      },
      {
        id: 'marketing',
        title: 'Marketing: post scheduling and ad tracking',
        lead: 'Draft once for multiple channels, approve before publishing and track ad results in one place.',
        points: [
          'Schedule posts for Facebook, Instagram, Threads, TikTok, YouTube, LinkedIn, X and Zalo OA',
          'Run multi-step approval workflows with login-free client review links and shareable reports',
          'Track Facebook and Instagram ad spend, impressions and clicks and reconcile with Ludy Finance',
        ],
      },
      {
        id: 'reports',
        title: 'Unified reports across every channel',
        lead: 'Review inbox responsiveness, sales pipeline, social reach and ad spend on one clean screen.',
        points: [
          'Inbox metrics for New, Pending, Done and unread conversations to track response speed',
          'Sales funnel totals by stage: open pipeline value, win rate and 30-day closed revenue',
          'Social engagement and ad spend compared with the prior period, linked straight to detail views',
        ],
      },
    ],
  },
  soon: {
    title: 'Coming soon',
    lead: 'Additional inbox channels and direct campaign launching are next.',
    label: 'Coming soon',
    items: [
      { title: 'Facebook and Instagram in the Shared Inbox', body: 'Bring direct messages and comments from Facebook and Instagram into the same team inbox.' },
      { title: 'Customer email in the Shared Inbox', body: 'Receive and reply to customer emails alongside Zalo threads and CRM history.' },
      { title: 'Launch ad campaigns from Ludy', body: 'Create campaigns with hard spend caps, an instant stop switch and human approval on spend.' },
    ],
  },
  coworker: {
    title: `What ${N.sales} and ${N.marketing} do in Ludy Engage`,
    lead: `${N.sales} works Inbox and CRM, ${N.marketing} works Marketing under ${N.gm}. Core features run normally even when AI is turned off.`,
    doesTitle: 'They do',
    does: [
      `${N.sales} detects customer intent, matches contacts and drafts replies in the Inbox`,
      `${N.sales} picks real open time slots and drafts replies with your booking link`,
      `${N.marketing} drafts posts, suggests hashtags, pitches content ideas and summarizes periods`,
    ],
    doesNotTitle: 'They do not',
    doesNot: [
      'Send customer messages, book meetings or send emails without your review',
      'Publish posts to any channel before a person approves',
      'Spend ad money or modify contacts and deals automatically',
    ],
  },
  pricing: {
    id: 'pricing',
    title: 'Transparent Ads management pricing',
    lead: 'Know exact Ludy Engage Ads management fees before connecting ad accounts, or self-host at 0 VND forever.',
    cloud: {
      name: 'Ludy Cloud (Ludy Engage Ads)',
      badge: 'Recommended',
      price: '0 VND up to 5M/month',
      body: '0 VND on the first 5,000,000 VND/month of ad spend launched via Ludy, 3% above that, capped at 5,000,000 VND/month.',
      tiers: [
        { label: 'First 5,000,000 VND/mo', value: '0 VND' },
        { label: 'Spend above 5,000,000 VND', value: '3%' },
        { label: 'Hard cap per org', value: '5,000,000 VND/mo' },
      ],
      items: [
        'Only campaigns launched via Ludy count; external campaigns are excluded',
        `Includes bundled Ads AI usage with ${N.marketing} (copy suggestions, campaign plans, anomaly checks) under a fair-use monthly allowance`,
        'Humans always approve ad spend before launch; billed monthly in arrears after platform settlement on Ludy Cloud',
      ],
      cta: 'Start free trial',
    },
    selfHost: {
      name: 'Self-host (AGPL-3.0)',
      tag: 'AGPL-3.0',
      price: '0 VND forever',
      body: 'Zero ads management fee at any spend level on your own server.',
      items: [
        '0 VND ads management fee forever with no spend cap on your own instance',
        `Bring your own AI keys for ${N.marketing}, or run core workflows with AI switched off`,
        'Full ownership of customer and campaign data on your own server with Docker Compose',
      ],
      cta: 'Self-host guide',
    },
    pilotNote:
      'Pilot note: automatic billing is not yet live during the pilot phase. Ads management fee billing is scheduled to activate on Ludy Cloud (DOS.Me) after legal and tax sign-off.',
  },
  audience: {
    title: 'Who Ludy Engage is for',
    lead: 'Built for small sales, support and marketing teams that want one connected tool.',
    items: [
      {
        title: 'Small business owners',
        body: 'Replace scattered spreadsheets and chat apps with one place for messages, customers, bookings and posts.',
      },
      {
        title: 'Sales and accounting teams',
        body: 'CRM customers are the exact counterparties in Ludy Finance, making invoicing effortless once a deal closes.',
      },
      {
        title: 'Self-hosters',
        body: 'Open source under AGPL-3.0, deployed on your own server so your customer list stays 100% yours.',
      },
    ],
  },
  faq: {
    title: 'Questions about Ludy Engage',
    items: [
      {
        q: 'Where did Ludy CRM go?',
        a: 'Ludy CRM folded into Ludy Engage. Contacts, companies, deals and bookings now live together under CRM here.',
      },
      {
        q: 'Which channels work in the Shared Inbox?',
        a: 'Zalo OA direct messages work in the shared inbox today. Facebook, Instagram and customer email are coming soon.',
      },
      {
        q: 'Does AI reply to customers or publish posts automatically?',
        a: `No. ${N.sales} and ${N.marketing} only draft suggestions for your approval. Core workflows run normally with AI switched off.`,
      },
      {
        q: 'Can I launch ad campaigns from Ludy yet?',
        a: 'Today Ludy tracks Facebook and Instagram ad spend and results. Campaign creation with spend caps and human approval is coming soon.',
      },
      {
        q: 'Do contacts sync with Ludy Finance?',
        a: 'Yes. Contacts and companies share the same directory with Ludy Finance, so customer details stay aligned for invoicing.',
      },
      {
        q: 'How is the Ludy Engage Ads management fee calculated?',
        a: 'On Ludy Cloud: 0 VND on the first 5,000,000 VND/month launched via Ludy, 3% above that, capped at 5,000,000 VND/month (external campaigns excluded). Self-host under AGPL-3.0 is always 0 VND.',
      },
    ],
  },
  cta: {
    title: 'Connect your inbox and CRM on Ludy Engage',
    body: 'Create a free Ludy Cloud trial in a minute, or self-host the open-source stack with Docker Compose.',
    primary: 'Start free trial',
    secondary: 'See how to self-host',
  },
  fragments: {
    sample: 'Example data',
    menu: {
      label: 'Ludy Engage overview: sales funnel, inbox and four app areas',
      groups: [
        { name: 'Inbox', items: ['Conversations'] },
        { name: 'CRM', items: ['Contacts', 'Companies', 'Deals', 'Bookings'] },
        { name: 'Marketing', items: ['Posts', 'Ads'] },
        { name: 'Reports', items: ['Reports'] },
      ],
    },
    inbox: {
      label: 'Inbox of Gạo Sạch Mekong',
      tabs: ['New', 'Pending', 'Done'],
      channel: 'Zalo OA',
      intentLabel: 'Suggestion',
      rows: [
        { who: 'Nhà hàng Sen Vàng', preview: 'Asking price for 10 tons of ST25 rice', state: 'New', tone: 'accent', intent: 'Order or quote' },
        { who: 'Cửa hàng Bình An', preview: 'Can we visit the warehouse to check samples?', state: 'Pending', tone: 'neutral', intent: 'Booking request' },
        { who: 'Đại lý Phương Nam', preview: 'Thanks, shipment received in full', state: 'Done', tone: 'ok', intent: '' },
      ],
    },
    board: {
      label: 'Deal board by stage for Gạo Sạch Mekong',
      closeOn: 'Expected close',
      cards: 'deals',
      empty: 'No deals yet',
      stages: [
        { name: 'New', tone: 'neutral', sum: '₫18,000,000', deals: [{ title: 'Fragrant rice for restaurant', party: 'Nhà hàng Sen Vàng', amount: '₫18,000,000', close: '30/11/2026' }] },
        {
          name: 'Contacted',
          tone: 'neutral',
          sum: '₫292,000,000',
          deals: [
            { title: 'ST25 rice, 10 tons', party: 'Đại lý Phương Nam', amount: '₫250,000,000', close: '15/11/2026' },
            { title: 'Weekly rice delivery', party: 'Cửa hàng Bình An', amount: '₫42,000,000', close: '20/11/2026' },
          ],
        },
        { name: 'Quote', tone: 'neutral', sum: '₫120,000,000', deals: [{ title: 'Winter wholesale rice', party: 'Cửa hàng Hoa Mai', amount: '₫120,000,000', close: '10/11/2026' }] },
        { name: 'Negotiation', tone: 'neutral', sum: '₫480,000,000', deals: [{ title: 'Q4 supply contract', party: 'Công ty Thực phẩm An Phát', amount: '₫480,000,000', close: '05/11/2026' }] },
        { name: 'Won', tone: 'ok', sum: '₫96,000,000', deals: [{ title: 'ST25 rice October batch', party: 'Đại lý Phương Nam', amount: '₫96,000,000', close: '12/10/2026' }] },
        { name: 'Lost', tone: 'neutral', sum: '₫0', deals: [] },
      ],
    },
    posts: {
      label: 'Post calendar for Gạo Sạch Mekong',
      approval: 'Every post requires human approval before publishing',
    },
    reports: {
      label: 'Reports for Gạo Sạch Mekong',
      tabs: ['Inbox', 'Sales', 'Posts', 'Ads'],
      current: 1,
      title: 'Sales: deals by stage',
      head: ['Stage', 'Deals', 'Total'],
      rows: [
        { stage: 'New', count: '1', sum: '₫18,000,000' },
        { stage: 'Contacted', count: '2', sum: '₫292,000,000' },
        { stage: 'Quote', count: '1', sum: '₫120,000,000' },
        { stage: 'Negotiation', count: '1', sum: '₫480,000,000' },
      ],
      openLabel: 'Open',
      open: '5 deals, ₫910,000,000',
      wonLabel: 'Won in last 30 days',
      won: '1 deal, ₫96,000,000',
      readOnly: 'Read-only report. Open Deals to update stages.',
    },
  },
};
