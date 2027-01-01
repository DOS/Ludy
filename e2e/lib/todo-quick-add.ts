// SPDX-License-Identifier: AGPL-3.0-only
// Submits a personal to-do via the My Work quick-add box and waits for both the server
// create response and the rendered row so callers can safely query Postgres right after.
import { expect, type Locator, type Page } from '@playwright/test';

const TODO_CREATE_PATH = '/api/rpc/notes/todos/create';

function isTodoCreatePost(url: string, method: string): boolean {
  if (method !== 'POST') return false;
  try {
    return new URL(url).pathname === TODO_CREATE_PATH;
  } catch {
    return false;
  }
}

export async function quickAddTodoAndWaitForSave(
  page: Page,
  quickAdd: Locator,
  title: string,
): Promise<void> {
  await quickAdd.fill(title);
  const [response] = await Promise.all([
    page.waitForResponse((res) => isTodoCreatePost(res.url(), res.request().method())),
    quickAdd.press('Enter'),
  ]);
  expect(response.status(), `POST ${TODO_CREATE_PATH} for "${title}"`).toBe(200);
  await expect(page.getByTestId('todo-row').filter({ hasText: title })).toBeVisible();
}
