// SPDX-License-Identifier: AGPL-3.0-only
// Stage 42 S42-5 (#12354, docs/plan/payroll.md section 44): mobile side of the cross-channel contract for
// the 3-Step Guided Payroll Run. apps/app/test/hr-stage42-cross-channel.test.tsx pins the same server
// watch hrefs on web. Wizard actions, 48 pt targets, the biometric and MFA gate, the cache purge triggers,
// contract import hygiene and Global parity are covered in hr-stage42-guided-payroll.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import {
  actionFeedItemTitleKey,
  HR_GUIDED_PAYROLL_WATCH_IDS,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const RUN_ID = '00000000-0000-4000-8000-000000042501';
const WATCHES = [
  { id: 'hr-guided-payroll-ready-to-review', step: 2 },
  { id: 'hr-guided-payroll-payslips-unpublished', step: 3 },
] as const;

describe('Stage 42 S42-5: mobile cross-channel contract (#12354)', () => {
  it('opens the step and run that each server watch links to, with vi and en titles', () => {
    expect(HR_GUIDED_PAYROLL_WATCH_IDS).toEqual(WATCHES.map((w) => w.id));
    const today = readFileSync(join(REPO_ROOT, 'modules/hr/src/today.ts'), 'utf8');
    for (const { id, step } of WATCHES) {
      expect(today).toContain(`id: '${id}'`);
      expect(today).toContain(`/hr/payroll?mode=guided&step=${step}&runId=\${`);
      expect(
        resolveActionFeedNavigation(
          { id, href: `/hr/payroll?mode=guided&step=${step}&runId=${RUN_ID}` },
          { canOpenTeam: true },
        ),
      ).toMatchObject({
        kind: 'in-app-section',
        section: 'payroll-close',
        guidedStep: step,
        runId: RUN_ID,
      });
      for (const lang of ['vi', 'en'] as const) {
        const key = actionFeedItemTitleKey(id);
        const title = createTranslator(lang)(key as Parameters<ReturnType<typeof createTranslator>>[0]);
        expect(title).not.toBe(key);
        expect(title).not.toMatch(/[Hh][oỏ]i Ly|Ask Ly/i);
      }
    }
  });
});
