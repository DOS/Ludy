// SPDX-License-Identifier: AGPL-3.0-only
// English copy of the Ludy eSign page (/en/esign), in the shape of esign-vi.ts.
// Example company names stay Vietnamese only where allowed in test/vietnamese.ts.
import type { EsignCopy } from './esign-vi';
import { N } from './roster';

export const esignEn: EsignCopy = {
  appName: 'Ludy eSign',
  meta: {
    title: 'Ludy eSign: sign via Zalo & QR, collect VietQR deposits',
    description:
      'Sign PDF and Word (.docx) contracts on any phone via Zalo or counter QR, collect 36-bank VietQR deposits, check clauses with AI and export ZIPs.',
  },
  ogTitle: 'Sign via Zalo & QR. Get paid on the spot.',
  crumbLabel: 'Breadcrumb',
  hero: {
    title: 'Sign via Zalo & QR. Get paid on the spot.',
    lead: `Send PDF or Word docs, sign on any phone and collect 36-bank VietQR deposits. ${N.gm} checks clauses; you approve.`,
    primary: 'Start free trial',
    secondary: 'Self-host for free',
    note: 'Start free on Ludy Cloud, or self-host open-source AGPL-3.0.',
  },
  how: {
    title: 'Four steps to a sealed contract',
    lead: 'Dry-run as signer before send; Vietnam business-hours send advisor & .ics work with AI off.',
    steps: [
      { name: 'Pick template or file', body: '9 SME templates, 5 multi-file SME bundles, 1-click duplicate, CRM tax ID autofill.', outcome: 'Packet ready', tone: 'neutral' },
      { name: 'Place fields & approve', body: 'Add multi-party page initials & pre-send readiness (VN phone, 10/13-digit tax ID).', outcome: 'Approved to send', tone: 'accent' },
      { name: 'Send via Zalo or QR', body: 'Zalo PIN, counter kiosk queue, draft autosave & 1-tap restore, missing-field jump.', outcome: 'Sent to signers', tone: 'ok' },
      { name: 'Seal & collect deposit', body: 'VietQR deposit, Q1-Q4 accounting scorecard, handover CSV & printable A4 minutes.', outcome: 'Sealed & archived', tone: 'ok' },
    ],
  },
  groups: {
    title: 'What Ludy eSign does today',
    lead: '3-line pre-sign summary, signed response table/CSV, bulk send roster by branch/status, print/CSV & copy group reminder.',
    items: [
      {
        id: 'templates-and-drafting',
        title: '9 SME templates; save a sent contract as one',
        lead: 'Industry packet presets, 1-tap multi-doc bundle, 1-click acceptance & liquidation, variants.',
        points: [
          'Contract number register: next number, duplicate & gap check, accountant CSV',
          'Signer directory, clone for new counterparty & tidy unused/duplicate templates',
        ],
      },
      {
        id: 'suite-handoffs',
        title: 'Pricing, VietQR follow-up & Finance',
        lead: 'Quote-to-installment presets, VietQR receivables, accountant CSV & quarterly .xlsx/PDF export.',
        points: [
          'Interactive pricing table, 1-click Ludy Projects kickoff & Q1-Q4 A4 handover',
          'Dynamic 36-bank VietQR (per-milestone QR) & 1-click Finance draft invoice',
        ],
      },
      {
        id: 'signing-links-and-ceremony',
        title: 'Guided signing, scheduled queue & QR',
        lead: 'VN scheduled queue (60d): 1/batch reschedule, cancel to draft, send now & copy Zalo heads-up.',
        points: [
          '2-step PDF forms, document checklist, Viewed status & post-seal QR Zalo receipt',
          'Expiring signing links: batch extend +3/+7 days & 1-tap Zalo reminder',
        ],
      },
      {
        id: 'sealing-kyc-and-verify',
        title: 'Seal, print 1-page verification sheet & Vault',
        lead: 'Zero-login public QR verification, status portal & paper-signed contract archive.',
        points: [
          'Signature & stamp photo cleanup; Q1-Q4 folder presets, bulk filing & archive CSV',
          'Partner dossier (dues by currency, CSV & print) & counterparty lineage',
        ],
      },
      {
        id: 'obligations-playbook-and-vy',
        title: 'Renewal calendar, 1-tap Zalo/SMS & playbook',
        lead: 'Conversion pulse, stuck >48h filter, weekly staff digest for Zalo & 1-click renewal addendum.',
        points: [
          'Old-vs-new diff (value, dates, deposit, installments) & filter progress by staff',
          'Recovery queue: declined, expired or voided in 30/90 days, value per currency',
        ],
      },
      {
        id: 'webhooks-mcp-and-api',
        title: 'Signed webhooks, MCP & REST API',
        lead: 'Connect your ERP or external AI with scoped keys and org isolation.',
        points: [
          'Signed HTTPS HMAC webhooks (zero PDFs or HR docs leaked) with 24h key rotation',
          '4 read-only MCP tools and scoped REST API for sealed PDFs and draft creation',
        ],
      },
    ],
  },
  soon: {
    title: 'Coming soon',
    lead: 'Items awaiting partner credentials or legal sign-off.',
    label: 'Coming soon',
    items: [
      {
        title: 'Live Public CA signing (VNPT, Viettel, MISA, PAdES-LTV)',
        body: 'Offline Sandbox PAdES-LTV testing ships today. Live CA activation awaits partner credentials.',
      },
      {
        title: 'Decree 337/2025 labor eContract reporting & VNeID',
        body: 'HR contracts enforce strict access isolation. Ministry sync and VNeID await legal sign-off.',
      },
    ],
  },
  coworker: {
    title: `What ${N.gm} does in Ludy eSign`,
    lead: `${N.gm} is the AI coworker across Ludy, metered in your budget; you confirm every apply, schedule & send. Core workflows work 100% AI off.`,
    doesTitle: `${N.gm} does`,
    does: [
      'Briefs renewals & deposits; checks dry-run logic, tax ID/totals & variant fields',
      '1-tap business-hours slot; copy-only Zalo heads-up, invite, group & handoff drafts',
      'Suggests fields; drafts Projects tasks, payment memos, link nudges & win-back texts',
    ],
    doesNotTitle: `${N.gm} does not`,
    doesNot: [
      'Never sends envelopes/reminders, schedules, approves, creates projects/invoices',
      'Never auto-adds fields, overrides formulas, alters VietQR or edits sealed PDFs',
      'Never runs AI on public signing pages, exposes HR docs or replaces lawyers',
    ],
  },
  audience: {
    title: 'Who Ludy eSign is for',
    lead: 'Simple for solo founders, connected across teams or ready to self-host.',
    items: [
      { title: 'Solo founders & small businesses', body: '9 SME templates, offline printable A5/A4/2-up/4-up QR standees, obligation task reminders & VietQR.' },
      { title: 'Sales, project, finance & HR teams', body: 'Combined multi-installment invoice, completion & speed analytics by staff/template (UTF-8 CSV).' },
      { title: 'Technical teams who self-host', body: 'AGPL-3.0 open source on Docker Compose with signed webhooks, MCP and REST API.' },
    ],
  },
  faq: {
    title: 'Questions about Ludy eSign',
    items: [
      {
        q: 'What legal standing do Ludy eSign signatures have today?',
        a: 'Electronic signatures with SHA-256, zero-login QR or PDF verification under Law 20/2023/QH15. Live public CA (PAdES-LTV) awaits partner activation.',
      },
      {
        q: 'Do signers via Zalo or counter QR need an account?',
        a: 'No. Zalo (PIN) or zero-login customer status portal; sign with VI/EN switch, compact reader (font size & accent-free search), pre-sign review & preview download.',
      },
      {
        q: 'Does everything keep working when AI is switched off?',
        a: 'Yes: scheduled sends re-check content & pre-send approval, fast multi-page PDF, VND approval threshold rules, 1-click handover ZIP & Zalo/email handoff copy.',
      },
      {
        q: 'Does post-sign VietQR hold funds or block signing?',
        a: 'No. Funds go straight to you and QR never blocks signing; teams get Auto VietQR installment reminders, overdue aging queue & 1-tap Zalo/SMS copy.',
      },
    ],
  },
  cta: {
    title: 'Sign contracts faster and collect deposits',
    body: 'Start a free Ludy Cloud trial in a minute, or self-host open source with Docker Compose.',
    primary: 'Start free trial',
    secondary: 'See how to self-host',
  },
  fragments: {
    sample: 'Example data',
    hero: {
      label: 'Interactive Ludy eSign demo: sign, red stamp, counter QR ID and clause check',
      tablistLabel: 'Ludy eSign workflow views',
      docTitle: 'Gạo Sạch Mekong · Q4/2026',
      tabs: [
        { id: 'sign', label: 'Sign & Stamp' },
        { id: 'qr', label: 'Counter QR & ID' },
        { id: 'vy', label: `${N.gm} Clause Check` },
      ],
      sign: {
        statusPending: 'Ready to sign',
        statusSealed: 'Sealed · SHA-256',
        ctaSign: 'Click to sign',
        ctaReset: 'Reset',
        sigZoneHint: 'Click to sign & stamp',
        signerName: 'Tran Thi Hoa',
        stampTop1: 'GAO SACH',
        stampTop2: 'MEKONG',
        stampMid: 'SIGNED',
        vietqrTitle: 'VietQR · 36 banks',
        vietqrAmount: '9,720,000 VND',
        vietqrCode: 'CK-8K2M4P',
        vietqrBadge: '30% deposit',
      },
      qr: {
        kioskTitle: 'Counter QR',
        kioskBadge: 'Scan with phone',
        kioskUrl: 'qr.ludy.vn/quay',
        cccdTitle: 'National ID · Front',
        cccdMask: '********4821',
        gpsBadge: 'GPS cleared',
        otpBadge: 'Zero CAPTCHA',
      },
      vy: {
        badgeReview: `${N.gm} · 5/6`,
        badgePass: `${N.gm} · 6/6`,
        riskBadge: 'Penalty > 8% · Suggested edit',
        appliedBadge: 'Applied · Penalty ≤ 8%',
        riskRule: 'Art. 301: penalty ≤ 8%',
        reviewBadge: '5/6 checks',
        passBadge: '6/6 checks',
        applyBtn: 'Apply edit',
        undoBtn: 'Undo',
        financeBadge: 'Finance handoff · 36 banks',
        vietqrCode: 'CK-8K2M4P',
      },
    },
    templatesAndDrafting: {
      title: 'Word (.docx) → PDF A4, Variants & Dry-run',
      sub: '1-click template variant clone (keeps multi-doc .docx merge vars, roles & conditional/formula fields without touching live direct/hub links) · Preview as Signer/Approver/CC on desktop & 375 px phone (VI/EN): test conditional fields, decimal formulas/pricing & VietQR cards in-browser',
      docxCode: '.docx',
      pdfCode: 'PDF A4',
      vatCode: 'VAT 10%',
      sigBadge: 'Signature',
      stampBadge: 'Red stamp',
      starterKinds: ['Mutual NDA', 'Service', 'Lease', 'Acceptance', 'Liquidation', 'Freelancer'],
    },
    handoffs: {
      title: 'Zalo OA & 36-bank VietQR',
      sub: 'VN hours (.ics) · custom Zalo/Email reminder templates · signer progress auto-pause',
      zaloHeader: 'Zalo OA · Gạo Sạch Mekong',
      zaloLive: 'Active',
      zaloCardTitle: 'Q4/2026 packaging contract',
      zaloCta: 'Tap to sign',
      vietqrTitle: 'VietQR',
      vietqrBanks: '36 banks',
      vietqrCode: 'CK-8K2M4P',
      vietqrBadge: 'Bank match',
    },
    ceremony: {
      title: 'Printed QR standees & 5-min kiosk',
      sub: 'Printable A5/A4/2-up/4-up links · Screen QR rotates 5 min',
      qrBadge: 'Scan QR',
      qrUrl: 'qr.ludy.vn/quay',
      cccdLabel: 'CCCD',
      cccdMask: '********4821',
      gpsBadge: 'GPS cleared',
    },
    sealing: {
      title: 'SHA-256 seal, response table & Q1-Q4 Vault',
      sub: 'QR verify · Bulk paper-signed PDF archive · Folders & Starred · Collected form/pricing responses table & formula-safe UTF-8 CSV across direct link, hub, bulk, template & folder contracts (built-in tax ID & total outlier check)',
      badge: 'SHA-256',
      certCode: 'CS-7F3A-91C2',
      nodes: ['Signed', 'Q1-Q4 folders', 'A4 minutes'],
    },
    obligationsAndPlaybook: {
      title: 'Renewal calendar, compare & playbook',
      sub: 'Renewals & recurring fees by month/quarter · value/VAT playbook',
      milestones: ['Old-vs-new diff', 'VietQR & >48h', '1-click addendum'],
      diffOld: 'Penalty 12%',
      diffNew: 'Penalty ≤ 8%',
      lineageCode: '2026 -> 2027',
    },
    integrations: {
      title: 'Webhooks, REST API & MCP',
      sub: 'Org-isolated & scoped',
      hubLabel: 'Ludy eSign',
      nodes: [
        { code: 'Webhook', meta: 'HMAC-SHA256' },
        { code: 'REST API', meta: 'sign:read' },
        { code: 'MCP', meta: 'ludy.read' },
      ],
    },
  },
  comparison: {
    title: 'Ludy eSign vs. Documenso, DocuSign & MISA',
    lead: 'Side-by-side comparison of everyday capabilities for SMEs in Vietnam.',
    caption: '9 capabilities across Ludy eSign, Documenso, DocuSign and MISA AMIS WeSign.',
    capabilityLabel: 'Capability',
    vendors: [
      { key: 'ludy', name: 'Ludy eSign', tag: 'AGPL self-host' },
      { key: 'documenso', name: 'Documenso', tag: 'AGPL + Cloud' },
      { key: 'docusign', name: 'DocuSign', tag: 'Global SaaS' },
      { key: 'misa', name: 'MISA AMIS WeSign', tag: 'VN SaaS + CA' },
    ],
    rows: [
      { id: 'self-host-licensing', label: 'Self-host & custom branding', values: ['AGPL-3.0, zero seat fees, custom logo', 'Community self-host; branding paid', 'Closed SaaS, annual per-user fees', 'Closed SaaS + doc packs & CA'] },
      { id: 'zalo-qr-handoff', label: 'Zalo OA, Viewed status & 2-step forms', values: ['Zalo PIN, QR standee A5/A4, 3-line summary & .ics', 'Email and direct links only', 'Email/SMS first, no Zalo OA', 'Email, SMS and paid Zalo ZNS'] },
      { id: 'docx-multi-doc', label: 'Word, clause snippets & pricing table', values: ['9 SME templates, 5 bundles, pre-send check & VND', 'LibreOffice; no bulk send/VAT', 'Included on Business Pro/IAM', 'Word & batch sign; no VAT'] },
      { id: 'post-sign-vietqr', label: 'Dynamic VietQR deposits & accounting', values: ['VietQR, overdue aging queue, invoice & Q1-Q4 A4', 'No payment collection or VietQR', 'Card/ACH upper tiers, no VietQR', 'Handled separately in AMIS'] },
      { id: 'vn-signatures-kyc', label: 'Initials, red stamp & ID check', values: ['Multi-party initials, stamp, 1-tap countersign & ID', 'Manual initials, no KYC check', 'Stamps upper tiers, no CCCD', 'Initials, seal & eKYC'] },
      { id: 'public-ca-decree-337', label: 'Vietnam Public CA signing', values: ['Sandbox PAdES; live CA soon', 'Generic X.509, no Vietnam CA', 'Global CAs, no VN labor sync', 'Built-in MISA eSign CA'] },
      { id: 'ai-coworker-parity', label: 'AI coworker & AI-off parity', values: [`Metered ${N.gm}; 100% parity AI off`, 'Rate-limited AI, no VN playbook', 'Paid Iris AI, no AI-off mode', 'Templates without AI review'] },
      { id: 'renewal-addendum-chain', label: 'Renewal & Deposit Radar + redlines', values: ['Radar, old-vs-new terms diff, speed CSV & addendum', 'Standalone envelopes, no diff', 'Renewals on upper IAM tiers', 'Addendum templates, no diff'] },
      { id: 'audit-dossier-zip', label: 'Contract Vault, QR verify & Audit ZIP', values: ['1-click Q1-Q4 folders, bulk CSV, paper Vault & QR', 'Title search & single PDF', 'AI search & bulk upper tiers', 'Status lookup in AMIS'] },
    ],
    note: 'Comparison reflects live Ludy eSign capabilities and public vendor docs as of December 2026. Live public CA stays under Coming soon.',
  },
};
