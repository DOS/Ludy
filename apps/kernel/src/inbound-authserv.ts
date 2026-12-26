// SPDX-License-Identifier: AGPL-3.0-only
// The name the receiving mail server writes in its Authentication-Results (INBOUND_AUTHSERV_ID), set once at start (kernel.ts) so the inbound worker and the mail templates read the same answer without a dependency of their
// own (the job egress invariant). Unset, no sender of an inbound mail is verified (#2439), so a stop reply to a follow-up email can never be applied (#12178) and the follow-up mail does not promise one.
let configuredAuthservId: string | undefined;

export function setInboundAuthservId(value: string | null | undefined): void {
  configuredAuthservId = value ?? undefined;
}

export function inboundAuthservId(): string | undefined {
  return configuredAuthservId;
}
