// SPDX-License-Identifier: AGPL-3.0-only
// Settings > Công ty gaps from the 2026-12-08 sweep (#7339): a failed tax profile read is never shown (or edited) as an empty
// calendar, the company tax code is checked on blur and submit with the error under the field, failed reads offer a retry,
// the department select has a visible label and pending confirms use `loading`.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { normalizeTaxCode } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const fields = read('../src/routes/settings/fields.tsx');
const frame = read('../src/routes/settings/frame.tsx');
const members = read('../src/routes/settings/members-card.tsx');

describe('settings company gaps (#7339)', () => {
  it('shows the load error with a retry, and no edit button, when the tax profile read failed and nothing is stored to show', () => {
    const failed = fields.indexOf('if (profile.error && !profile.data)');
    const stored = fields.indexOf('const stored: TaxProfile = profile.data');
    expect(failed).toBeGreaterThan(0);
    expect(failed).toBeLessThan(stored);
    expect(fields.slice(failed, stored)).toContain('<LoadError error={profile.error}');
    expect(fields.slice(failed, stored)).not.toContain('setEditing(true)');
  });

  it('checks the company tax code on blur and on submit, links the error to the field and focuses it', () => {
    expect(fields).toContain("useFieldErrors<'taxCode'>");
    expect(fields).toContain("onBlur={(e) => fields.blur('taxCode', e.target.value)}");
    expect(fields).toContain("{...fieldControl(inputId, { error: Boolean(fields.of('taxCode')) })}");
    expect(fields).toMatch(/<FieldError id=\{inputId\}[^>]*>\s*\{fields\.of\('taxCode'\)\}/);
    expect(fields).toContain("if (!fields.check('taxCode'))");
    expect(fields).toContain("document.getElementById(inputId)?.focus()");
  });

  it('accepts a valid MST and refuses a short one, with the message in both languages', () => {
    expect(normalizeTaxCode('0101234567')).toBe('0101234567');
    expect(normalizeTaxCode('0101234567-001')).toBe('0101234567-001');
    expect(normalizeTaxCode('123')).toBeNull();
    expect(vi.settings.taxCodeInvalid).toContain('10 chữ số');
    expect(en.settings.taxCodeInvalid).toContain('10 digits');
  });

  it('offers a retry on failed reads of the org, the proposal policy and the pending invites', () => {
    expect(frame).toContain('<LoadError error={org.error}');
    expect(fields).toContain('<LoadError error={policy.error}');
    expect(members).toContain('<LoadError error={invites.error}');
  });

  it('gives the invite department select a visible label', () => {
    expect(members).toMatch(/<Field label=\{t\('inviteDepartment'\)\}>\s*\{\(control\) => \(\s*<NativeSelect \{\.\.\.control\}/);
    expect(members).not.toContain("aria-label={t('inviteDepartment')}");
  });

  it('puts the spinner on the pending confirm buttons', () => {
    expect(fields).toContain('<Button variant="destructive" loading={rotate.isPending}');
    expect(members).toContain('<Button variant="destructive" loading={busy}');
    expect(members).toContain('loading={revoke.isPending && revoke.variables?.inviteId === i.id}');
  });
});
