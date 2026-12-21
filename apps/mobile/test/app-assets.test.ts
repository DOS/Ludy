// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import appConfig from '../app.config.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_COLOR_TYPE_RGB = 2;

interface PngInfo {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  hasTrnsChunk: boolean;
}

function parsePngInfo(bytes: Buffer): PngInfo {
  expect(bytes.length).toBeGreaterThanOrEqual(33);
  expect(bytes.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);

  const ihdrLength = bytes.readUInt32BE(8);
  const ihdrType = bytes.subarray(12, 16).toString('ascii');
  expect(ihdrType).toBe('IHDR');
  expect(ihdrLength).toBe(13);

  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const bitDepth = bytes.readUInt8(24);
  const colorType = bytes.readUInt8(25);

  let hasTrnsChunk = false;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const chunkLength = bytes.readUInt32BE(offset);
    if (offset + 12 + chunkLength > bytes.length) {
      break;
    }
    const chunkType = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    if (chunkType === 'tRNS') {
      hasTrnsChunk = true;
      break;
    }
    if (chunkType === 'IEND') {
      break;
    }
    offset += 12 + chunkLength;
  }

  return { width, height, bitDepth, colorType, hasTrnsChunk };
}

describe('mobile store app assets', () => {
  it('wires all four brand assets in app.config.ts with light background defaults', () => {
    expect(appConfig.icon).toBe('./assets/icon.png');
    expect(appConfig.android?.adaptiveIcon).toEqual({
      foregroundImage: './assets/adaptive-icon.png',
      backgroundColor: '#ffffff',
    });
    expect(appConfig.web?.favicon).toBe('./assets/favicon.png');
    expect(appConfig.web?.splash).toEqual({
      image: './assets/splash-icon.png',
      resizeMode: 'contain',
      backgroundColor: '#ffffff',
    });
  });

  it('ships valid PNG files with exact expected dimensions and opaque iOS app icon', () => {
    const expectedAssets: ReadonlyArray<{
      configPath: string | undefined;
      expectedPath: string;
      width: number;
      height: number;
      requireOpaqueRgb: boolean;
    }> = [
      {
        configPath: appConfig.icon,
        expectedPath: './assets/icon.png',
        width: 1024,
        height: 1024,
        requireOpaqueRgb: true,
      },
      {
        configPath: appConfig.android?.adaptiveIcon?.foregroundImage,
        expectedPath: './assets/adaptive-icon.png',
        width: 1024,
        height: 1024,
        requireOpaqueRgb: false,
      },
      {
        configPath: appConfig.web?.splash?.image,
        expectedPath: './assets/splash-icon.png',
        width: 512,
        height: 512,
        requireOpaqueRgb: false,
      },
      {
        configPath: appConfig.web?.favicon,
        expectedPath: './assets/favicon.png',
        width: 64,
        height: 64,
        requireOpaqueRgb: false,
      },
    ];

    for (const asset of expectedAssets) {
      expect(asset.configPath).toBe(asset.expectedPath);
      const absolutePath = resolve(MOBILE_ROOT, asset.expectedPath);
      expect(existsSync(absolutePath), asset.expectedPath).toBe(true);

      const bytes = readFileSync(absolutePath);
      const info = parsePngInfo(bytes);
      expect(info.width, `${asset.expectedPath} width`).toBe(asset.width);
      expect(info.height, `${asset.expectedPath} height`).toBe(asset.height);
      expect(info.bitDepth, `${asset.expectedPath} bitDepth`).toBe(8);

      if (asset.requireOpaqueRgb) {
        // Apple App Store rejects app icons with alpha channels or tRNS transparency chunks.
        expect(info.colorType, `${asset.expectedPath} must be RGB (color type 2)`).toBe(PNG_COLOR_TYPE_RGB);
        expect(info.hasTrnsChunk, `${asset.expectedPath} must not contain tRNS chunk`).toBe(false);
      }
    }
  });
});
