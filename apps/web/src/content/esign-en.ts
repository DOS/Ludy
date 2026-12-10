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
      'Sign PDF and Word (.docx) contracts on any phone via Zalo or counter QR, collect 36-bank VietQR deposits, review clauses with AI and export audit ZIPs.',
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
    lead: 'Works out of the box with SME defaults, even with AI off.',
    steps: [
      { name: 'Pick template or file', body: 'Use 6 SME templates, clause snippets, 1-click duplicate or upload PDF/Word.', outcome: 'Packet ready', tone: 'neutral' },
      { name: 'Place fields & approve', body: 'Place fields, interactive pricing with VAT, document checklist & playbook check.', outcome: 'Approved to send', tone: 'accent' },
      { name: 'Send via Zalo or QR', body: 'Send via Zalo with PIN, QR or 2-step form; filter stuck >48h & Zalo reminders.', outcome: 'Sent to signers', tone: 'ok' },
      { name: 'Seal & collect deposit', body: '1-tap countersign, public QR verify, installment VietQR & Projects kickoff.', outcome: 'Sealed & archived', tone: 'ok' },
    ],
  },
  groups: {
    title: 'What Ludy eSign does today',
    lead: 'Complete flow from drafting and mobile signing to deposits and audit dossiers.',
    items: [
      {
        id: 'templates-and-drafting',
        title: '6 SME templates, Word & clause snippets',
        lead: 'Start from templates, Word or reusable clause snippets, with 1-click duplicate.',
        points: [
          '6 Vietnam SME templates, reusable clause snippets library & 1-click duplicate',
          'Native Word (.docx) to A4 PDF, bulk send, saved signer directory & redline diff',
        ],
      },
      {
        id: 'suite-handoffs',
        title: 'Pricing table, Zalo OA & dynamic VietQR',
        lead: 'Auto VAT pricing, installment VietQR, 1-click Finance invoice & Projects kickoff.',
        points: [
          'Interactive pricing table with VAT, Zalo OA & 1-click Ludy Projects kickoff',
          'Dynamic 36-bank VietQR (per-milestone QR) & 1-click Finance draft invoice',
        ],
      },
      {
        id: 'signing-links-and-ceremony',
        title: 'Guided signing, 2-step forms & checklist',
        lead: 'Guided signing, Zalo-first signer PIN, 2-step PDF forms & document checklist.',
        points: [
          '2-step PDF forms (VN phone/ID/tax check), supporting document checklist & QR',
          'Guided signing, Viewed status, 1-tap Zalo reminder & 1-tap countersign kit',
        ],
      },
      {
        id: 'sealing-kyc-and-verify',
        title: 'SHA-256 seal, QR verify & Contract Vault',
        lead: 'Zero-login public QR verification, paper-signed contract archive & audit ZIPs.',
        points: [
          'Signature & stamp photo cleanup for 1-tap countersign; public QR SHA-256 verify',
          'Archive paper-signed contracts in Vault, GPS-free CCCD, Folders, Starred & ZIP',
        ],
      },
      {
        id: 'obligations-playbook-and-vy',
        title: 'Conversion pulse, Radar & SME playbook',
        lead: `Track conversion pulse, stuck >48h filter & Deposit Radar with a 3-line ${N.gm} brief.`,
        points: [
          'Conversion pulse, stuck >48h filter, Deposit Radar & 1-tap Zalo nudge',
          '6 SME playbook rules (8% cap Art. 301), 1-click redlines, renewals & addenda',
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
    lead: 'These items await partner credentials or legal sign-off before rollout.',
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
    lead: `${N.gm} is the AI coworker across Ludy, running inside your budget on request. Every core workflow works 100% with AI off.`,
    doesTitle: `${N.gm} does`,
    does: [
      'Checks signature/stamp photo clarity and verifies supporting document checklists',
      'Reviews 6 SME rules, drafts redlines & writes 3-line conversion and radar briefs',
      'Suggests 2-step PDF fields, drafts Projects tasks & invoice payment memos',
    ],
    doesNotTitle: `${N.gm} does not`,
    doesNot: [
      'Never sends envelopes, approves reviews, creates projects or Finance invoices',
      'Never overrides formula totals, alters VietQR bank details or edits sealed PDFs',
      'Never runs AI on public signing pages, exposes HR docs or replaces lawyers',
    ],
  },
  audience: {
    title: 'Who Ludy eSign is for',
    lead: 'Simple for solo founders, connected across teams or ready to self-host.',
    items: [
      { title: 'Solo founders & small businesses', body: 'Start with 6 SME templates, send via Zalo or counter QR and collect VietQR with AI off.' },
      { title: 'Sales, project, finance & HR teams', body: 'Hand off Engage quotes, Zalo OA, 1-click Projects kickoff, invoices & paper archive.' },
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
        a: 'No. Signers open a Zalo link (with optional passcode PIN), email or counter QR on their phone to sign immediately, with zero accounts or CAPTCHAs.',
      },
      {
        q: 'Does everything keep working when AI is switched off?',
        a: `Yes. Word, 6 SME templates, counter QR, Zalo OA, 36-bank VietQR, Vault search and Audit ZIPs all work 100% without AI. ${N.gm} is optional.`,
      },
      {
        q: 'Does post-sign VietQR hold funds or block signing?',
        a: 'No. Pricing computes VAT during signing; dynamic 36-bank VietQR (single or multi-installment per-milestone QR) appears only after signing. Funds go to you.',
      },
    ],
  },
  cta: {
    title: 'Sign contracts faster and collect deposits',
    body: 'Create a free Ludy Cloud trial in a minute, or self-host the open-source stack with Docker Compose.',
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
      title: 'Word (.docx) → PDF A4',
      sub: '6 SME templates · VAT formulas',
      docxCode: '.docx',
      pdfCode: 'PDF A4',
      vatCode: 'VAT 10%',
      sigBadge: 'Signature',
      stampBadge: 'Red stamp',
      starterKinds: ['Mutual NDA', 'Service', 'Lease', 'Acceptance', 'Liquidation', 'Freelancer'],
    },
    handoffs: {
      title: 'Zalo OA & 36-bank VietQR',
      sub: 'Collect deposits right on sign',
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
      title: 'Counter QR & ID capture',
      sub: 'Zero accounts · Zero CAPTCHA',
      qrBadge: 'Scan QR',
      qrUrl: 'qr.ludy.vn/quay',
      cccdLabel: 'CCCD',
      cccdMask: '********4821',
      gpsBadge: 'GPS cleared',
    },
    sealing: {
      title: 'SHA-256 sealing',
      sub: 'Public QR verify · Audit ZIP',
      badge: 'SHA-256',
      certCode: 'CS-7F3A-91C2',
      nodes: ['Signed', 'QR verify', 'Quarterly ZIP'],
    },
    obligationsAndPlaybook: {
      title: 'Renewal & Deposit Radar + Playbook',
      sub: `3-line ${N.gm} brief · 6-rule playbook`,
      milestones: ['Pulse & >48h', 'Renewal & deposit', '1-click renewal'],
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
    caption: 'Comparison of 9 capabilities across Ludy eSign, Documenso, DocuSign and MISA AMIS WeSign.',
    capabilityLabel: 'Capability',
    vendors: [
      { key: 'ludy', name: 'Ludy eSign', tag: 'AGPL self-host' },
      { key: 'documenso', name: 'Documenso', tag: 'AGPL + Cloud' },
      { key: 'docusign', name: 'DocuSign', tag: 'Global SaaS' },
      { key: 'misa', name: 'MISA AMIS WeSign', tag: 'VN SaaS + CA' },
    ],
    rows: [
      { id: 'self-host-licensing', label: 'Self-host & custom branding', values: ['AGPL-3.0, zero seat fees, custom logo', 'Community self-host; branding paid', 'Closed SaaS, annual per-user fees', 'Closed SaaS + doc packs & CA'] },
      { id: 'zalo-qr-handoff', label: 'Zalo OA, Viewed status & 2-step forms', values: ['Zalo OA, signer PIN, Viewed, 2-step & counter QR', 'Email and direct links only', 'Email/SMS first, no Zalo OA', 'Email, SMS and paid Zalo ZNS'] },
      { id: 'docx-multi-doc', label: 'Word, clause snippets & pricing table', values: ['Word, clause snippets, duplicate & VAT table', 'LibreOffice; no bulk send/VAT', 'Included on Business Pro/IAM', 'Word & batch sign; no VAT'] },
      { id: 'post-sign-vietqr', label: 'Dynamic VietQR deposits & accounting', values: ['Installment 36-bank VietQR + invoice & Projects', 'No payment collection or VietQR', 'Card/ACH upper tiers, no VietQR', 'Handled separately in AMIS'] },
      { id: 'vn-signatures-kyc', label: 'Initials, red stamp & ID check', values: ['Stamp cleanup, 1-tap countersign, docs & CCCD', 'Manual initials, no KYC check', 'Stamps upper tiers, no CCCD', 'Initials, seal & eKYC'] },
      { id: 'public-ca-decree-337', label: 'Vietnam Public CA signing', values: ['Sandbox PAdES; live CA soon', 'Generic X.509, no Vietnam CA', 'Global CAs, no VN labor sync', 'Built-in MISA eSign CA'] },
      { id: 'ai-coworker-parity', label: 'AI coworker & AI-off parity', values: [`Metered ${N.gm}; 100% parity AI off`, 'Rate-limited AI, no VN playbook', 'Paid Iris AI, no AI-off mode', 'Templates without AI review'] },
      { id: 'renewal-addendum-chain', label: 'Renewal & Deposit Radar + redlines', values: ['Conversion pulse, >48h filter, Radar & 3-line', 'Standalone envelopes, no diff', 'Renewals on upper IAM tiers', 'Addendum templates, no diff'] },
      { id: 'audit-dossier-zip', label: 'Contract Vault, QR verify & Audit ZIP', values: ['Paper-signed Vault, QR verify, Folders & Audit ZIP', 'Title search & single PDF', 'AI search & bulk upper tiers', 'Status lookup in AMIS'] },
    ],
    note: 'Comparison reflects live Ludy eSign capabilities and public vendor docs as of December 2026. Live public CA stays under Coming soon.',
  },
};
