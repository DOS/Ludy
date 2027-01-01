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
  formatVietnamDate,
  isNoiseEntry,
  parseReleaseNotesMarkdown,
  parseWhatsNewEntries,
  redactSecrets,
  validateZaloApiBase,
} from '../ci/release-broadcast.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

describe('release-broadcast filtering and classification', () => {
  it('filters out test, ci, chore, docs, refactor, flaky/invariant, internal tooling, and revert noise', () => {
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
      'feat(mobile,ci): keyless WIF workflow for Google Play internal submit (#14152)',
      'perf(crm): add partial concurrent index on conversation_message(received_at) (#14129)',
      'perf(mobile): add .easignore to shrink EAS Cloud build archive (#14119)',
      'Revert "feat(crm): experimental banner" (#14009)',
      'revert: feat(crm): experimental banner (#14009)',
      'Bản này không có thay đổi nào bạn cần biết.',
    ];
    for (const line of noiseLines) {
      expect(isNoiseEntry(line), `expected noise: ${line}`).toBe(true);
      expect(classifyEntry(line), `expected null category: ${line}`).toBeNull();
    }
  });

  it('handles Vietnamese word boundaries with accented characters', () => {
    expect(classifyEntry('Vá lỗi bảo mật đăng nhập (#100)', { isCommitSubject: false })).toBe('fixes');
    expect(classifyEntry('Giảm độ trễ mở hộp thư (#101)', { isCommitSubject: false })).toBe('improvements');
    expect(classifyEntry('Mở rộng bộ lọc tìm kiếm hóa đơn (#102)', { isCommitSubject: false })).toBe('features');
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

  it('cancels revert pairs across both quote and colon syntax, restores relands, and drops reverted PRs from Vietnamese notes', () => {
    expect(
      filterRevertPairs([
        'Revert "feat(crm): add temporary banner" (#14020)',
        'feat(crm): add temporary banner (#14010)',
        'revert: feat(crm): second temp change (#14012)',
        'feat(crm): second temp change (#14011)',
        'feat(finance): keep real invoice reconciliation feature (#14015)',
      ]),
    ).toEqual(['feat(finance): keep real invoice reconciliation feature (#14015)']);

    expect(
      filterRevertPairs([
        'Revert "Revert \\"feat(crm): relanded feature\\"" (#14032)',
        'Revert "feat(crm): relanded feature" (#14031)',
        'feat(crm): relanded feature (#14030)',
      ]),
    ).toEqual(['feat(crm): relanded feature (#14030)']);

    expect(
      filterRevertPairs([
        'Reapply "fix(finance): restored fix" (#14035)',
        'Revert "fix(finance): restored fix" (#14034)',
        'fix(finance): restored fix (#14033)',
      ]),
    ).toEqual(['fix(finance): restored fix (#14033)']);

    const groups = collectReleaseEntries({
      releaseNotesMarkdown: [
        '- Thêm biểu ngữ thử nghiệm. (#14010)',
        '- Mail: Sửa lỗi mất bản nháp. (#14025)',
        '- Hóa đơn không còn bị trùng khi đồng bộ. (#14026)',
        '- Hỗ trợ lọc &gt;50 khách hàng cùng lúc. (#14027)',
      ].join('\n'),
      subjects: [
        'Revert "feat(crm): experimental banner (#14010)" (#14020)',
        'feat(crm): experimental banner (#14010)',
        'fix(mail): preserve draft (#14025)',
        'fix(finance): prevent duplicate invoices (#14026)',
        'feat(crm): filter >50 customers (#14027)',
      ],
    });
    expect(groups.features).toEqual(['Hỗ trợ lọc >50 khách hàng cùng lúc. (#14027)']);
    expect(groups.fixes).toEqual([
      'Mail: Sửa lỗi mất bản nháp. (#14025)',
      'Hóa đơn không còn bị trùng khi đồng bộ. (#14026)',
    ]);
  });

  it('decodes &lt; and &gt; from release-notes markdown and deduplicates by PR number', () => {
    const markdown = [
      '## Có gì mới trong v0.3.114',
      '',
      '<!-- internal comment -->',
      '- Thêm xuất phiếu thu cho danh sách &gt;50 dòng. (#14088)',
      '- Cải thiện tốc độ tải danh sách đơn bán hàng nhờ tải trước khi rê chuột. (#14187)',
      '- Sửa lỗi mất bản nháp email khi chuyển giữa các thư mục nháp. (#14154)',
      '- Bản này không có thay đổi nào bạn cần biết.',
    ].join('\n');

    const parsed = parseReleaseNotesMarkdown(markdown);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toBe('Thêm xuất phiếu thu cho danh sách >50 dòng. (#14088)');
  });
});

describe('whats-new.ts static parsing and formatting', () => {
  const sampleWhatsNew = `
    export const WHATS_NEW_ENTRIES = [
      {
        meta: {
          id: 'wrong-nested-id',
          date: '1999-01-01',
        },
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

  it('extracts top-level curated Vietnamese highlights without matching nested keys or executing the file', () => {
    const entries = parseWhatsNewEntries(sampleWhatsNew);
    const match = findWhatsNewEntry(entries, 'v0.3.114');
    expect(match).not.toBeNull();
    expect(match?.id).toBe('v0.3.114');
    expect(match?.date).toBe('2027-01-01');
    expect(match?.titleVi).toBe('Thanh trên gọn hơn và thêm gói điều phối Vy');
    expect(match?.highlightsVi).toHaveLength(2);
    expect(findWhatsNewEntry(entries, '0.3.114')?.id).toBe('v0.3.114');
    expect(findWhatsNewEntry(entries, 'v0.9.99')).toBeNull();
  });

  it('decodes \\uXXXX escapes and surrogate pairs safely while preserving literal backslashes and rejecting lone surrogates', () => {
    const escapedWhatsNew = [
      'export const WHATS_NEW_ENTRIES = [',
      '  {',
      "    id: 'v0.3.\\u0031\\u0031\\u0035',",
      "    version: 'v0.3.115',",
      "    date: '2027-01-02',",
      '    title: {',
      "      vi: 'C\\u1eadp nh\\u1eadt \\uD83D\\uDE80 \\u0027nhanh\\u0027',",
      '    },',
      '    highlights: [',
      "      { vi: 'Literal \\\\u0041 and fallback \\uZZZZ and truncated \\u123' },",
      "      { vi: 'Lone high \\uD83D and bmp \\uD83D\\u0041 and lone low \\uDE80' },",
      '    ],',
      '  },',
      '];',
    ].join('\n');

    const [entry] = parseWhatsNewEntries(escapedWhatsNew);
    expect(entry).toEqual({
      id: 'v0.3.115',
      version: 'v0.3.115',
      date: '2027-01-02',
      titleVi: "Cập nhật 🚀 'nhanh'",
      highlightsVi: [
        'Literal \\u0041 and fallback uZZZZ and truncated u123',
        'Lone high \uFFFD and bmp \uFFFDA and lone low \uFFFD',
      ],
    });
  });

  it('formats Vietnam timezone date correctly across UTC midnight', () => {
    expect(formatVietnamDate(new Date('2026-12-31T18:30:00Z'))).toBe('2027-01-01');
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

  it('preserves literal colon in bot token URL paths, requires ok=true JSON, retries 429 once, refuses redirects, and redacts tokens', async () => {
    const tgSecret = '111222:TOP_SECRET_TG_TOKEN';
    const zaloSecret = '333444:TOP_SECRET_ZALO_TOKEN';
    const calls: Array<{ url: string; redirect: string | undefined }> = [];
    let tgAttempt = 0;
    const sleeps: number[] = [];

    const okOutcome = await broadcastRelease({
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
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async (url, init) => {
        const href = String(url);
        calls.push({ url: href, redirect: init?.redirect });
        if (href.includes('api.telegram.org')) {
          tgAttempt += 1;
          if (tgAttempt === 1) {
            return new Response(JSON.stringify({ ok: false, parameters: { retry_after: 1 } }), { status: 429 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response('<html>not json</html>', { status: 200 });
      },
    });

    expect(calls[0]?.url).toBe(`https://api.telegram.org/bot${tgSecret}/sendMessage`);
    expect(calls[0]?.url).not.toContain('%3A');
    expect(calls[2]?.url).toBe(`https://bot-api.zapps.me/bot${zaloSecret}/sendMessage`);
    expect(calls[2]?.url).not.toContain('%3A');
    expect(calls[0]?.redirect).toBe('manual');
    expect(calls[2]?.redirect).toBe('manual');
    expect(sleeps).toEqual([1000]);
    expect(okOutcome.results[0]).toEqual({ channel: 'telegram', status: 'sent', chunks: 1 });
    expect(okOutcome.results[1]?.status).toBe('failed');
    expect(JSON.stringify(okOutcome)).toContain('invalid JSON');

    const failOutcome = await broadcastRelease({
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
      fetchImpl: async (url) => {
        if (String(url).includes('api.telegram.org')) {
          return new Response(
            JSON.stringify({ ok: false, description: `failed for https://api.telegram.org/bot${tgSecret}/sendMessage` }),
            { status: 500 },
          );
        }
        return new Response(null, { status: 302, headers: { location: 'https://evil.example.com' } });
      },
    });

    expect(failOutcome.hasFailure).toBe(true);
    const serialized = JSON.stringify(failOutcome);
    expect(serialized).not.toContain(tgSecret);
    expect(serialized).not.toContain(zaloSecret);
    expect(serialized).toContain('HTTP redirect refused (status 302)');
    expect(redactSecrets(`error https://api.telegram.org/bot${tgSecret}/sendMessage`, [tgSecret])).not.toContain(tgSecret);
  });
});

describe('.github/workflows/deploy.yml release-broadcast job (#14208)', () => {
  const workflow = readFileSync(join(REPO, '.github/workflows/deploy.yml'), 'utf8').replaceAll('\r\n', '\n');

  it('adds an opt-in, non-blocking, least-privilege release-broadcast job strictly after pilot deploy, release-branch, and release-notes', () => {
    const idx = workflow.indexOf('\n  release-broadcast:\n');
    expect(idx).toBeGreaterThan(0);
    const block = workflow.slice(idx);

    expect(block).toContain('needs: [target, deploy, release-branch, release-notes]');
    expect(block).toContain("github.event_name == 'push'");
    expect(block).toContain('github.run_attempt == 1');
    expect(block).toContain("github.ref_type == 'tag'");
    expect(block).toContain("needs.target.result == 'success'");
    expect(block).toContain("needs.deploy.result == 'success'");
    expect(block).toContain("needs.release-branch.result == 'success'");
    expect(block).toContain("needs.release-notes.result == 'success'");
    expect(block).toContain("needs.deploy.outputs.deployed == 'true'");
    expect(block).toContain('continue-on-error: true');
    expect(block).toContain('environment: release-notify');
    expect(block).toContain("vars.RELEASE_BROADCAST_ENABLED == 'true'");
    expect(block).toContain('contents: read');
    expect(block).not.toContain('contents: write');
    expect(block).toContain('persist-credentials: false');
    expect(block).toContain('node tools/ci/release-broadcast.mjs');

    const runs = [...block.matchAll(/\n {8}run: \|\n((?: {10}.*(?:\n|$)|\n)+)/g)].map((m) => m[1] ?? '');
    expect(runs).toHaveLength(3);
    for (const runBody of runs) {
      expect(runBody).not.toContain('${{');
    }
  });
});
