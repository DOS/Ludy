// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 42B Slice 2 (#12776):
//   - Manager creates project and opens "Nghiệm thu & Bàn giao" tab (?view=punch_handover)
//   - Verifies reserved advisorSlot (`punch-handover-advisor-slot`) is attached (zero auto AI calls)
//   - Creates critical punch item #1, filters list, uploads a verified PNG site photo (`before`),
//     previews photo in lightbox, verifies KPI photo count & open-critical warning badge
//   - Creates draft Client Handover #1 with portalVisible=true
//   - Tests open-critical blocking gate on Mark Ready (checkbox unchecked by default, submit disabled until checked)
//   - Tests open-critical blocking gate on Human Client Sign-Off (fresh unchecked checkbox),
//     records client sign-off, verifies immutable signed banner and hidden edit/void/delete controls
//   - Transitions punch item #1 through open -> in_progress -> ready_for_verify -> verified
//   - Creates draft handover #2 and voids it; creates draft handover #3 and deletes it
//   - Creates a Client Portal link and visits /-/portal/<token> anonymously, verifying read-only
//     punchReadiness aggregate counts and signed handover #1 with ZERO internal punch titles,
//     ZERO photos, ZERO clientContact, and ZERO signEnvelopeId
//   - Non-manager org member can view & log punch items but cannot verify/waive/delete or mutate handovers
//   - Desktop (1680x900) & Mobile (375x812) light/dark WCAG 2.2 AA + horizontal overflow audit.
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

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1680, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function auditScreen(
  page: Page,
  url: string,
  theme: 'light' | 'dark',
  label: string,
  options?: { wcagInclude?: string },
): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  if (page.url() === url) {
    await page.reload();
  } else {
    await page.goto(url);
  }
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(
    theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/,
  );

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view + 1) {
    problems.push(
      `${label} ${theme} ${url}: horizontal overflow (${widths.page}px > ${widths.view}px)`,
    );
  }

  let wcagBuilder = new AxeBuilder({ page }).withTags(WCAG_TAGS);
  if (options?.wcagInclude) {
    wcagBuilder = wcagBuilder.include(options.wcagInclude);
  }
  const wcag = await wcagBuilder.analyze();
  for (const v of wcag.violations.filter(
    (item) => item.impact === 'serious' || item.impact === 'critical',
  )) {
    problems.push(
      `${label} ${theme} ${url}: ${v.impact} ${v.id} on ${v.nodes
        .map((n) => `${n.target.join(' ')} (${n.html.slice(0, 120)})`)
        .slice(0, 3)
        .join(', ')}`,
    );
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(
      `${label} ${theme} ${url}: ${v.id} on ${v.nodes
        .map((n) => n.target.join(' '))
        .slice(0, 3)
        .join(', ')}`,
    );
  }
  return problems;
}

test('Wave 42B Slice 2 E2E: punch list, site photo verification, handover open-critical gate, immutable sign-off, Client Portal & WCAG audit (#12776)', async ({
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

  await signInNewUser(page, newEmail('proj-w42b-mgr'));
  const slug = await createOrg(page, 'Nội thất Nghiệm thu W42B');

  // 1) Create a project
  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Biệt thự W42B');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const projectPath = new URL(page.url()).pathname;

  // 2) Open "Nghiệm thu & Bàn giao" via More tabs dropdown
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-punch-handover')).toBeVisible();
  await page.getByTestId('view-toggle-punch-handover').click();

  await expect(page.getByTestId('project-punch-handover-panel')).toBeVisible();
  await expect(page.getByTestId('punch-handover-kpi-strip')).toBeVisible();
  await expect(page.getByTestId('punch-handover-advisor-slot')).toBeAttached();
  // Wave 42B S3 (#12815): Advisor card mounts click-only in idle state (zero auto-spend on mount)
  await expect(page.getByTestId('project-punch-handover-vy-card')).toBeVisible();
  await expect(page.getByTestId('punch-handover-vy-idle-hint')).toBeVisible();
  await expect(page.getByTestId('punch-handover-vy-surface')).toHaveCount(0);

  const internalSecretPunchTitle = 'INTERNAL_SNAG_W42B: Thấm nước hộp kỹ thuật tầng 2';
  const internalClientContact = 'secret-contact-w42b@example.com';

  // 3) Create a critical punch item
  await page.getByTestId('punch-create-btn').click();
  const punchDialog = page.getByTestId('punch-item-form-dialog');
  await waitOpacitySettled(punchDialog);
  await punchDialog.getByTestId('punch-form-title').fill(internalSecretPunchTitle);
  await punchDialog.getByTestId('punch-form-severity').selectOption('critical');
  await punchDialog.getByTestId('punch-form-location').fill('Tầng 2 - WC chính');
  await punchDialog
    .getByTestId('punch-form-description')
    .fill('Phát hiện ẩm mốc ở góc tường hộp kỹ thuật.');
  await punchDialog.getByTestId('punch-form-submit').click();
  await expect(punchDialog).toBeHidden();

  await expect(page.getByTestId('punch-detail-title')).toContainText(internalSecretPunchTitle);
  await expect(page.getByTestId('punch-kpi-total')).toContainText('1');
  await expect(page.getByTestId('punch-kpi-open-critical')).toContainText('1');

  // 3b) Wave 42B S3 (#12815): Click-only @Vy advisor checks handover readiness & applies a remediation task proposal
  await page.getByTestId('punch-handover-vy-advise-btn').click();
  await expect(page.getByTestId('punch-handover-vy-surface')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('punch-handover-vy-verdict-badge')).toBeVisible();
  await expect(page.getByTestId('punch-handover-vy-human-approval-notice')).toBeVisible();
  const firstApplyTaskBtn = page
    .locator('[data-testid^="punch-handover-vy-apply-btn-"]')
    .first();
  await expect(firstApplyTaskBtn).toBeVisible();
  await firstApplyTaskBtn.click();
  await expect(page.getByTestId('punch-handover-vy-action-notice')).toBeVisible({
    timeout: 15_000,
  });
  // Existing critical snag stays open (advisor never auto-verifies or deletes snags)
  await expect(page.getByTestId('punch-kpi-open-critical')).toContainText('1');

  // 4) Upload a verified PNG site photo (`before`) & open lightbox
  await page.getByTestId('punch-photo-file-input').setInputFiles({
    name: 'before-wc-leak.png',
    mimeType: 'image/png',
    buffer: TINY_PNG_BUFFER,
  });
  await page.getByTestId('punch-photo-kind-select').selectOption('before');
  await page.getByTestId('punch-photo-caption-input').fill('Ảnh hiện trạng trước khắc phục');
  await page.getByTestId('punch-photo-upload-btn').click();

  await expect(page.getByTestId('punch-photos-grid')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('punch-kpi-photos')).toContainText('1');

  const firstPreviewBtn = page.locator('[data-testid^="punch-photo-preview-btn-"]').first();
  await firstPreviewBtn.click();
  const lightbox = page.getByTestId('punch-photo-lightbox');
  await waitOpacitySettled(lightbox);
  await expect(lightbox).toContainText('before-wc-leak.png');
  await page.keyboard.press('Escape');
  await expect(lightbox).toBeHidden();

  // 5) Switch to Client Handovers tab and create draft handover #1 (portalVisible=true)
  await page.getByTestId('punch-handover-tab-handovers').click();
  await expect(page.getByTestId('handovers-workspace-panel')).toBeVisible();

  await page.getByTestId('handover-create-btn').click();
  const hoDialog = page.getByTestId('handover-form-dialog');
  await waitOpacitySettled(hoDialog);
  await hoDialog.getByTestId('handover-form-title').fill('Biên bản bàn giao hoàn thiện đợt 1');
  await hoDialog.getByTestId('handover-form-client-name').fill('Công ty Minh An');
  await hoDialog.getByTestId('handover-form-client-contact').fill(internalClientContact);
  await hoDialog
    .getByTestId('handover-form-scope')
    .fill('Bàn giao hạng mục hoàn thiện nội thất và điện nước tầng 1-2.');
  await hoDialog.getByTestId('handover-form-portal-visible').click();
  await hoDialog.getByTestId('handover-form-submit').click();
  await expect(hoDialog).toBeHidden();

  await expect(page.getByTestId('handover-detail-title')).toContainText(
    'Biên bản bàn giao hoàn thiện đợt 1',
  );

  // 6) Mark Ready while openCritical = 1 -> requires explicit unchecked-by-default ack checkbox
  await page.getByTestId('handover-mark-ready-btn').click();
  const markReadyDialog = page.getByTestId('handover-mark-ready-dialog');
  await waitOpacitySettled(markReadyDialog);
  await expect(markReadyDialog.getByTestId('handover-mark-ready-critical-warning')).toBeVisible();
  await expect(markReadyDialog.getByTestId('handover-mark-ready-submit')).toBeDisabled();
  await markReadyDialog.getByTestId('handover-mark-ready-ack-checkbox').click();
  await expect(markReadyDialog.getByTestId('handover-mark-ready-submit')).toBeEnabled();
  await markReadyDialog.getByTestId('handover-mark-ready-submit').click();
  await expect(markReadyDialog).toBeHidden();

  // 7) Record Human Sign-Off while openCritical = 1 -> requires fresh unchecked ack checkbox
  await page.getByTestId('handover-sign-btn').click();
  const signDialog = page.getByTestId('handover-sign-dialog');
  await waitOpacitySettled(signDialog);
  await expect(signDialog.getByTestId('handover-sign-critical-warning')).toBeVisible();
  await expect(signDialog.getByTestId('handover-sign-submit')).toBeDisabled();
  await signDialog.getByTestId('handover-sign-client-name').fill('Nguyễn Minh Anh');
  await signDialog.getByTestId('handover-sign-ack-checkbox').click();
  await expect(signDialog.getByTestId('handover-sign-submit')).toBeEnabled();
  await signDialog.getByTestId('handover-sign-submit').click();
  await expect(signDialog).toBeHidden();

  // Signed handover is immutable: banner visible and edit/markReady/sign/void/delete hidden
  await expect(page.getByTestId('handover-signed-immutable-banner')).toBeVisible();
  await expect(page.getByTestId('handover-signed-immutable-banner')).toContainText(
    'Nguyễn Minh Anh',
  );
  await expect(page.getByTestId('handover-edit-btn')).toHaveCount(0);
  await expect(page.getByTestId('handover-void-btn')).toHaveCount(0);
  await expect(page.getByTestId('handover-delete-btn')).toHaveCount(0);

  // 8) Create draft handover #2 and void it; create draft handover #3 and delete it
  await page.getByTestId('handover-create-btn').click();
  await waitOpacitySettled(hoDialog);
  await hoDialog.getByTestId('handover-form-title').fill('Biên bản nháp cần hủy');
  await hoDialog.getByTestId('handover-form-submit').click();
  await expect(hoDialog).toBeHidden();
  await expect(page.getByTestId('handover-detail-title')).toContainText('Biên bản nháp cần hủy');
  await page.getByTestId('handover-void-btn').click();
  const voidDialog = page.getByTestId('handover-void-dialog');
  await waitOpacitySettled(voidDialog);
  await voidDialog.getByTestId('handover-void-confirm-btn').click();
  await expect(voidDialog).toBeHidden();

  await page.getByTestId('handover-create-btn').click();
  await waitOpacitySettled(hoDialog);
  await hoDialog.getByTestId('handover-form-title').fill('Biên bản nháp cần xóa');
  await hoDialog.getByTestId('handover-form-submit').click();
  await expect(hoDialog).toBeHidden();
  await expect(page.getByTestId('handover-detail-title')).toContainText('Biên bản nháp cần xóa');
  await page.getByTestId('handover-delete-btn').click();
  const deleteHoDialog = page.getByTestId('handover-delete-dialog');
  await waitOpacitySettled(deleteHoDialog);
  await deleteHoDialog.getByTestId('handover-delete-confirm-btn').click();
  await expect(deleteHoDialog).toBeHidden();
  await expect(page.getByTestId('handovers-list')).not.toContainText('Biên bản nháp cần xóa');

  // 9) Transition punch item #1: open -> in_progress -> ready_for_verify -> verified
  await page.getByTestId('punch-handover-tab-punch').click();
  const transitionSteps: ReadonlyArray<{
    status: 'in_progress' | 'ready_for_verify' | 'verified';
    label: string;
  }> = [
    { status: 'in_progress', label: 'Đang xử lý' },
    { status: 'ready_for_verify', label: 'Chờ nghiệm thu' },
    { status: 'verified', label: 'Đã nghiệm thu' },
  ];
  for (const step of transitionSteps) {
    await page.getByTestId(`punch-transition-btn-${step.status}`).click();
    const transDialog = page.getByTestId('punch-transition-dialog');
    await waitOpacitySettled(transDialog);
    await transDialog.getByTestId('punch-transition-submit').click();
    await expect(transDialog).toBeHidden();
    await expect(page.getByTestId('punch-detail-status')).toContainText(step.label);
  }
  await expect(page.getByTestId('punch-kpi-open-critical')).toContainText('0');
  await expect(page.getByTestId('punch-kpi-verified')).toContainText('1');
  await expect(page.getByTestId('punch-detail-locked-banner')).toBeVisible();

  // 10) Create a Client Portal link and verify read-only punchReadiness + signed handover anonymously
  await page.goto(`${projectPath}?view=portal`);
  await expect(page.getByTestId('project-portal-panel')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('portal-create-link-btn').click();
  await page.getByTestId('portal-create-label').fill('Cổng bàn giao W42B');
  await page.getByRole('button', { name: 'Tạo liên kết', exact: true }).click();
  await expect(page.getByTestId('portal-one-time-url')).toBeVisible({ timeout: 10_000 });
  const portalUrl = await page.getByTestId('portal-one-time-url').inputValue();
  expect(portalUrl).toContain('/-/portal');

  const anonContext = await browser.newContext();
  const portalPage = await anonContext.newPage();
  const portalConsoleErrors: string[] = [];
  portalPage.on('console', (msg) => {
    if (msg.type() === 'error') portalConsoleErrors.push(msg.text());
  });
  try {
    await portalPage.goto(portalUrl);
    await portalPage.waitForLoadState('networkidle');
    const portalSection = portalPage.getByTestId('client-portal-punch-handover-section');
    await expect(portalSection).toBeVisible({ timeout: 15_000 });
    await expect(portalPage.getByTestId('portal-punch-readiness-total')).toContainText('1');
    await expect(portalPage.getByTestId('portal-punch-readiness-verified')).toContainText('1');
    await expect(portalPage.getByTestId('portal-punch-readiness-critical')).toContainText('0');
    await expect(portalPage.getByTestId('portal-handovers-list')).toContainText(
      'Biên bản bàn giao hoàn thiện đợt 1',
    );
    await expect(portalPage.getByTestId('portal-handovers-list')).toContainText('Nguyễn Minh Anh');

    const bodyText = await portalPage.locator('body').innerText();
    expect(bodyText).not.toContain(internalSecretPunchTitle);
    expect(bodyText).not.toContain(internalClientContact);
    expect(bodyText).not.toContain('before-wc-leak.png');
    expect(portalConsoleErrors).toEqual([]);
  } finally {
    await anonContext.close();
  }

  // 11) Non-manager colleague RBAC check
  const memberPage = await signInColleague(browser, slug, newEmail('proj-w42b-member'), 'member');
  const memberConsoleErrors: string[] = [];
  memberPage.on('console', (msg) => {
    if (msg.type() === 'error') memberConsoleErrors.push(msg.text());
  });
  try {
    await memberPage.goto(`${projectPath}?view=punch_handover`);
    await memberPage.waitForLoadState('networkidle');
    await expect(memberPage.getByTestId('project-punch-handover-panel')).toBeVisible();
    await expect(memberPage.getByTestId('punch-create-btn')).toBeVisible();
    await expect(memberPage.getByTestId('handover-create-btn')).toHaveCount(0);
    await expect(memberPage.getByTestId('punch-delete-btn')).toHaveCount(0);

    // Wave 42B S3: Non-manager colleague can run click-only advisor read-only, with zero apply buttons
    await expect(memberPage.getByTestId('project-punch-handover-vy-card')).toBeVisible();
    await expect(memberPage.getByTestId('punch-handover-vy-surface')).toHaveCount(0);
    await memberPage.getByTestId('punch-handover-vy-advise-btn').click();
    await expect(memberPage.getByTestId('punch-handover-vy-surface')).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      memberPage.locator('[data-testid^="punch-handover-vy-apply-btn-"]'),
    ).toHaveCount(0);

    await memberPage.getByTestId('punch-handover-tab-handovers').click();
    await expect(memberPage.getByTestId('handovers-manager-only-notice')).toBeVisible();
    await expect(memberPage.getByTestId('handover-edit-btn')).toHaveCount(0);
    expect(memberConsoleErrors).toEqual([]);
  } finally {
    await memberPage.close();
  }

  // 12) Desktop (1680x900) & Mobile (375x812) light/dark WCAG 2.2 AA + horizontal overflow audit
  const punchUrl = `${projectPath}?view=punch_handover`;
  const problems: string[] = [];
  problems.push(
    ...(await auditScreen(page, punchUrl, 'light', 'punch-handover-desktop', {
      wcagInclude: 'main',
    })),
  );
  problems.push(
    ...(await auditScreen(page, punchUrl, 'dark', 'punch-handover-desktop', {
      wcagInclude: 'main',
    })),
  );

  await page.setViewportSize({ width: 375, height: 812 });
  problems.push(
    ...(await auditScreen(page, punchUrl, 'light', 'punch-handover-mobile-375', {
      wcagInclude: 'main',
    })),
  );
  problems.push(
    ...(await auditScreen(page, punchUrl, 'dark', 'punch-handover-mobile-375', {
      wcagInclude: 'main',
    })),
  );

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
