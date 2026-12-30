// SPDX-License-Identifier: AGPL-3.0-only
// Read-only Vietnamese SME POS Open API connector factory (KiotViet, Sapo, Haravan; Refs #13903).
import { createHaravanConnector } from './haravan.ts';
import { createKiotVietConnector } from './kiotviet.ts';
import { createSapoConnector } from './sapo.ts';
import {
  PosConnectorError,
  type PosApiConnector,
  type PosApiConnectorOptions,
  type PosPlatform,
} from './shared.ts';

export * from './shared.ts';
export { createKiotVietConnector } from './kiotviet.ts';
export { createSapoConnector } from './sapo.ts';
export { createHaravanConnector } from './haravan.ts';

/**
 * Factory returning a read-only Open API connector for KiotViet, Sapo, or Haravan.
 */
export function createPosApiConnector(
  platform: PosPlatform,
  options: PosApiConnectorOptions = {},
): PosApiConnector {
  switch (platform) {
    case 'kiotviet':
      return createKiotVietConnector(options);
    case 'sapo':
      return createSapoConnector(options);
    case 'haravan':
      return createHaravanConnector(options);
    default:
      throw new PosConnectorError(
        'POS_UNSUPPORTED_PLATFORM',
        `Unsupported POS platform "${String(platform)}".`,
        { status: 400 },
      );
  }
}
