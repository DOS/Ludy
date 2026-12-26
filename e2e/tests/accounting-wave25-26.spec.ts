// SPDX-License-Identifier: AGPL-3.0-only
// Playwright Desktop (1440x900) and Mobile (375x812) verification suite for Waves 25-26 Accounting screens (Wave 27-4, Refs #13003).
// Verifies across all Wave 25-26 screens:
//   - Zero horizontal overflow (scrollWidth <= clientWidth + 1) at both 1440x900 and 375x812.
//   - >=44px interactive touch targets on mobile 375x812 for Wave 25-26 controls.
//   - Zero forbidden strings ("Hỏi Ly", "Hoi Ly", "An Nhan", "An Nhân", standalone "DOS").
//   - Core interactive flows work deterministically offline with AI off:
//       1. Financial Overview Dual Cash + Accrual basis toggle & bridge card (/${slug}/accounting)
//       2. Statements Dual Cash + Accrual P&L toggle (/${slug}/ledger?tab=statements)
//       3. Recurring Customer Invoices panel & template form (/${slug}/sales-invoices)
//       4. External Accountant Period Review Hub tab (/${slug}/accounting/month-end)
//       5. Supplier Payments & Tingee Supplier Disbursement panel (/${slug}/vendors)
//       6. Connections & Tingee Payment Collection sandbox card (/${slug}/settings/connections)
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const FORBIDDEN_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'Hỏi Ly', regex: /Hỏi\s+Ly/i },
  { label: 'Hoi Ly', regex: /Hoi\s+Ly/i },
  { label: 'An Nhan', regex: /An\s+Nh[aâ]n/i },
  { label: 'DOS', regex: /\bDOS\b/ },
];

function seedAccountingFixture(slug: string): void {
  const rows = sql<{ org_id: string; entity_id: string; owner_id: string }>(
    `SELECT t.org_id::text AS org_id, e.id::text AS entity_id, m.user_id::text AS owner_id
     FROM ludy_kernel.tenant t
     JOIN ludy_kernel.legal_entity e ON e.org_id = t.org_id AND e.is_default
     JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.role = 'owner'
     WHERE t.slug = :'slug'
     LIMIT 1`,
    { slug },
  );
  const ctx = rows[0];
  if (!ctx) throw new Error(`Failed to resolve org/entity for slug ${slug}`);

  const supplierId = randomUUID();
  const docId = randomUUID();
  const entryId = randomUUID();
  const bankAccId = randomUUID();
  const proposalId = randomUUID();
  const paymentId = randomUUID();
  const todayIso = new Date().toISOString().slice(0, 10);

  exec(
    `BEGIN;
     SET LOCAL session_replication_role = replica;
     INSERT INTO ludy_kernel.party (org_id, id, kind, name)
       VALUES (:'org_id'::uuid, :'supplier_id'::uuid, 'organization', 'NCC Kiem Thu Wave 26');
     INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, party_id, invoice_number, invoice_date, subtotal, vat_amount, total)
       VALUES (:'org_id'::uuid, :'doc_id'::uuid, :'entity_id'::uuid, :'supplier_id'::uuid, 'HD-W26-001', :'today'::date, 1000000, 0, 1000000);
     INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
       VALUES (:'org_id'::uuid, :'entry_id'::uuid, :'entity_id'::uuid, :'today'::date, 'Wave 26 supplier invoice', 'finance.purchase_document', :'doc_id'::uuid);
     INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id)
       VALUES (:'org_id'::uuid, :'entry_id'::uuid, 1, '6422', 1000000, 0, NULL),
              (:'org_id'::uuid, :'entry_id'::uuid, 2, '331', 0, 1000000, :'supplier_id'::uuid);
     INSERT INTO ludy_finance.supplier_bank_account
       (org_id, id, party_id, bank_name, account_holder_sealed, number_sealed, number_hash, hash_key_id, last4, status, created_by)
       VALUES (:'org_id'::uuid, :'bank_acc_id'::uuid, :'supplier_id'::uuid, 'Vietcombank', 'ludy:s1:e2e-holder', 'ludy:s1:e2e-number', '0000000000000000000000000000000000000000000000000000000000000001', 'k-e2e', '8901', 'active', :'owner_id'::uuid);
     INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload)
       VALUES (:'org_id'::uuid, :'proposal_id'::uuid, 'finance.supplier_payment', 'finance.supplier_payment.record', 'approved', 'Pay NCC Kiem Thu', '{"amount":"1000000"}'::jsonb);
     INSERT INTO ludy_finance.supplier_payment
       (org_id, id, legal_entity_id, party_id, purchase_document_id, amount, currency, bank_account_id, number_hash, hash_key_id, status, proposal_id, approved_by, approver_step_up_at)
       VALUES (:'org_id'::uuid, :'payment_id'::uuid, :'entity_id'::uuid, :'supplier_id'::uuid, :'doc_id'::uuid, 1000000, 'VND', :'bank_acc_id'::uuid, '0000000000000000000000000000000000000000000000000000000000000001', 'k-e2e', 'approved', :'proposal_id'::uuid, :'owner_id'::uuid, pg_catalog.now());
     COMMIT`,
    {
      org_id: ctx.org_id,
      entity_id: ctx.entity_id,
      owner_id: ctx.owner_id,
      supplier_id: supplierId,
      doc_id: docId,
      entry_id: entryId,
      bank_acc_id: bankAccId,
      proposal_id: proposalId,
      payment_id: paymentId,
      today: todayIso,
    },
  );
}

async function assertScreenHealth(
  page: Page,
  screenLabel: string,
  touchTargetTestIds: readonly string[],
  checkTouchTargets: boolean,
): Promise<string[]> {
  const issues: string[] = [];

  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  if (overflow.scrollWidth > overflow.clientWidth + 1) {
    issues.push(`${screenLabel}: horizontal overflow (${overflow.scrollWidth}px > ${overflow.clientWidth}px)`);
  }

  const bodyText = await page.evaluate(() => document.body.innerText ?? '');
  for (const { label, regex } of FORBIDDEN_PATTERNS) {
    if (regex.test(bodyText)) {
      issues.push(`${screenLabel}: forbidden string "${label}" rendered on screen`);
    }
  }

  if (checkTouchTargets) {
    for (const testId of touchTargetTestIds) {
      const locator = page.getByTestId(testId).first();
      if ((await locator.count()) === 0 || !(await locator.isVisible())) continue;
      const box = await locator.boundingBox();
      if (!box || box.height < 44) {
        issues.push(`${screenLabel}: touch target [${testId}] height < 44px (${box ? Math.round(box.height) : 0}px)`);
      }
    }
  }

  return issues;
}

test('Waves 25-26 Accounting screens pass 1440px & 375px layout, touch-target, and brand hygiene checks (#13003)', async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);

  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await signInNewUser(page, newEmail('wave25-26-e2e'));
  const slug = await createOrg(page, 'Cong ty Kiem Thu Wave 25 26');

  // Seed one approved purchase invoice & supplier payment so Overview bridge and SupplierDisbursementPanel render.
  seedAccountingFixture(slug);

  const apiConfigRes = await page.request.get('/api/config');
  const apiConfig = (apiConfigRes.ok() ? await apiConfigRes.json() : {}) as {
    bankFeeds?: Record<string, boolean>;
  };
  const bankFeedsOffered = Object.values(apiConfig.bankFeeds ?? {}).some(Boolean);

  const allIssues: string[] = [];

  const runViewportSweep = async (targetPage: Page, label: 'desktop-1440' | 'mobile-375', isMobile: boolean) => {
    // 1. Financial Overview: Dual Cash + Accrual basis toggle & deterministic bridge card
    await targetPage.goto(`/${slug}/accounting`);
    await expect(targetPage.getByRole('heading', { name: 'Tổng quan tài chính', exact: true })).toBeVisible();
    await expect(targetPage.getByTestId('overview-basis-toggle')).toBeVisible();
    await targetPage.getByTestId('overview-basis-cash').click();
    await expect(targetPage.getByTestId('overview-basis-cash')).toHaveAttribute('aria-checked', 'true');
    await expect(targetPage.getByTestId('cash-vs-accrual-bridge-card')).toBeVisible();
    await targetPage.getByTestId('overview-basis-accrual').click();
    await expect(targetPage.getByTestId('overview-basis-accrual')).toHaveAttribute('aria-checked', 'true');
    allIssues.push(
      ...(await assertScreenHealth(targetPage, `${label} /accounting`, ['overview-basis-accrual', 'overview-basis-cash'], isMobile)),
    );

    // 2. Statements: Dual Cash + Accrual P&L toggle
    await targetPage.goto(`/${slug}/ledger`);
    await targetPage.getByRole('tab', { name: 'Báo cáo tài chính' }).click();
    await expect(targetPage.getByTestId('statements-basis-toggle')).toBeVisible();
    await targetPage.getByTestId('statements-basis-cash').click();
    await expect(targetPage.getByTestId('statements-cash-basis-panel')).toBeVisible();
    await targetPage.getByTestId('statements-basis-accrual').click();
    allIssues.push(
      ...(await assertScreenHealth(
        targetPage,
        `${label} /ledger?tab=statements`,
        ['statements-basis-accrual', 'statements-basis-cash'],
        isMobile,
      )),
    );

    // 3. Sales Invoices -> Unified Recurring Sales Invoices screen (#13038)
    await targetPage.goto(`/${slug}/sales-invoices`);
    await expect(targetPage.getByTestId('invoice-recurring-link')).toBeVisible();
    await targetPage.getByTestId('invoice-recurring-link').click();
    await expect(targetPage.getByTestId('recurring-sales-new')).toBeVisible();
    await targetPage.getByTestId('recurring-sales-new').click();
    await expect(targetPage.getByTestId('recurring-sales-form-sheet')).toBeVisible();
    allIssues.push(
      ...(await assertScreenHealth(
        targetPage,
        `${label} /sales-invoices/recurring`,
        ['recurring-sales-new', 'recurring-sales-form-submit'],
        isMobile,
      )),
    );

    // 4. Month-end Hub: External Accountant Period Review Hub
    await targetPage.goto(`/${slug}/accounting/month-end`);
    const reviewTab = targetPage.locator('#month-end-tab-period_review, #intl-month-end-tab-period_review').first();
    await expect(reviewTab).toBeVisible();
    await reviewTab.click();
    await expect(targetPage.getByTestId('period-review-hub')).toBeVisible();
    await expect(targetPage.getByTestId('period-review-signoff-card')).toBeVisible();
    await expect(targetPage.getByTestId('period-review-queries-card')).toBeVisible();
    allIssues.push(
      ...(await assertScreenHealth(
        targetPage,
        `${label} /accounting/month-end#period_review`,
        ['period-review-create-submit', 'period-review-signoff-save'],
        isMobile,
      )),
    );

    // 5. Vendors: Supplier Payments & Tingee Supplier Disbursement panel
    await targetPage.goto(`/${slug}/vendors`);
    await expect(targetPage.getByTestId('supplier-disbursement-panel')).toBeVisible();
    allIssues.push(
      ...(await assertScreenHealth(
        targetPage,
        `${label} /vendors`,
        ['disbursement-edit-caps', 'disbursement-prepare-batch'],
        isMobile,
      )),
    );

    // 6. Settings -> Connections: Tingee Payment Collection sandbox card (when bankFeeds enabled) & connections layout
    await targetPage.goto(`/${slug}/settings/connections`);
    await expect(targetPage.getByRole('heading').first()).toBeVisible();
    if (bankFeedsOffered) {
      await expect(targetPage.getByTestId('tingee-collection-card')).toBeVisible();
      await expect(targetPage.getByTestId('tingee-collection-status')).toBeVisible();
      const probeBtn = targetPage.getByTestId('tingee-sandbox-probe-button');
      if (await probeBtn.isVisible()) {
        await probeBtn.click();
        await expect(targetPage.getByTestId('tingee-sandbox-probe-status')).toBeVisible();
      }
    }
    allIssues.push(
      ...(await assertScreenHealth(
        targetPage,
        `${label} /settings/connections`,
        ['tingee-sandbox-probe-button', 'tingee-collection-save-button'],
        isMobile,
      )),
    );
  };

  await test.step('Desktop 1440x900 verification sweep', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await runViewportSweep(page, 'desktop-1440', false);
  });

  await test.step('Mobile 375x812 verification sweep (coarse pointer / touch)', async () => {
    const storageState = await page.context().storageState();
    const mobileContext = await browser.newContext({
      baseURL: new URL(page.url()).origin,
      viewport: { width: 375, height: 812 },
      hasTouch: true,
      isMobile: true,
      locale: 'vi-VN',
      storageState,
    });
    const mobilePage = await mobileContext.newPage();
    mobilePage.on('pageerror', (err) => pageErrors.push(err.message));
    try {
      await runViewportSweep(mobilePage, 'mobile-375', true);
    } finally {
      await mobileContext.close();
    }
  });

  expect(allIssues, `Wave 25-26 layout/touch-target/brand issues:\n${allIssues.join('\n')}`).toEqual([]);
  expect(pageErrors, `Uncaught page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});
