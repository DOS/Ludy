// SPDX-License-Identifier: AGPL-3.0-only
// English copy of the Ludy HR page (/en/hr), in the shape of hrm-vi.ts.
// Example company name stays in Vietnamese (Gạo Sạch Mekong); employee sample names stay ASCII.
import type { HrmCopy } from './hrm-vi';
import { N } from './roster';

export const hrmEn: HrmCopy = {
  appName: 'Ludy HR',
  meta: {
    title: 'Ludy HR: employee records, timekeeping, payroll and hiring for SMEs',
    description:
      'Ludy HR keeps per-person encrypted employee records, labor contracts, timekeeping, annual leave, monthly payroll, statutory sheets and lightweight recruiting in one app.',
  },
  ogTitle: 'Employee records, timekeeping, payroll and hiring in one place.',
  crumbLabel: 'Breadcrumb',
  hero: {
    title: 'Employee records, timekeeping, payroll and hiring for SMEs.',
    lead: `Keep individual salaries private for owners, calculate payroll with fixed rules and let ${N.finance} flag anomalies on pseudonymized data.`,
    primary: 'Start free trial',
    secondary: 'Self-host for free',
    note: 'Start free on Ludy Cloud with zero setup, or self-host open source under AGPL-3.0.',
  },
  how: {
    title: 'Four steps from employee profile to monthly payroll',
    lead: 'Ready for teams of 3 to 30 out of the box, even with AI switched off.',
    steps: [
      { name: 'Profiles & contracts', body: 'Add employees, dependents and contracts. IDs, tax codes, insurance and bank numbers encrypt per person.', outcome: 'Encrypted per person', tone: 'neutral' },
      { name: 'Time & leave', body: 'Paste from Excel or upload CSV. Fixed rules warn over the 40h monthly overtime cap and accrue leave.', outcome: 'Hours checked', tone: 'ok' },
      { name: 'Payroll & review', body: `Fixed rules compute insurance, PIT and 13th-month pay; ${N.finance} flags pay anomalies using aliases only.`, outcome: 'Draft pay run', tone: 'accent' },
      { name: 'Reports & handoff', body: 'Export the Labor Register, 01/PLI report and send aggregate entries to Finance without exposing pay.', outcome: 'Salaries private', tone: 'ok' },
    ],
  },
  groups: {
    title: 'What Ludy HR does today',
    lead: 'Five focused SME workflows: encrypted records, timekeeping and leave, payroll math, recruiting and private AI.',
    items: [
      {
        id: 'records-and-contracts',
        title: 'Encrypted employee records and labor contracts',
        lead: 'Manage staff per legal entity, encrypt sensitive IDs per person and track contract and probation dates.',
        points: [
          'Encrypt national ID, tax code, social insurance and bank account per employee with zero ID photos stored',
          'Track optional departments and append-only contract history across indefinite, fixed-term and probation',
          'Flag expiring contracts and probation caps; export Labor Register and 01/PLI reports to Excel or JSON',
        ],
      },
      {
        id: 'timekeeping-and-leave',
        title: 'Fast timekeeping imports and annual leave accrual',
        lead: 'Bring monthly attendance into payroll in seconds from spreadsheets and sync approved leave automatically.',
        points: [
          'Paste from spreadsheets or upload CSV/TSV for unpaid leave, night shifts and overtime with row preview',
          'Flag overtime above the 40-hour monthly statutory cap automatically before closing the pay run',
          'Accrue annual leave monthly, add 1 seniority day every 5 years and sync approved unpaid days in one click',
        ],
      },
      {
        id: 'payroll-and-handoff',
        title: 'Monthly payroll, statutory funds and private handoff',
        lead: 'Exact decimal math on fixed rules. Owners see individual payslips while accountants see aggregate totals.',
        points: [
          'Compute gross pay, 5 insurance funds, dependent deductions, progressive PIT, 13th-month pay and severance',
          'Enforce salary privacy at the database layer so only owners and admins can open individual pay lines',
          'Prepare per-bank Excel templates, D02-LT, 05/KK-TNCN, 05/QTT-TNCN sheets and aggregate Finance entries',
        ],
      },
      {
        id: 'lightweight-recruiting',
        title: 'Lightweight recruiting to one-click hire',
        lead: 'Track open roles and candidate stages inside Ludy without paying for a separate ATS tool.',
        points: [
          'Run a clear 6-stage pipeline from Applied to Hired; add candidates directly even without an opening',
          'Suggest free interview slots and create calendar events without exposing candidate names in titles',
          'Click Hire once to create the employee profile and contract; erase closed candidate data under PDPL',
        ],
      },
      {
        id: 'ai-coworker-privacy',
        title: `${N.finance} checks anomalies on pseudonymized data`,
        lead: `${N.finance} sees only temporary aliases and flags within your AI budget, never real names or ID numbers.`,
        points: [
          'Replace names with aliases (E1, E2, C1) and block IDs, tax codes, bank accounts and addresses before AI calls',
          'Summarize pay swings over 20%, new hires, exits, overtime warnings and interview questions',
          'When AI is off or budget ends, payroll math, timekeeping, 01/PLI exports and recruiting keep running',
        ],
      },
    ],
  },
  soon: {
    title: 'Coming soon',
    lead: 'Final pay-run approval unlock and direct eSign contract sending are next.',
    label: 'Coming soon',
    items: [
      { title: 'Final pay-run approval and auto Finance posting', body: 'Freeze monthly pay runs with 2FA, export per-bank salary files and hand off aggregate entries to Finance.' },
      { title: 'HTKK tax XML exports and secure payslip emails', body: 'Generate PIT XML filings and send private individual payslips by email.' },
      { title: 'Send labor contracts via Ludy eSign', body: 'Turn employee contract terms into a Ludy eSign envelope in one click with renewal reminders.' },
    ],
  },
  coworker: {
    title: `What ${N.finance} does in Ludy HR`,
    lead: `${N.finance} is your AI finance coworker coordinated by ${N.gm}. Fixed rules handle all payroll and leave math even with AI off.`,
    doesTitle: `${N.finance} does`,
    does: [
      'Flags net pay swings over 20%, overtime warnings and explains payslips using pseudonymized figures',
      'Checks missing profile fields, probation dates and expiring contracts before 01/PLI exports',
      'Summarizes candidate fit and drafts practical interview questions without seeing real names',
    ],
    doesNotTitle: `${N.finance} does not`,
    doesNot: [
      'Calculate salaries, insurance or income tax: deterministic rules always run the math',
      'Receive real names, national IDs, tax codes, bank accounts or home addresses',
      'Approve pay runs, export bank files or reject candidates on your behalf',
    ],
  },
  audience: {
    title: 'Who Ludy HR is for',
    lead: 'Built for small businesses that need simple HR, strict salary privacy and clean accounting handoff.',
    items: [
      {
        title: 'Owners with 3 to 30 staff',
        body: 'Track contracts, annual leave, monthly payroll and hiring in one place without exposing salaries to other teams.',
      },
      {
        title: 'Businesses with external accountants',
        body: 'Owners keep individual pay details in Ludy HR while accountants approve only department-level Finance totals.',
      },
      {
        title: 'Self-hosters',
        body: 'Open source under AGPL-3.0 with Docker Compose, keeping every encrypted employee record on your own server.',
      },
    ],
  },
  faq: {
    title: 'Questions about Ludy HR',
    items: [
      {
        q: 'Can accountants see individual employee salaries?',
        a: 'No, unless they also hold Owner or Admin roles. Accountants see only department-level aggregate payroll totals in Ludy Finance.',
      },
      {
        q: 'What can I use in Ludy HR today?',
        a: 'Encrypted employee profiles, contracts, timekeeping imports, leave ledgers, recruiting, 01/PLI exports and draft pay runs are ready today.',
      },
      {
        q: 'How are IDs and bank accounts protected?',
        a: 'Each employee gets their own encryption key for IDs, tax codes, insurance and bank accounts, with an audit log on every read.',
      },
      {
        q: 'Does Ludy transfer salaries or file tax forms automatically?',
        a: 'No. Ludy prepares per-bank Excel templates and D02-LT, 05/KK-TNCN, 05/QTT-TNCN sheets for you to review and upload.',
      },
      {
        q: 'Does Ludy HR work fully with AI turned off?',
        a: `Yes. Profiles, timekeeping, leave accrual, payroll math, exports and recruiting all run on fixed rules. ${N.finance} is optional.`,
      },
    ],
  },
  cta: {
    title: 'Run simple, private HR and payroll with Ludy HR',
    body: 'Create a free Ludy Cloud trial in a minute, or self-host the open-source stack with Docker Compose.',
    primary: 'Start free trial',
    secondary: 'See how to self-host',
  },
  fragments: {
    sample: 'Example data',
    hero: {
      label: 'Draft October 2026 pay run in Ludy HR with cost breakdown chart, fixed-rule checks and private accounting handoff',
      runTitle: 'October 2026 pay run',
      runState: 'Draft',
      roleBadge: 'Owners & Admins only',
      employeesCount: '12 employees · 26 standard days',
      rows: [
        { name: 'Nguyen Minh Duc', dept: 'Production · Indefinite contract', gross: '₫18,500,000', net: '₫16,557,500', tag: 'Overtime 18h / 40h', tone: 'ok' },
        { name: 'Tran Thi Mai', dept: 'Sales · 12-month contract', gross: '₫15,200,000', net: '₫13,604,000', tag: '9 leave days left', tone: 'neutral' },
        { name: 'Le Hoang Nam', dept: 'Admin · 60-day probation', gross: '₫11,900,000', net: '₫10,710,000', tag: '85% base wage', tone: 'accent' },
      ],
      grossLabel: 'Total gross pay',
      grossTotal: '₫186,400,000',
      netLabel: 'Total net pay',
      netTotal: '₫167,120,000',
      lyTitle: `${N.finance} anomaly check (aliases)`,
      lyBadge: 'Proposed',
      lyNote: 'Alias E1 overtime rose 24% vs Sept while staying under the 40h cap. Alias E3 probation ends in 9 days.',
      privacyBadge: 'Zero real names, IDs or bank accounts sent to AI',
      handoffTitle: 'Handoff to Ludy Finance',
      handoffSub: 'Aggregate voucher by department, four-eyes check',
      handoffLines: [
        ['Wages & employer insurance by department', '₫222,748,000'],
        ['Net wages (₫167.1M), insurance & PIT (₫55.6M)', '₫222,748,000'],
      ],
      gateNote: 'Accountants see department totals only, never individual pay',
    },
    records: {
      title: 'Per-person encryption & contract checks',
      sub: 'Gạo Sạch Mekong',
      sealedTitle: 'Fields encrypted under each employee key',
      sealedFields: ['National ID / passport', 'Personal tax code', 'Social insurance number', 'Bank account number'],
      contractsTitle: 'Automatic contract & probation checks',
      alerts: [
        { person: 'Tran Thi Mai · Sales', detail: '12-month fixed-term (1 of 2), expires 30/11/2026', badge: 'Expiring soon', tone: 'warn' },
        { person: 'Le Hoang Nam · Admin', detail: 'Max 60-day probation at 85% base wage', badge: 'Labor Code pass', tone: 'ok' },
      ],
      exportsTitle: 'Ready to export from employee records',
      exports: ['Labor Management Register (.xlsx, .json)', 'Semiannual 01/PLI report (.xlsx, .json)'],
    },
    timekeeping: {
      title: 'Timekeeping import & annual leave ledger',
      sub: 'Paste from spreadsheets or upload CSV, TSV',
      importBadge: '12/12 rows validated',
      otTitle: '40-hour monthly overtime cap check',
      otRows: [
        { name: 'Nguyen Minh Duc', regular: '26 days', ot: '18h overtime', status: 'Pass (under 40h)', tone: 'ok' },
        { name: 'Pham Thu Ha', regular: '25 days · 1 unpaid leave', ot: '42h overtime', status: 'Over 40h cap', tone: 'warn' },
      ],
      leaveTitle: 'Accrued annual leave & 5-year seniority',
      leavePerson: 'Nguyen Minh Duc · 6 years tenure (+1 seniority day)',
      leaveStats: [
        ['Annual entitlement', '13 days'],
        ['Taken this year', '4 days'],
        ['Remaining balance', '9 days'],
      ],
    },
    payroll: {
      title: 'Payroll math, settlements & access split',
      sub: 'Exact decimal math, zero rounding drift',
      calcItems: [
        { label: 'Mandatory insurance (5 funds)', value: 'Employee & employer BHXH, BHYT, BHTN shares' },
        { label: 'Personal income tax', value: 'Progressive brackets or 10% flat withholding' },
        { label: '13th-month & severance', value: 'Completed months & Labor Code Art. 46' },
      ],
      splitTitle: 'Visibility boundary between Owners and Accountants',
      ownerBoxTitle: 'Owners & Admins (Ludy HR)',
      ownerBoxBody: 'See individual pay lines, payslips, bank templates and D02-LT, 05/KK-TNCN, 05/QTT-TNCN sheets.',
      accountantBoxTitle: 'Four-eyes Accountant (Ludy Finance)',
      accountantBoxBody: 'Sees only aggregate totals by admin, sales and production accounts plus cash alerts.',
    },
    recruiting: {
      title: 'Lightweight recruiting & one-click hire',
      sub: 'Add candidates with or without an opening',
      openingTitle: 'Channel sales representative · Region I',
      stages: [
        { stage: 'Screening', count: '3' },
        { stage: 'Interview', count: '2' },
        { stage: 'Offer', count: '1' },
      ],
      calendarTitle: 'Work calendar interview event',
      calendarEvent: 'Interview: Channel sales rep · 14:00 22/10/2026',
      calendarPrivacy: 'Calendar title never exposes candidate name or phone',
      hireAction: 'One-click Hire: creates employee profile and contract',
      eraseAction: 'Closed candidate: erases personal details under PDPL',
    },
    coworker: {
      title: `${N.finance} reads aliases only & AI-off fallback`,
      sub: 'Metered by monthly budget in Ludy AI',
      shieldTitle: 'Privacy shield before any AI call',
      keptInServer: 'Kept on server: names, IDs, tax codes, BHXH numbers, bank accounts, addresses',
      sentToModel: 'Sent to AI: aliases E1, E2, C1 with pseudonymized figures and rule flags',
      briefTitle: `${N.finance} screening brief for alias C1`,
      briefBody: 'Matches 4/4 required skills; expected pay fits band. Suggests asking about distributor onboarding.',
      aiOffTitle: 'When AI is off or monthly budget ends',
      aiOffBody: `${N.finance} pauses: payroll math, timekeeping, leave balances and 01/PLI exports keep running.`,
    },
  },
};
