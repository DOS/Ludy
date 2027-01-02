// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImageResponse } from 'next/og';

export const OG_SIZE = { width: 1200, height: 630 };

type OgFontWeight = 400 | 600;

interface OgFontSpec {
  readonly file: string;
  readonly sha256: string;
}

// Committed OFL TrueType faces in apps/web/assets/fonts/be-vietnam-pro/ (#5208): Satori cannot read WOFF2,
// and bundling full Latin + Vietnamese TrueType files avoids live Google Fonts network calls during next build.
const FONT_FILES: Readonly<Record<OgFontWeight, OgFontSpec>> = {
  400: {
    file: 'BeVietnamPro-Regular.ttf',
    sha256: 'cd1ef6e9d7db28ad5cdb88a65ccbe693870e60d340b791f349d248342b4fe4c3',
  },
  600: {
    file: 'BeVietnamPro-SemiBold.ttf',
    sha256: 'bd8e27eb02720b9d91e59e4f10a90878643219f25ce6a8d9a4f06a8a88d3bb71',
  },
};

const fontCache = new Map<OgFontWeight, Promise<ArrayBuffer>>();
let markCache: Promise<string> | undefined;

function resolveWebRoot(): string {
  const cwd = process.cwd();
  if (existsSync(join(cwd, 'assets', 'fonts', 'be-vietnam-pro'))) {
    return cwd;
  }
  const monorepoWeb = join(cwd, 'apps', 'web');
  if (existsSync(join(monorepoWeb, 'assets', 'fonts', 'be-vietnam-pro'))) {
    return monorepoWeb;
  }
  return cwd;
}

function loadLocalFont(weight: OgFontWeight): Promise<ArrayBuffer> {
  const cached = fontCache.get(weight);
  if (cached) return cached;

  const spec = FONT_FILES[weight];
  const pending = readFile(join(resolveWebRoot(), 'assets', 'fonts', 'be-vietnam-pro', spec.file))
    .then((bytes) => {
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (digest !== spec.sha256) {
        throw new Error(`Be Vietnam Pro integrity check failed for ${spec.file}`);
      }
      // Copy into a dedicated ArrayBuffer so Satori never sees a shared Node Buffer slab offset.
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return copy.buffer;
    })
    .catch((err: unknown) => {
      fontCache.delete(weight);
      throw err;
    });

  fontCache.set(weight, pending);
  return pending;
}

export async function loadOgFonts(): Promise<{ regular: ArrayBuffer; semibold: ArrayBuffer }> {
  const [regular, semibold] = await Promise.all([loadLocalFont(400), loadLocalFont(600)]);
  return { regular, semibold };
}

function loadBrandMark(): Promise<string> {
  if (!markCache) {
    markCache = readFile(join(resolveWebRoot(), 'public', 'brand', 'ludy-mark.svg'), 'utf8').catch((err: unknown) => {
      markCache = undefined;
      throw err;
    });
  }
  return markCache;
}

export interface OgContent {
  // The name beside the mark: "Ludy", or an app's own name on its page.
  name?: string;
  title: string;
  tagline: string;
  lang?: 'vi' | 'en';
  badge?: string;
}

const COPY = {
  vi: {
    defaultBadge: 'Hệ điều hành doanh nghiệp · AI-first',
    ossPill: 'Mã nguồn mở AGPL-3.0',
    workspaceName: 'Gạo Sạch Mekong',
    aiLive: 'AI: Đang bật',
    vyRole: 'Tổng quản AI · Điều phối cả đội',
    coworkers: [
      { code: 'Ly', color: '#5D2BFF', role: 'Finance & HRM' },
      { code: 'Dy', color: '#0B7A56', role: 'CRM · CSKH & Bán hàng' },
      { code: 'Uy', color: '#5D2BFF', role: 'Marketing · MXH & Ads' },
    ],
    trustBar: 'Kiểm chứng từ 5 bước · Bạn duyệt mới ghi sổ',
  },
  en: {
    defaultBadge: 'AI-first Business OS',
    ossPill: 'Open-source AGPL-3.0',
    workspaceName: 'Mekong Fresh Co.',
    aiLive: 'AI: Active',
    vyRole: 'AI General Manager · Coordinates the team',
    coworkers: [
      { code: 'Ly', color: '#5D2BFF', role: 'Finance & HR' },
      { code: 'Dy', color: '#0B7A56', role: 'CRM · Care & Sales' },
      { code: 'Uy', color: '#5D2BFF', role: 'Marketing · Social & Ads' },
    ],
    trustBar: '5 rule checks · 2FA human approval',
  },
} as const;

// The social preview of one page: luminous studio-white card with brand header, adaptive headline,
// trust pills, and a localized AI coworker workspace preview. Colors are literal because Satori
// renders outside the page's CSS.
export async function renderOgImage({
  name = 'Ludy',
  title,
  tagline,
  lang = 'vi',
  badge,
}: OgContent): Promise<ImageResponse> {
  const c = COPY[lang];
  const badgeText = badge ?? c.defaultBadge;
  const headlineSize = title.length <= 36 ? 50 : title.length <= 58 ? 42 : 36;

  const [{ regular, semibold }, mark] = await Promise.all([loadOgFonts(), loadBrandMark()]);

  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'row',
          justifyContent: 'space-between',
          alignItems: 'stretch',
          padding: 52,
          backgroundColor: '#FAFAFC',
          backgroundImage:
            'radial-gradient(circle at 92% 8%, rgba(93, 43, 255, 0.14) 0%, rgba(93, 43, 255, 0) 52%), radial-gradient(circle at 8% 94%, rgba(14, 155, 110, 0.11) 0%, rgba(14, 155, 110, 0) 48%)',
          border: '1px solid #E4E4F0',
          color: '#121218',
          fontFamily: 'Be Vietnam Pro',
        }}
      >
        {/* Left column: brand bar, adaptive headline + subtitle, bottom pills + domain */}
        <div
          style={{
            width: 600,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
          }}
        >
          {/* Top brand row */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <img
              src={`data:image/svg+xml;base64,${Buffer.from(mark).toString('base64')}`}
              width={44}
              height={44}
              alt=""
            />
            <span
              style={{
                fontSize: 26,
                fontWeight: 600,
                color: '#121218',
                letterSpacing: '-0.015em',
              }}
            >
              {name}
            </span>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                padding: '6px 12px',
                borderRadius: 999,
                backgroundColor: '#EFEAFF',
                border: '1px solid #DDD2FF',
                color: '#4B20D9',
                fontSize: 13,
                fontWeight: 600,
              }}
            >
              {badgeText}
            </div>
          </div>

          {/* Middle headline + tagline */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            <div
              style={{
                display: 'flex',
                fontSize: headlineSize,
                fontWeight: 600,
                lineHeight: 1.15,
                letterSpacing: '-0.025em',
                color: '#121218',
              }}
            >
              {title}
            </div>
            <div
              style={{
                display: 'flex',
                fontSize: 20,
                fontWeight: 400,
                lineHeight: 1.45,
                color: '#525266',
                maxWidth: 580,
              }}
            >
              {tagline}
            </div>
          </div>

          {/* Bottom pills + domain */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  padding: '8px 14px',
                  borderRadius: 999,
                  backgroundColor: '#EFEAFF',
                  color: '#4B20D9',
                  fontSize: 14,
                  fontWeight: 600,
                }}
              >
                Ludy Cloud
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  padding: '8px 14px',
                  borderRadius: 999,
                  backgroundColor: '#E6F7F1',
                  color: '#0B7A56',
                  fontSize: 14,
                  fontWeight: 600,
                }}
              >
                {c.ossPill}
              </div>
            </div>
            <span
              style={{
                fontSize: 22,
                fontWeight: 600,
                color: '#5D2BFF',
                letterSpacing: '-0.015em',
              }}
            >
              ludy.vn
            </span>
          </div>
        </div>

        {/* Right column: floating studio product preview card */}
        <div
          style={{
            width: 456,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <div
            style={{
              width: '100%',
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
              backgroundColor: '#FFFFFF',
              border: '1px solid #E4E4F0',
              borderRadius: 22,
              boxShadow: '0 24px 64px rgba(18, 18, 24, 0.08)',
              padding: 22,
            }}
          >
            {/* Card header */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingBottom: 12,
                borderBottom: '1px solid #EFEFF6',
              }}
            >
              <span
                style={{
                  fontSize: 18,
                  fontWeight: 600,
                  color: '#121218',
                  letterSpacing: '-0.01em',
                }}
              >
                {c.workspaceName}
              </span>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 7,
                  padding: '5px 11px',
                  borderRadius: 999,
                  backgroundColor: '#ECFDF5',
                  border: '1px solid #A7F3D0',
                  color: '#0B7A56',
                  fontSize: 13,
                  fontWeight: 600,
                }}
              >
                <div
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 999,
                    backgroundColor: '#0E9B6E',
                    display: 'flex',
                  }}
                />
                <span>{c.aiLive}</span>
              </div>
            </div>

            {/* Center Vy tile */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 14,
                padding: '14px 16px',
                borderRadius: 14,
                backgroundColor: '#F5F2FF',
                border: '1px solid #D8CCFF',
              }}
            >
              <div
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 12,
                  backgroundColor: '#5D2BFF',
                  color: '#FFFFFF',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 18,
                  fontWeight: 600,
                }}
              >
                Vy
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span
                  style={{
                    fontSize: 18,
                    fontWeight: 600,
                    color: '#121218',
                  }}
                >
                  Vy
                </span>
                <span
                  style={{
                    fontSize: 14,
                    fontWeight: 400,
                    color: '#4B20D9',
                  }}
                >
                  {c.vyRole}
                </span>
              </div>
            </div>

            {/* 3 compact coworker rows */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {c.coworkers.map((cw) => (
                <div
                  key={cw.code}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 12,
                    padding: '10px 14px',
                    borderRadius: 12,
                    backgroundColor: '#FAFAFD',
                    border: '1px solid #ECECF4',
                  }}
                >
                  <div
                    style={{
                      width: 34,
                      height: 34,
                      borderRadius: 10,
                      backgroundColor: cw.color,
                      color: '#FFFFFF',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 14,
                      fontWeight: 600,
                    }}
                  >
                    {cw.code}
                  </div>
                  <span
                    style={{
                      fontSize: 15,
                      fontWeight: 600,
                      color: '#252534',
                    }}
                  >
                    {cw.role}
                  </span>
                </div>
              ))}
            </div>

            {/* Bottom trust bar */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '11px 14px',
                borderRadius: 12,
                backgroundColor: '#ECFDF5',
                border: '1px solid #A7F3D0',
                color: '#0B7A56',
                fontSize: 13,
                fontWeight: 600,
              }}
            >
              {c.trustBar}
            </div>
          </div>
        </div>
      </div>
    ),
    {
      ...OG_SIZE,
      fonts: [
        { name: 'Be Vietnam Pro', data: regular, weight: 400, style: 'normal' },
        { name: 'Be Vietnam Pro', data: semibold, weight: 600, style: 'normal' },
      ],
    },
  );
}
