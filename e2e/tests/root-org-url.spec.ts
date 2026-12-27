// SPDX-License-Identifier: AGPL-3.0-only
// Verifies clean root org URLs (/<slug>/...), automatic backward-compatible /o/<slug>/* redirects
// preserving query string and hash, and non-shadowing of static top-level routes (#8760).
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser, signOut } from '../lib/session.ts';

test.describe('root org URLs and legacy /o/ redirects (#8760)', () => {
  test.setTimeout(180_000);

  test('loads /<slug>/vy, redirects legacy /o/<slug>/* preserving query and hash, and keeps static routes unshadowed', async ({ page, request }) => {
    await signInNewUser(page, newEmail('root-org-url'));
    const slug = await createOrg(page, 'Cong ty Root URL');

    // 1. Authenticated org resolves cleanly at /<slug>/vy (no /o/ prefix).
    expect(new URL(page.url()).pathname).toBe(`/${slug}/vy`);
    await expect(page.locator('main h1').first()).toBeVisible();

    // 2. Legacy /o/<slug>/overview?tab=x#y redirects cleanly to /<slug>/overview?tab=x#y.
    await page.goto(`/o/${slug}/overview?tab=x#y`);
    await expect(page).toHaveURL(new RegExp(`/${slug}/overview\\?tab=x#y$`));
    await expect(page.locator('main h1').first()).toBeVisible();

    // 3. Legacy /o/<slug> root redirects cleanly to /<slug>/vy.
    await page.goto(`/o/${slug}`);
    await expect(page).toHaveURL(new RegExp(`/${slug}/vy$`));
    await expect(page.locator('main h1').first()).toBeVisible();

    // 4. Static top-level routes are never shadowed by dynamic /$slug.
    const configRes = await request.get('/api/config');
    expect(configRes.status()).toBe(200);
    const configBody = (await configRes.json()) as { modules?: unknown };
    expect(Array.isArray(configBody.modules)).toBe(true);

    await page.goto(`/careers/${slug}`);
    expect(new URL(page.url()).pathname).toBe(`/careers/${slug}`);
    await expect(page.locator('main')).toBeVisible();

    await page.goto(`/-/sign/p/${slug}`);
    expect(new URL(page.url()).pathname).toBe(`/-/sign/p/${slug}`);
    await expect(page.locator('main')).toBeVisible();

    // Signed-in visits to /login redirect straight back into the workspace instead of matching /$slug or stranding on /login.
    await page.goto('/login');
    await expect(page).toHaveURL(new RegExp(`/${slug}/vy$`));

    await signOut(page);
    await expect(page).toHaveURL(/\/login$/);
  });
});
