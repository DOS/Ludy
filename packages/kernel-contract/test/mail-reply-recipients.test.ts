// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { resolveMailReplyRecipients } from '../src/mail.ts';

const addr = (email: string, name: string | null = null) => ({ email, name });
const form = {
  direction: 'inbound' as const,
  from: addr('noreply@forms.test', 'Website'),
  to: [addr('shop@acme.test')],
  cc: [addr('ops@acme.test')],
  replyTo: [addr('Lan@Customer.test', 'Lan')],
  selfEmail: 'Shop@acme.test',
  replyAll: false,
};

describe('resolveMailReplyRecipients (#13785)', () => {
  it('answers the Reply-To addresses, and the sender when there are none', () => {
    expect(resolveMailReplyRecipients(form)).toEqual({ to: [addr('lan@customer.test', 'Lan')], cc: [] });
    expect(resolveMailReplyRecipients({ ...form, replyTo: [] }).to).toEqual([addr('noreply@forms.test', 'Website')]);
  });

  it('answers the sender when Reply-To names only this mailbox', () => {
    expect(resolveMailReplyRecipients({ ...form, replyTo: [addr('SHOP@acme.test')] }).to).toEqual([
      addr('noreply@forms.test', 'Website'),
    ]);
  });

  it('keeps the other To and Cc people on reply all, without this mailbox or repeats', () => {
    const res = resolveMailReplyRecipients({
      ...form,
      to: [addr('shop@acme.test'), addr('lan@customer.test'), addr('minh@customer.test')],
      cc: [addr('ops@acme.test'), addr('MINH@customer.test')],
      replyAll: true,
    });
    expect(res.to.map((a) => a.email)).toEqual(['lan@customer.test']);
    expect(res.cc.map((a) => a.email)).toEqual(['minh@customer.test', 'ops@acme.test']);
  });

  it('answers the people an own email was sent to, not its Reply-To', () => {
    const own = { ...form, direction: 'outbound' as const, from: addr('shop@acme.test'), to: [addr('buyer@customer.test')] };
    expect(resolveMailReplyRecipients(own).to.map((a) => a.email)).toEqual(['buyer@customer.test']);
  });

  it('uses the Reply-To of a website form that mails the mailbox from its own address', () => {
    const own = { ...form, direction: 'outbound' as const, from: addr('shop@acme.test') };
    expect(resolveMailReplyRecipients(own).to.map((a) => a.email)).toEqual(['lan@customer.test']);
    expect(resolveMailReplyRecipients({ ...own, replyTo: [] }).to).toEqual([]);
    // Received, with a colleague in To: still the customer.
    const received = { ...form, from: addr('shop@acme.test'), to: [addr('shop@acme.test'), addr('boss@acme.test')] };
    expect(resolveMailReplyRecipients(received).to.map((a) => a.email)).toEqual(['lan@customer.test']);
    expect(resolveMailReplyRecipients({ ...received, replyTo: [] }).to.map((a) => a.email)).toEqual(['boss@acme.test']);
  });

  it('skips erased placeholder addresses so replies never target redacted@erased.invalid', () => {
    const erased = {
      ...form,
      replyTo: [addr('redacted@erased.invalid'), addr('minh@customer.test')],
    };
    expect(resolveMailReplyRecipients(erased).to.map((a) => a.email)).toEqual(['minh@customer.test']);
    const onlyErased = {
      ...form,
      replyTo: [addr('redacted@erased.invalid')],
    };
    expect(resolveMailReplyRecipients(onlyErased).to.map((a) => a.email)).toEqual(['noreply@forms.test']);
  });
});
