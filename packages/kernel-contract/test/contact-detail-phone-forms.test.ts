// SPDX-License-Identifier: AGPL-3.0-only
// The forms of a phone number that the shared contact rule holds and that the agent package reads as a number too (#9159). The list is the file `fixtures/phone-forms.json`: this test checks that the shared rule
// holds each form, and `packages/agent/test/meeting-phone-forms-parity.test.ts` reads the same file and checks that the agent's reading takes each one as a phone number (the agent package does not import this
// package, so the list is shared as data). A form is added to the file, and both tests pass or the one that does not shows which side is behind.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { holdsContactDetail } from '../src/index.ts';

const forms = JSON.parse(readFileSync(new URL('./fixtures/phone-forms.json', import.meta.url), 'utf8')) as Array<{ source: string; piece: string }>;

describe('the phone forms the agent package reads (fixtures/phone-forms.json)', () => {
  it('has forms, each with a piece of three digits that its source writes', () => {
    expect(forms.length).toBeGreaterThan(20);
    for (const form of forms) expect(form.piece, form.source).toMatch(/^[0-9]{3}$/);
  });

  it.each(forms.map((form) => [form.source, form.piece] as const))('holds %s', (source) => {
    expect(holdsContactDetail(source), source).toBe(true);
  });
});
