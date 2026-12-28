// SPDX-License-Identifier: AGPL-3.0-only
// External OIDC org sync UI and accessibility (ADR-0068 Step 3, #8039):
// - Self-host (EXTERNAL_ORG_SYNC_MODE=off) keeps org switcher, Settings -> General, and '/' landing unchanged.
// - Externally synced orgs render cleanly without badges in Org Switcher, show an accessible badge in Settings -> General,
//   lock the slug field read-only with helper text, and route '/' cleanly to activeOrgId when present.
// - WCAG 2.2 AA scan passes in light & dark mode at desktop (1280x800) and mobile (360x800) with >= 44px touch targets.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const accountButton = (scope: Locator | Page) => scope.getByRole('button', { name: /^Tài khoản:/ });
const orgButton = (scope: Locator | Page) => scope.getByRole('button', { name: /^Tổ chức:/ });

async function assertWcag22AA(page: Page, label: string): Promise<void> {
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  expect(widths.page, `${label}: horizontal scroll (${widths.page}px in ${widths.view}px)`).toBeLessThanOrEqual(widths.view);
  const scan = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const serious = scan.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(
    serious.map((v) => `${v.impact} ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`),
    `${label}: WCAG 2.2 AA violations`,
  ).toEqual([]);
}

test('self-host mode (EXTERNAL_ORG_SYNC_MODE=off) renders org switcher, Settings -> General, and / landing unchanged', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInNewUser(page, newEmail('ext-sync-selfhost'));
  const first = await createOrg(page, 'Công ty Tự Chủ Một');
  await page.goto('/onboarding');
  const second = await createOrg(page, 'Công ty Tự Chủ Hai');
  await expect(page).toHaveURL(new RegExp(`/${second}/vy$`));

  // Multi-org without activeOrgId lands directly on the first org's Vy workspace (#11001).
  await page.goto('/');
  await expect(page).toHaveURL(new RegExp(`/${first}/vy$`));

  // Settings -> General shows plain slug with no synced badge and no read-only input.
  await page.goto(`/${first}/settings`);
  await expect(page.getByRole('main').getByText(first, { exact: true })).toBeVisible();
  await expect(page.getByTestId('org-synced-badge')).toHaveCount(0);
  await expect(page.getByTestId('org-slug-readonly')).toHaveCount(0);

  // Org Switcher shows no synced badge for local orgs.
  const appRail = page.getByRole('navigation', { name: 'Ứng dụng' });
  await accountButton(appRail).click();
  await expect(appRail.getByTestId('org-menu-synced-badge')).toHaveCount(0);
  await orgButton(appRail).click();
  await expect(page.getByTestId('org-menu-item-synced-badge')).toHaveCount(0);
});

test('externally synced org shows badge, read-only slug lock, activeOrgId routing, and passes WCAG 2.2 AA on desktop and 360px mobile', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInNewUser(page, newEmail('ext-sync-ui'));
  const localSlug = await createOrg(page, 'Công ty Nội Bộ');
  await page.goto('/onboarding');
  const syncedSlug = await createOrg(page, 'Công ty Đồng Bộ OIDC');
  await expect(page).toHaveURL(new RegExp(`/${syncedSlug}/vy$`));

  // Link the second org in ludy_kernel.org_external_link so kernel.org.get returns externallySynced: true.
  exec(
    `INSERT INTO ludy_kernel.org_external_link (org_id, external_issuer, external_org_id, external_slug, status)
     SELECT org_id, 'https://idp.example.test', 'ext-e2e-' || org_id::text, slug, 'active'
       FROM ludy_kernel.tenant WHERE slug = :'slug'`,
    { slug: syncedSlug },
  );
  const syncedRow = sql<{ org_id: string }>(`SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug'`, { slug: syncedSlug })[0];
  expect(syncedRow?.org_id).toBeTruthy();
  const syncedOrgId = syncedRow!.org_id;

  // Enrich me.get with externallySynced + activeOrgId as EXTERNAL_ORG_SYNC_MODE=jwt emits on verified OIDC JWTs.
  await page.route('**/api/rpc/me/get', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json?: { orgs?: Array<{ orgId: string; externallySynced?: boolean }>; activeOrgId?: string | null } };
    if (body?.json?.orgs) {
      body.json.orgs = body.json.orgs.map((o) => ({
        ...o,
        externallySynced: o.orgId === syncedOrgId,
      }));
      body.json.activeOrgId = syncedOrgId;
    }
    await route.fulfill({ response, json: body });
  });

  await test.step('landing on / routes cleanly to activeOrgId overview', async () => {
    await page.goto('/');
    await expect(page).toHaveURL(new RegExp(`/${syncedSlug}/vy$`));
  });

  await test.step('Org Switcher renders externally synced org cleanly without noisy synced badges (#10996)', async () => {
    const appRail = page.getByRole('navigation', { name: 'Ứng dụng' });
    await accountButton(appRail).click();
    const trigger = orgButton(appRail);
    await expect(trigger).toBeVisible();
    await expect(trigger).toHaveAccessibleName('Tổ chức: Công ty Đồng Bộ OIDC');
    await expect(trigger).not.toContainText('Đồng bộ đăng nhập');
    await expect(appRail.getByTestId('org-menu-synced-badge')).toHaveCount(0);
    await trigger.click();
    const menu = page.getByRole('menu', { name: /^Tổ chức:/ });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitemradio', { name: 'Công ty Đồng Bộ OIDC' })).toHaveAttribute('aria-checked', 'true');
    await expect(menu.getByRole('menuitemradio', { name: 'Công ty Nội Bộ' })).toHaveAttribute('aria-checked', 'false');
    await expect(menu.getByTestId('org-menu-item-synced-badge')).toHaveCount(0);
    await expect(menu).not.toContainText('Đồng bộ đăng nhập');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
  });

  await test.step('Settings -> General locks slug read-only with badge and helper text for synced org, and stays unchanged for local org', async () => {
    await page.goto(`/${syncedSlug}/settings`);
    await expect(page.getByTestId('org-synced-badge')).toBeVisible();
    const slugInput = page.getByTestId('org-slug-readonly');
    await expect(slugInput).toBeVisible();
    await expect(slugInput).toHaveValue(syncedSlug);
    await expect(slugInput).toHaveAttribute('readonly', '');
    await expect(slugInput).toHaveAttribute('aria-readonly', 'true');
    await expect(page.locator('#org-slug-synced-hint')).toBeVisible();

    // Light mode desktop WCAG 2.2 AA scan.
    await assertWcag22AA(page, 'desktop light synced settings');

    // Switch to dark mode and re-scan WCAG 2.2 AA.
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await assertWcag22AA(page, 'desktop dark synced settings');

    // Local org remains unchanged.
    await page.goto(`/${localSlug}/settings`);
    await expect(page.getByRole('main').getByText(localSlug, { exact: true })).toBeVisible();
    await expect(page.getByTestId('org-synced-badge')).toHaveCount(0);
    await expect(page.getByTestId('org-slug-readonly')).toHaveCount(0);
  });

  await test.step('360px mobile viewport passes WCAG 2.2 AA in light and dark mode with >= 44px touch targets', async () => {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.evaluate(() => document.documentElement.classList.remove('dark'));
    await page.goto(`/${syncedSlug}/settings`);
    const slugInput = page.getByTestId('org-slug-readonly');
    await expect(slugInput).toBeVisible();
    const slugBox = await slugInput.boundingBox();
    expect(slugBox?.height ?? 0, 'mobile read-only slug input height >= 44px').toBeGreaterThanOrEqual(44);
    await assertWcag22AA(page, 'mobile 360px light synced settings');

    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await assertWcag22AA(page, 'mobile 360px dark synced settings');

    // Mobile drawer Org Switcher trigger >= 44px and renders cleanly without synced badge.
    await page.getByRole('button', { name: 'Mở menu' }).click();
    const drawer = page.getByRole('dialog', { name: 'Menu chính' });
    await accountButton(drawer).click();
    const mobileOrgBtn = orgButton(drawer);
    await expect(mobileOrgBtn).toBeVisible();
    await expect(mobileOrgBtn).toHaveAccessibleName('Tổ chức: Công ty Đồng Bộ OIDC');
    await expect(drawer.getByTestId('org-menu-synced-badge')).toHaveCount(0);
    const btnBox = await mobileOrgBtn.boundingBox();
    expect(btnBox?.height ?? 0, 'mobile org switcher button height >= 44px').toBeGreaterThanOrEqual(44);
  });
});
