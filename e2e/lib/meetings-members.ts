// SPDX-License-Identifier: AGPL-3.0-only
// A second person in the org of a Meetings spec (#8908): the colleague signs in once, so the account exists, and is then made an active member of the org with a stored row, the way the specs of the
// meetings line write their other rows. Used by the specs that check what a reader (not the recorder) sees.
import type { Browser, Page } from '@playwright/test';
import { expect } from '@playwright/test';
import { exec, sql } from './db.ts';
import { signInNewUser } from './session.ts';

/** Signs the colleague in on a page of their own and makes them a member of the org (a plain member, or the role given). Returns the page, signed in as the colleague; the caller closes it. */
export async function signInColleague(browser: Browser, slug: string, email: string, role: 'member' | 'viewer' | 'admin' = 'member'): Promise<Page> {
  const page = await browser.newPage();
  await signInNewUser(page, email);
  await expect.poll(() => sql<{ id: string }>(`SELECT id FROM ludy_kernel.user_account WHERE lower(email) = lower(:'email')`, { email }).length).toBe(1);
  exec(
    `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
     SELECT t.org_id, u.id, :'role' FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email, role },
  );
  return page;
}
