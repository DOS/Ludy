// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for tools/ci/release-broadcast.mjs and deploy.yml release-broadcast job (#14208).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ZALO_BOT_API_BASE,
  SECTION_HEADERS,
  TELEGRAM_MAX_CHARS,
  ZALO_MAX_CHARS,
  broadcastRelease,
  chunkMessage,
  classifyEntry,
  collectReleaseEntries,
  filterRevertPairs,
  findWhatsNewEntry,
  formatReleaseBroadcast,
  isNoiseEntry,
  parseReleaseNotesMarkdown,
  parseWhatsNewEntries,
  redactSecrets,
  validateZaloApiBase,
} from '../ci/release-broadcast.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

describe('release-broadcast filtering and classification', () => {
  it('filters out test, ci, chore, docs, refactor, flaky/invariant, and revert noise', () => {
    const noiseLines = [
      'test(invariant): allow additional packs in sign.vy_ops.readiness (Refs #14167) (#14169)',
      'test(ci): fix 2027-01-01 UTC rollover in vy-today (#14163)',
      'ci(workflow): bump checkout sha (#14001)',
      'chore(ci): tidy shard timings (#14002)',
      'chore(deps): bump js-yaml from 4.3.2 to 4.3.3 (#14184)',
      'chore(release): promote dev to main (#14207)',
      'docs(runbook): update pilot steps (#14003)',
      'refactor(kernel): extract helper (#14004)',
      'fix(ci): retry flaky test in shard 2 (#14005)',
      'fix(test): stabilize playwright timeout (#14006)',
      'fix(finance): resolve rollover failures in 6 DB tests (#14143)',
      'fix(hr): fix flaky tests on month boundary (#14144)',
      'Revert "feat(crm): experimental banner" (#14009)',
      'Bản này không có thay đổi nào bạn cần biết.',
    ];
    for (const line of noiseLines) {
      expect(isNoiseEntry(line), `expected noise: ${line}`).toBe(true);
      expect(classifyEntry(line), `expected null category: ${line}`).toBeNull();
    }
  });

  it('keeps rich detailed descriptions for features, improvements, and critical fixes', () => {
    const feat =
      'feat(hr,flows): Wave 43-5 hr.overtime.cap_warning trigger and PDPL-safe snapshot with supervisor alerts (Refs #14064) (#14068)';
    const perf =
      'perf(sales-orders): hover-intent order detail prefetch and top-2 idle warming for instant opening (Refs #14186) (#14187)';
    const fix =
      'fix(pos,finance): prevent stale POS sync overwrite, align tax dry-run readiness, and paginate >50 entities (Refs #14075) (#14088)';
    const sec =
      'security(channels): enforce oauth_hub_grantor_id liveness in credential_get and channel_connector_gone (Refs #13729) (#14130)';

    expect(classifyEntry(feat)).toBe('features');
    expect(classifyEntry(perf)).toBe('improvements');
    expect(classifyEntry(fix)).toBe('fixes');
    expect(classifyEntry(sec)).toBe('fixes');

    const groups = collectReleaseEntries({ subjects: [feat, perf, fix, sec] });
    expect(groups.features).toEqual([
      '[hr, flows] Wave 43-5 hr.overtime.cap_warning trigger and PDPL-safe snapshot with supervisor alerts (#14068)',
    ]);
    expect(groups.improvements).toEqual([
      '[sales-orders] hover-intent order detail prefetch and top-2 idle warming for instant opening (#14187)',
    ]);
    expect(groups.fixes).toEqual([
      '[pos, finance] prevent stale POS sync overwrite, align tax dry-run readiness, and paginate >50 entities (#14088)',
      '[channels] enforce oauth_hub_grantor_id liveness in credential_get and channel_connector_gone (#14130)',
    ]);
  });

  it('cancels revert pairs when both original commit and revert appear in the same release range', () => {
    const subjects = [
      'Revert "feat(crm): add temporary banner" (#14020)',
      'feat(crm): add temporary banner (#14010)',
      'feat(finance): keep real invoice reconciliation feature (#14015)',
    ];
    expect(filterRevertPairs(subjects)).toEqual([
      'feat(finance): keep real invoice reconciliation feature (#14015)',
    ]);
  });

  it('parses Vietnamese release notes markdown and deduplicates against commit subjects by PR number', () => {
    const markdown = [
      '## Có gì mới trong v0.3.114',
      '',
      '<!-- internal comment -->',
      '- Thêm xuất phiếu thu và phiếu chi sang MISA SME kèm kiểm tra mã số thuế chi nhánh. (#14088)',
      '- Cải thiện tốc độ tải danh sách đơn bán hàng nhờ tải trước khi rê chuột. (#14187)',
      '- Sửa lỗi mất bản nháp email khi chuyển giữa các thư mục nháp. (#14154)',
      '- Bản này không có thay đổi nào bạn cần biết.',
    ].join('\n');

    expect(parseReleaseNotesMarkdown(markdown)).toHaveLength(3);

    const groups = collectReleaseEntries({
      releaseNotesMarkdown: markdown,
      subjects: [
        'fix(pos,finance): English duplicate for same PR (#14088)',
        'feat(sign): add bulk velocity pack (#14196)',
        'test(ci): noise (#14200)',
      ],
    });

    expect(groups.features).toEqual([
      'Thêm xuất phiếu thu và phiếu chi sang MISA SME kèm kiểm tra mã số thuế chi nhánh. (#14088)',
      '[sign] add bulk velocity pack (#14196)',
    ]);
    expect(groups.improvements).toEqual([
      'Cải thiện tốc độ tải danh sách đơn bán hàng nhờ tải trước khi rê chuột. (#14187)',
    ]);
    expect(groups.fixes).toEqual([
      'Sửa lỗi mất bản nháp email khi chuyển giữa các thư mục nháp. (#14154)',
    ]);
  });
});

describe('whats-new.ts static parsing and formatting', () => {
  const sampleWhatsNew = `
    export const WHATS_NEW_ENTRIES = [
      {
        id: 'v0.3.114',
        version: 'v0.3.114',
        date: '2027-01-01',
        title: {
          vi: 'Thanh trên gọn hơn và thêm gói điều phối Vy',
          en: 'Cleaner top bar',
        },
        highlights: [
          {
            vi: 'Cố định nút tạo nhanh (+) và tách rõ số thông báo chưa đọc.',
            en: 'Locked quick-create button.',
          },
          {
            vi: 'Vy hỗ trợ thêm gói rà soát sức khỏe sổ sách và eSign.',
            en: 'New Vy packs.',
          },
        ],
      },
    ];
  `;

  it('extracts curated Vietnamese highlights without executing the file', () => {
    const entries = parseWhatsNewEntries(sampleWhatsNew);
    const match = findWhatsNewEntry(entries, 'v0.3.114');
    expect(match).not.toBeNull();
    expect(match?.titleVi).toBe('Thanh trên gọn hơn và thêm gói điều phối Vy');
    expect(match?.highlightsVi).toHaveLength(2);
    expect(findWhatsNewEntry(entries, 'v0.9.99')).toBeNull();
  });

  it('renders tag, date, release URL, curated highlights, and detailed Vietnamese groups', () => {
    const entries = parseWhatsNewEntries(sampleWhatsNew);
    const whatsNew = findWhatsNewEntry(entries, 'v0.3.114');
    const message = formatReleaseBroadcast({
      tag: 'v0.3.114',
      date: '2027-01-01',
      releaseUrl: 'https://github.com/DOS/Ludy/releases/tag/v0.3.114',
      whatsNew,
      groups: {
        features: ['Thêm gói đối chiếu công nợ tự động. (#14195)'],
        improvements: ['Tăng tốc xem trước hợp đồng. (#14138)'],
        fixes: ['Sửa lỗi lệch múi giờ khi chốt bảng lương. (#14140)'],
      },
    });

    expect(message).toContain('🚀 Ludy v0.3.114 đã phát hành (2027-01-01)');
    expect(message).toContain('https://github.com/DOS/Ludy/releases/tag/v0.3.114');
    expect(message).toContain(SECTION_HEADERS.highlights);
    expect(message).toContain('Thanh trên gọn hơn và thêm gói điều phối Vy');
    expect(message).toContain(SECTION_HEADERS.features);
    expect(message).toContain(SECTION_HEADERS.improvements);
    expect(message).toContain(SECTION_HEADERS.fixes);
    expect(message).toContain('Thêm gói đối chiếu công nợ tự động. (#14195)');
  });
});

describe('chunkMessage platform limits', () => {
  it('splits long messages cleanly on line boundaries within Telegram (4000) and Zalo (1900) limits', () => {
    const items = Array.from(
      { length: 45 },
      (_, i) => `• Tính năng số ${i + 1}: Mô tả chi tiết dài giúp người dùng hiểu đầy đủ lợi ích của bản cập nhật này khi vận hành doanh nghiệp mỗi ngày. (#${14000 + i})`,
    );
    const text = [
      '🚀 Ludy v0.3.114 đã phát hành (2027-01-01)',
      '🔗 https://github.com/DOS/Ludy/releases/tag/v0.3.114',
      '',
      SECTION_HEADERS.features,
      ...items,
    ].join('\n');

    const tgChunks = chunkMessage(text, TELEGRAM_MAX_CHARS, {
      tag: 'v0.3.114',
      releaseUrl: 'https://github.com/DOS/Ludy/releases/tag/v0.3.114',
    });
    expect(tgChunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of tgChunks) {
      expect(chunk.length).toBeLessThanOrEqual(TELEGRAM_MAX_CHARS);
    }
    expect(tgChunks.join('\n')).toContain('Tính năng số 1:');
    expect(tgChunks.join('\n')).toContain('Tính năng số 45:');

    const zaloChunks = chunkMessage(text, ZALO_MAX_CHARS, {
      tag: 'v0.3.114',
      releaseUrl: 'https://github.com/DOS/Ludy/releases/tag/v0.3.114',
    });
    expect(zaloChunks.length).toBeGreaterThanOrEqual(4);
    for (const chunk of zaloChunks) {
      expect(chunk.length).toBeLessThanOrEqual(ZALO_MAX_CHARS);
    }
    expect(zaloChunks.join('\n')).toContain('Tính năng số 1:');
    expect(zaloChunks.join('\n')).toContain('Tính năng số 45:');
  });
});

describe('broadcastRelease security and transport behavior', () => {
  it('validates ZALO_BOT_API_BASE strictly on HTTPS allowlisted hosts', () => {
    expect(validateZaloApiBase(undefined)).toBe(DEFAULT_ZALO_BOT_API_BASE);
    expect(validateZaloApiBase('https://bot-api.zapps.me')).toBe('https://bot-api.zapps.me');
    expect(validateZaloApiBase('https://bot-api.zaloplatforms.com/')).toBe('https://bot-api.zaloplatforms.com');
    expect(() => validateZaloApiBase('http://bot-api.zaloplatforms.com')).toThrow(/HTTPS/);
    expect(() => validateZaloApiBase('https://evil.example.com')).toThrow(/allowlisted/);
    expect(() => validateZaloApiBase('https://bot-api.zapps.me/extra')).toThrow(/path/);
    expect(() => validateZaloApiBase('https://user:pass@bot-api.zapps.me')).toThrow(/credentials/);
  });

  it('skips channels cleanly when secrets are missing', async () => {
    let called = 0;
    const outcome = await broadcastRelease({
      message: '🚀 Ludy v0.3.114 đã phát hành',
      tag: 'v0.3.114',
      releaseUrl: 'https://github.com/DOS/Ludy/releases/tag/v0.3.114',
      env: {},
      fetchImpl: async () => {
        called += 1;
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    expect(called).toBe(0);
    expect(outcome.hasFailure).toBe(false);
    expect(outcome.results).toEqual([
      { channel: 'telegram', status: 'skipped', reason: 'missing_secrets' },
      { channel: 'zalo', status: 'skipped', reason: 'missing_secrets' },
    ]);
  });

  it('supports --dry-run without making any network call', async () => {
    let called = 0;
    const outcome = await broadcastRelease({
      message: '🚀 Ludy v0.3.114 đã phát hành',
      tag: 'v0.3.114',
      releaseUrl: 'https://github.com/DOS/Ludy/releases/tag/v0.3.114',
      env: {
        TELEGRAM_BOT_TOKEN: '123456:SECRET_TG',
        TELEGRAM_CHAT_ID: '-100123',
      },
      dryRun: true,
      fetchImpl: async () => {
        called += 1;
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    expect(called).toBe(0);
    expect(outcome.dryRun).toBe(true);
    expect(outcome.hasFailure).toBe(false);
  });

  it('redacts bot tokens on HTTP failures, refuses redirects, and isolates channel failures', async () => {
    const tgSecret = '111222:TOP_SECRET_TG_TOKEN';
    const zaloSecret = '333444:TOP_SECRET_ZALO_TOKEN';
    const calls: Array<{ url: string; redirect?: RequestRedirect }> = [];

    const outcome = await broadcastRelease({
      message: '🚀 Ludy v0.3.114 đã phát hành',
      tag: 'v0.3.114',
      releaseUrl: 'https://github.com/DOS/Ludy/releases/tag/v0.3.114',
      env: {
        TELEGRAM_BOT_TOKEN: tgSecret,
        TELEGRAM_CHAT_ID: '-100999',
        ZALO_BOT_TOKEN: zaloSecret,
        ZALO_BOT_CHAT_ID: 'zalo-group-id',
        ZALO_BOT_API_BASE: 'https://bot-api.zapps.me',
      },
      fetchImpl: async (url, init) => {
        const href = String(url);
        calls.push({ url: href, redirect: init?.redirect });
        if (href.includes('api.telegram.org')) {
          return new Response(
            JSON.stringify({ ok: false, description: `failed for https://api.telegram.org/bot${tgSecret}/sendMessage` }),
            { status: 500 },
          );
        }
        return new Response(null, { status: 302, headers: { location: 'https://evil.example.com' } });
      },
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.redirect).toBe('manual');
    expect(calls[1]?.redirect).toBe('manual');
    expect(outcome.hasFailure).toBe(true);

    const serialized = JSON.stringify(outcome);
    expect(serialized).not.toContain(tgSecret);
    expect(serialized).not.toContain(zaloSecret);
    expect(serialized).toContain('HTTP redirect refused (status 302)');
    expect(redactSecrets(`error https://api.telegram.org/bot${tgSecret}/sendMessage`, [tgSecret])).not.toContain(tgSecret);
  });
});

describe('.github/workflows/deploy.yml release-broadcast job (#14208)', () => {
  const workflow = readFileSync(join(REPO, '.github/workflows/deploy.yml'), 'utf8').replaceAll('\r\n', '\n');

  it('adds a non-blocking, least-privilege release-broadcast job after pilot deploy and release-branch', () => {
    const idx = workflow.indexOf('\n  release-broadcast:\n');
    expect(idx).toBeGreaterThan(0);
    const block = workflow.slice(idx);

    expect(block).toContain('needs: [target, deploy, release-branch, release-notes]');
    expect(block).toContain("github.ref_type == 'tag'");
    expect(block).toContain("needs.target.result == 'success'");
    expect(block).toContain("needs.deploy.result == 'success'");
    expect(block).toContain("needs.release-branch.result == 'success'");
    expect(block).toContain("needs.deploy.outputs.deployed == 'true'");
    expect(block).toContain('continue-on-error: true');
    expect(block).toContain('environment: release-notify');
    expect(block).toContain('contents: read');
    expect(block).not.toContain('contents: write');
    expect(block).toContain('persist-credentials: false');
    expect(block).toContain('node tools/ci/release-broadcast.mjs');

    const runIdx = block.indexOf('run: |');
    expect(runIdx).toBeGreaterThan(0);
    expect(block.slice(runIdx)).not.toContain('${{');
  });
});
