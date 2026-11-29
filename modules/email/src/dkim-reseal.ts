// SPDX-License-Identifier: AGPL-3.0-only
// What the credential reseal pass (apps/kernel/src/credential-reseal.ts) needs to know about a sealed DKIM key after a credential key rotation (ADR-0025, #776,
// issue #540). The pass calls the worker-only definers ludy_email.dkim_key_get and dkim_key_reseal; nothing in this module opens a key.

// The provider name the broker binds a sealed DKIM key to, with the org and the domain name (CredentialBinding.provider and externalAccountId).
export const EMAIL_DKIM_PROVIDER = 'email_dkim';
