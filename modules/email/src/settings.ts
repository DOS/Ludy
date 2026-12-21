// SPDX-License-Identifier: AGPL-3.0-only
// What the deployment tells the module once at boot (apps/kernel/src/kernel.ts), as the meetings module is told its switches: the sending
// provider's SPF include (MAIL_SPF_INCLUDE) and the default sender address (SMTP_FROM), which marketing never uses and transactional mail
// uses when the org has no verified domain.
import type { EmailMailProvider } from '@ludy/kernel-contract';
import { setSpfInclude } from './domain.ts';

let deploymentFrom: string | null = null;
let webhookComplaintsSupported = false;
let currentBrandName = 'Ludy';
let currentDefaultMonthlySendCap = 10_000;
let currentRequireVerifiedApiDomain = false;
let currentMailProvider: EmailMailProvider = 'log';
let currentPublicUrl: string | null = null;

export function configureEmail(settings: {
  spfInclude?: string | null | undefined;
  deploymentFrom?: string | null | undefined;
  complaintsSupported?: boolean | undefined;
  brandName?: string | undefined;
  defaultMonthlySendCap?: number | undefined;
  requireVerifiedApiDomain?: boolean | undefined;
  mailProvider?: EmailMailProvider | undefined;
  publicUrl?: string | null | undefined;
}): void {
  if (settings.spfInclude !== undefined) {
    setSpfInclude(settings.spfInclude);
  }
  if (settings.deploymentFrom !== undefined) {
    deploymentFrom = settings.deploymentFrom;
  }
  if (settings.complaintsSupported !== undefined) {
    webhookComplaintsSupported = settings.complaintsSupported;
  }
  if (settings.brandName !== undefined && settings.brandName.trim() !== '') {
    currentBrandName = settings.brandName.trim();
  }
  if (
    settings.defaultMonthlySendCap !== undefined &&
    Number.isInteger(settings.defaultMonthlySendCap) &&
    settings.defaultMonthlySendCap >= 1
  ) {
    currentDefaultMonthlySendCap = settings.defaultMonthlySendCap;
  }
  if (settings.requireVerifiedApiDomain !== undefined) {
    currentRequireVerifiedApiDomain = settings.requireVerifiedApiDomain;
  }
  if (settings.mailProvider !== undefined) {
    currentMailProvider = settings.mailProvider;
  }
  if (settings.publicUrl !== undefined) {
    const trimmed = settings.publicUrl?.trim() ?? '';
    currentPublicUrl = trimmed.length > 0 ? trimmed : null;
  }
}

export const deploymentSender = (): string | null => deploymentFrom;
export const complaintsSupported = (): boolean => webhookComplaintsSupported;
export const deploymentBrandName = (): string => currentBrandName;
export const defaultMonthlySendCap = (): number => currentDefaultMonthlySendCap;
export const apiRequiresVerifiedDomain = (): boolean => currentRequireVerifiedApiDomain;
export const configuredMailProvider = (): EmailMailProvider => currentMailProvider;
export const deploymentPublicUrl = (): string | null => currentPublicUrl;
