// SPDX-License-Identifier: AGPL-3.0-only
// Stage 42 S42-5 (#12354, docs/plan/payroll.md section 44): web side of the cross-channel contract for
// the 3-Step Guided Payroll Run. apps/mobile/test/hr-stage42-cross-channel.test.ts pins the same server
// watch hrefs on mobile. Wizard transitions, the MFA approve and publish chain, Global rendering and the
// Stage 41 blocker link are mounted in hr-stage42-guided-payroll.test.tsx.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['hr', 'finance'] }) }));
vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  client: {},
  clientForOrg: () => ({}),
  apiFetch: vi.fn(),
  queryClient: {},
  getCurrentOrg: () => 'demo-org',
  errorMessage: String,
  isStepUpRequired: () => false,
}));

const { resolvePayrollGuidedSearch } = await import('../src/components/hr/HrGuidedPayrollWizard.tsx');

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const RUN_ID = '00000000-0000-4000-8000-000000042501';

describe('Stage 42 S42-5: web cross-channel contract (#12354)', () => {
  it('opens the step and run that each server watch links to', () => {
    const today = readFileSync(join(REPO_ROOT, 'modules/hr/src/today.ts'), 'utf8');
    for (const step of [2, 3] as const) {
      expect(today).toContain(`/hr/payroll?mode=guided&step=${step}&runId=\${`);
      expect(resolvePayrollGuidedSearch(`?mode=guided&step=${step}&runId=${RUN_ID}`)).toEqual({
        mode: 'guided',
        step,
        runId: RUN_ID,
      });
    }
  });

  it('has vi and en titles for both watches, without a coworker chat entry point', () => {
    for (const messages of [en, viMessages]) {
      const json = JSON.stringify(messages);
      for (const key of ['guidedPayrollReadyToReview', 'guidedPayrollPayslipsUnpublished']) {
        expect(json).toContain(`"${key}":`);
      }
    }
    const wizard = readFileSync(
      join(REPO_ROOT, 'apps/app/src/components/hr/HrGuidedPayrollWizard.tsx'),
      'utf8',
    );
    // Comment lines quote the banned labels to forbid them.
    expect(wizard.replace(/^\s*\/\/.*$/gm, '')).not.toMatch(/[Hh][oỏ]i Ly|Ask Ly|tr[oợ] l[yý] Ly|chatbot/i);
  });
});
