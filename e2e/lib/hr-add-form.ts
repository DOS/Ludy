// SPDX-License-Identifier: AGPL-3.0-only
import type { Locator, Page } from '@playwright/test';

/** Expands Tier-2 additional details in the Add Employee drawer when collapsed. */
export async function expandAddEmployeeMoreDetails(form: Locator): Promise<void> {
  const trigger = form.getByTestId('hr-add-more-details').locator('[data-slot="collapsible-trigger"]');
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
    await trigger.click();
  }
}

/** Selects a bank via the BankSelect combobox popover (portaled at page level). */
export async function pickAddEmployeeBank(
  page: Page,
  form: Locator,
  search: string,
  bankCode: string,
): Promise<void> {
  await expandAddEmployeeMoreDetails(form);
  await form.getByTestId('hr-bank-combobox-trigger').click();
  await page.getByTestId('hr-bank-search').fill(search);
  await page.getByTestId(`hr-bank-option-${bankCode}`).click();
}
