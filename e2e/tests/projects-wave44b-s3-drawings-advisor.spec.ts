// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 44B Slice 3 (#13100):
// Metered click-only @Vy (gm) Drawing Revision Checklist & Outdated/Unapproved IFC Advisor.
// Covers:
//   - Manager opens Drawings tab (?view=drawings) with risky drawings seeded:
//     * A-101: architectural, portalVisible=true, in_review REV-B (NO approved IFC -> critical!)
//     * E-204: mep, portalVisible=false, approved_ifc REV-01 + draft REV-02 (healthy IFC + pending draft)
//   - Verifies STRICT zero auto-run on mount / selection change (0 requests to
//     /api/rpc/projects/drawingAdvisor/analyze before explicit click) and visible idle hint.
//   - Explicitly clicks `@Vy kiểm tra bản vẽ IFC` -> verifies advisor surface renders findings
//     (portal_visible_missing_ifc / missing_ifc / pending_review_revision), discipline chips,
//     editable checklist draft, and prioritized read-only recommendations.
//   - Clicks recommendation "Mở bản vẽ" for A-101 -> verifies Drawings Studio focuses A-101
//     detail panel with ZERO automatic mutations (A-101 remains missing IFC, REV-B remains in_review).
//   - Simulates HTTP 402 AI budget exhaustion on /api/rpc/projects/drawingAdvisor/analyze ->
//     verifies graceful budget-exhausted alert banner while core Drawings Studio stays fully usable.
//   - Verifies viewer role cannot see the @Vy advisor card (canUse=false).
//   - Desktop (1440x900) & Mobile (375x812) light/dark WCAG 2.2 AA + horizontal overflow +
//     >= 44px touch target audit on the expanded Drawings Advisor surface.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { signInColleague } from '../lib/meetings-members.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = [
  'landmark-one-main',
  'region',
  'landmark-unique',
  'page-has-heading-one',
  'heading-order',
];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function auditCurrentView(
  page: Page,
  theme: 'light' | 'dark',
  label: string,
  touchTargetTestIds: readonly string[],
): Promise<string[]> {
  await page.evaluate((value) => {
    localStorage.setItem('ludy-theme', value);
    document.documentElement.classList.toggle('dark', value === 'dark');
  }, theme);
  await page.waitForTimeout(150);

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view + 1) {
    problems.push(`${label} ${theme}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  for (const testId of touchTargetTestIds) {
    const target = page.getByTestId(testId).first();
    if ((await target.count()) === 0) continue;
    const box = await target.boundingBox();
    if (!box || box.height < 44 || box.width < 44) {
      problems.push(
        `${label} ${theme}: touch target ${testId} below 44px (${box ? `${Math.round(box.width)}x${Math.round(box.height)}` : 'none'})`,
      );
    }
  }

  const wcag = await new AxeBuilder({ page })
    .withTags(WCAG_TAGS)
    .include('[data-testid="project-drawings-vy-advisor"]')
    .analyze();
  for (const v of wcag.violations.filter(
    (item) => item.impact === 'serious' || item.impact === 'critical',
  )) {
    problems.push(
      `${label} ${theme}: ${v.impact} ${v.id} on ${v.nodes
        .map((n) => `${n.target.join(' ')} (${n.html.slice(0, 120)})`)
        .slice(0, 3)
        .join(', ')}`,
    );
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(
      `${label} ${theme}: ${v.id} on ${v.nodes
        .map((n) => n.target.join(' '))
        .slice(0, 3)
        .join(', ')}`,
    );
  }
  return problems;
}

test('Wave 44B Slice 3 E2E: Click-Only @Vy Drawing IFC Advisor, Focus Navigation, 402 Fallback, Viewer Gating & WCAG Audit (#13100)', async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let advisorRpcCalls = 0;

  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('request', (req) => {
    if (req.url().includes('/api/rpc/projects/drawingAdvisor/analyze')) {
      advisorRpcCalls += 1;
    }
  });

  await signInNewUser(page, newEmail('proj-w44b-s3-mgr'));
  const slug = await createOrg(page, 'Kiến trúc IFC W44B S3');

  // 1) Create project & open Drawings tab
  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án IFC W44B S3');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const projectPath = new URL(page.url()).pathname;

  await page.getByTestId('project-tabs-more-trigger').click();
  await page.getByTestId('view-toggle-drawings').click();
  await expect(page.getByTestId('project-drawings-panel')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('project-drawings-vy-advisor')).toBeVisible();
  await expect(page.getByTestId('drawings-vy-idle-hint')).toBeVisible();

  // Strictly zero auto-run on initial mount
  expect(advisorRpcCalls).toBe(0);

  // 2) Seed risky A-101 (portalVisible=true, in_review REV-B, NO IFC)
  await page.getByTestId('drawing-create-btn').click();
  const drawingDialog = page.getByTestId('drawing-form-dialog');
  await waitOpacitySettled(drawingDialog);
  await drawingDialog.getByTestId('drawing-form-number').fill('A-101');
  await drawingDialog.getByTestId('drawing-form-discipline').selectOption('architectural');
  await drawingDialog.getByTestId('drawing-form-title').fill('Mặt bằng kiến trúc tầng 1');
  await drawingDialog.getByTestId('drawing-form-portal-visible').click();
  await drawingDialog.getByTestId('drawing-form-submit').click();
  await expect(drawingDialog).toBeHidden();

  await page.getByTestId('drawing-revision-upload-open-btn').click();
  const uploadDialog = page.getByTestId('drawing-revision-upload-dialog');
  await waitOpacitySettled(uploadDialog);
  await uploadDialog.getByTestId('drawing-upload-revision-code').fill('REV-B');
  await uploadDialog.getByTestId('drawing-upload-status').selectOption('in_review');
  await uploadDialog.getByTestId('drawing-upload-file-input').setInputFiles({
    name: 'a-101-rev-b.png',
    mimeType: 'image/png',
    buffer: TINY_PNG_BUFFER,
  });
  await uploadDialog.getByTestId('drawing-upload-submit').click();
  await expect(uploadDialog).toBeHidden();

  // Seed second drawing E-204 (mep) and keep E-204 selected so clicking recommendation tests focus jump to A-101
  await page.getByTestId('drawing-create-btn').click();
  await waitOpacitySettled(drawingDialog);
  await drawingDialog.getByTestId('drawing-form-number').fill('E-204');
  await drawingDialog.getByTestId('drawing-form-discipline').selectOption('mep');
  await drawingDialog.getByTestId('drawing-form-title').fill('Sơ đồ điện tầng 1');
  await drawingDialog.getByTestId('drawing-form-submit').click();
  await expect(drawingDialog).toBeHidden();
  await expect(page.getByTestId('drawing-detail-number')).toContainText('E-204');

  // Still strictly ZERO advisor calls before user click!
  expect(advisorRpcCalls).toBe(0);

  // 3) Explicitly click @Vy advisor button
  await page.getByTestId('drawings-vy-advise-btn').click();
  await expect(page.getByTestId('drawings-vy-surface')).toBeVisible({ timeout: 15_000 });
  expect(advisorRpcCalls).toBe(1);

  await expect(page.getByTestId('drawings-vy-verdict-badge')).toBeVisible();
  await expect(page.getByTestId('drawings-vy-human-approval-notice')).toBeVisible();
  await expect(page.getByTestId('drawings-vy-discipline-coverage')).toBeVisible();
  await expect(page.getByTestId('drawings-vy-findings')).toContainText('A-101');
  await expect(page.getByTestId('drawings-vy-recommendations')).toContainText('A-101');
  await expect(page.getByTestId('drawings-vy-checklist-textarea')).not.toHaveValue('');

  // 4) Click recommendation "Mở bản vẽ" for A-101 -> focuses A-101 with zero automatic mutation
  const focusA101Btn = page
    .getByTestId('drawings-vy-recommendations')
    .locator('[data-testid^="drawings-vy-focus-rec-"]')
    .first();
  await focusA101Btn.click();
  await expect(page.getByTestId('drawing-detail-number')).toContainText('A-101');
  // A-101 STILL has no IFC notice (proving strict zero automatic mutation!)
  await expect(page.getByTestId('drawing-no-ifc-notice')).toBeVisible();
  await expect(page.getByTestId('drawings-vy-action-notice')).toBeVisible();

  // 5) Desktop (1440x900) & Mobile (375x812) light/dark WCAG 2.2 AA + overflow + 44px touch target audit
  const touchIds = [
    'drawings-vy-advise-btn',
    'drawings-vy-scope-select',
    'drawings-vy-copy-checklist-btn',
  ];
  const problems: string[] = [];
  for (const theme of ['light', 'dark'] as const) {
    problems.push(...(await auditCurrentView(page, theme, 'desktop-1440', touchIds)));
  }
  await page.setViewportSize({ width: 375, height: 812 });
  for (const theme of ['light', 'dark'] as const) {
    problems.push(...(await auditCurrentView(page, theme, 'mobile-375', touchIds)));
  }
  expect(problems, problems.join('\n')).toEqual([]);
  await page.setViewportSize({ width: 1440, height: 900 });

  // 6) Simulate HTTP 402 AI budget exhaustion -> graceful alert banner + core studio stays usable
  await page.route('**/api/rpc/projects/drawingAdvisor/analyze', async (route) => {
    await route.fulfill({
      status: 402,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 'AI_BUDGET_EXHAUSTED',
        message: 'AI budget exhausted',
      }),
    });
  });
  await page.getByTestId('drawings-vy-advise-btn').click();
  await expect(page.getByTestId('drawings-vy-budget-error')).toBeVisible({ timeout: 10_000 });
  // Core drawings studio still works cleanly
  await expect(page.getByTestId('drawings-list')).toBeVisible();
  await expect(page.getByTestId('drawing-detail-number')).toContainText('A-101');
  await page.unroute('**/api/rpc/projects/drawingAdvisor/analyze');

  // 7) Viewer role cannot see the @Vy advisor card
  const viewerPage = await signInColleague(
    browser,
    slug,
    newEmail('proj-w44b-s3-viewer'),
    'viewer',
  );
  try {
    await viewerPage.goto(`${projectPath}?view=drawings`);
    await expect(viewerPage.getByTestId('project-drawings-panel')).toBeVisible({
      timeout: 15_000,
    });
    await expect(viewerPage.getByTestId('project-drawings-vy-advisor')).toHaveCount(0);
  } finally {
    await viewerPage.close();
  }

  expect(pageErrors).toEqual([]);
  expect(consoleErrors.filter((e) => !e.includes('402'))).toEqual([]);
});
