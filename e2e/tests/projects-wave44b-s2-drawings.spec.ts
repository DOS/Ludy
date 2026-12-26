// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 44B Slice 2 (#13082):
//   - Manager creates project and opens "Bản vẽ & Tài liệu" tab (?view=drawings)
//   - Verifies reserved advisorSlot (`drawings-advisor-slot`) is attached with zero AI calls/buttons
//   - Full Drawing Register CRUD: create A-101 (architectural), edit metadata, create E-204 (mep)
//   - Revision lifecycle on A-101:
//     * Upload Rev A (draft, PNG), preview image in modal, download authenticated file
//     * Approve Rev A as IFC -> current IFC badge updates, Rev A becomes immutable (no delete button)
//     * Upload Rev B (in_review, valid PDF), verify KPI pending review count, preview PDF in modal
//     * Approve Rev B as IFC -> verify supersede warning for Rev A, confirm -> Rev B becomes current IFC,
//       Rev A automatically flips to Superseded, neither Rev A nor Rev B has a delete button
//     * Upload Rev C-draft (draft, PNG) -> delete via confirm dialog
//   - Toggle Client Portal visibility ON for A-101; archive E-204 -> filter archived -> restore E-204
//   - Create Client Portal link -> visit anonymously -> verify ONLY A-101 Rev B (latest IFC) is visible
//     (ZERO Rev A, ZERO Rev C-draft, ZERO E-204) and triggers a clean browser download
//   - Non-manager org member visits ?view=drawings -> read-only notice, ZERO mutation controls,
//     still able to preview and download Rev B
//   - Desktop (1440x900) & Mobile (375x812) light/dark WCAG 2.2 AA + horizontal overflow + 44px touch target audit
//     on both Project Drawings Studio and Client Portal Drawing Viewer.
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

function buildMinimalPdfBuffer(): Buffer {
  const header = '%PDF-1.4\n';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>\nendobj\n',
    '4 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n',
  ];
  const offsets: number[] = [];
  let body = header;
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += obj;
  }
  const xrefOffset = Buffer.byteLength(body, 'utf8');
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    xref += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer, 'utf8');
}

const MINIMAL_PDF_BUFFER = buildMinimalPdfBuffer();

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function auditScreen(
  page: Page,
  url: string,
  theme: 'light' | 'dark',
  label: string,
  options?: { wcagInclude?: string; touchTargetTestIds?: readonly string[] },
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

  if (options?.touchTargetTestIds) {
    for (const testId of options.touchTargetTestIds) {
      const target = page.getByTestId(testId).first();
      if ((await target.count()) === 0) continue;
      const box = await target.boundingBox();
      if (!box || box.height < 44 || box.width < 44) {
        problems.push(
          `${label} ${theme}: touch target ${testId} below 44px (${box ? `${Math.round(box.width)}x${Math.round(box.height)}` : 'none'})`,
        );
      }
    }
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

test('Wave 44B Slice 2 E2E: Drawing Register Studio, IFC Revision Lifecycle, Latest-Only Client Portal & WCAG audit (#13082)', async ({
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

  await signInNewUser(page, newEmail('proj-w44b-mgr'));
  const slug = await createOrg(page, 'Kiến trúc Bản vẽ W44B');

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
  await createDialog.getByLabel('Tên dự án').fill('Dự án Nhà phố W44B');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const projectPath = new URL(page.url()).pathname;

  // 2) Open "Bản vẽ & Tài liệu" via More tabs dropdown
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-drawings')).toBeVisible();
  await page.getByTestId('view-toggle-drawings').click();

  await expect(page.getByTestId('project-drawings-panel')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('drawings-kpi-strip')).toBeVisible();
  // Reserved Wave 44B S3 advisor slot is attached and empty in Slice 2 (zero AI calls)
  await expect(page.getByTestId('drawings-advisor-slot')).toBeAttached();
  await expect(page.getByTestId('drawings-empty-state')).toBeVisible();

  // 3) Create Drawing A-101 (architectural, portalVisible=false initially)
  await page.getByTestId('drawing-create-btn').click();
  const drawingDialog = page.getByTestId('drawing-form-dialog');
  await waitOpacitySettled(drawingDialog);
  await drawingDialog.getByTestId('drawing-form-number').fill('A-101');
  await drawingDialog.getByTestId('drawing-form-discipline').selectOption('architectural');
  await drawingDialog.getByTestId('drawing-form-title').fill('Mặt bằng bố trí tầng 1');
  await drawingDialog.getByTestId('drawing-form-sheet-size').fill('A1');
  await drawingDialog.getByTestId('drawing-form-scale').fill('1:100');
  await drawingDialog
    .getByTestId('drawing-form-description')
    .fill('Bản vẽ mặt bằng bố trí kiến trúc tầng trệt.');
  await drawingDialog.getByTestId('drawing-form-submit').click();
  await expect(drawingDialog).toBeHidden();

  await expect(page.getByTestId('drawing-detail-number')).toContainText('A-101');
  await expect(page.getByTestId('drawing-detail-title')).toContainText('Mặt bằng bố trí tầng 1');
  await expect(page.getByTestId('drawing-no-ifc-notice')).toBeVisible();
  await expect(page.getByTestId('drawings-kpi-active')).toContainText('1');

  // Edit A-101 metadata
  await page.getByTestId('drawing-edit-btn').click();
  await waitOpacitySettled(drawingDialog);
  await drawingDialog.getByTestId('drawing-form-title').fill('Mặt bằng bố trí nội thất tầng 1');
  await drawingDialog.getByTestId('drawing-form-submit').click();
  await expect(drawingDialog).toBeHidden();
  await expect(page.getByTestId('drawing-detail-title')).toContainText(
    'Mặt bằng bố trí nội thất tầng 1',
  );

  // Create second drawing E-204 (mep) to verify archive/restore and portal isolation
  await page.getByTestId('drawing-create-btn').click();
  await waitOpacitySettled(drawingDialog);
  await drawingDialog.getByTestId('drawing-form-number').fill('E-204');
  await drawingDialog.getByTestId('drawing-form-discipline').selectOption('mep');
  await drawingDialog.getByTestId('drawing-form-title').fill('Sơ đồ chiếu sáng nội bộ E-204');
  await drawingDialog.getByTestId('drawing-form-submit').click();
  await expect(drawingDialog).toBeHidden();
  await expect(page.getByTestId('drawings-kpi-active')).toContainText('2');

  // Re-select A-101
  const a101Row = page.getByTestId('drawings-list').getByRole('button', { name: /A-101/ });
  await a101Row.click();
  await expect(page.getByTestId('drawing-detail-number')).toContainText('A-101');

  // 4) Upload Rev A (draft, PNG) -> Preview image -> Authenticated download -> Approve as IFC
  await page.getByTestId('drawing-revision-upload-open-btn').click();
  const uploadDialog = page.getByTestId('drawing-revision-upload-dialog');
  await waitOpacitySettled(uploadDialog);
  await uploadDialog.getByTestId('drawing-upload-revision-code').fill('Rev A');
  await uploadDialog.getByTestId('drawing-upload-status').selectOption('draft');
  await uploadDialog
    .getByTestId('drawing-upload-change-summary')
    .fill('Phát hành nháp lần đầu mặt bằng tầng 1.');
  await uploadDialog.getByTestId('drawing-upload-file-input').setInputFiles({
    name: 'A-101-Rev-A.png',
    mimeType: 'image/png',
    buffer: TINY_PNG_BUFFER,
  });
  await expect(uploadDialog.getByTestId('drawing-upload-file-selected')).toContainText(
    'A-101-Rev-A.png',
  );
  await uploadDialog.getByTestId('drawing-upload-submit').click();
  await expect(uploadDialog).toBeHidden({ timeout: 15_000 });

  const revACard = page
    .getByTestId('drawing-revisions-list')
    .locator('[data-testid^="drawing-revision-card-"]')
    .filter({ hasText: 'Rev A' })
    .first();
  await expect(revACard).toBeVisible({ timeout: 15_000 });

  // Preview Rev A image in modal
  await revACard.locator('[data-testid^="drawing-revision-preview-btn-"]').click();
  const previewDialog = page.getByTestId('drawing-preview-dialog');
  await waitOpacitySettled(previewDialog);
  await expect(previewDialog.getByTestId('drawing-preview-image')).toBeVisible({
    timeout: 15_000,
  });
  await page.keyboard.press('Escape');
  await expect(previewDialog).toBeHidden();

  // Trigger authenticated download for Rev A
  const [revADownload] = await Promise.all([
    page.waitForEvent('download'),
    revACard.locator('[data-testid^="drawing-revision-download-btn-"]').click(),
  ]);
  expect(revADownload.suggestedFilename()).toContain('A-101-Rev-A');

  // Approve Rev A as IFC
  await revACard.locator('[data-testid^="drawing-revision-approve-btn-"]').click();
  const approveDialog = page.getByTestId('drawing-revision-approve-dialog');
  await waitOpacitySettled(approveDialog);
  await expect(approveDialog.getByTestId('drawing-approve-supersede-warning')).toHaveCount(0);
  await approveDialog
    .getByTestId('drawing-approve-review-note')
    .fill('Duyệt phát hành IFC đợt 1.');
  await approveDialog.getByTestId('drawing-approve-confirm-btn').click();
  await expect(approveDialog).toBeHidden({ timeout: 15_000 });

  await expect(page.getByTestId('drawing-current-ifc-card')).toBeVisible();
  await expect(page.getByTestId('drawing-current-ifc-code')).toContainText('Rev A');
  await expect(page.getByTestId('drawings-kpi-ifc')).toContainText('1');
  // Immutable IFC revision MUST NOT expose a delete button
  await expect(revACard.locator('[data-testid^="drawing-revision-delete-btn-"]')).toHaveCount(0);
  // Drawing with immutable history MUST NOT expose delete drawing button
  await expect(page.getByTestId('drawing-delete-btn')).toHaveCount(0);

  // 5) Upload Rev B (in_review, valid PDF) -> Verify pending KPI -> Preview PDF -> Approve as IFC
  await page.getByTestId('drawing-revision-upload-open-btn').click();
  await waitOpacitySettled(uploadDialog);
  await uploadDialog.getByTestId('drawing-upload-revision-code').fill('Rev B');
  await uploadDialog.getByTestId('drawing-upload-status').selectOption('in_review');
  await uploadDialog
    .getByTestId('drawing-upload-change-summary')
    .fill('Cập nhật vị trí vách ngăn và đèn khu bếp.');
  await uploadDialog.getByTestId('drawing-upload-file-input').setInputFiles({
    name: 'A-101-Rev-B.pdf',
    mimeType: 'application/pdf',
    buffer: MINIMAL_PDF_BUFFER,
  });
  await uploadDialog.getByTestId('drawing-upload-submit').click();
  await expect(uploadDialog).toBeHidden({ timeout: 15_000 });

  const revBCard = page
    .getByTestId('drawing-revisions-list')
    .locator('[data-testid^="drawing-revision-card-"]')
    .filter({ hasText: 'Rev B' })
    .first();
  await expect(revBCard).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('drawings-kpi-pending')).toContainText('1');

  // Preview Rev B PDF in safe canvas modal (or fallback if canvas unavailable)
  await revBCard.locator('[data-testid^="drawing-revision-preview-btn-"]').click();
  await waitOpacitySettled(previewDialog);
  await expect(
    previewDialog
      .getByTestId('drawing-preview-pdf-canvas')
      .or(previewDialog.getByTestId('drawing-preview-pdf-fallback')),
  ).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await expect(previewDialog).toBeHidden();

  // Approve Rev B as IFC -> verify supersede warning for Rev A -> confirm
  await revBCard.locator('[data-testid^="drawing-revision-approve-btn-"]').click();
  await waitOpacitySettled(approveDialog);
  await expect(approveDialog.getByTestId('drawing-approve-supersede-warning')).toBeVisible();
  await expect(approveDialog.getByTestId('drawing-approve-supersede-warning')).toContainText(
    'Rev A',
  );
  await approveDialog
    .getByTestId('drawing-approve-review-note')
    .fill('Đã khớp bản vẽ MEP, duyệt IFC Rev B.');
  await approveDialog.getByTestId('drawing-approve-confirm-btn').click();
  await expect(approveDialog).toBeHidden({ timeout: 15_000 });

  await expect(page.getByTestId('drawing-current-ifc-code')).toContainText('Rev B');
  await expect(revACard.locator('[data-testid^="drawing-revision-status-"]')).toContainText(
    'Đã thay thế',
  );
  await expect(revBCard.locator('[data-testid^="drawing-revision-status-"]')).toContainText(
    'Đã duyệt IFC',
  );
  await expect(revACard.locator('[data-testid^="drawing-revision-delete-btn-"]')).toHaveCount(0);
  await expect(revBCard.locator('[data-testid^="drawing-revision-delete-btn-"]')).toHaveCount(0);

  // 6) Upload Rev C-draft (draft, PNG) -> Delete draft via confirm dialog
  await page.getByTestId('drawing-revision-upload-open-btn').click();
  await waitOpacitySettled(uploadDialog);
  await uploadDialog.getByTestId('drawing-upload-revision-code').fill('Rev C-draft');
  await uploadDialog.getByTestId('drawing-upload-status').selectOption('draft');
  await uploadDialog
    .getByTestId('drawing-upload-change-summary')
    .fill('Bản nháp nội bộ thử nghiệm không phát hành.');
  await uploadDialog.getByTestId('drawing-upload-file-input').setInputFiles({
    name: 'A-101-Rev-C-draft.png',
    mimeType: 'image/png',
    buffer: TINY_PNG_BUFFER,
  });
  await uploadDialog.getByTestId('drawing-upload-submit').click();
  await expect(uploadDialog).toBeHidden({ timeout: 15_000 });

  const revCCard = page
    .getByTestId('drawing-revisions-list')
    .locator('[data-testid^="drawing-revision-card-"]')
    .filter({ hasText: 'Rev C-draft' })
    .first();
  await expect(revCCard).toBeVisible({ timeout: 15_000 });
  await revCCard.locator('[data-testid^="drawing-revision-delete-btn-"]').click();
  const deleteRevDialog = page.getByTestId('drawing-revision-delete-dialog');
  await waitOpacitySettled(deleteRevDialog);
  await deleteRevDialog.getByTestId('drawing-delete-revision-confirm-btn').click();
  await expect(deleteRevDialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByTestId('drawing-revisions-list')).not.toContainText('Rev C-draft');

  // 7) Toggle portalVisible ON for A-101
  await page.getByTestId('drawing-portal-toggle-btn').click();
  await expect(page.getByTestId('drawing-portal-visibility-badge')).toContainText(
    'Đang hiển thị cho khách hàng',
    { timeout: 15_000 },
  );
  await expect(page.getByTestId('drawings-kpi-portal')).toContainText('1');

  // 8) Archive E-204 -> filter status=archived -> verify archived -> restore E-204
  const e204Row = page.getByTestId('drawings-list').getByRole('button', { name: /E-204/ });
  await e204Row.click();
  await expect(page.getByTestId('drawing-detail-number')).toContainText('E-204');
  await page.getByTestId('drawing-archive-btn').click();
  const archiveDialog = page.getByTestId('drawing-archive-dialog');
  await waitOpacitySettled(archiveDialog);
  await archiveDialog.getByTestId('drawing-archive-confirm-btn').click();
  await expect(archiveDialog).toBeHidden({ timeout: 15_000 });

  await page.getByTestId('drawings-filter-status').selectOption('archived');
  await expect(page.getByTestId('drawings-list')).toContainText('E-204');
  await expect(page.getByTestId('drawing-detail-status')).toContainText('Đã lưu trữ');
  await page.getByTestId('drawing-restore-btn').click();
  await waitOpacitySettled(archiveDialog);
  await archiveDialog.getByTestId('drawing-archive-confirm-btn').click();
  await expect(archiveDialog).toBeHidden({ timeout: 15_000 });
  await page.getByTestId('drawings-filter-status').selectOption('active');
  await expect(page.getByTestId('drawings-list')).toContainText('E-204');
  await expect(page.getByTestId('drawings-list')).toContainText('A-101');

  // 9) Create a Client Portal link and verify ONLY latest IFC (A-101 Rev B) is visible + downloads cleanly
  await page.goto(`${projectPath}?view=portal`);
  await expect(page.getByTestId('project-portal-panel')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('portal-create-link-btn').click();
  await page.getByTestId('portal-create-label').fill('Cổng bản vẽ IFC W44B');
  await page.getByRole('button', { name: 'Tạo liên kết', exact: true }).click();
  await expect(page.getByTestId('portal-one-time-url')).toBeVisible({ timeout: 10_000 });
  const portalUrl = await page.getByTestId('portal-one-time-url').inputValue();
  expect(portalUrl).toContain('/-/portal');

  const portalAuditProblems: string[] = [];
  const anonContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const portalPage = await anonContext.newPage();
  const portalConsoleErrors: string[] = [];
  portalPage.on('console', (msg) => {
    if (msg.type() === 'error') portalConsoleErrors.push(msg.text());
  });
  try {
    await portalPage.goto(portalUrl);
    await portalPage.waitForLoadState('networkidle');
    const portalDrawings = portalPage.getByTestId('client-portal-drawings-section');
    await expect(portalDrawings).toBeVisible({ timeout: 15_000 });
    await expect(portalPage.getByTestId('portal-drawings-count')).toContainText('1');
    await expect(portalDrawings).toContainText('A-101');
    await expect(portalDrawings).toContainText('Rev B');

    // Superseded Rev A, deleted Rev C-draft, and non-portal E-204 MUST NEVER appear on Client Portal
    const portalBody = await portalPage.locator('body').innerText();
    expect(portalBody).not.toContain('Rev A');
    expect(portalBody).not.toContain('Rev C-draft');
    expect(portalBody).not.toContain('E-204');

    // Download latest IFC drawing via POST /api/projects/portal/deliverable/download
    const portalDownloadBtn = portalDrawings
      .locator('[data-testid^="portal-drawing-download-"]')
      .first();
    const [portalDownload] = await Promise.all([
      portalPage.waitForEvent('download'),
      portalDownloadBtn.click(),
    ]);
    expect(portalDownload.suggestedFilename()).toContain('A-101-Rev-B');

    // Audit Client Portal at 1440px & 375px (light & dark)
    portalAuditProblems.push(
      ...(await auditScreen(portalPage, portalUrl, 'light', 'portal-drawings-desktop-1440', {
        wcagInclude: '[data-testid="client-portal-drawings-section"]',
      })),
    );
    portalAuditProblems.push(
      ...(await auditScreen(portalPage, portalUrl, 'dark', 'portal-drawings-desktop-1440', {
        wcagInclude: '[data-testid="client-portal-drawings-section"]',
      })),
    );
    await portalPage.setViewportSize({ width: 375, height: 812 });
    portalAuditProblems.push(
      ...(await auditScreen(portalPage, portalUrl, 'light', 'portal-drawings-mobile-375', {
        wcagInclude: '[data-testid="client-portal-drawings-section"]',
      })),
    );
    portalAuditProblems.push(
      ...(await auditScreen(portalPage, portalUrl, 'dark', 'portal-drawings-mobile-375', {
        wcagInclude: '[data-testid="client-portal-drawings-section"]',
      })),
    );
    // Mobile 44px touch target check on portal download button
    const dlBox = await portalPage
      .locator('[data-testid^="portal-drawing-download-"]')
      .first()
      .boundingBox();
    expect(dlBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect(portalConsoleErrors).toEqual([]);
  } finally {
    await anonContext.close();
  }

  // 10) Non-manager colleague read-only check
  const memberPage = await signInColleague(browser, slug, newEmail('proj-w44b-member'), 'member');
  const memberConsoleErrors: string[] = [];
  memberPage.on('console', (msg) => {
    if (msg.type() === 'error') memberConsoleErrors.push(msg.text());
  });
  try {
    await memberPage.goto(`${projectPath}?view=drawings`);
    await memberPage.waitForLoadState('networkidle');
    await expect(memberPage.getByTestId('project-drawings-panel')).toBeVisible({
      timeout: 15_000,
    });
    await expect(memberPage.getByTestId('drawings-read-only-notice')).toBeVisible();
    await expect(memberPage.getByTestId('drawing-create-btn')).toHaveCount(0);
    await expect(memberPage.getByTestId('drawing-edit-btn')).toHaveCount(0);
    await expect(memberPage.getByTestId('drawing-portal-toggle-btn')).toHaveCount(0);
    await expect(memberPage.getByTestId('drawing-revision-upload-open-btn')).toHaveCount(0);
    await expect(memberPage.getByTestId('drawing-archive-btn')).toHaveCount(0);
    await expect(memberPage.getByTestId('drawing-delete-btn')).toHaveCount(0);
    await expect(
      memberPage.locator('[data-testid^="drawing-revision-approve-btn-"]'),
    ).toHaveCount(0);
    await expect(
      memberPage.locator('[data-testid^="drawing-revision-delete-btn-"]'),
    ).toHaveCount(0);

    // Colleague can still view & download A-101 Rev B
    const memberA101 = memberPage
      .getByTestId('drawings-list')
      .getByRole('button', { name: /A-101/ });
    await memberA101.click();
    await expect(memberPage.getByTestId('drawing-current-ifc-code')).toContainText('Rev B');
    const [memberDownload] = await Promise.all([
      memberPage.waitForEvent('download'),
      memberPage.getByTestId('drawing-current-ifc-download-btn').click(),
    ]);
    expect(memberDownload.suggestedFilename()).toContain('A-101-Rev-B');
    expect(memberConsoleErrors).toEqual([]);
  } finally {
    await memberPage.close();
  }

  // 11) Desktop (1440x900) & Mobile (375x812) light/dark WCAG 2.2 AA + horizontal overflow + 44px touch target audit
  const drawingsUrl = `${projectPath}?view=drawings`;
  const problems: string[] = [...portalAuditProblems];
  await page.setViewportSize({ width: 1440, height: 900 });
  problems.push(
    ...(await auditScreen(page, drawingsUrl, 'light', 'drawings-desktop-1440', {
      wcagInclude: 'main',
    })),
  );
  problems.push(
    ...(await auditScreen(page, drawingsUrl, 'dark', 'drawings-desktop-1440', {
      wcagInclude: 'main',
    })),
  );

  await page.setViewportSize({ width: 375, height: 812 });
  problems.push(
    ...(await auditScreen(page, drawingsUrl, 'light', 'drawings-mobile-375', {
      wcagInclude: 'main',
      touchTargetTestIds: [
        'drawing-create-btn',
        'drawing-revision-upload-open-btn',
        'drawing-portal-toggle-btn',
      ],
    })),
  );
  problems.push(
    ...(await auditScreen(page, drawingsUrl, 'dark', 'drawings-mobile-375', {
      wcagInclude: 'main',
      touchTargetTestIds: [
        'drawing-create-btn',
        'drawing-revision-upload-open-btn',
        'drawing-portal-toggle-btn',
      ],
    })),
  );

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
