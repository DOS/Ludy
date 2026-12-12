// SPDX-License-Identifier: AGPL-3.0-only
// Focused tests for destructive confirmations, >= 44px mobile touch targets, 375px row wrapping,
// and vi/en i18n placeholder parity across Bank Match, Bank Settings, Export Templates, and MISA Goods Codes (Refs #8362).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
}

function extractPlaceholders(text: string): string[] {
  return Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1] ?? '').sort();
}

const BANK_SOURCE = readSource('../src/routes/bank.tsx');
const BANK_MATCHED_SOURCE = readSource('../src/routes/bank-matched.tsx');
const BANK_ACCOUNT_NUMBERS_SOURCE = readSource('../src/routes/bank-account-numbers.tsx');
const EXPORT_TEMPLATE_DRAWER_SOURCE = readSource('../src/components/export-template-drawer.tsx');
const MISA_GOODS_CODES_SOURCE = readSource('../src/routes/misa-goods-codes.tsx');

describe('Issue #8362 destructive confirmations, >= 44px touch targets, and 375px layout', () => {
  it('guards unlinkVoucher with ConfirmDialog destructive and keeps >= 44px mobile touch targets on bank.tsx', () => {
    expect(BANK_SOURCE).toContain("import { ConfirmDialog } from '../components/confirm-dialog.tsx'");
    expect(BANK_SOURCE).toMatch(
      /<ConfirmDialog[\s\S]*?destructive[\s\S]*?unlinkConfirmDesc', \{ code: line\.state\.code \}[\s\S]*?handleUnlink\(linkId\)/,
    );
    expect(BANK_SOURCE).toMatch(/<Badge[\s\S]*?variant="proposal"[\s\S]*?min-h-11[\s\S]*?render=\{<Link/);
    expect(BANK_SOURCE).toMatch(/to="\/o\/\$slug\/bank\/matched"[\s\S]*?min-h-11/);
    expect(BANK_SOURCE).toMatch(/to="\/o\/\$slug\/settings\/connections"[\s\S]*?hash="bank-account-numbers"[\s\S]*?min-h-11/);
  });

  it('guards unlinkVoucher with ConfirmDialog destructive and keeps >= 44px mobile touch targets on bank-matched.tsx', () => {
    expect(BANK_MATCHED_SOURCE).toContain("import { ConfirmDialog } from '../components/confirm-dialog.tsx'");
    expect(BANK_MATCHED_SOURCE).toMatch(
      /<ConfirmDialog[\s\S]*?destructive[\s\S]*?unlinkConfirmDesc', \{ code \}[\s\S]*?void send\(\)/,
    );
    expect(BANK_MATCHED_SOURCE).toMatch(/to="\/o\/\$slug\/bank"[\s\S]*?min-h-11/);
    expect(BANK_MATCHED_SOURCE).toMatch(/to="\/o\/\$slug\/inbox\/\$id"[\s\S]*?id: item\.proposalId[\s\S]*?min-h-11/);
  });

  it('guards bankAccountNumbers.clear with ConfirmDialog destructive naming the account number', () => {
    expect(BANK_ACCOUNT_NUMBERS_SOURCE).toContain("import { ConfirmDialog } from '../components/confirm-dialog.tsx'");
    expect(BANK_ACCOUNT_NUMBERS_SOURCE).toMatch(
      /<ConfirmDialog[\s\S]*?destructive[\s\S]*?removeConfirmDesc', \{ number: n\.accountNumber \}[\s\S]*?clear\.mutate\(\{ id: n\.id/,
    );
  });

  it('guards exportTemplates.remove with ConfirmDialog destructive naming the template', () => {
    expect(EXPORT_TEMPLATE_DRAWER_SOURCE).toContain("import { ConfirmDialog } from './confirm-dialog.tsx'");
    expect(EXPORT_TEMPLATE_DRAWER_SOURCE).toMatch(
      /<ConfirmDialog[\s\S]*?destructive[\s\S]*?deleteConfirmDesc', \{ name: template\.name \}[\s\S]*?remove\.mutate\(\{ id: template\.id \}\)/,
    );
  });

  it('wraps MISA Goods Codes rows for 375px viewports and guards reset with ConfirmDialog destructive', () => {
    expect(MISA_GOODS_CODES_SOURCE).toContain("import { ConfirmDialog } from '../components/confirm-dialog.tsx'");
    expect(MISA_GOODS_CODES_SOURCE).toMatch(/<div className="flex flex-wrap items-center justify-between/);
    expect(MISA_GOODS_CODES_SOURCE).toMatch(
      /<ConfirmDialog[\s\S]*?destructive[\s\S]*?resetConfirmDesc', \{ code: account\.code \}[\s\S]*?remove\.mutate\(\{ accountCode: account\.code \}\)/,
    );
  });

  it('maintains vi/en placeholder parity for all new confirmation copy', () => {
    const pairs: Array<[string, string]> = [
      [viMessages.bank.unlinkConfirmTitle, enMessages.bank.unlinkConfirmTitle],
      [viMessages.bank.unlinkConfirmDesc, enMessages.bank.unlinkConfirmDesc],
      [viMessages.bank.unlinkConfirmBtn, enMessages.bank.unlinkConfirmBtn],
      [viMessages.bank.matched.unlinkConfirmTitle, enMessages.bank.matched.unlinkConfirmTitle],
      [viMessages.bank.matched.unlinkConfirmDesc, enMessages.bank.matched.unlinkConfirmDesc],
      [viMessages.bank.matched.unlinkConfirmBtn, enMessages.bank.matched.unlinkConfirmBtn],
      [viMessages.bankAccountNumbers.removeConfirmTitle, enMessages.bankAccountNumbers.removeConfirmTitle],
      [viMessages.bankAccountNumbers.removeConfirmDesc, enMessages.bankAccountNumbers.removeConfirmDesc],
      [viMessages.bankAccountNumbers.removeConfirmBtn, enMessages.bankAccountNumbers.removeConfirmBtn],
      [viMessages.exportTemplates.deleteTemplateOf, enMessages.exportTemplates.deleteTemplateOf],
      [viMessages.exportTemplates.deleteConfirmTitle, enMessages.exportTemplates.deleteConfirmTitle],
      [viMessages.exportTemplates.deleteConfirmDesc, enMessages.exportTemplates.deleteConfirmDesc],
      [viMessages.exportTemplates.deleteConfirmBtn, enMessages.exportTemplates.deleteConfirmBtn],
      [viMessages.misaGoods.resetConfirmTitle, enMessages.misaGoods.resetConfirmTitle],
      [viMessages.misaGoods.resetConfirmDesc, enMessages.misaGoods.resetConfirmDesc],
      [viMessages.misaGoods.resetConfirmBtn, enMessages.misaGoods.resetConfirmBtn],
    ];

    for (const [viText, enText] of pairs) {
      expect(viText.trim().length).toBeGreaterThan(0);
      expect(enText.trim().length).toBeGreaterThan(0);
      expect(extractPlaceholders(viText)).toEqual(extractPlaceholders(enText));
      expect(viText.toLowerCase()).not.toContain('trợ lý');
    }
  });
});
