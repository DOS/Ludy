// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16 (#7406, #7408): End-to-end Playwright test for HR Contractors workspace:
// 1. CTV & Thoi vu tab on /hr/payroll: create contractor, save 08/CK-TNCN commitment, MFA-gated PII reveal.
// 2. Ly AI contractor PIT compliance check card (`hr-contractor-ai-panel`) with AI-off fallback.
// 3. /hr/declarations 05-2/BK-QTT-TNCN (`qtt_05_2`) preview (layout ludy-hr-05-2-qtt/1 + BAN NHAP) & XLSX download.
// 4. 375x812 mobile horizontal overflow check + WCAG 2.2 AA AxeBuilder scan.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function enrollTotp(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
  const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
  if (!secret) throw new Error('Expected non-empty TOTP setup key');
  const { code } = await nextTotp(secret);
  await page.getByLabel('Mã xác thực').fill(code);
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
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

test('Stage 16 contractors: directory, 08/CK-TNCN, MFA PII reveal, Ly check, 05-2/BK-QTT-TNCN export & 375px a11y', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto('/');
  await signInNewUser(page, newEmail('hr-stage16-owner'));
  const slug = await createOrg(page, 'Công ty CTV Stage 16');

  await page.goto(`/o/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  await test.step('create contractor, verify MFA PII reveal, and save 08/CK-TNCN on /hr/payroll', async () => {
    await page.goto(`/o/${slug}/hr/payroll`);
    await page.getByTestId('hr-payroll-tab-contractors').click();
    await expect(page.getByTestId('hr-contractors-workspace')).toBeVisible();

    await page.getByTestId('hr-contractor-add').click();
    const form = page.getByTestId('hr-contractor-form');
    await form.getByTestId('hr-contractor-name-input').fill('Nguyễn Thị Cộng Tác');
    await form.getByTestId('hr-contractor-national-id-input').fill('079092000001');
    await form.getByTestId('hr-contractor-tax-code-input').fill('8234567123');
    await form.getByTestId('hr-contractor-bank-account-input').fill('0071001234567');
    await form.getByTestId('hr-contractor-save').click();

    const row = page.getByTestId('hr-contractor-row').filter({ hasText: 'Nguyễn Thị Cộng Tác' });
    await expect(row).toBeVisible();

    const detail = page.getByTestId('hr-contractor-detail');
    await expect(detail).toBeVisible();
    await expect(detail.getByTestId('hr-contractor-national-id-value')).toHaveText('Đã mã hóa');

    await detail.getByTestId('hr-contractor-reveal').click();
    await expect(detail.getByTestId('hr-contractor-national-id-value')).toHaveText('079092000001');
    await expect(detail.getByTestId('hr-contractor-tax-code-value')).toHaveText('8234567123');
    await expect(detail.getByTestId('hr-contractor-bank-account-value')).toContainText('0071001234567');

    await detail.getByTestId('hr-contractor-commitment-save').click();
    await expect(row).toContainText('08/CK-TNCN');
  });

  await test.step('run Ly contractor PIT compliance check card (AI off fallback)', async () => {
    const aiPanel = page.getByTestId('hr-contractor-ai-panel');
    await expect(aiPanel).toBeVisible();
    await aiPanel.getByTestId('hr-contractor-ai-check-btn').click();
    const result = aiPanel.getByTestId('hr-contractor-ai-result');
    await expect(result).toBeVisible();
    await expect(result.getByTestId('hr-contractor-ai-summary')).toContainText('1 CTV');
    await expect(result.getByTestId('hr-contractor-ai-aliases')).toContainText('C1: Nguyễn Thị Cộng Tác');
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
