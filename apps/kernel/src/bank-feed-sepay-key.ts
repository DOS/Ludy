// SPDX-License-Identifier: AGPL-3.0-only
// The key of a SePay connection (S2 of #5492). SePay gives a token no id of its own, so the connection is keyed by a fingerprint of the token: the same token in the same org connects the same
// login. The fingerprint is an HMAC-SHA256 of the token under a key the credential broker derives for this purpose and this org (ctx.keyedHash's primitive, `keyedHash`), never a bare hash:
// the key is stored in a plain column and shown in lists, and with the server key out of reach nobody who reads that row can test a guessed token against it. The same token in two orgs gives
// two unrelated keys. The newest broker key is used, so after a CREDENTIAL_KEY rotation the same token connects as a new login (as a rotated SePay token does); the old connection is closed by hand.
import { keyedHash, type CredentialBroker } from '@ludy/kernel-runtime';

/** The broker's root for keyed hashes, the same label ctx.keyedHash reads (kernel.ts). */
const KEYED_HASH_ROOT_LABEL = 'crove.keyed-hash.root.v1';
const PURPOSE = 'bank_sepay.connection_key';

/** `sepay-` and 32 lowercase hex characters, or null when the broker holds no key to derive from. */
export function sepayConnectionKey(broker: CredentialBroker, orgId: string, apiToken: string): string | null {
  const root = broker.deriveKeys?.(KEYED_HASH_ROOT_LABEL)[0]?.key;
  if (!root) return null;
  return `sepay-${keyedHash(root, orgId, PURPOSE, apiToken).slice(0, 32)}`;
}
