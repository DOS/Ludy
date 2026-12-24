// SPDX-License-Identifier: AGPL-3.0-only
// Stage 43 S43-5 (#12522, docs/plan/payroll.md section 45): mobile side of the cross-channel contract for Job & Pay
// Changes. apps/app/test/hr-stage43-cross-channel.test.tsx pins the same server watch ids and hrefs on web. The actions,
// the second factor, the cache purge triggers, 48 pt targets and Global parity are covered in
// hr-stage43-job-pay-changes.test.ts.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import { HR_JOB_PAY_CHANGE_MESSAGES } from '../src/screens/hr/i18n-job-pay-change.ts';
import {
  actionFeedItemTitleKey,
  HR_JOB_PAY_CHANGE_WATCH_IDS,
  projectJobPayChangeTodayWatches,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const MOBILE_SRC = join(REPO_ROOT, 'apps/mobile/src');
const VY_ONLY = /[Hh][oỏ]i Ly|Ask Ly|tr[oợ] l[yý] Ly|chatbot/i;
const WATCHES = [
  {
    id: 'hr-job-pay-change-pending-approval',
    href: '/hr/employees?tab=approvals&section=job_pay_changes',
    changeFilter: 'pending_approval',
  },
  {
    id: 'hr-job-pay-change-scheduled-due',
    href: '/hr/employees?tab=directory&filter=scheduled_changes',
    changeFilter: 'scheduled',
  },
] as const;

const sources = readdirSync(MOBILE_SRC, { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.tsx?$/.test(file))
  .map((file) => ({ file, text: readFileSync(join(MOBILE_SRC, file), 'utf8') }));

describe('Stage 43 S43-5: mobile cross-channel contract (#12522)', () => {
  it('opens the queue that each server watch links to, with vi and en titles', () => {
    expect(HR_JOB_PAY_CHANGE_WATCH_IDS).toEqual(WATCHES.map((w) => w.id));
    const today = readFileSync(join(REPO_ROOT, 'modules/hr/src/today.ts'), 'utf8');
    for (const { id, href, changeFilter } of WATCHES) {
      // The id and the href are of one and the same server item.
      const at = today.indexOf(`id: '${id}'`);
      expect(at, id).toBeGreaterThan(-1);
      expect(today.slice(at, today.indexOf('});', at))).toContain(`href: '${href}'`);

      // The row keeps the server's link, and the tap opens the matching queue.
      const rows = projectJobPayChangeTodayWatches([{ id, app: 'hr', count: 2, severity: 'warn', href }], '2027-01-01');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id, href, count: 2 });
      const target = resolveActionFeedNavigation({ id, href }, { canOpenTeam: true });
      expect(target).toMatchObject({ kind: 'in-app-section', section: 'job-pay-change', changeFilter });

      const key = actionFeedItemTitleKey(id);
      const titles = (['vi', 'en'] as const).map((lang) => createTranslator(lang)(key));
      expect(new Set([key, ...titles]).size).toBe(3);
      for (const title of titles) expect(title).not.toMatch(VY_ONLY);
    }
  });

  it('offers no way to chat with Ly, with or without Vietnamese accents (#1210)', () => {
    for (const phrase of ['Hỏi Ly', 'Hoi Ly', 'hỏi Ly', 'Ask Ly', 'trợ lý Ly', 'tro ly Ly', 'Chatbot']) {
      expect(phrase).toMatch(VY_ONLY);
    }
    const stage43 = ['HrJobPayChangeSection.tsx', 'HrEmployeeTimelineSheet.tsx', 'HrOpsPulseSection.tsx', 'job-pay-change-model.ts'];
    for (const name of stage43) {
      const source = sources.find(({ file }) => file.endsWith(name));
      expect(source, name).toBeDefined();
      // Comment lines quote the banned labels to forbid them.
      expect(source?.text.replace(/^\s*(?:\/\/|\*).*$/gm, ''), name).not.toMatch(VY_ONLY);
    }
    expect(Object.keys(HR_JOB_PAY_CHANGE_MESSAGES.en).sort()).toEqual(Object.keys(HR_JOB_PAY_CHANGE_MESSAGES.vi).sort());
    for (const messages of [HR_JOB_PAY_CHANGE_MESSAGES.vi, HR_JOB_PAY_CHANGE_MESSAGES.en]) {
      for (const [key, text] of Object.entries(messages)) expect(text, key).not.toMatch(VY_ONLY);
    }
  });

  it('imports no workspace package but the API client', () => {
    expect(sources.length).toBeGreaterThan(100);
    for (const { file, text } of sources) {
      const imported = [...text.matchAll(/(?:from|import|require)\s*\(?\s*['"](@ludy\/[^'"]+)['"]/g)].map((m) => m[1]);
      expect(imported.filter((name) => name !== '@ludy/client'), file).toEqual([]);
    }
  });
});
