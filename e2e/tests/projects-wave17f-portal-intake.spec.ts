// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 17F (#8342):
//   - Shareable Public Intake Form (/-/intake/:token) -> Triage (tainted = true, zero CAPTCHA)
//   - Curated Deliverable Downloads on Client Portal (per-attachment opt-in -> POST streaming download)
//   - Embedded "Gửi yêu cầu" tab inside Client Portal
//   - Desktop & 360px mobile light/dark WCAG 2.2 AA & horizontal overflow audit.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

test.use({ viewport: { width: 1680, height: 900 } });

async function auditPublicPage(page: Page, url: string, theme: 'light' | 'dark', label: string): Promise<string[]> {
  await page.goto(url);
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${label} ${theme}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label} ${theme}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(
      `${label} ${theme}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }
  return problems;
}

test('Wave 17F end-to-end: public intake form -> triage, curated deliverable download on Client Portal, and 360px WCAG audit (#8342)', async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w17f'));
  const slug = await createOrg(page, 'Portal Wave17F Co');

  // 1) Create a project and a deliverable task with a curated attachment
  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Portal 17F');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  // Create a deliverable task via onboarding add-task and open its dialog to attach a curated file
  await page.getByTestId('empty-onboarding-add-task').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await addDialog.getByTestId('project-header-add-task-title').fill('Bàn giao bộ nhận diện');
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  const boardCard = page.locator('[data-testid="project-board"] [data-testid="project-task-card"]', {
    hasText: 'Bàn giao bộ nhận diện',
  });
  await expect(boardCard).toBeVisible();
  await boardCard.getByRole('button', { name: 'Sửa Bàn giao bộ nhận diện', exact: true }).click();

  // Upload a deliverable PDF attachment and enable "Chia sẻ lên Cổng khách hàng"
  const fileInput = page.getByTestId('project-attachment-file-input');
  await fileInput.setInputFiles({
    name: 'bo-nhan-dien-v1.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4 Wave 17F Curated Deliverable'),
  });
  await expect(page.getByTestId('project-attachment-filename')).toContainText('bo-nhan-dien-v1.pdf');
  const portalToggle = page.locator('[data-testid^="project-attachment-portal-toggle-"]').first();
  await portalToggle.click();
  await expect(page.locator('[data-testid^="project-attachment-portal-badge-"]').first()).toBeVisible();
  await page.keyboard.press('Escape');

  // 2) Open Portal tab: create a Shareable Public Intake Form link + a Client Portal link with the deliverable task
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-portal')).toBeVisible();
  await page.getByTestId('view-toggle-portal').click();
  await expect(page.getByTestId('project-portal-panel')).toBeVisible();

  await page.getByTestId('portal-manage-intake-btn').click();
  await expect(page.getByTestId('project-intake-forms-dialog')).toBeVisible();
  await page.getByTestId('intake-form-title-input').fill('Biểu mẫu yêu cầu khách hàng 17F');
  await page.getByTestId('intake-create-submit-btn').click();
  await expect(page.getByTestId('intake-created-url-banner')).toBeVisible();
  const intakeUrl = await page.getByTestId('intake-created-url-input').inputValue();
  expect(intakeUrl).toContain('/-/intake/');
  await page.keyboard.press('Escape');

  await page.getByTestId('portal-create-link-btn').click();
  await page.getByTestId('portal-create-label').fill('Cổng bàn giao 17F');
  await page.getByRole('button', { name: 'Tạo liên kết', exact: true }).click();
  await expect(page.getByTestId('portal-one-time-url')).toBeVisible();
  const portalUrl = await page.getByTestId('portal-one-time-url').inputValue();
  expect(portalUrl).toContain('/-/portal/');
  await page.keyboard.press('Escape');

  // Add the deliverable task to the Client Portal allowlist
  await page.getByTestId('portal-add-task-select').selectOption({ label: 'Bàn giao bộ nhận diện' });
  await page.getByTestId('portal-add-task-btn').click();
  await expect(page.getByTestId('portal-allowlist-items')).toContainText('Bàn giao bộ nhận diện');

  // 3) Unauthenticated public context: submit via /-/intake/:token and open /-/portal/:token
  const publicContext = await browser.newContext({ viewport: { width: 1680, height: 900 } });
  const publicPage = await publicContext.newPage();
  try {
    await publicPage.goto(intakeUrl);
    await expect(publicPage.getByTestId('public-intake-title')).toContainText('Biểu mẫu yêu cầu khách hàng 17F');
    await publicPage.getByTestId('public-intake-title-input').fill('Yêu cầu thêm bản banner ngang');
    await publicPage.getByTestId('public-intake-description-input').fill('Cần thêm kích thước 1200x628 cho Facebook.');
    await publicPage.getByTestId('public-intake-name-input').fill('Anh Minh');
    await publicPage.getByTestId('public-intake-submit-btn').click();
    await expect(publicPage.getByTestId('public-intake-receipt')).toBeVisible();

    // Open Client Portal: verify curated deliverable file download and embedded request tab
    await publicPage.goto(portalUrl);
    await expect(publicPage.getByTestId('client-portal-deliverables-section')).toBeVisible();
    await expect(publicPage.getByTestId('client-portal-deliverables-list')).toContainText('bo-nhan-dien-v1.pdf');

    const dlResponsePromise = publicPage.waitForResponse(
      (res) => res.url().endsWith('/api/projects/portal/deliverable/download') && res.request().method() === 'POST',
    );
    await publicPage.locator('[data-testid^="portal-deliverable-download-"]').first().click();
    const dlResponse = await dlResponsePromise;
    expect(dlResponse.status()).toBe(200);

    // Switch to embedded "Gửi yêu cầu" tab inside Client Portal
    await publicPage.getByTestId('client-portal-tab-request').click();
    await expect(publicPage.getByTestId('client-portal-intake-section')).toBeVisible();

    // 4) Desktop & 360px mobile light/dark WCAG 2.2 AA audit on both public pages
    const problems: string[] = [];
    for (const [label, vp] of [
      ['desktop', { width: 1680, height: 900 }],
      ['mobile-360', { width: 360, height: 800 }],
    ] as const) {
      await publicPage.setViewportSize(vp);
      for (const theme of ['light', 'dark'] as const) {
        problems.push(...(await auditPublicPage(publicPage, intakeUrl, theme, `intake-${label}`)));
        problems.push(...(await auditPublicPage(publicPage, portalUrl, theme, `portal-${label}`)));
      }
    }
    expect(problems).toEqual([]);
  } finally {
    await publicContext.close();
  }

  // 5) Back in authenticated workspace: verify the submitted request landed in Triage as tainted
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-triage')).toBeVisible();
  await page.getByTestId('view-toggle-triage').click();
  await expect(page.getByTestId('project-triage-panel')).toBeVisible();
  await expect(page.getByTestId('triage-list')).toContainText('Yêu cầu thêm bản banner ngang');
  await expect(page.locator('[data-testid^="triage-tainted-"]').first()).toBeVisible();

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
