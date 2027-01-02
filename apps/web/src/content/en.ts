import { pricingEn } from './pricing';
import type { Dictionary } from './vi';
import { N, team } from './roster';
import { GITHUB_URL } from './site';
import { STATS } from './stats';

// English copy. The example company, its vendors, amounts and document numbers stay Vietnamese: they are the sample
// documents a Vietnamese business would see.
export const en: Dictionary = {
  lang: 'en',
  meta: {
    title: 'Ludy: the all-in-one Business OS with an AI team for every department',
    description:
      `${N.gm} runs the team: ${N.finance} keeps your books, ${N.sales} works your inbox, customers and sales, ${N.marketing} runs marketing. You approve. Start free on Ludy Cloud or self-host under AGPL-3.0.`,
  },
  nav: {
    label: 'Main navigation',
    skip: 'Skip to content',
    product: 'Product',
    openSource: 'Open source',
    pricing: 'Pricing',
    docs: 'Docs',
    signIn: 'Sign in',
    cta: 'Start free trial',
    toLight: 'Switch to light theme',
    toDark: 'Switch to dark theme',
    otherLang: 'VI',
    otherLangLabel: 'View in Vietnamese',
    openMenu: 'Open menu',
    closeMenu: 'Close menu',
    viewAllProducts: 'View all products',
    mega: {
      title: 'The Ludy Business OS',
      subtitle: 'Nine core apps on one shared ledger: finance, teamwork, CRM, marketing, HR, eSign, messenger, analytics and Ludy AI.',
      btnFree: 'Start free',
      btnAll: 'Overview of all products',
      cta: 'Learn more',
      footer: [
        { icon: 'ai' as const, title: 'AI Coworker Team', desc: `${N.gm} coordinates across apps while ${N.finance}, ${N.sales} and ${N.marketing} run domain work.`, link: 'Explore AI team', target: '#agents' },
        { icon: 'docker' as const, title: 'Self-Hosted Open Source', desc: 'Run on your own server with one docker compose command.', link: 'View on GitHub', target: GITHUB_URL },
        { icon: 'price' as const, title: 'Simple SME Pricing', desc: 'Start free with sensible defaults, upgrade as you grow.', link: 'View pricing', target: '#bang-gia' }
      ]
    },
    
  },
  hero: {
    eyebrow: 'Built for solo founders and SMEs',
    title: 'All-in-one Business OS',
    titlePrefix: 'Business OS:',
    titleWords: ['agentic', 'AI', 'all-in-one'],
    tagline: 'One operating system with an AI team for every department.',
    primary: 'Start free trial',
    secondary: 'Explore the apps',
  },
  video: {
    heading: 'See Ludy in action',
    lead: 'From invoices and inbox to e-signing: your AI coworkers prepare the work, and you approve.',
    fullNote: '56-second narrated walkthrough with Vietnamese and English captions.',
    fullAriaLabel: '56-second Ludy walkthrough video with audio and captions',
    trackViLabel: 'Vietnamese',
    trackEnLabel: 'English',
  },
  tour: {
    title: 'Three steps from inbox to ledger, driven by keyboard',
    lead: 'Fixed rules check math first, AI prepares the draft, and only 2FA approval posts to your books.',
    sample: 'Example data',
    replay: 'Reset',
    tablistLabel: 'Invoice approval workflow steps',
    shortcutsLabel: 'Interactive keyboard shortcuts',
    steps: [
      {
        key: 'receive' as const,
        label: 'Receive',
        title: 'Capture XML e-invoices and PDFs in one queue',
        body: 'Forward invoice emails or drop files in; lines parse automatically.',
        chip: 'XML / PDF',
        tone: 'neutral',
      },
      {
        key: 'draft' as const,
        label: 'Draft & check',
        title: `Run 5/5 checks, ${N.finance} drafts the entry`,
        body: 'Deterministic rules verify totals; AI suggests learned vendor accounts.',
        chip: '5/5 passed',
        tone: 'accent',
      },
      {
        key: 'approve' as const,
        label: 'Approve & post',
        title: 'Press A with 2FA to post cleanly to the ledger',
        body: 'Books stay untouched until an authorized person confirms the code.',
        chip: '2FA locked',
        tone: 'ok',
      },
    ],
    preview: {
      windowTitle: 'Ludy Finance · Pending approval',
      receiveBadge: 'Received · 15:58',
      fileName: 'INV-00001284-BaoBiPhuThinh.xml',
      fileMeta: 'PDF + XML · Tax ID 0312 345 678',
      vendor: 'Bao Bì Phú Thịnh',
      invoiceNo: 'Invoice 00001284',
      totalAmount: '₫32,832,000',
      queueLabel: 'Today queue',
      queueCount: '4 pending',
      checksTitle: `${N.finance} · Deterministic checks`,
      checksBadge: '5/5 passed',
      checks: ['Line totals', 'VAT 8%', 'Tax ID', 'Auth code', 'Unique'],
      entryTitle: 'Proposed journal entry',
      balanced: 'Balanced Dr / Cr',
      accountAlt: { code: '6422', name: 'Office & admin expense' },
      switchAccount: 'Switch acc (E)',
      approveHeading: 'Two-factor approval to post',
      otpLabel: '6-digit verification code',
      approveCta: 'Approve & post (A)',
      approvedTitle: 'Posted to general ledger',
      approvedMeta: 'Lan approved with 2FA at 16:05 · Dr 152, 1331 / Cr 331',
      paletteLabel: 'Quick command bar',
      paletteHint: 'Jump to the invoice, switch accounts, or approve with 2FA',
      paletteClose: 'Close command bar',
      paletteCommands: [
        { id: 'receive' as const, label: 'Inspect incoming invoice #00001284', shortcut: '1' },
        { id: 'draft' as const, label: 'Switch proposed account (152 / 6422)', shortcut: 'E' },
        { id: 'approve' as const, label: 'Approve & post invoice 00001284 (2FA)', shortcut: 'A' },
      ],
    },
  },
  shell: {
    label: 'Example Ludy screen: Finance (Documents pending approval), invoice detail and command palette',
    org: 'Gạo Sạch Mekong',
    search: 'Search',
    inbox: 'Documents',
    groups: [
      { label: 'Sales', items: ['Sales invoices', 'Customers', 'Items'] },
      { label: 'Purchases', items: ['Vendors'] },
      { label: 'Books & Tax', items: ['Journal', 'Ledgers', 'Assets', 'Tax'] },
    ],
    user: { name: 'Lan', role: 'Chief accountant' },
    metaWait: '4 to review',
    metaDone: '3 to review, 1 approved',
    tabs: ['Pending approval', 'Warnings', 'Approved'],
    rows: [
      { party: 'Công ty CP Bao Bì Phú Thịnh', sub: 'Invoice 00001284, 14/10/2026', amount: '₫32,832,000', account: 'Acc 152', flag: '' },
      { party: 'EVN', sub: 'Electricity, September', amount: '₫1,946,780', account: 'Acc 6422', flag: '' },
      { party: 'Viettel', sub: 'Telecom, September', amount: '₫880,000', account: 'Acc 6422', flag: '' },
      { party: 'Hợp tác xã Tân Hồng', sub: 'Rice purchase slip', amount: '₫148,500,000', account: 'Acc 152', flag: 'No tax code' },
    ],
    waiting: 'Pending approval',
    approved: 'Approved',
    move: 'move',
    approve: 'approve',
    edit: 'edit',
    detail: {
      title: 'VAT invoice 00001284',
      sub: 'Series 1C26TPT, dated 14/10/2026',
      posted: 'Posted',
      meta: [
        ['Seller', 'Công ty CP Bao Bì Phú Thịnh'],
        ['Tax code', '0312 345 678'],
        ['Authority code', 'M1-26-7F3A2-00001284'],
      ],
      lines: [
        { name: 'Carton box, 5-ply, 60x40x40', qty: '2,000 pcs x 12,500', amount: '25,000,000' },
        { name: 'Packing tape 48mm', qty: '300 rolls x 18,000', amount: '5,400,000' },
      ],
      totals: [
        ['Subtotal', '30,400,000'],
        ['VAT 8%', '2,432,000'],
      ],
      grand: ['Total', '₫32,832,000'],
      checksTitle: 'Checks',
      checksBadge: '5/5 passed',
      checks: ['Line totals match', 'VAT rate 8% is correct', 'Tax code is valid', 'Has an authority code', 'Not a duplicate'],
      entryTitle: 'Proposed journal entry',
      balanced: 'Balanced',
      learn: 'By a learned rule: the same item from this vendor',
      approve: 'Approve',
      edit: 'Change account',
      postedNote: 'Posted. Lan approved at 16:05 on 14/10/2026 with a two-factor code.',
    },
    palette: {
      placeholder: 'Type a command or search',
      query: 'approve',
      group: 'Commands',
      commands: [
        { label: 'Approve entry for invoice 00001284', meta: 'A' },
        { label: 'Open ledger 331', meta: 'Go to' },
        { label: 'Export October to Excel', meta: 'Export' },
      ],
      pick: 'select',
      run: 'run',
      close: 'close',
      otpTitle: 'Confirm the approval',
      otpBody: 'Enter the 6-digit code from your authenticator app.',
      otpOk: 'Confirmed',
    },
  },
  entry: {
    debit: 'Dr',
    credit: 'Cr',
    lines: [
      { side: 'debit', account: '152', name: 'Raw materials', amount: '30,400,000' },
      { side: 'debit', account: '1331', name: 'Deductible input VAT', amount: '2,432,000' },
      { side: 'credit', account: '331', name: 'Payables to suppliers', amount: '32,832,000' },
    ],
  },
  keys: {
    items: [
      { action: 'step' as const, keys: ['J', 'K'], label: 'Next / prev' },
      { action: 'edit' as const, keys: ['E'], label: 'Switch acc' },
      { action: 'approve' as const, keys: ['A'], label: 'Approve 2FA' },
      { action: 'palette' as const, keys: ['⌘', 'K'], label: 'Commands' },
    ],
  },
  flow: {
    title: 'Four steps from the mailbox to the ledger',
    lead: 'Ludy does the first three steps and records each one. The last one is always a person with the authority to approve, with a two-factor code.',
    actorLabel: 'Handled by',
    timeLabel: 'At',
    invoice: {
      kind: 'VAT invoice',
      series: '1C26TPT',
      meta: 'No. 00001284, 14/10/2026',
      sellerLabel: 'Seller',
      seller: 'CP Bao Bì Phú Thịnh',
      taxIdLabel: 'Tax ID',
      taxId: '0312 345 678',
      lines: [
        { name: '5-ply cartons, 2,000 pcs', amount: '25,000,000' },
        { name: '48mm tape, 300 rolls', amount: '5,400,000' },
        { name: 'VAT 8%', amount: '2,432,000' },
      ],
      totalLabel: 'Total due',
      total: '32,832,000 ₫',
    },
    checks: {
      items: ['Line totals add up', 'VAT rate 8% is right', 'Tax ID is valid', 'Has the tax authority code', 'Not a duplicate of an earlier invoice'],
      foot: 'If one check fails, the invoice is held and goes to a person.',
    },
    proposal: {
      balanced: 'Balanced',
      balancedNote: 'Debit equals credit',
      foot: 'By a learned rule: the same item from this vendor.',
    },
    approve: {
      title: 'Approve invoice 00001284',
      sub: 'Enter the two-factor code to post',
      code: '481027',
      button: 'Approve and post',
    },
    steps: [
      {
        name: 'Receive',
        body: 'Forward an email or upload a file. Ludy takes structured XML e-invoices, plus PDFs and photos.',
        actor: 'Ludy',
        time: '14/10/2026 15:58',
        confirm: 'Received',
        final: false,
      },
      {
        name: 'Check',
        body: 'Line totals, VAT rate, the tax-code check digit, the authority code and duplicates. Fixed rules, no AI.',
        actor: 'Ludy',
        time: '14/10/2026 15:58',
        confirm: '5/5 checks passed',
        final: false,
      },
      {
        name: 'Propose',
        body: 'A balanced journal entry lands in the Pending approval tab of Documents, with the reason for each account. Accounts are learned per vendor.',
        actor: `${N.finance}`,
        time: '14/10/2026 15:59',
        confirm: 'Proposed, not posted',
        final: false,
      },
      {
        name: 'Approve',
        body: 'The approver reviews, changes an account if needed and enters a fresh two-factor code. Only then is the entry posted.',
        actor: 'Lan, chief accountant',
        time: '14/10/2026 16:05',
        confirm: 'Approved and posted',
        final: true,
      },
    ],
  },
  appCards: {
    title: 'Nine core apps. One shared source of truth.',
    desc: `All 9 core apps across ${STATS.modules} modules on one shared ledger, with no re-entry across invoices, deals, payroll, or team chat.`,
    details: 'Learn more',
    tryCta: 'Start free',
    coworkerPrefix: 'AI coworker:',
    apps: [
      {
        key: 'finance' as const, name: 'Ludy Finance', shortLabel: 'Finance', coworker: N.finance,
        short: 'Invoices, vouchers, bank sync and double-entry ledgers.',
        bullets: [
          'Parse incoming invoices, run 5-step checks, and draft journal entries.',
          'Track AR/AP, bank reconciliation, and ledgers posted only on approval.'
        ]
      },
      {
        key: 'teamwork' as const, name: 'Ludy Teamwork', shortLabel: 'Teamwork', coworker: N.gm,
        short: 'Projects, client portal, SOP wiki, margins and meetings.',
        bullets: [
          'Run projects, private tasks, client portals, SOP wikis, eSigned change orders and live margins.',
          `Capture record-linked notes, A4 meeting minutes, mobile timers and ${N.gm} 30-second catch-ups.`
        ]
      },
      {
        key: 'crm' as const, name: 'Ludy CRM', shortLabel: 'CRM', coworker: N.sales,
        short: 'Unified inbox, client bookings and deal pipeline.',
        bullets: [
          'Unify customer messages, comments, and bookings in one shared inbox.',
          'Manage sales pipelines and hand off closed deals directly to Finance.'
        ]
      },
      {
        key: 'marketing' as const, name: 'Ludy Marketing', shortLabel: 'Marketing', coworker: N.marketing,
        short: 'Multi-channel social, Email campaigns and Ads tracking.',
        bullets: [
          'Schedule social posts across channels and run targeted Email campaigns.',
          'Track live Meta, Google, and TikTok Ads spend and ROAS in one view.'
        ]
      },
      {
        key: 'hr' as const, name: 'Ludy HR', shortLabel: 'HR', coworker: N.finance,
        short: 'Attendance, leave approvals, contracts and draft payroll.',
        bullets: [
          'Manage staff records, attendance, and leave approvals with zero clutter.',
          'Calculate draft payroll, insurance and tax privately (approval and posting coming soon).'
        ]
      },
      {
        key: 'sign' as const, name: 'Ludy eSign', shortLabel: 'eSign', coworker: N.gm,
        short: 'Electronic contracts via link or QR, QR deposits and audit trails.',
        bullets: [
          'Send contracts for e-signature via direct link or QR with no signer account needed.',
          'Seal tamper-evident audit trails with instant public verification.'
        ]
      },
      {
        key: 'messenger' as const, name: 'Ludy Messenger', shortLabel: 'Messenger', coworker: N.gm,
        short: 'Team channels, direct messages and record-linked threads.',
        bullets: [
          'Collaborate in public channels, private rooms, and direct messages across your company.',
          `Link discussions directly to invoices, deals, contracts, or projects and tag @${N.gm} in context.`
        ]
      },
      {
        key: 'analytics' as const, name: 'Ludy Analytics', shortLabel: 'Analytics', coworker: N.gm,
        short: 'Cross-app KPIs across Finance, CRM, Marketing and external data sources.',
        bullets: [
          'Track live cash, revenue, ad spend, ROAS, and CRM pipeline metrics across 7, 30, or 90 days.',
          'Connect external sources or import daily CSV metric series to monitor trends in one dashboard.'
        ]
      },
      {
        key: 'ai' as const, name: 'Ludy AI', shortLabel: 'Ludy AI', coworker: N.gm,
        short: 'AI coworker orchestration, monthly budgets and human approval queues.',
        bullets: [
          `Ask and delegate to ${N.gm} to coordinate ${N.finance}, ${N.sales}, and ${N.marketing} across every department.`,
          'Enforce monthly AI budgets, risk limits, an instant kill switch, and human sign-off on sensitive actions.'
        ]
      }
    ],
    previews: {
      finance: {
        header: 'Documents pending approval',
        badge: '4 items',
        rows: [
          { doc: '#00001284', party: 'Bao Bì Phú Thịnh', amount: '₫32,832,000', status: '5/5 passed', tone: 'ok', account: 'Acc 152' },
          { doc: '#00001285', party: 'Hợp tác xã Tân Hồng', amount: '₫148,500,000', status: 'No tax code', tone: 'warn', account: 'Acc 152' },
        ],
        footerNote: 'Learned account rule per vendor',
        approveLabel: 'Approve & post',
      },
      teamwork: {
        header: 'Today notes and tasks',
        noteTitle: 'Settle ST25 rice pricing with Tân Hồng before 25/10',
        noteTag: 'Linked to vendor',
        taskTitle: 'Review September EVN utility bill',
        taskDue: '16:00',
        stepDone: '1 of 3 done',
      },
      crm: {
        channel: 'Shared Inbox · Omnichannel',
        stage: 'Booking ready',
        customerName: 'Cửa hàng Hoa Mai',
        message: 'Is Tuesday afternoon available for a sample review?',
        draftLabel: `${N.sales} draft reply`,
        draftReply: 'Please pick 14:00 or 15:30 Tuesday directly on our booking link.',
      },
      marketing: {
        header: 'Post schedule & Ads',
        badge: '4 channels',
        postTitle: 'New ST25 harvest: Nov wholesale offer',
        postMeta: 'Facebook, Instagram, TikTok, Zalo OA',
        status: 'Needs approval',
        adsLabel: 'Oct ad spend',
        adsValue: '₫13.2M · +22% ROAS',
      },
      sign: {
        header: 'ST25 Supply Agreement',
        packetTag: 'PDF 1/2',
        signers: [
          { role: 'Seller · Gạo Sạch Mekong', state: 'Signed', tone: 'ok' },
          { role: 'Buyer · Email OTP', state: 'Awaiting sign', tone: 'warn' },
        ],
        depositLabel: 'Post-sign QR deposit',
        depositValue: 'Bank matched',
      },
      hr: {
        header: 'Timekeeping & draft run',
        period: 'Oct 2026',
        items: [
          { label: 'Overtime cap check', value: 'Within limit', tone: 'ok' },
          { label: 'Pay run close', value: 'Coming soon', tone: 'warn' },
        ],
      },
      ai: {
        header: 'October AI budget',
        killSwitchState: 'Kill switch armed',
        spentLabel: 'Spent this month',
        spentValue: '₫1,550,000 / ₫3,000,000',
        pct: 52,
        killSwitchLabel: 'Default risk cap',
      },
    },
  },
  agents: {
    chartTitle: 'Org chart',
    chartSub: 'Mekong Clean Rice, example data',
    legendPerson: 'Person',
    legendAgent: 'AI coworker',
    hint: 'Pick a position to see what is waiting.',
    budget: 'October budget',
    risk: 'Risk limit',
    reportsTo: 'Reports to',
    waitingFor: 'Waiting',
    nodes: [
      { id: 'tuan', kind: 'person', name: 'Tuan', role: 'Director', initials: 'T', avatar: '/avatars/tuan.webp', chip: null, budget: null },
      { id: 'lan', kind: 'person', name: 'Lan', role: 'Chief accountant', initials: 'L', avatar: '/avatars/lan.webp', chip: { tone: 'ok', label: 'Approved inv. 1284' }, budget: null },
      { id: 'minh', kind: 'person', name: 'Minh', role: 'Marketing', initials: 'M', avatar: '/avatars/minh.webp', chip: { tone: 'warn', label: '1 post to approve' }, budget: null },
      { id: 'acc', kind: 'agent', name: `${N.finance}`, role: 'Reports to Lan', initials: '', avatar: null, chip: null, budget: { used: '1,240,000', total: '₫2,000,000', pct: 62, risk: 'R1' } },
      { id: 'tasks', kind: 'tasks', name: 'Team tasks', role: '3 open, 1 taken by an agent', initials: '', avatar: null, chip: null, budget: null },
      { id: 'social', kind: 'agent', name: `${N.marketing}`, role: 'Reports to Minh', initials: '', avatar: null, chip: null, budget: { used: '310,000', total: '₫1,000,000', pct: 31, risk: 'R1' } },
    ],
    panels: {
      tuan: {
        kicker: 'Person',
        title: 'Tuan',
        sub: 'Director. Sets each agent’s budget and risk limit.',
        items: [
          { title: 'Agent budget, October', amount: '₫3,000,000', sub: '₫1,550,000 used', tone: 'neutral', chip: 'Within limit', note: '' },
          { title: 'Kill switch', amount: '', sub: 'Stops every agent in the company at once', tone: 'ok', chip: 'Armed', note: '' },
        ],
      },
      lan: {
        kicker: 'Person',
        title: 'Lan',
        sub: `Chief accountant. Approves ${N.finance}’s entries.`,
        items: [
          { title: 'Invoice 00001284', amount: '₫32,832,000', sub: 'Phu Thinh Packaging JSC', tone: 'ok', chip: 'Approved with two-factor code', note: '16:05 14/10/2026' },
          { title: 'Rice purchase slip', amount: '₫148,500,000', sub: 'Tan Hong Cooperative', tone: 'warn', chip: 'No authority code', note: `Escalated by ${N.finance}, waiting for her` },
        ],
      },
      minh: {
        kicker: 'Person',
        title: 'Minh',
        sub: `Marketing. Approves ${N.marketing}’s posts before they go out.`,
        items: [
          { title: 'New-crop ST25 rice has arrived', amount: '', sub: 'Facebook, TikTok, 19:30 18/10/2026', tone: 'warn', chip: 'Waiting for him', note: '' },
        ],
      },
      acc: {
        kicker: 'AI coworker',
        title: `${N.finance}`,
        sub: 'Reports to Lan (chief accountant). May propose, may not post.',
        items: [
          { title: 'Invoice 00001284', amount: '₫32,832,000', sub: 'Phu Thinh Packaging JSC', tone: 'ok', chip: '5/5 checks passed', note: 'Dr 152, 1331 / Cr 331' },
          { title: 'Rice purchase slip', amount: '₫148,500,000', sub: 'Tan Hong Cooperative', tone: 'warn', chip: 'No authority code', note: 'Escalated to Lan' },
          { title: 'EVN electricity, September', amount: '₫1,946,780', sub: 'Acc 6422', tone: 'ok', chip: 'Ready to approve', note: '' },
        ],
      },
      tasks: {
        kicker: 'Team tasks',
        title: 'Team tasks',
        sub: 'Work for people and agents, with a due date and an owner.',
        items: [
          { title: 'Reconcile payables with Phu Thinh Packaging', amount: '', sub: `Assigned to ${N.finance}, due 20/10/2026`, tone: 'accent', chip: `${N.finance} working`, note: '' },
          { title: 'Add the authority code to the Tan Hong Co-op voucher', amount: '', sub: 'Assigned to Lan, due 21/10/2026', tone: 'neutral', chip: 'Open', note: '' },
          { title: 'Photograph the ST25 rice for the post', amount: '', sub: 'Assigned to Minh, due 18/10/2026', tone: 'neutral', chip: 'Open', note: '' },
        ],
      },
      social: {
        kicker: 'AI coworker',
        title: `${N.marketing}`,
        sub: 'Reports to Minh (marketing). Drafts and schedules posts; every post waits for human approval.',
        items: [
          { title: 'New-crop ST25 rice has arrived', amount: '', sub: 'Facebook, TikTok, 19:30 18/10/2026', tone: 'warn', chip: 'Waiting for Minh', note: '' },
        ],
      },
    },
    edgeLabel: 'AI proposes, you approve',
    team: {
      title: '6 AI coworkers across every department',
      lead: `${N.gm} is the single Q&A and task-dispatch lead; domain coworkers run background work and wait for approval.`,
      members: team('en'),
      leadNote: `${N.gm} coordinates all 9 core apps; ${N.finance}, ${N.marketing}, and ${N.sales} are active in current plans (${N.hr} and ${N.sign} are rolling out next, covered by ${N.finance} and ${N.gm} today).`,
    },
    matrix: {
      title: 'Permission and guardrail matrix',
      lead: 'Every action is mapped to autonomous drafting, human approval, or kernel hard-locks.',
      tiers: {
        autonomous: 'Autonomous',
        approval: 'Human approval',
        locked: 'Kernel hard-locked',
      },
      rows: [
        { action: 'Parse XML/PDF invoices, run 5 checks, and draft entries', owner: `${N.finance}`, tier: 'autonomous' as const },
        { action: 'Triage inbox threads, flag payroll variances, and review clauses', owner: `${N.sales} · ${N.finance} · ${N.gm}`, tier: 'autonomous' as const },
        { action: 'Send customer replies, email campaigns, and social posts (1-click)', owner: `${N.sales} · ${N.marketing}`, tier: 'approval' as const },
        { action: 'Post journal entries to ledger (2FA); pay-run close opens after rule confirmation', owner: `${N.finance}`, tier: 'approval' as const },
        { action: 'Edit or delete posted books and sealed contracts', owner: 'Kernel', tier: 'locked' as const },
        { action: 'Invite members, alter roles, raise budget, or disable kill switch', owner: 'Kernel', tier: 'locked' as const },
      ],
    },
  },
  modules: {
    title: 'One module per department, one org chart',
    lead: 'The people and AI coworkers of each department work on the same data, with the same approvals and the same change log. Turn on the modules you need.',
    deptLabel: 'Department of',
    pageLink: 'See the product page',
    finance: {
      name: 'Ludy Finance',
      body: 'Documents pending approval for purchase and sales invoices, the general journal and ledgers, draft financial statements, receipts and payments, bank statements imported from Excel or CSV, fixed assets, a VAT return export file, Excel in the MISA SME import layouts, books per legal entity and a monthly period lock.',
      points: [
        'Sales invoices: numbers missing from the series are pointed out before you file the return',
        'Purchase invoices: email a client to ask for the invoices that are missing',
        'Replacement and adjustment invoices are booked against the original',
        'A tax calendar per client, the year-end close, and an archive package for each financial year',
      ],
      soonLabel: 'Coming soon',
      soon: 'Fetching the invoice list from the tax portal and comparing sales invoices with it',
      people: [
        { name: 'Lan', initials: 'L', agent: false },
        { name: `${N.finance}`, initials: '', agent: true },
      ],
      inboxTitle: 'Documents pending approval',
      inboxSub: '1 posted, 3 waiting for approval',
      inbox: [
        { title: 'Invoice 00001284, Bao Bì Phú Thịnh', amount: '₫32,832,000', account: 'Acc 152, 1331', tone: 'ok', label: 'Posted' },
        { title: 'Rice purchase, HTX Tân Hồng', amount: '₫148,500,000', account: 'Acc 152', tone: 'warn', label: 'Authority code missing' },
        { title: 'EVN power bill, September', amount: '₫1,946,780', account: 'Acc 6422', tone: 'ok', label: 'Ready to approve' },
        { title: 'Viettel bill, September', amount: '₫880,000', account: 'Acc 6422', tone: 'ok', label: 'Ready to approve' },
      ],
      tail: 'Accounts are learned per vendor. Next time Ludy proposes the account Lan picked.',
      taccount: {
        title: 'Subsidiary ledger, account 331',
        sub: 'Bao Bì Phú Thịnh, after Lan approved',
        debit: 'Dr',
        credit: 'Cr',
        debitRow: ['Payment 03/10', '18,360,000'],
        creditRows: [
          ['Opening balance 01/10', '18,360,000'],
          ['Invoice 00001284, 14/10', '32,832,000'],
        ],
        balanceLabel: 'Credit balance',
        balance: '32,832,000',
      },
      vat: {
        title: 'Expected input VAT, Q4',
        total: '2,688,980',
        rows: [
          { name: 'Bao Bì Phú Thịnh', amount: '2,432,000', pct: 90.4 },
          { name: 'EVN', amount: '176,980', pct: 6.6 },
          { name: 'Viettel', amount: '80,000', pct: 3 },
        ],
      },
      sales: {
        title: 'Sales invoices, gap check',
        sub: 'Series 1C26TGM, year 2026',
        first: 401,
        last: 420,
        gaps: [412, 417],
        summary: 'Posted from number 00000401 to 00000420, 2 numbers missing: 00000412 and 00000417',
        hint: 'A gap is a sales invoice not yet recorded, or one that was cancelled. Check it before you file the return.',
      },
    },
    agents: {
      name: 'Ludy AI',
      body: 'Add AI positions, set each manager, monthly budget and risk limit in the AI team settings.',
      budgetLabel: 'October budget',
      running: 'Running',
      roster: [
        { name: `${N.finance}`, risk: 'R1', manager: 'Manager: Lan', spent: '₫1,240,000 / ₫2,000,000', pct: 62 },
        { name: `${N.marketing}`, risk: 'R1', manager: 'Manager: Minh', spent: '₫310,000 / ₫1,000,000', pct: 31 },
      ],
    },
    tasks: {
      name: 'Team tasks',
      body: 'One team task list for people and AI positions, with due dates and an assignee.',
      doneLabel: 'Done',
      items: [
        { title: 'Reconcile payables with Bao Bì Phú Thịnh', who: `${N.finance}`, initials: '', agent: true, due: '20/10/2026', done: false },
        { title: 'Add the authority code to the HTX Tân Hồng voucher', who: 'Lan', initials: 'L', agent: false, due: '21/10/2026', done: false },
        { title: 'Photograph the ST25 rice for the post', who: 'Minh', initials: 'M', agent: false, due: '18/10/2026', done: false },
        { title: 'Export the September general journal', who: `${N.finance}`, initials: '', agent: true, due: '15/10/2026', done: true },
      ],
    },
    notes: {
      name: 'Ludy Teamwork',
      body: 'My work, Team tasks, Notes and Meetings in one place. Notes about clients, vendors, documents, journal entries and bookings, private to you or shared with the other members; search without typing the tone marks, also in Ctrl K.',
      points: [
        'A private note is readable by you alone; a shared note is read by every member of the organization except viewers',
        'A note written from the screen of a vendor, a customer, a document, a journal entry or a booking shows right there',
        'Download your notes and to-dos as Markdown or JSON',
      ],
      people: [{ name: 'Lan', initials: 'L', agent: false }],
      listTitle: 'Notes',
      linkLabel: 'Attached to',
      pinned: 'Pinned',
      private: 'Private',
      shared: 'Shared',
      items: [
        { title: 'Power bills arrive late, remind the client on the 5th', tags: ['invoices', 'reminder'], link: 'Vendor: EVN', pinned: true, shared: true },
        { title: 'Settle the ST25 rice price with HTX Tân Hồng before 25/10', tags: ['pricing'], link: 'Vendor: Hợp tác xã Tân Hồng', pinned: false, shared: false },
        { title: 'Wholesale rice meeting: the client wants two deliveries', tags: ['booking'], link: 'Booking: Gạo Sạch Miền Tây, 20/10', pinned: false, shared: true },
      ],
      todoTitle: 'My work',
      todoSub: 'Only you see this',
      groups: [
        {
          label: 'Overdue',
          tone: 'warn',
          items: [{ title: 'Call HTX Tân Hồng for the authority code', meta: '16/10/2026', remind: false, note: '', steps: '' }],
        },
        {
          label: 'Today',
          tone: 'accent',
          items: [{ title: 'Check the EVN invoice for September', meta: '16:00, reminder at 15:30', remind: true, note: '', steps: '1 of 3 steps done' }],
        },
        {
          label: 'Next 7 days',
          tone: 'neutral',
          items: [{ title: 'Reconcile payables with Bao Bì Phú Thịnh', meta: '20/10/2026', remind: false, note: 'Handed over as a team task', steps: '' }],
        },
      ],
    },
    crm: {
      name: 'Ludy CRM',
      body: 'Unified Inbox, social comments, customer profiles, companies, deal pipeline and bookings sharing one directory with Finance.',
      points: [
        'Shared team inbox for Zalo OA customer messages and social comments',
        'Contacts and companies shared with Ludy Finance, deal pipeline board and public booking pages',
      ],
      people: [
        { name: 'Hoa', initials: 'H', agent: false },
        { name: `${N.sales}`, initials: '', agent: true },
      ],
    },
    marketing: {
      name: 'Ludy Marketing',
      body: 'Multi-channel social publishing, ad tracking, consent-first Email Marketing and reports in one app.',
      points: [
        'Schedule posts across Facebook, Instagram, TikTok, LinkedIn and Zalo OA with human approval',
        'Track Meta, Google and TikTok ad performance, Email Marketing and unified reports',
      ],
      people: [
        { name: 'Minh', initials: 'M', agent: false },
        { name: `${N.marketing}`, initials: '', agent: true },
      ],
      weekLabel: 'Posting calendar, 16/10 to 22/10/2026',
      todayLabel: 'Today',
      days: [
        { label: 'Fri 16/10', today: false, post: { title: 'How our rice is milled', time: '09:00', channels: ['Facebook'], state: 'Posted', tone: 'ok', art: 'mill' } },
        { label: 'Sat 17/10', today: false, post: null },
        { label: 'Sun 18/10', today: true, post: { title: 'New-season ST25 rice is in', time: '19:30', channels: ['Facebook', 'TikTok'], state: 'Waiting for Minh', tone: 'warn', art: 'rice' } },
        { label: 'Mon 19/10', today: false, post: null },
        { label: 'Tue 20/10', today: false, post: { title: 'We are hiring warehouse staff', time: '08:30', channels: ['LinkedIn'], state: 'Approved', tone: 'ok', art: 'warehouse' } },
        { label: 'Wed 21/10', today: false, post: null },
        { label: 'Thu 22/10', today: false, post: null },
      ],
    },
    // The booking pieces the Ludy CRM page and the sales coworker's suggestion draw.
    sales: {
      calendar: {
        title: 'External calendar of Hoa',
        provider: 'Google Calendar',
        state: 'Connected',
        rows: [
          ['Reads busy times, never titles', 'Yes'],
          ['Write bookings into this calendar', 'On'],
          ['Last synced', '14:05 18/10/2026'],
        ],
      },
      pageTitle: 'Wholesale rice consultation',
      pageSub: '30 minutes, at the Long An warehouse',
      slotsLabel: 'Free times, week of 19/10',
      days: [
        { label: 'Mon 19/10', slots: ['09:00', '10:30', '14:00'] },
        { label: 'Tue 20/10', slots: ['08:30', '14:00', '15:30'], picked: '14:00' },
        { label: 'Wed 21/10', slots: ['09:30'] },
        { label: 'Thu 22/10', slots: [] },
      ],
      noSlots: 'Fully booked',
      pickedLabel: 'Picked',
      booked: { title: 'New booking', who: 'Gạo Sạch Miền Tây Co., Ltd.', when: '14:00, Tue 20/10/2026', state: 'Confirmed' },
      suggest: `A client writes "is Tuesday afternoon OK?": ${N.sales} suggests 14:00 or 15:30, and Hoa checks and sends the reply.`,
    },
    hr: {
      name: 'Ludy HR',
      body: 'Per-person encrypted employee records, contracts, timekeeping, leave ledger, draft payroll and lightweight recruiting.',
      points: [
        'Per-person encrypted IDs, tax codes, social insurance and bank accounts with contract tracking',
        'Paste timekeeping from spreadsheets, flag 40-hour overtime caps and accrue annual leave automatically',
        'Calculate draft monthly payroll, insurance and income tax while keeping individual pay private from accountants',
        `Lightweight recruiting with one-click hire and pseudonymized anomaly checks by ${N.finance}`,
      ],
      soonLabel: 'Coming soon',
      soon: 'Final pay-run approval, bank files, VietQR lists, Finance posting, approved-run tax/insurance sheets and payslip emails',
    },
    sign: {
      name: 'Ludy eSign',
      body: 'Draft contracts or upload PDF and .docx files, bundle 1-5 PDFs, send via direct link or QR scan-to-sign, collect QR deposits and verify sealed files offline.',
      points: [
        'Convert Word (.docx) to A4 PDF cleanly, bundle 1-5 PDF packets and start from 6 SME templates',
        'Place signatures, red stamps, one-click page initials, VAT formulas and optional AI playbook checks',
        'Send via Zalo, direct links or QR scan-to-sign at the counter with optional email OTP and custom branding',
        'Hand off from CRM quotes and meeting minutes, collect QR deposits and export audit packages',
      ],
      soonLabel: 'Coming soon',
      soon: 'Public CA digital signature connections (VNPT SmartCA, Viettel MySign, MISA eSign) and e-labor contract certification',
    },
  },
  trust: {
    title: 'Open source at the core, and your data stays portable',
    lead: 'Run on Ludy Cloud or self-host on your own server; export every ledger and file anytime.',
    metrics: [
      { key: 'modules', label: 'open-source modules', hint: 'All 9 core apps on one ledger' },
      { key: 'testCases', label: 'automated test cases', hint: 'Run before every merge' },
      { key: 'invariantSuites', label: 'invariant safety suites', hint: 'Tenancy, ledger & approvals' },
      { key: 'operations', label: 'verified operations', hint: 'Typed commands & queries' },
    ],
    mapTitle: 'Your server & data',
    mapBadge: 'AGPL-3.0',
    mapBoundary: 'Scoped snippet only',
    mapParts: ['Ludy application', 'Postgres database', 'Files & original invoices'],
    mapAi: 'Optional AI endpoint',
    mapAiNote: 'Toggle anytime; every core workflow runs with AI turned off.',
    mapAiChip: 'Works with AI off',
    cards: [
      { key: 'open', title: 'AGPL-3.0 open source', body: 'Inspect every line of code publicly on GitHub.' },
      { key: 'vn', title: 'Built for real operations', body: 'XML invoices, double-entry books, QR signing, and bank sync.' },
      { key: 'export', title: 'Zero vendor lock-in', body: 'Export clean Excel ledgers, Markdown notes, and sealed PDFs.' },
    ],
  },
  pricing: pricingEn,
  faq: {
    title: 'Frequently asked questions',
    items: [
      {
        q: 'Can I use it if I am not an accountant?',
        a: 'Yes. Drop in an invoice photo or forward XML emails; Ludy runs deterministic checks, explains proposed accounts, and highlights missing fields for approval.',
      },
      {
        q: 'Do the AI coworkers post entries by themselves?',
        a: `No. ${N.finance} and the rest of the team only check numbers and propose drafts; ledger writes always require human two-factor approval.`,
      },
      {
        q: 'Which document formats can Ludy read?',
        a: 'Structured XML e-invoices are parsed deterministically without AI. PDFs and images are read with the AI model you choose.',
      },
      {
        q: 'What is the difference between Ludy Cloud and Self-host?',
        a: 'Both run the exact same codebase. Ludy Cloud lets your team start with a free trial right away with no infrastructure to manage; Self-host runs directly on your own server.',
      },
      {
        q: 'How does an outside accountant work with our company?',
        a: 'Invite them as a member with scoped permissions, or export your journal and ledgers cleanly to Excel.',
      },
      {
        q: 'How do we leave or back up our data?',
        a: 'You can export accounting ledgers, original invoices, sealed eSign envelopes, and Markdown notes whenever needed.',
      },
    ],
    closingCta: {
      title: 'Ready to run your business from one workspace',
      body: 'Create a free Ludy Cloud trial account in a minute, or deploy the full open-source stack on your own server.',
      primary: 'Start free trial',
      secondary: 'Self-host for free',
    },
  },
  footer: {
    navLabel: 'Footer links',
    tagline: 'All-in-one Business OS for solo founders and SMEs. Open source under AGPL-3.0.',
    license: 'Open source under the AGPL-3.0 license',
    github: 'GitHub',
    docs: 'Docs',
    security: 'Security',
    privacy: 'Privacy',
    terms: 'Terms',
    support: 'Support',
    copyright: `© ${new Date().getUTCFullYear()} Ludy`,
  },
};
