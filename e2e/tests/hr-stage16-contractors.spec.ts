// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16 (#7406, #7407, #7408): End-to-end Playwright test for HR Contractors workspace:
// 1. CTV & Thoi vu tab on /hr/payroll: create contractors, save 08/CK-TNCN commitment, MFA-gated PII reveal.
// 2. S16-2 payouts: live 0% / 10% PIT & split-payment warning preview, MFA approval, NAPAS VietQR drawer (CTV[YYYYMM] memo + QR SVG),
//    and TT133/TT99 ledger posting proposal (including no-double-post guard).
// 3. Ly AI contractor PIT compliance check card (`hr-contractor-ai-panel`) with AI-off fallback.
// 4. /hr/declarations 05-2/BK-QTT-TNCN (`qtt_05_2`) preview (layout ludy-hr-05-2-qtt/1 + BAN NHAP) & XLSX download.
// 5. 375x812 mobile horizontal overflow check + WCAG 2.2 AA AxeBuilder scan.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function enrollTotp(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
  const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
  if (!secret) throw new Error('Expected non-empty TOTP setup key');
  const { code } = await nextTotp(secret);
  await page.getByLabel('Mã xác thực').fill(code);
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  return secret;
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

test('Stage 16 contractors: directory, 08/CK-TNCN, payouts, VietQR, ledger posting, Ly check, 05-2/BK-QTT-TNCN & 375px a11y', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto('/');
  await signInNewUser(page, newEmail('hr-stage16-owner'));
  const slug = await createOrg(page, 'Công ty CTV Stage 16');

  await page.goto(`/o/${slug}/settings/security`);
  const totpSecret = await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  await test.step('create contractors, verify MFA PII reveal, and save 08/CK-TNCN on /hr/payroll', async () => {
    await page.goto(`/o/${slug}/hr/payroll`);
    await page.getByTestId('hr-payroll-tab-contractors').click();
    await expect(page.getByTestId('hr-contractors-workspace')).toBeVisible();

    await page.getByTestId('hr-contractor-add').click();
    const form = page.getByTestId('hr-contractor-form');
    await form.getByTestId('hr-contractor-name-input').fill('Nguyễn Thị Cộng Tác');
    await form.getByTestId('hr-contractor-national-id-input').fill('079092000001');
    await form.getByTestId('hr-contractor-tax-code-input').fill('8234567123');
    await form.getByTestId('hr-bank-select').selectOption('VCB');
    await form.getByTestId('hr-contractor-bank-account-input').fill('0071001234567');
    await form.getByTestId('hr-contractor-save').click();

    const row1 = page.getByTestId('hr-contractor-row').filter({ hasText: 'Nguyễn Thị Cộng Tác' });
    await expect(row1).toBeVisible();

    const detail = page.getByTestId('hr-contractor-detail');
    await expect(detail).toBeVisible();
    await expect(detail.getByTestId('hr-contractor-national-id-value')).toHaveText('Đã mã hóa');

    await detail.getByTestId('hr-contractor-reveal').click();
    await expect(detail.getByTestId('hr-contractor-national-id-value')).toHaveText('079092000001');
    await expect(detail.getByTestId('hr-contractor-tax-code-value')).toHaveText('8234567123');
    await expect(detail.getByTestId('hr-contractor-bank-account-value')).toContainText('0071001234567');

    await detail.getByTestId('hr-contractor-commitment-save').click();
    await expect(row1).toContainText('08/CK-TNCN');

    // Second resident contractor without 08/CK-TNCN for 10% PIT & split-payment warning tests.
    await page.getByTestId('hr-contractor-add').click();
    await form.getByTestId('hr-contractor-name-input').fill('Trần Văn Thời Vụ');
    await form.getByTestId('hr-contractor-national-id-input').fill('079092000002');
    await form.getByTestId('hr-bank-select').selectOption('VCB');
    await form.getByTestId('hr-contractor-bank-account-input').fill('0071001234568');
    await form.getByTestId('hr-contractor-save').click();
    await expect(page.getByTestId('hr-contractor-row').filter({ hasText: 'Trần Văn Thời Vụ' })).toBeVisible();
  });

  await test.step('S16-2 payouts: live 0%/10% PIT, split warning, MFA approve, VietQR drawer & TT133/TT99 posting', async () => {
    const payoutsPanel = page.getByTestId('hr-contractor-payouts-panel');
    await expect(payoutsPanel).toBeVisible();

    // 1. Payout #1 (< 2M -> 0% PIT)
    await payoutsPanel.getByTestId('hr-ctv-payout-add').click();
    const payoutForm = payoutsPanel.getByTestId('hr-ctv-payout-form');
    await payoutForm.getByTestId('hr-ctv-payout-contractor-select').selectOption({ label: 'Trần Văn Thời Vụ' });
    await payoutForm.getByTestId('hr-ctv-payout-description-input').fill('Đợt 1 dưới ngưỡng');
    await payoutForm.getByTestId('hr-ctv-payout-gross-input').fill('1000000');
    await expect(payoutForm.getByTestId('hr-ctv-payout-live-preview')).toContainText('0%');
    await payoutForm.getByTestId('hr-ctv-payout-save').click();
    await expect(
      payoutsPanel.locator('[data-testid^="hr-ctv-payout-row-"]').filter({ hasText: 'Đợt 1 dưới ngưỡng' }),
    ).toBeVisible();

    // 2. Payout #2 (< 2M, cumulative >= 2M -> triggers split-payment warning)
    await payoutsPanel.getByTestId('hr-ctv-payout-add').click();
    await payoutForm.getByTestId('hr-ctv-payout-contractor-select').selectOption({ label: 'Trần Văn Thời Vụ' });
    await payoutForm.getByTestId('hr-ctv-payout-description-input').fill('Đợt 2 tách chi trả');
    await payoutForm.getByTestId('hr-ctv-payout-gross-input').fill('1200000');
    await expect(payoutForm.getByTestId('hr-ctv-payout-split-warning-preview')).toBeVisible();
    await payoutForm.getByTestId('hr-ctv-payout-save').click();
    const splitRow = payoutsPanel
      .locator('[data-testid^="hr-ctv-payout-row-"]')
      .filter({ hasText: 'Đợt 2 tách chi trả' });
    await expect(splitRow).toBeVisible();
    await expect(splitRow.locator('[data-testid^="hr-ctv-payout-split-badge-"]')).toBeVisible();

    // 3. Payout #3 (>= 2M without 08/CK-TNCN -> 10% PIT) + MFA approval
    await payoutsPanel.getByTestId('hr-ctv-payout-add').click();
    await payoutForm.getByTestId('hr-ctv-payout-contractor-select').selectOption({ label: 'Trần Văn Thời Vụ' });
    await payoutForm.getByTestId('hr-ctv-payout-description-input').fill('Thiết kế landing page S16');
    await payoutForm.getByTestId('hr-ctv-payout-gross-input').fill('2500000');
    await expect(payoutForm.getByTestId('hr-ctv-payout-live-preview')).toContainText('10%');
    await payoutForm.getByTestId('hr-ctv-payout-save').click();

    const approvedRow = payoutsPanel
      .locator('[data-testid^="hr-ctv-payout-row-"]')
      .filter({ hasText: 'Thiết kế landing page S16' });
    await expect(approvedRow).toBeVisible();
    await approvedRow.locator('[data-testid^="hr-ctv-payout-approve-"]').click();

    const approveStepUp = payoutsPanel.getByTestId('hr-ctv-payout-approve-stepup');
    const approvedStatus = approvedRow.locator('[data-testid^="hr-ctv-payout-status-"]');
    await expect(approveStepUp.or(approvedStatus.filter({ hasText: 'Đã duyệt' }))).toBeVisible();
    if (await approveStepUp.isVisible()) {
      const { code } = await nextTotp(totpSecret);
      await approveStepUp.getByLabel('Mã xác thực').fill(code);
      await approveStepUp.getByRole('button', { name: 'Xác nhận', exact: true }).click();
    }
    await expect(approvedStatus).toHaveText('Đã duyệt');

    // 4. VietQR drawer: zero-PII CTV[YYYYMM] memo, QR SVG, and sealed account reveal
    await approvedRow.locator('[data-testid^="hr-ctv-payout-vietqr-"]').click();
    const vietqrDrawer = payoutsPanel.getByTestId('hr-ctv-vietqr-drawer');
    const vietqrStepUp = vietqrDrawer.getByTestId('hr-ctv-vietqr-stepup');
    const vietqrBody = vietqrDrawer.getByTestId('hr-ctv-vietqr-body');
    await expect(vietqrStepUp.or(vietqrBody)).toBeVisible();
    if (await vietqrStepUp.isVisible()) {
      const { code } = await nextTotp(totpSecret);
      await vietqrStepUp.getByLabel('Mã xác thực').fill(code);
      await vietqrStepUp.getByRole('button', { name: 'Xác nhận', exact: true }).click();
    }
    await expect(vietqrBody).toBeVisible();
    await expect(vietqrDrawer.getByTestId('hr-ctv-vietqr-memo')).toHaveText(/^CTV\d{6}$/);
    await expect(vietqrDrawer.getByTestId('hr-ctv-vietqr-svg')).toBeVisible();
    await expect(vietqrDrawer.getByTestId('hr-ctv-vietqr-acct')).toHaveText('*********4568');
    await vietqrDrawer.getByTestId('hr-ctv-vietqr-reveal').click();
    await expect(vietqrDrawer.getByTestId('hr-ctv-vietqr-acct')).toContainText('0071001234568');
    await vietqrDrawer.getByTestId('hr-ctv-vietqr-close').click();

    // 5. Submit TT133/TT99 ledger posting proposal & verify no double-posting
    await payoutsPanel.getByTestId('hr-ctv-posting-submit').click();
    const postingResult = payoutsPanel.getByTestId('hr-ctv-posting-result');
    await expect(postingResult).toBeVisible();
    await expect(postingResult).toContainText(/6422|6427/);
    await expect(postingResult).toContainText('3335');
    await expect(postingResult).toContainText('3388');
    await expect(postingResult).toContainText('Nợ:');
    await expect(postingResult).toContainText('Có:');
    await expect(approvedRow.locator('[data-testid^="hr-ctv-payout-proposal-badge-"]')).toBeVisible();

    await payoutsPanel.getByTestId('hr-ctv-posting-submit').click();
    await expect(payoutsPanel.getByTestId('hr-ctv-posting-card')).toContainText(
      'Tất cả khoản chi trả cộng tác viên trong tháng này đã có đề xuất hạch toán hoặc đã được ghi sổ',
    );
  });

  await test.step('run Ly contractor PIT compliance check card (AI off fallback)', async () => {
    const aiPanel = page.getByTestId('hr-contractor-ai-panel');
    await expect(aiPanel).toBeVisible();
    await aiPanel.getByTestId('hr-contractor-ai-check-btn').click();
    const result = aiPanel.getByTestId('hr-contractor-ai-result');
    await expect(result).toBeVisible();
    await expect(result.getByTestId('hr-contractor-ai-summary')).toContainText('2 CTV');
    await expect(result.getByTestId('hr-contractor-ai-aliases')).toContainText('C1:');
    await expect(result.getByTestId('hr-contractor-ai-aliases')).toContainText('C2:');
    await expect(result.getByTestId('hr-contractor-ai-advisory')).toBeVisible();
  });

  await test.step('preview and download 05-2/BK-QTT-TNCN on /hr/declarations', async () => {
    await page.goto(`/o/${slug}/hr/declarations`);
    await page.getByTestId('hr-decl-kind').selectOption('qtt_05_2');
    await page.getByTestId('hr-decl-view').click();

    const doc = page.getByTestId('hr-declaration');
    await expect(doc).toBeVisible();
    await expect(doc.getByTestId('hr-declaration-layout')).toContainText('ludy-hr-05-2-qtt/1');
    await expect(doc.getByTestId('hr-declaration-draft')).toContainText('BẢN NHÁP');
    await expect(doc).toContainText('Trần Văn Thời Vụ');

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('hr-decl-download').click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^bang-ke-qtt_05_2-\d{4}\.xlsx$/);
  });

  await test.step('375x812 mobile viewport overflow and WCAG 2.2 AA scan', async () => {
    await page.setViewportSize({ width: 375, height: 812 });
    const declIssues = await scanPanelA11y(page, 'hr-declaration', '/hr/declarations 05-2');
    expect(declIssues).toEqual([]);

    await page.goto(`/o/${slug}/hr/payroll`);
    await page.getByTestId('hr-payroll-tab-contractors').click();
    await expect(page.getByTestId('hr-contractors-workspace')).toBeVisible();
    const contractorIssues = await scanPanelA11y(
      page,
      'hr-contractors-workspace',
      '/hr/payroll contractors workspace',
    );
    expect(contractorIssues).toEqual([]);
  });

  expect(pageErrors).toEqual([]);
});
