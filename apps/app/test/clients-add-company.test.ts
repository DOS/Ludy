// SPDX-License-Identifier: AGPL-3.0-only
// The accountant's client list has an "Add a company" button in its header once it has rows (#7226); the empty state keeps its own.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';

const source = readFileSync(new URL('../src/routes/clients.tsx', import.meta.url), 'utf8');

describe('clients header add button (#7226)', () => {
  it('links to the create screen from the header only when the list has rows, with a 44 px phone target', () => {
    expect(source).toMatch(/actions=\{\s*rows\.length > 0 \? \(\s*<Link to="\/onboarding" className=\{buttonVariants\(\{[^}]*max-md:min-h-11[^}]*\}\)\}>\s*\{t\('add'\)\}/);
    // The empty state still has its own create button.
    expect(source).toMatch(/rows\.length === 0 \? \(\s*<Empty[\s\S]*?t\('create'\)/);
  });

  it('the label exists in both languages and differs from the empty-state one', () => {
    expect(vi.clients.add).toBe('Thêm doanh nghiệp');
    expect(en.clients.add).toBe('Add a company');
  });
});
