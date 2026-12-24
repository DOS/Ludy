// SPDX-License-Identifier: AGPL-3.0-only
// Stage 43 S43-5 (#12522, docs/plan/payroll.md section 45): web side of the cross-channel contract for Job & Pay
// Changes. apps/mobile/test/hr-stage43-cross-channel.test.ts pins the same server watch ids and hrefs on mobile. The
// drawer, the approval queue, the second factor and the timeline are mounted in hr-stage43-job-pay-changes.test.tsx.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { HR_TODAY_WATCH_HREFS, hrTodayWatchHref, safeHrHref } from '../src/lib/vy-hr-watches.ts';

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['hr', 'finance'] }) }));
vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  // Any path answers, so module-level reads in the route's imports work; nothing here fetches.
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    clientForOrg: () => ({}),
    apiFetch: vi.fn(),
    queryClient: new QueryClient(),
    getCurrentOrg: () => 'demo-org',
    errorMessage: String,
    isStepUpRequired: () => false,
  };
});

const { readsJobPayChangesSection, readsScheduledChangesFilter } = await import('../src/routes/hr-employees.tsx');

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const read = (path: string) => readFileSync(join(REPO_ROOT, path), 'utf8');
const VY_ONLY = /[Hh][oỏ]i Ly|Ask Ly|tr[oợ] l[yý] Ly|chatbot/i;
const WATCHES = [
  {
    id: 'hr-job-pay-change-pending-approval',
    href: '/hr/employees?tab=approvals&section=job_pay_changes',
    title: 'jobPayChangePendingApproval',
    opens: { queue: true, scheduled: false },
  },
  {
    id: 'hr-job-pay-change-scheduled-due',
    href: '/hr/employees?tab=directory&filter=scheduled_changes',
    title: 'jobPayChangeScheduledDue',
    opens: { queue: false, scheduled: true },
  },
] as const;

/** Every string leaf of a message tree, by its dotted path. */
function leaves(value: unknown, path = ''): [string, string][] {
  if (typeof value === 'string') return [[path, value]];
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => leaves(child, path === '' ? key : `${path}.${key}`));
}

describe('Stage 43 S43-5: web cross-channel contract (#12522)', () => {
  it('opens the view that each server watch links to', () => {
    const today = read('modules/hr/src/today.ts');
    expect(Object.keys(HR_TODAY_WATCH_HREFS)).toEqual(WATCHES.map((w) => w.id));
    for (const { id, href, title, opens } of WATCHES) {
      // The id, title and href are of one and the same server item.
      const at = today.indexOf(`id: '${id}'`);
      expect(at, id).toBeGreaterThan(-1);
      const item = today.slice(at, today.indexOf('});', at));
      expect(item).toContain(`hrTitle('${title}'`);
      expect(item).toContain(`href: '${href}'`);

      expect(hrTodayWatchHref(id)).toBe(href);
      expect(safeHrHref(href)).toBe(href);
      const search = href.slice(href.indexOf('?'));
      expect({ queue: readsJobPayChangesSection(search), scheduled: readsScheduledChangesFilter(search) }, id).toEqual(opens);
    }
  });

  it('has a vi and an en title for both watches, with the same placeholders', () => {
    for (const { title } of WATCHES) {
      const [enTitle, viTitle] = [en, viMessages].map((messages) =>
        leaves(messages).filter(([path]) => path.endsWith(`.${title}`)),
      );
      expect(enTitle, title).toHaveLength(1);
      expect(viTitle, title).toHaveLength(1);
      expect(viTitle![0]![0]).toBe(enTitle![0]![0]);
      expect(viTitle![0]![1]).not.toBe(enTitle![0]![1]);
      for (const [, text] of [...enTitle!, ...viTitle!]) {
        expect(text).toContain('{count, plural,');
        expect(text).not.toMatch(VY_ONLY);
      }
    }
  });

  it('offers no way to chat with Ly, with or without Vietnamese accents (#1210)', () => {
    for (const phrase of ['Hỏi Ly', 'Hoi Ly', 'hỏi Ly', 'Ask Ly', 'trợ lý Ly', 'tro ly Ly', 'Chatbot']) {
      expect(phrase).toMatch(VY_ONLY);
    }
    for (const file of [
      'components/hr/hr-job-pay-change-drawer.tsx',
      'components/hr/hr-job-pay-change-actions.tsx',
      'components/hr/hr-employee-lifecycle-timeline.tsx',
      'components/hr/hr-employee-peek-sheet.tsx',
      'lib/vy-hr-watches.ts',
    ]) {
      // Comment lines quote the banned labels to forbid them.
      expect(read(`apps/app/src/${file}`).replace(/^\s*(?:\/\/|\*).*$/gm, ''), file).not.toMatch(VY_ONLY);
    }
    for (const messages of [en, viMessages]) {
      for (const [path, text] of leaves(messages.hrEmployees)) expect(text, path).not.toMatch(VY_ONLY);
    }
  });
});
