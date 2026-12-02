// SPDX-License-Identifier: AGPL-3.0-only
// Derives the org-scoped keyed HMAC-SHA256 of a CalDAV calendar URL from a sealed JSON secret when present.
import { calDavSecretOf } from '@ludy/channel';
import { caldavUrlHashes } from '@ludy/kernel';
import type { CredentialBroker } from '@ludy/kernel-runtime';

export function caldavUrlHashFromSecret(
  broker: Pick<CredentialBroker, 'deriveKeys' | 'derive'>,
  orgId: string,
  provider: string,
  secret: string,
): string | undefined {
  if (provider !== 'caldav' || (!broker.deriveKeys && !broker.derive)) return undefined;
  const url = calDavSecretOf(secret)?.url;
  return url ? caldavUrlHashes(broker, orgId, url).current : undefined;
}
