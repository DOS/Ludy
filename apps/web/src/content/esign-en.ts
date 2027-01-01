// SPDX-License-Identifier: AGPL-3.0-only
// English Ludy eSign copy (/en/esign), matching esign-vi.ts. Example data.
import type { EsignCopy } from './esign-vi';
import { N } from './roster';

export const esignEn: EsignCopy = {
  appName: 'Ludy eSign',
  meta: {
    title: 'Ludy eSign: sign via Zalo & QR, collect VietQR deposits',
    description:
      'Send PDF or Word contracts over Zalo or QR, sign smoothly on any phone, collect 36-bank VietQR deposits, review clauses with AI and export archived packs.',
  },
  ogTitle: 'Sign via Zalo & QR. Get paid on the spot.',
  crumbLabel: 'Breadcrumb',
  hero: {
    title: 'Sign via Zalo & QR. Get paid on the spot.',
    lead: `Send PDF or Word contracts, sign on any phone and collect 36-bank VietQR deposits. ${N.gm} checks risks; you approve.`,
    primary: 'Start free trial',
    secondary: 'Self-host for free',
    note: 'Try Ludy Cloud free or self-host open source (AGPL-3.0).',
  },
  how: {
    title: 'Four steps to sign contracts on any phone',
    lead: 'Preview the signer view before sending; every workflow runs with AI switched off.',
    steps: [
      {
        name: 'Pick template or file',
        body: 'Start from 10 SME templates or upload PDF/Word, and autofill partner details.',
        outcome: 'Packet ready',
        tone: 'neutral',
      },
      {
        name: 'Place fields & review',
        body: 'Drag signature, red stamp and initial fields, then check phone and tax IDs.',
        outcome: 'Ready to send',
        tone: 'accent',
      },
      {
        name: 'Send via Zalo or QR',
        body: 'Send Zalo OA links, schedule delivery, or let walk-ins scan a counter QR.',
        outcome: 'Sent to signers',
        tone: 'ok',
      },
      {
        name: 'Seal & collect deposit',
        body: 'Seal PDFs with SHA-256, show VietQR deposit codes and file by quarter.',
        outcome: 'Sealed & filed',
        tone: 'ok',
      },
    ],
  },
  groups: {
    title: 'End-to-end signing for Vietnam SMEs',
    lead: 'From drafting and sending via Zalo or counter QR to VietQR deposits, quarterly archives and renewal reminders.',
    items: [
      {
        id: 'templates-and-drafting',
        title: 'SME templates & clean contract numbering',
        lead: 'Pick from 10 ready-made templates, reuse sent contracts and number them automatically.',
        points: [
          'Build multi-file bundles and acceptance notes, autofill tax IDs from Ludy CRM.',
          'Suggest the next contract number, catch duplicates and export CSV for finance.',
        ],
      },
      {
        id: 'suite-handoffs',
        title: 'VAT pricing, VietQR deposits & Finance',
        lead: 'Calculate VAT inside the contract, show VietQR after signing and connect Ludy Finance.',
        points: [
          'Create 36-bank VietQR codes per milestone with reminders for overdue deposits.',
          'Draft Ludy Finance invoices in one click, kick off projects and file quarterly.',
        ],
      },
      {
        id: 'signing-links-and-ceremony',
        title: 'Zalo signing, scheduling & counter QR',
        lead: 'Customers open a Zalo link or scan a QR code to sign on any phone with PIN protection.',
        points: [
          'Schedule sends for business hours, reschedule or send batches right away.',
          'See when signers view a link, nudge via Zalo in one tap and extend expiry.',
        ],
      },
      {
        id: 'sealing-kyc-and-verify',
        title: 'Tamper-evident seal, QR verify & Vault',
        lead: 'Every signed contract is sealed with SHA-256 and verified via QR with zero login.',
        points: [
          'Store paper-signed contracts in the Vault and organize them in Q1-Q4 folders.',
          'Clean signature images, add red stamps, log CCCD details and print proof sheets.',
        ],
      },
      {
        id: 'obligations-playbook-and-vy',
        title: 'Renewals, term comparisons & reports',
        lead: 'Never miss a renewal date, spot deals stuck past 48 hours and track team progress.',
        points: [
          'Compare old and new terms for value, dates and deposits before an addendum.',
          'Review declined or expired contracts so your team can follow up on time.',
        ],
      },
      {
        id: 'webhooks-mcp-and-api',
        title: 'Webhooks, MCP & REST API',
        lead: 'Connect your ERP or internal tools with scoped permissions isolated per organization.',
        points: [
          'Send HMAC-signed HTTPS webhooks without exposing PDFs or private HR documents.',
          'Use the REST API for sealed PDFs and drafts, plus read-only MCP tools.',
        ],
      },
    ],
  },
  soon: {
    title: 'Awaiting partner connections',
    lead: 'Public CA signing and labor eContract reporting await partner access or legal sign-off.',
    label: 'Coming soon',
    items: [
      {
        title: 'Live Public CA signing (VNPT, Viettel, MISA, PAdES-LTV)',
        body: 'PAdES-LTV preview is ready today. Live CA awaits partner credentials.',
      },
      {
        title: 'Decree 337/2025 labor eContract reporting & VNeID',
        body: 'HR contracts stay access-isolated. Ministry reporting and VNeID await legal sign-off.',
      },
    ],
  },
  coworker: {
    title: `How ${N.gm} helps review contracts`,
    lead: `${N.gm} flags risky clauses and drafts messages within your AI budget; you approve every send. Everything works with AI off.`,
    doesTitle: `${N.gm} does`,
    does: [
      'Flags risky clauses, spots mismatched totals and summarizes partner dossiers.',
      'Suggests send times and drafts invites, Zalo reminders and handoff messages.',
      'Suggests field placement and drafts follow-up tasks for post-sign obligations.',
    ],
    doesNotTitle: `${N.gm} does not`,
    doesNot: [
      'Never sends contracts or reminders, schedules sends or approves on your behalf.',
      'Never adds fields, changes totals, alters VietQR details or edits sealed PDFs.',
      'Never runs AI on public signing pages, reads HR files or replaces a lawyer.',
    ],
  },
  audience: {
    title: 'Who uses Ludy eSign every day',
    lead: 'A clean workspace for small businesses, sales and finance teams, and self-hosters.',
    items: [
      {
        title: 'Solo founders & small businesses',
        body: 'Start with 10 SME templates, print counter QR standees and collect VietQR deposits on the spot.',
      },
      {
        title: 'Sales, project, finance & HR teams',
        body: 'Track signing progress by rep, bundle installments into one invoice and keep HR files private.',
      },
      {
        title: 'Technical teams who self-host',
        body: 'Open source (AGPL-3.0) on Docker Compose with webhooks, MCP and a scoped REST API.',
      },
    ],
  },
  faq: {
    title: 'Questions about Ludy eSign',
    items: [
      {
        q: 'What legal standing do Ludy eSign signatures have today?',
        a: 'Electronic signatures use SHA-256 and public QR verification under Law 20/2023/QH15. Ludy is not a licensed CA/CeCA; live public CA awaits partner activation.',
      },
      {
        q: 'Do signers via Zalo or counter QR need an account?',
        a: 'No. Signers open a Zalo link or scan a QR code to read a short summary, switch between Vietnamese and English, review the full PDF and sign on any phone.',
      },
      {
        q: 'Does everything keep working when AI is switched off?',
        a: 'Yes. Templates, scheduled sends, multi-page PDF viewing, approval thresholds and customer handover ZIP packs all work normally with AI turned off.',
      },
      {
        q: 'Does post-sign VietQR hold funds or block signing?',
        a: 'No. VietQR appears only after signing and sends funds straight to your company account, with optional overdue deposit reminders.',
      },
    ],
  },
  cta: {
    title: 'Sign contracts faster and collect deposits',
    body: 'Try Ludy Cloud free in a minute, or self-host open source with Docker Compose.',
    primary: 'Start free trial',
    secondary: 'See how to self-host',
  },
  fragments: {
    sample: 'Example data',
    hero: {
      label: 'Interactive Ludy eSign demo: sign, stamp, counter QR ID & clause check',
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
      title: 'Word to PDF A4, Templates & Preview',
      sub: 'Start from 10 SME templates or upload PDF/Word, drag fields on the page, and preview as a signer.',
      docxCode: '.docx',
      pdfCode: 'PDF A4',
      vatCode: 'VAT 10%',
      sigBadge: 'Signature',
      stampBadge: 'Red stamp',
      starterKinds: ['Mutual NDA', 'Service', 'Lease', 'Acceptance', 'Liquidation', 'Freelancer'],
    },
    handoffs: {
      title: 'Zalo OA & 36-bank VietQR',
      sub: 'Send signing links over Zalo, nudge in one tap, and collect 36-bank VietQR deposits right after signing.',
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
      title: 'Counter QR standees & mobile signing',
      sub: 'Print counter QR standees so walk-in customers scan and sign on any phone with no app or account.',
      qrBadge: 'Scan QR',
      qrUrl: 'qr.ludy.vn/quay',
      cccdLabel: 'CCCD',
      cccdMask: '********4821',
      gpsBadge: 'GPS cleared',
    },
    sealing: {
      title: 'Tamper-evident seal, verification & Vault',
      sub: 'Seal every PDF with SHA-256 and public QR verification, file by quarter, and export ZIP packs.',
      badge: 'Hash Anchor',
      certCode: 'CS-7F3A-91C2',
      nodes: ['Signed', 'Q1-Q4 folders', 'A4 minutes'],
    },
    obligationsAndPlaybook: {
      title: 'Renewal calendar, term diff & clause review',
      sub: `Track renewal dates, compare old and new terms side by side, and review clauses with ${N.gm}.`,
      milestones: ['Old vs. new', 'Deposits & >48h', '1-click addendum'],
      diffOld: 'Penalty 12%',
      diffNew: 'Penalty ≤ 8%',
      lineageCode: '2026 -> 2027',
    },
    integrations: {
      title: 'Webhooks, REST API & MCP',
      sub: 'Connect your ERP or tools with signed webhooks, scoped REST API keys, and org-isolated MCP.',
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
    lead: 'Side-by-side comparison of what matters most to small businesses in Vietnam.',
    caption: '9 capabilities: Ludy eSign, Documenso, DocuSign & MISA AMIS WeSign.',
    capabilityLabel: 'Capability',
    vendors: [
      { key: 'ludy', name: 'Ludy eSign', tag: 'AGPL self-host' },
      { key: 'documenso', name: 'Documenso', tag: 'AGPL + Cloud' },
      { key: 'docusign', name: 'DocuSign', tag: 'Global SaaS' },
      { key: 'misa', name: 'MISA AMIS WeSign', tag: 'VN SaaS + CA' },
    ],
    rows: [
      {
        id: 'self-host-licensing',
        label: 'Self-host & custom branding',
        values: ['AGPL-3.0, zero seat fees, custom logo', 'Community self-host; branding paid', 'Closed SaaS, annual per-user fees', 'Closed SaaS + doc packs & CA'],
      },
      {
        id: 'zalo-qr-handoff',
        label: 'Zalo OA & counter QR signing',
        values: ['Zalo PIN, counter QR, compact summary', 'Email and direct links only', 'Email/SMS first, no Zalo OA', 'Email, SMS and paid Zalo ZNS'],
      },
      {
        id: 'docx-multi-doc',
        label: 'Word files, templates & pricing table',
        values: ['10 templates, bundles, phone & tax ID check', 'LibreOffice; no bulk send/VAT', 'Included on Business Pro/IAM', 'Word & batch sign; no VAT'],
      },
      {
        id: 'post-sign-vietqr',
        label: 'VietQR deposits & accounting handoff',
        values: ['Milestone VietQR, reminders & draft invoices', 'No payment collection or VietQR', 'Card/ACH upper tiers, no VietQR', 'Handled separately in AMIS'],
      },
      {
        id: 'vn-signatures-kyc',
        label: 'Initials, red stamp & ID check',
        values: ['Page initials, red stamp, countersign & ID', 'Manual initials, no KYC check', 'Stamps upper tiers, no CCCD', 'Initials, seal & eKYC'],
      },
      {
        id: 'public-ca-decree-337',
        label: 'Vietnam Public CA signing',
        values: ['PAdES preview today; live CA soon', 'Generic X.509, no Vietnam CA', 'Global CAs, no VN labor sync', 'Built-in MISA eSign CA'],
      },
      {
        id: 'ai-coworker-parity',
        label: 'AI coworker & AI-off parity',
        values: [`${N.gm} clause check; full parity AI off`, 'Rate-limited AI, no VN playbook', 'Paid Iris AI, no AI-off mode', 'Templates without AI review'],
      },
      {
        id: 'renewal-addendum-chain',
        label: 'Renewals, deposits & term diff',
        values: ['Renewal calendar, term diff & addenda', 'Standalone envelopes, no diff', 'Renewals on upper IAM tiers', 'Addendum templates, no diff'],
      },
      {
        id: 'audit-dossier-zip',
        label: 'Sealed PDFs, QR verify & ZIP export',
        values: ['SHA-256 seal, public QR verify & ZIP packs', 'Title search & single PDF', 'AI search & bulk upper tiers', 'Status lookup in AMIS'],
      },
    ],
    note: 'Live Ludy eSign and public vendor docs (Dec 2026). Live CA stays under Coming soon.',
  },
};
