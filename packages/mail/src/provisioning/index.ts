// SPDX-License-Identifier: AGPL-3.0-only
// Mailbox provisioning adapter exports and provider factory for Ludy Mail Phase 2 (ADR-0071, #13489).
import {
  createExternalImapProvisioningAdapter,
  type ExternalImapProvisioningConfig,
} from './external-imap-adapter.ts';
import { createSandboxProvisioningAdapter } from './sandbox-adapter.ts';
import {
  createStalwartProvisioningAdapter,
  type StalwartProvisioningConfig,
} from './stalwart-adapter.ts';
import { ProvisioningError, type MailboxProvisioningAdapter } from './types.ts';

export * from './types.ts';
export * from './sandbox-adapter.ts';
export * from './external-imap-adapter.ts';
export * from './stalwart-adapter.ts';

export type MailboxProvisioningConfig =
  | { provider?: 'sandbox' | undefined }
  | ({ provider: 'external_imap' } & ExternalImapProvisioningConfig)
  | ({ provider: 'stalwart' } & StalwartProvisioningConfig);

/**
 * Instantiates the configured open-source MailboxProvisioningAdapter.
 * Defaults to the zero-dependency `sandbox` adapter when `config` or `config.provider` is omitted.
 */
export function createMailboxProvisioningAdapter(
  config: MailboxProvisioningConfig = {},
): MailboxProvisioningAdapter {
  switch (config.provider) {
    case undefined:
    case 'sandbox':
      return createSandboxProvisioningAdapter();
    case 'external_imap':
      return createExternalImapProvisioningAdapter(config);
    case 'stalwart':
      return createStalwartProvisioningAdapter(config);
    default:
      throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'Unsupported mailbox provisioning provider');
  }
}
