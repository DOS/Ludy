// SPDX-License-Identifier: AGPL-3.0-only
// Stage 20 (#8137, #8138, #8139): End-to-end Playwright test for Payroll Variance Workbench,
// Ly Zero-PII Payroll Variance Digest (`hr.payroll.runs.varianceDigest`), VN Bank Presets & Interbank Export:
// 1. Seed 2 departments, 3 employees (2 with VCB/TCB accounts, 1 missing bank/account), and 3 monthly runs (2026-01, 2026-02, 2026-03).
// 2. Open /hr/payroll -> 2026-03 run: verify variance KPIs, >20% filter toggle, baseline switch (2026-02 -> 2026-01),
//    and click "Hỏi Ly tóm tắt biến động" to verify AI-off deterministic digest (D1..Dn, E1..En, zero PII).
// 3. Open /hr/bank-templates: test 1-click VCB/TCB/BIDV/MB preset quick-fill & save.
// 4. Re-open approved 2026-03 run: verify <HrBankExportPanel /> readiness summary counts, missing-bank alert,
//    VCB preset selection, and same-bank vs interbank (`all_employees`) scope toggle.
// 5. Desktop & 375x812 mobile viewport horizontal overflow check + >= 44px touch targets + WCAG 2.2 AA AxeBuilder scan.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { exec } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function requireAccessToken(page: Page): Promise<string> {
  const session = await storedSession(page);
  if (!session?.access_token) throw new Error('Expected active browser session with access_token');
  return session.access_token;
}

async function postRpc(
  request: APIRequestContext,
  path: string,
  token: string,
  slug: string | null,
  input: unknown,
): Promise<{ status: number; text: string; json: unknown }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  if (slug) headers['x-ludy-org'] = slug;
  const response = await request.post(`/api/rpc/${path}`, {
    headers,
    data: { json: input },
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status(), text, json };
}

async function assertMinTouchHeight(locator: Locator, label: string, minHeight = 44): Promise<void> {
  await expect(locator, `${label} should be visible`).toBeVisible();
  const box = await locator.boundingBox();
  expect(box?.height ?? 0, `${label} touch target height >= ${minHeight}px`).toBeGreaterThanOrEqual(minHeight);
}

async function scanPanelA11y(page: Page, testId: string, label: string): Promise<string[]> {
  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view + 1) {
    problems.push(`${label}: scrolls sideways (${widths.page}px in ${widths.view}px)`);
  }
  await page.evaluate(async (id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (!el) return;
    const anims = el.getAnimations({ subtree: true });
    await Promise.allSettled(anims.map((a) => a.finished));
  }, testId);
  const scan = await new AxeBuilder({ page })
    .include(`[data-testid="${testId}"]`)
    .withTags(WCAG_TAGS)
    .analyze();
  for (const v of scan.violations.filter((x) => x.impact === 'serious' || x.impact === 'critical')) {
    problems.push(
      `${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }
  return problems;
}

test('Stage 20 Payroll Variance, Ly Zero-PII Digest, Bank Presets & Interbank Export + 375px WCAG 2.2 AA', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const ownerEmail = newEmail('hr-s20-owner');
  const empAnName = 'Nguyễn Văn An';
  const empBinhName = 'Trần Thị Bình';
  const empCuongName = 'Lê Văn Cường';

  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Stage 20 Payroll');
  const ownerToken = await requireAccessToken(page);

  let salesDeptId = '';
  let opsDeptId = '';
  let empAnId = '';
  let janRunId = '';
  let marRunId = '';

  await test.step('0. Seed departments, 3 employees (VCB, TCB, missing bank), and 3 monthly runs', async () => {
    const salesDept = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
      name: 'Phòng Kinh doanh',
      code: 'KD',
      payFunction: 'sales',
    });
    expect(salesDept.status, `add sales dept failed: ${salesDept.text}`).toBe(200);
    salesDeptId = (salesDept.json as { json: { departmentId: string } }).json.departmentId;

    const opsDept = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
      name: 'Phòng Vận hành',
      code: 'VH',
      payFunction: 'admin',
    });
    expect(opsDept.status, `add ops dept failed: ${opsDept.text}`).toBe(200);
    opsDeptId = (opsDept.json as { json: { departmentId: string } }).json.departmentId;

    const addAn = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empAnName,
      departmentId: salesDeptId,
      jobTitle: 'Trưởng nhóm kinh doanh',
      bankCode: 'VCB',
      accountNumber: '001100001111',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    expect(addAn.status, `add empAn failed: ${addAn.text}`).toBe(200);
    empAnId = (addAn.json as { json: { employeeId: string } }).json.employeeId;

    const addBinh = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empBinhName,
      departmentId: opsDeptId,
      jobTitle: 'Chuyên viên vận hành',
      bankCode: 'TCB',
      accountNumber: '190012345678',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '12000000',
      },
    });
    expect(addBinh.status, `add empBinh failed: ${addBinh.text}`).toBe(200);

    const addCuong = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empCuongName,
      departmentId: salesDeptId,
      jobTitle: 'Nhân viên kinh doanh',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '10000000',
      },
    });
    expect(addCuong.status, `add empCuong failed: ${addCuong.text}`).toBe(200);

    const janRun = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
      month: '2026-01',
    });
    expect(janRun.status, `open jan run failed: ${janRun.text}`).toBe(200);
    janRunId = (janRun.json as { json: { runId: string } }).json.runId;

    const febRun = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
      month: '2026-02',
    });
    expect(febRun.status, `open feb run failed: ${febRun.text}`).toBe(200);

    const marRun = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
      month: '2026-03',
    });
    expect(marRun.status, `open mar run failed: ${marRun.text}`).toBe(200);
    marRunId = (marRun.json as { json: { runId: string } }).json.runId;

    // Add a bonus on empAn in 2026-03 so |Δ Net| > 20%
    const marSheet = await postRpc(page.request, 'hr/payroll/runs/sheet', ownerToken, slug, {
      runId: marRunId,
    });
    expect(marSheet.status).toBe(200);
    const lines = (marSheet.json as { json: { lines: Array<{ id: string; employeeId: string }> } }).json.lines;
    const empAnLineId = lines.find((l) => l.employeeId === empAnId)?.id ?? '';
    expect(empAnLineId).not.toBe('');

    const setBonus = await postRpc(page.request, 'hr/payroll/lines/setInputs', ownerToken, slug, {
      lineId: empAnLineId,
      inputs: {
        bonus: '6000000',
      },
    });
    expect(setBonus.status, `setInputs failed: ${setBonus.text}`).toBe(200);

    // Promote 2026-03 run to approved so HrBankExportPanel renders alongside variance workbench
    exec(
      `UPDATE ludy_hr.payroll_run
          SET status = 'approved',
              approved_by = created_by,
              approved_at = now(),
              approval = '{}'::jsonb
        WHERE id = :'runId'::uuid`,
      { runId: marRunId },
    );
  });

  await test.step('1. Variance workbench filters, baseline switch, and Ly zero-PII digest (AI off)', async () => {
    await page.goto(`/o/${slug}/hr/payroll`);
    const marRow = page.getByTestId('hr-run-row').filter({ hasText: '2026-03' }).first();
    await expect(marRow).toBeVisible();
    await marRow.getByTestId('hr-run-view').click();

    const variancePanel = page.getByTestId('hr-variance-panel');
    await expect(variancePanel).toBeVisible();
    await expect(variancePanel.getByTestId('hr-variance-kpi-strip')).toBeVisible();
    await expect(variancePanel.getByTestId('hr-variance-baseline-badge')).toContainText('2026-02');
    await expect(variancePanel.getByTestId('hr-variance-table')).toContainText(empAnName);

    // Filter |Δ Net| > 20%
    await variancePanel.getByTestId('hr-variance-over20-toggle').click();
    await expect(variancePanel.getByTestId('hr-variance-table')).toContainText(empAnName);
    await expect(variancePanel.getByTestId('hr-variance-table')).not.toContainText(empBinhName);
    await variancePanel.getByTestId('hr-variance-over20-toggle').click();
    await expect(variancePanel.getByTestId('hr-variance-table')).toContainText(empBinhName);

    // Switch baseline run to 2026-01
    await variancePanel.getByTestId('hr-variance-baseline-select').selectOption(janRunId);
    await expect(variancePanel.getByTestId('hr-variance-baseline-badge')).toContainText('2026-01');

    // Ask Ly to summarize variance (deterministic AI-off fallback, zero PII)
    const aiPanel = variancePanel.getByTestId('hr-variance-ai-panel');
    await expect(aiPanel).toBeVisible();
    await aiPanel.getByTestId('hr-variance-ai-btn').click();

    const aiResult = aiPanel.getByTestId('hr-variance-ai-result');
    await expect(aiResult).toBeVisible();
    await expect(aiResult.getByTestId('hr-variance-ai-status')).toContainText(
      'AI đang tắt (bản chuẩn xác)',
    );
    await expect(aiResult.getByTestId('hr-variance-ai-fallback-note')).toBeVisible();
    await expect(aiResult.getByTestId('hr-variance-ai-summary')).toContainText('2026-03');
    await expect(aiResult.getByTestId('hr-variance-ai-summary')).toContainText('2026-01');
    await expect(aiResult.getByTestId('hr-variance-ai-highlights')).toContainText('D1');
    await expect(aiResult.getByTestId('hr-variance-ai-highlights')).toContainText('E1');
    await expect(aiResult.getByTestId('hr-variance-ai-advisory')).toBeVisible();

    // Ensure zero employee or department real names appear in the AI digest result
    const aiText = (await aiResult.textContent()) ?? '';
    expect(aiText).not.toContain(empAnName);
    expect(aiText).not.toContain(empBinhName);
    expect(aiText).not.toContain(empCuongName);
    expect(aiText).not.toContain('Phòng Kinh doanh');
    expect(aiText).not.toContain('Phòng Vận hành');

    // Desktop WCAG 2.2 AA scan on variance panel
    expect(await scanPanelA11y(page, 'hr-variance-panel', 'desktop /hr/payroll variance panel')).toEqual([]);
  });

  await test.step('2. VN bank template 1-click presets (VCB/TCB/BIDV/MB) & bank export readiness/interbank scope', async () => {
    await page.goto(`/o/${slug}/hr/bank-templates`);
    await expect(page.getByTestId('hr-bank-presets-bar')).toBeVisible();

    await page.getByTestId('hr-bank-preset-new-VCB').click();
    const form = page.getByTestId('hr-bank-template-form');
    await expect(form).toBeVisible();
    await expect(form.getByTestId('hr-bank-name')).toHaveValue('Vietcombank (VCB)');
    await expect(form.getByTestId('hr-bank-content')).toHaveValue('Chi luong thang {month}');

    await form.getByTestId('hr-bank-template-preset-TCB').click();
    await expect(form.getByTestId('hr-bank-name')).toHaveValue('Techcombank (TCB)');

    await form.getByTestId('hr-bank-template-preset-BIDV').click();
    await expect(form.getByTestId('hr-bank-name')).toHaveValue('BIDV');

    await form.getByTestId('hr-bank-template-preset-MB').click();
    await expect(form.getByTestId('hr-bank-name')).toHaveValue('MB Bank (MB)');
    await form.getByTestId('hr-bank-save').click();
    await expect(form).toBeHidden();
    await expect(page.getByTestId('hr-bank-row').filter({ hasText: 'MB Bank (MB)' })).toBeVisible();

    // Re-open approved 2026-03 run and test <HrBankExportPanel />
    await page.goto(`/o/${slug}/hr/payroll`);
    await page.getByTestId('hr-run-row').filter({ hasText: '2026-03' }).first().getByTestId('hr-run-view').click();

    const bankPanel = page.getByTestId('hr-bank-file');
    await expect(bankPanel).toBeVisible();
    await expect(bankPanel.getByTestId('hr-bank-file-summary')).toContainText('3');
    await expect(bankPanel.getByTestId('hr-bank-chip-VCB')).toBeVisible();
    await expect(bankPanel.getByTestId('hr-bank-chip-TCB')).toBeVisible();
    await expect(bankPanel.getByTestId('hr-bank-file-missing-alert')).toBeVisible();

    // Select VCB 1-click preset and toggle interbank scope
    await bankPanel.getByTestId('hr-bank-preset-VCB').click();
    await expect(bankPanel.getByTestId('hr-bank-layout-active')).toContainText('Vietcombank (VCB)');
    await expect(bankPanel.getByTestId('hr-bank-file-download')).toBeEnabled();

    await bankPanel.getByTestId('hr-bank-scope-all-employees').click();
    await expect(bankPanel.getByTestId('hr-bank-scope-all-employees')).toHaveAttribute('aria-pressed', 'true');
    await expect(bankPanel.getByTestId('hr-bank-scope-all-hint')).toBeVisible();

    await bankPanel.getByTestId('hr-bank-scope-same-bank').click();
    await expect(bankPanel.getByTestId('hr-bank-scope-same-bank')).toHaveAttribute('aria-pressed', 'true');

    // Desktop WCAG 2.2 AA scan on bank export panel
    expect(await scanPanelA11y(page, 'hr-bank-file', 'desktop /hr/payroll bank export panel')).toEqual([]);
  });

  await test.step('3. 375x812 mobile viewport overflow, >= 44px touch targets & WCAG 2.2 AA AxeBuilder scan', async () => {
    await page.setViewportSize({ width: 375, height: 812 });

    await assertMinTouchHeight(page.getByTestId('hr-variance-ai-btn'), 'Ly variance digest button');
    await assertMinTouchHeight(page.getByTestId('hr-variance-over20-toggle'), 'Variance >20% toggle');
    await assertMinTouchHeight(page.getByTestId('hr-bank-scope-same-bank'), 'Same-bank scope button');
    await assertMinTouchHeight(page.getByTestId('hr-bank-scope-all-employees'), 'Interbank scope button');
    await assertMinTouchHeight(page.getByTestId('hr-bank-preset-VCB'), 'VCB preset button');
    await assertMinTouchHeight(page.getByTestId('hr-bank-file-download'), 'Bank file download button');

    expect(
      await scanPanelA11y(page, 'hr-variance-ai-panel', '375px /hr/payroll Ly variance AI panel'),
    ).toEqual([]);
    expect(
      await scanPanelA11y(page, 'hr-variance-panel', '375px /hr/payroll variance panel'),
    ).toEqual([]);
    expect(
      await scanPanelA11y(page, 'hr-bank-file', '375px /hr/payroll bank export panel'),
    ).toEqual([]);

    await page.goto(`/o/${slug}/hr/bank-templates`);
    await assertMinTouchHeight(page.getByTestId('hr-bank-preset-new-VCB'), 'Bank templates VCB preset');
    await assertMinTouchHeight(page.getByTestId('hr-bank-preset-new-TCB'), 'Bank templates TCB preset');
    await assertMinTouchHeight(page.getByTestId('hr-bank-preset-new-BIDV'), 'Bank templates BIDV preset');
    await assertMinTouchHeight(page.getByTestId('hr-bank-preset-new-MB'), 'Bank templates MB preset');
    expect(
      await scanPanelA11y(page, 'hr-bank-presets-bar', '375px /hr/bank-templates presets bar'),
    ).toEqual([]);
  });

  expect(pageErrors).toEqual([]);
});
