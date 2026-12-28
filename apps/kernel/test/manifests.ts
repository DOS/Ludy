// The tables of every module manifest, as the server gives them to its runtime (RuntimeOptions.manifests, #1710,
// #1772): every runtime the kernel's tests build gets them, so declared writes are checked as in production.
import { kernelManifest } from '@ludy/kernel';
import type { ManifestTables } from '@ludy/kernel-runtime';
import { adsManifest } from '@ludy/mod-ads';
import { analyticsManifest } from '@ludy/mod-analytics';
import { messengerManifest } from '@ludy/mod-messenger';
import { mailManifest } from '@ludy/mod-mail';
import { crmManifest } from '@ludy/mod-crm';
import { emailManifest } from '@ludy/mod-email';
import { financeManifest } from '@ludy/mod-finance';
import { hrManifest } from '@ludy/mod-hr';
import { notesManifest } from '@ludy/mod-notes';
import { socialManifest } from '@ludy/mod-social';
import { meetingsManifest } from '@ludy/mod-meetings';
import { projectsManifest } from '@ludy/mod-projects';
import { signManifest } from '@ludy/mod-sign';

export const TEST_MANIFESTS: readonly ManifestTables[] = [
  kernelManifest,
  financeManifest,
  socialManifest,
  adsManifest,
  crmManifest,
  emailManifest,
  notesManifest,
  hrManifest,
  meetingsManifest,
  projectsManifest,
  signManifest,
  analyticsManifest,
  messengerManifest,
  mailManifest,
].map((m) => m.tables);
