// SPDX-License-Identifier: AGPL-3.0-only
// The Campaigns screen with the AI off (DESIGN.md 5.6, #6747), on the offline sandbox ad platform. This stack has no AI endpoint, so the coworker's surfaces fall back: the panel that
// asks the coworker for a draft is not there, the suggested posts keep their list under a plain heading that names no coworker, and nothing on the screen carries the coworker
// header. The core (the builder) is there. Each screen is scanned by axe (WCAG 2.2 AA) in light and dark, at desktop width and at 375px, and must not scroll sideways.
// The AI-on states (the header on the ask card, the suggestions, a flight the coworker drafted, the summary) are covered by the markup tests of apps/app.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { exec } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { connectSandboxAdAccount } from '../lib/ads-accounts.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

// The statements that leave an org as its approved proposals would (as in ads-boost.spec.ts): running ads on, the test ad account allowed, a daily cap and a Facebook Page an ad can
// run as. The database's guards hold these tables for signed-in owners and approved executions, so each is lifted for the one statement and put back.
function seedRunningAds(slug: string): void {
  const org = `(SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug')`;
  exec(
    `ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard;
     INSERT INTO ludy_ads.ad_org_setting (org_id) SELECT ${org} WHERE NOT EXISTS (SELECT 1 FROM ludy_ads.ad_org_setting WHERE org_id = ${org});
     UPDATE ludy_ads.ad_org_setting SET write_enabled = true, launches_blocked = false WHERE org_id = ${org};
     ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard;
     ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard;
     UPDATE ludy_ads.ad_account SET write_enabled = true WHERE org_id = ${org};
     ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard;
     ALTER TABLE ludy_ads.ad_spend_cap DISABLE TRIGGER cap_guard;
     INSERT INTO ludy_ads.ad_spend_cap (org_id, id, scope, period, amount, currency, set_by)
       SELECT t.org_id, gen_random_uuid(), 'org', 'daily', 200000, 'VND', m.user_id FROM ludy_kernel.tenant t JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.role = 'owner' WHERE t.slug = :'slug' LIMIT 1;
     ALTER TABLE ludy_ads.ad_spend_cap ENABLE ALWAYS TRIGGER cap_guard;
     INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       SELECT t.org_id, gen_random_uuid(), 'facebook_page', '1' || lpad((random() * 999999999)::bigint::text, 9, '0'), 'Trang Facebook E2E', m.user_id FROM ludy_kernel.tenant t JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.role = 'owner' WHERE t.slug = :'slug' LIMIT 1`,
    { slug },
  );
}

// What fails on the screen on show: a page that scrolls sideways, any violation of the WCAG 2.2 AA rules.
async function problemsOf(page: Page, label: string): Promise<string[]> {
  const problems: string[] = [];
  const widths = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, view: document.documentElement.clientWidth }));
  if (widths.page > widths.view) problems.push(`${label}: scrolls sideways (${widths.page}px in ${widths.view}px)`);
  const scan = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of scan.violations) problems.push(`${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  return problems;
}

test('with the AI off the Campaigns screen names no coworker, keeps the suggested posts under a plain heading, and passes axe in both themes at 375px and desktop width', async ({ page, request }) => {
  const config = (await (await request.get('/api/config')).json()) as { aiEnabled?: boolean };
  test.skip(config.aiEnabled === true, 'this stack has an AI model configured; the AI-off screen is not testable on it');
  test.setTimeout(420_000);
  await signInNewUser(page, newEmail('ads-attribution'));
  const slug = await createOrg(page, 'Công ty Gắn tên');
  const path = `/o/${slug}/ads/campaigns`;

  await test.step('a test ad account in dong, read once, and running ads on as its approvals leave it', async () => {
    await page.goto(`/o/${slug}/ads`);
    await connectSandboxAdAccount(page, 'Quảng cáo gắn tên E2E', 'VND');
    await expect(page.getByText('Tiền tệ VND, giờ Việt Nam (UTC+7)')).toBeVisible({ timeout: 90_000 });
    seedRunningAds(slug);
  });

  const problems: string[] = [];
  for (const { width, height } of [
    { width: 1280, height: 800 },
    { width: 375, height: 812 },
  ]) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark'] as const) {
      await test.step(`${theme}, ${width}px`, async () => {
        // The theme the app reads at load (lib/theme.ts), from this browser only.
        await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
        await page.goto(path);
        await page.waitForLoadState('networkidle');
        await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
        // The core create trigger is there; the coworker's panel and header are not.
        await expect(page.getByTestId('campaign-create-button')).toBeVisible();
        await expect(page.getByTestId('campaign-ask')).toHaveCount(0);
        // The suggested posts keep their list under a plain heading that names no coworker.
        const suggestions = page.getByTestId('boost-suggestions');
        await expect(suggestions).toBeVisible({ timeout: 30_000 });
        await expect(suggestions.getByRole('heading', { level: 2, name: 'Bài nên đẩy' })).toBeVisible();
        await expect(page.getByTestId('coworker-attribution')).toHaveCount(0);
        problems.push(...(await problemsOf(page, `${theme} ${width}px`)));
        // Open the CampaignBuilder Sheet and verify it renders without coworker attribution.
        await page.getByTestId('campaign-create-button').click();
        await expect(page.getByTestId('campaign-builder')).toBeVisible();
        await expect(page.getByTestId('coworker-attribution')).toHaveCount(0);
      });
    }
  }
  expect(problems).toEqual([]);
});
