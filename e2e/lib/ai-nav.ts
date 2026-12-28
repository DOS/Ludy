// SPDX-License-Identifier: AGPL-3.0-only
// The Ludy AI menu steps shared by the specs (#7771): direct sidebar links for coworkers, budgets, and AI connections.
import type { Page } from '@playwright/test';
import { openMenu } from './finance-nav.ts';

// Ngân sách AI: footer-pinned sidebar item under Ứng dụng & AI (owners and admins only, #13388).
export async function openAiBudget(page: Page): Promise<void> {
  await openMenu(page, 'Ngân sách AI');
}
