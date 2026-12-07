// SPDX-License-Identifier: AGPL-3.0-only
// English copy of the Ludy Teamwork page (/en/teamwork), in the shape of teamwork-vi.ts.
// Example company names stay in Vietnamese (Gạo Sạch Mekong, Gạo Sạch Miền Tây, Bao Bì Phú Thịnh).
import type { TeamworkCopy } from './teamwork-vi';
import { N } from './roster';

export const teamworkEn: TeamworkCopy = {
  appName: 'Ludy Teamwork',
  meta: {
    title: 'Ludy Teamwork: personal tasks, team board, notes and meetings in one app',
    description:
      'Ludy Teamwork brings My work, Team tasks, Markdown notes linked to customers and invoices, and consent-first Meetings with optional AI summaries into one workspace.',
  },
  ogTitle: 'Personal tasks, team tasks, notes and meetings in one place.',
  crumbLabel: 'Breadcrumb',
  hero: {
    title: 'Personal tasks, team board, notes and meetings in one place.',
    lead: `Keep daily tasks, record-linked notes and meeting minutes together. ${N.gm} transcribes and drafts summaries when AI is on.`,
    primary: 'Start free trial',
    secondary: 'Self-host for free',
    note: 'Start free on Ludy Cloud with zero setup, or self-host open source under AGPL-3.0.',
  },
  how: {
    title: 'Four screens for your daily workflow',
    lead: 'Ready for small teams out of the box, even with AI switched off.',
    steps: [
      { name: 'My work', body: 'Track private tasks with due dates, reminders and subtasks. Strictly visible only to you.', outcome: 'Private to you', tone: 'neutral' },
      { name: 'Team tasks', body: 'Assign tasks with clear deadlines to any person or AI coworker position on a shared board.', outcome: 'Shared tracking', tone: 'accent' },
      { name: 'Notes', body: 'Write quickly in Markdown, keep private or share with your team, and attach straight to records.', outcome: 'Right in context', tone: 'ok' },
      { name: 'Meetings', body: 'Record with consent, review AI transcript drafts, extract action items and print A4 minutes.', outcome: 'Clear minutes', tone: 'ok' },
    ],
  },
  groups: {
    title: 'What Ludy Teamwork does today',
    lead: 'Four focused spaces: My work, Team tasks, Notes and Meetings connected to your business data.',
    items: [
      {
        id: 'my-work-and-team-tasks',
        title: 'My work and shared Team tasks',
        lead: 'Keep personal to-dos strictly private while tracking shared team deliverables on one visual board.',
        points: [
          'Grouped into Overdue, Today and Next 7 days with timely bell reminders; private items stay yours alone',
          'Hand off a personal task to a team member or AI coworker position in one click with clear ownership',
          'Export all of your personal notes and tasks to Markdown or JSON at any time',
        ],
      },
      {
        id: 'notes',
        title: 'Private and shared Markdown notes',
        lead: 'Write cleanly in Markdown, start private by default and share with the team only when you confirm.',
        points: [
          'Every new note starts private; only the author can switch visibility to shared with the organization',
          'Supports headings, checklists, tags, pinning, archiving and a 30-day undoable trash bin',
          'Keep shared team knowledge structured instead of buried in fleeting chat messages',
        ],
      },
      {
        id: 'where-you-work',
        title: 'Notes right beside your business records',
        lead: 'The Notes panel sits directly on customer, vendor, invoice, entry and booking screens.',
        points: [
          'Notes created on an invoice, vendor or CRM contact stay linked and surface automatically next time',
          'Choose private or shared right from the record panel without switching screens',
          'Search titles, tags and full text instantly from the Ctrl K command palette',
        ],
      },
      {
        id: 'meetings',
        title: 'Meetings: consent-first recording, AI drafts and A4 minutes',
        lead: 'Record safely with consent, attach meetings to deals or customers and export clean A4 minutes.',
        points: [
          'Record in-app, upload files or capture a browser tab with the Ludy extension after confirming consent',
          'Encrypt audio per meeting with flexible retention (delete after transcript, or 7, 30 or 90 days)',
          `When AI is on, ${N.gm} drafts private transcripts, summaries and action items for your review before sharing`,
        ],
      },
    ],
  },
  coworker: {
    title: `What ${N.gm} does in Ludy Teamwork`,
    lead: `${N.gm} transcribes and drafts meeting summaries on request, while AI positions take assigned Team tasks. Core workflows run normally with AI off.`,
    doesTitle: `${N.gm} and AI positions do`,
    does: [
      'Transcribe and draft private meeting summaries, decisions and action items for the recorder to review',
      'Pick up tasks in Team tasks only when you explicitly assign them with a confirmed description',
    ],
    doesNotTitle: `${N.gm} and AI positions do not`,
    doesNot: [
      'Read, edit or touch your private Notes or My work lists',
      'Record meetings automatically or share AI meeting drafts before you approve',
    ],
  },
  audience: {
    title: 'Who Ludy Teamwork is for',
    lead: 'Built for small teams that want tasks, notes and meeting minutes right beside invoices and CRM.',
    items: [
      {
        title: 'Small business owners',
        body: 'Track team progress, personal tasks and client meeting minutes in one workspace instead of scattered apps.',
      },
      {
        title: 'Accountants and support teams',
        body: 'Leave context directly on invoices, vendors and deals so handoffs stay clear without follow-up chases.',
      },
      {
        title: 'Self-hosters',
        body: 'Open source under AGPL-3.0, keeping every note, task and encrypted meeting recording on your own server.',
      },
    ],
  },
  faq: {
    title: 'Questions about Ludy Teamwork',
    items: [
      {
        q: 'Where did Ludy Notes go?',
        a: 'Ludy Notes merged with My work, Team tasks and Meetings into Ludy Teamwork. Old /notes links redirect straight here.',
      },
      {
        q: 'Who can read My work and private notes?',
        a: 'Only you, not even owners or admins. Only the author can choose to make a private note shared with the organization.',
      },
      {
        q: 'Who sees meeting recordings and AI drafts?',
        a: 'AI transcript and summary drafts are visible only to the recorder until reviewed and explicitly shared with attendees.',
      },
      {
        q: 'How do task reminders work?',
        a: 'Reminders appear in the in-app Ludy notification bell at 8:00 on the due date or 30 minutes before your set time.',
      },
      {
        q: 'Does Ludy Teamwork work with AI turned off?',
        a: 'Yes. My work, Team tasks, Markdown notes, search and A4 meeting minutes all work identically with AI switched off.',
      },
    ],
  },
  cta: {
    title: 'Try Ludy Teamwork with your team',
    body: 'Create a free Ludy Cloud trial in a minute, or self-host the open-source stack with Docker Compose.',
    primary: 'Start free trial',
    secondary: 'See how to self-host',
  },
  fragments: {
    sample: 'Example data',
    screenLabel: 'Ludy Teamwork workspace with progress chart, team workload and notes',
    menuItems: ['My work', 'Team tasks', 'Notes', 'Meetings'],
    activeMenuItem: 2,
    note: {
      label: 'An open note',
      title: 'Electricity bill arrives late, remind client on the 5th',
      tabs: ['Write', 'Preview'],
      current: 1,
      heading: 'September electricity',
      bullets: ['Invoice arrived on the 12th, 7 days late', 'Remind client before the 5th each month'],
      checks: [
        { text: 'Ask EVN about meter cutoff date', done: true },
        { text: 'Resend tariff sheet to client', done: false },
      ],
      linkText: 'Open EVN tariff sheet',
      tags: ['invoice', 'reminder'],
      saved: 'Saved',
      attachedLabel: 'Linked to',
      attached: 'Vendor: EVN',
    },
    share: {
      title: 'Share note with organization',
      body: 'Every organization member will be able to read this note. Switch to shared?',
      confirm: 'Make shared',
      cancel: 'Cancel',
    },
    panel: {
      screen: 'Vendor: EVN',
      sub: 'Electricity, monthly bill',
      title: 'Notes',
      pinned: 'Pinned',
      shared: 'Shared',
      private: 'Private',
      notes: [
        { title: 'Electricity bill arrives late, remind client on the 5th', pinned: true, shared: true },
        { title: 'Switch billing recipient to accounting email', pinned: false, shared: false },
      ],
      paletteLabel: 'Search',
      query: 'invoice',
      group: 'Notes',
      results: ['Electricity bill arrives late, remind client on the 5th', 'Client invoice intake checklist'],
    },
    handover: {
      title: 'Hand off as a team task',
      hint: 'Team members and the assigned position will see this title and description. Edit before handing off.',
      positionLabel: 'Assign to position',
      position: 'Chief Accountant',
      taskLabel: 'Team task title',
      task: 'Reconcile Bao Bì Phú Thịnh balance',
      descLabel: 'Description for team',
      desc: 'Confirm payable balance through 20/10/2026',
      button: 'Hand off task',
    },
    data: {
      title: 'Export your data',
      note: 'Download all of your personal notes and tasks anytime.',
      markdown: 'Download Markdown',
      json: 'Download JSON',
    },
    meeting: {
      label: 'A meeting in Ludy Teamwork',
      title: 'October wholesale rice delivery sync',
      when: '20/10/2026, 14:00 (28 min)',
      linkedLabel: 'Linked to',
      linked: 'Customer: Gạo Sạch Miền Tây',
      consentBadge: 'Recording consent confirmed',
      retention: 'Encrypted audio, 30-day retention',
      draftBadge: `${N.gm} draft, visible only to recorder`,
      summaryTitle: 'Draft summary & decisions',
      summaryPoints: [
        'Deliver 10 tons of ST25 rice in two batches on 24/10 and 31/10 at Long An warehouse',
        'Accounting sends draft invoice 1 day before each batch for review',
      ],
      actionsTitle: 'Action items',
      actions: [
        { text: 'Send two-batch schedule to Gạo Sạch Miền Tây', who: 'Hoa, 21/10' },
        { text: 'Check credit limit before batch 2', who: 'Lan, 28/10' },
      ],
      publishButton: 'Share with attendees',
      minutesButton: 'View minutes',
    },
  },
};
