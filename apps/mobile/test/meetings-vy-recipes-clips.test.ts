// SPDX-License-Identifier: AGPL-3.0-only
// Unit, tenant-isolation, ADR-0047 privacy, i18n parity, and mobile static invariant tests
// for Mobile Vy Recipes (/) and bounded Audio Clip playback (issue #12058).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { KeyValue } from '../src/auth/vault.ts';
import { serverPolicy } from '../src/config.ts';
import { MESSAGES } from '../src/i18n.ts';
import {
  buildMobileClipDeepLinkUrl,
  evaluateMobileClipBound,
  formatMobileClipRangeLabel,
  MOBILE_CLIP_DEFAULT_TAIL_SECONDS,
  resolveMobileHighlightClipRange,
  type ActiveMobileAudioClip,
} from '../src/screens/meetings/clips.ts';
import {
  BUILT_IN_MOBILE_VY_RECIPE_SLUGS,
  buildMobileVyRecipeStorageKey,
  composeMobileRecipeQuestion,
  expandMobileSlashCommandInput,
  expandMobileSlashCommandResult,
  filterMobileVyRecipes,
  foldMobileRecipeText,
  getBuiltInMobileVyRecipes,
  loadCustomMobileVyRecipes,
  loadCustomMobileVyRecipesResult,
  mergeMobileVyRecipes,
  MOBILE_VY_CUSTOM_RECIPES_MAX,
  MOBILE_VY_RECIPE_PROMPT_MAX,
  MOBILE_VY_RECIPE_PROMPT_MIN,
  MOBILE_VY_RECIPE_SLUG_MAX,
  parseMobileSlashQuery,
  resolveMobileRecipeExtraContext,
  resolveMobileRecipeQuestion,
  sanitizeMobileVyRecipePrompt,
  sanitizeMobileVyRecipeSlug,
  saveCustomMobileVyRecipes,
  validateCustomMobileVyRecipe,
  type MobileVyRecipe,
  type MobileVyRecipeScope,
} from '../src/screens/meetings/vy-recipes.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');

function createMemoryKeyValue(): { kv: KeyValue; map: Map<string, string> } {
  const map = new Map<string, string>();
  const kv: KeyValue = {
    get: async (key) => map.get(key) ?? null,
    set: async (key, value) => {
      map.set(key, value);
    },
    remove: async (key) => {
      map.delete(key);
    },
  };
  return { kv, map };
}

function extractPlaceholders(text: string): string[] {
  const found = new Set<string>();
  const re = /\{([a-zA-Z0-9_]+)\}/g;
  let match: RegExpExecArray | null = re.exec(text);
  while (match !== null) {
    if (match[1]) found.add(match[1]);
    match = re.exec(text);
  }
  return Array.from(found).sort();
}

describe('Mobile Vy Recipes catalog, validation, and slash filtering (#12058)', () => {
  it('exposes all 7 built-in SME/OPC recipes in vi and en within prompt bounds and Vy-only voice', () => {
    const expectedSlugs = [
      'tomtat',
      'quyetdinh',
      'viec',
      'chotgia',
      'ruiro',
      'followup',
      'hoidap',
    ];
    for (const locale of ['vi', 'en'] as const) {
      const recipes = getBuiltInMobileVyRecipes(locale);
      expect(recipes.map((r) => r.slug)).toEqual(expectedSlugs);
      for (const recipe of recipes) {
        expect(recipe.builtIn).toBe(true);
        expect(recipe.command).toBe(`/${recipe.slug}`);
        expect(recipe.id).toBe(`builtin:${recipe.slug}`);
        expect(BUILT_IN_MOBILE_VY_RECIPE_SLUGS.has(recipe.slug)).toBe(true);
        const promptLen = Array.from(recipe.prompt).length;
        expect(promptLen).toBeGreaterThanOrEqual(MOBILE_VY_RECIPE_PROMPT_MIN);
        expect(promptLen).toBeLessThanOrEqual(MOBILE_VY_RECIPE_PROMPT_MAX);
        expect(recipe.prompt).not.toMatch(/[\u2014\u2013]/);
        expect(recipe.label).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty)\b/u);
      }
    }
  });

  it('folds Vietnamese diacritics and sanitizes custom slugs cleanly on Hermes', () => {
    expect(foldMobileRecipeText('Đánh giá Quyết Định chốt giá!')).toBe('danh gia quyet dinh chot gia!');
    expect(sanitizeMobileVyRecipeSlug('/Báo giá KH mới')).toBe('bao-gia-kh-moi');
    expect(sanitizeMobileVyRecipeSlug('///Đổi_Lịch__Họp')).toBe('doi_lich_hop');
    expect(sanitizeMobileVyRecipeSlug('a')).toBeNull();
    expect(sanitizeMobileVyRecipeSlug('///')).toBeNull();
    expect(sanitizeMobileVyRecipeSlug('---')).toBeNull();

    const longSlug = sanitizeMobileVyRecipeSlug('mot-lenh-rat-dai-vuot-qua-gioi-han-hai-muoi-bon-ky-tu');
    expect(longSlug).not.toBeNull();
    expect(longSlug!.length).toBeLessThanOrEqual(MOBILE_VY_RECIPE_SLUG_MAX);
    expect(longSlug!.endsWith('-')).toBe(false);
  });

  it('validates custom recipes: reserved built-ins, prompt 6..300 clamping, max 10 limit, and updates', () => {
    expect(validateCustomMobileVyRecipe({ slug: 'a', prompt: 'Tóm tắt ngắn gọn' }, [])).toEqual({
      ok: false,
      reason: 'invalid-slug',
    });

    expect(
      validateCustomMobileVyRecipe({ slug: '/tomtat', prompt: 'Ghi đè lệnh mặc định của Vy' }, []),
    ).toEqual({
      ok: false,
      reason: 'reserved-slug',
    });

    expect(validateCustomMobileVyRecipe({ slug: 'baogia', prompt: 'ngắn' }, [])).toEqual({
      ok: false,
      reason: 'prompt-too-short',
    });

    const overlongPrompt = 'A'.repeat(MOBILE_VY_RECIPE_PROMPT_MAX + 50);
    expect(Array.from(sanitizeMobileVyRecipePrompt(overlongPrompt)).length).toBe(
      MOBILE_VY_RECIPE_PROMPT_MAX,
    );
    // Strips leading slashes so custom prompts are never misparsed as slash commands
    expect(sanitizeMobileVyRecipePrompt('///Tóm tắt giá khách hàng')).toBe(
      'Tóm tắt giá khách hàng',
    );

    const existing: MobileVyRecipe[] = [];
    for (let i = 0; i < MOBILE_VY_CUSTOM_RECIPES_MAX; i += 1) {
      const res = validateCustomMobileVyRecipe(
        { slug: `custom${i}`, prompt: `Tóm tắt hạng mục số ${i} cho khách hàng.` },
        existing,
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.updatedExisting).toBe(false);
        existing.push(res.recipe);
      }
    }

    const eleventh = validateCustomMobileVyRecipe(
      { slug: 'extra-one', prompt: 'Tóm tắt thêm một nội dung mới nữa.' },
      existing,
    );
    expect(eleventh).toEqual({ ok: false, reason: 'limit-reached' });

    const updateExisting = validateCustomMobileVyRecipe(
      { slug: '/custom0', prompt: 'Cập nhật lại nội dung câu hỏi mẫu cho custom0.' },
      existing,
    );
    expect(updateExisting.ok).toBe(true);
    if (updateExisting.ok) {
      expect(updateExisting.updatedExisting).toBe(true);
      expect(updateExisting.recipe.slug).toBe('custom0');
    }
  });

  it('parses, filters, ranks, and expands slash commands with optional extra context', () => {
    const builtIns = getBuiltInMobileVyRecipes('vi');
    const customCheck = validateCustomMobileVyRecipe(
      { slug: 'congno', label: 'Công nợ', prompt: 'Liệt kê các khoản công nợ và hạn thanh toán.' },
      [],
    );
    expect(customCheck.ok).toBe(true);
    const merged = mergeMobileVyRecipes('vi', customCheck.ok ? [customCheck.recipe] : []);
    expect(merged).toHaveLength(builtIns.length + 1);

    expect(parseMobileSlashQuery('Ai phụ trách?')).toEqual({
      active: false,
      token: '',
      remainder: '',
    });
    expect(parseMobileSlashQuery('  /chốtgiá   khách hàng A  ')).toEqual({
      active: true,
      token: 'chotgia',
      remainder: 'khách hàng A',
    });

    expect(filterMobileVyRecipes(merged, 'không có dấu gạch')).toEqual([]);
    expect(filterMobileVyRecipes(merged, '/')).toHaveLength(merged.length);
    expect(filterMobileVyRecipes(merged, '/cong')[0]?.slug).toBe('congno');
    expect(filterMobileVyRecipes(merged, '/viec')[0]?.slug).toBe('viec');

    const expanded = expandMobileSlashCommandInput('/chotgia đơn hàng tháng 12', merged);
    expect(expanded).toContain('mức giá');
    expect(expanded).toContain('(đơn hàng tháng 12)');
    expect(Array.from(expanded).length).toBeLessThanOrEqual(MOBILE_VY_RECIPE_PROMPT_MAX);

    expect(expandMobileSlashCommandInput('/khongtontai test', merged)).toBe('/khongtontai test');
    expect(expandMobileSlashCommandInput('Câu hỏi thường', merged)).toBe('Câu hỏi thường');
    expect(expandMobileSlashCommandResult('/khongtontai test', merged)).toEqual({
      kind: 'unmatched',
    });
    expect(expandMobileSlashCommandResult('Câu hỏi thường', merged)).toEqual({
      kind: 'passthrough',
      question: 'Câu hỏi thường',
    });

    // Does not append already-submitted questions when tapping a recipe chip afterward
    expect(
      resolveMobileRecipeExtraContext({
        draft: 'Giá bao nhiêu?',
        lastSubmittedQuestion: 'Giá bao nhiêu?',
        recipes: merged,
      }),
    ).toBe('');
    // Preserves genuinely unsent plain drafts as extra context
    expect(
      resolveMobileRecipeExtraContext({
        draft: 'khách hàng A',
        lastSubmittedQuestion: 'Giá bao nhiêu?',
        recipes: merged,
      }),
    ).toBe('khách hàng A');
    // Reports overflow instead of silently dropping extra context
    expect(
      composeMobileRecipeQuestion(
        { prompt: 'B'.repeat(290) },
        'extra context that would exceed 300 characters',
      ),
    ).toEqual({ ok: false, reason: 'too-long' });

    const clamped = resolveMobileRecipeQuestion(
      { prompt: 'B'.repeat(290) },
      'extra context that would exceed 300 characters',
    );
    expect(Array.from(clamped).length).toBeLessThanOrEqual(MOBILE_VY_RECIPE_PROMPT_MAX);
  });

  it('persists custom recipes strictly scoped by serverUrl:orgSlug:userId with chunking and fail-closed errors', async () => {
    const { kv, map } = createMemoryKeyValue();
    const scopeA: MobileVyRecipeScope = {
      serverUrl: 'https://api.example.test',
      orgSlug: 'org-alpha',
      userId: 'user-1',
    };
    const scopeB: MobileVyRecipeScope = {
      serverUrl: 'https://api.example.test',
      orgSlug: 'org-beta',
      userId: 'user-1',
    };
    const scopeC: MobileVyRecipeScope = {
      serverUrl: 'https://api.example.test',
      orgSlug: 'org-alpha',
      userId: 'user-2',
    };

    const keyA = buildMobileVyRecipeStorageKey(scopeA);
    const keyB = buildMobileVyRecipeStorageKey(scopeB);
    const keyC = buildMobileVyRecipeStorageKey(scopeC);
    expect(keyA).not.toBeNull();
    expect(keyA).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyC);
    expect(buildMobileVyRecipeStorageKey({ serverUrl: '', orgSlug: 'org-alpha', userId: 'u1' })).toBeNull();
    expect(buildMobileVyRecipeStorageKey({ serverUrl: 'https://a.test', orgSlug: 'org', userId: null })).toBeNull();

    const longRecipes: MobileVyRecipe[] = [];
    for (let i = 0; i < MOBILE_VY_CUSTOM_RECIPES_MAX; i += 1) {
      const check = validateCustomMobileVyRecipe(
        {
          slug: `mau-${i}`,
          label: `Mẫu tiếng Việt ${i}`,
          prompt: `Tóm tắt chi tiết mục ${i}: ${'nội dung quan trọng của cuộc họp '.repeat(6)}`,
        },
        longRecipes,
      );
      if (check.ok) longRecipes.push(check.recipe);
    }

    expect(await saveCustomMobileVyRecipes(kv, scopeA, longRecipes)).toBe(true);
    // Should chunk under generation 1 when exceeding 1600 UTF-8 bytes
    expect(map.has(`${keyA}.g1.0`)).toBe(true);
    const loadedA = await loadCustomMobileVyRecipesResult(kv, scopeA);
    expect(loadedA.ok).toBe(true);
    if (loadedA.ok) {
      expect(loadedA.recipes).toHaveLength(MOBILE_VY_CUSTOM_RECIPES_MAX);
    }
    // Strict tenant & user isolation (absent scope returns ok: true, recipes: [])
    expect(await loadCustomMobileVyRecipesResult(kv, scopeB)).toEqual({ ok: true, recipes: [] });
    expect(await loadCustomMobileVyRecipes(kv, scopeC)).toEqual([]);

    // Atomic chunked save rollback: a mid-write kv.set failure keeps generation 1 readable intact
    let setCalls = 0;
    const partialFailKv: KeyValue = {
      get: (key) => kv.get(key),
      set: async (key, value) => {
        setCalls += 1;
        if (setCalls >= 2) {
          throw new Error('simulated mid-write keychain failure');
        }
        await kv.set(key, value);
      },
      remove: (key) => kv.remove(key),
    };
    const updatedLong = longRecipes.map((item, idx) =>
      idx === 0 ? { ...item, prompt: `Cập nhật mới: ${item.prompt.slice(0, 180)}` } : item,
    );
    expect(await saveCustomMobileVyRecipes(partialFailKv, scopeA, updatedLong)).toBe(false);
    const afterFailedWrite = await loadCustomMobileVyRecipesResult(kv, scopeA);
    expect(afterFailedWrite.ok).toBe(true);
    if (afterFailedWrite.ok) {
      expect(afterFailedWrite.recipes).toHaveLength(MOBILE_VY_CUSTOM_RECIPES_MAX);
      expect(afterFailedWrite.recipes[0]?.prompt).toBe(longRecipes[0]?.prompt);
    }

    // Fail-closed when kv.get throws during save so live generation-1 chunks are never overwritten in place
    let getFailSetCalls = 0;
    const getFailKv: KeyValue = {
      get: async () => {
        throw new Error('simulated transient keychain read failure');
      },
      set: async (key, value) => {
        getFailSetCalls += 1;
        await kv.set(key, value);
      },
      remove: (key) => kv.remove(key),
    };
    expect(await saveCustomMobileVyRecipes(getFailKv, scopeA, updatedLong)).toBe(false);
    expect(getFailSetCalls).toBe(0);
    const afterFailedGetSave = await loadCustomMobileVyRecipesResult(kv, scopeA);
    expect(afterFailedGetSave.ok).toBe(true);
    if (afterFailedGetSave.ok) {
      expect(afterFailedGetSave.recipes).toHaveLength(MOBILE_VY_CUSTOM_RECIPES_MAX);
      expect(afterFailedGetSave.recipes[0]?.prompt).toBe(longRecipes[0]?.prompt);
    }

    // Fail-closed when envelope scope does not match (simulated key collision)
    map.set(keyB!, JSON.stringify({ v: 1, scope: 'https://api.example.test:org-alpha:user-1', items: [{ slug: 'leak', label: 'Leak', prompt: 'Should never load across tenant.' }] }));
    expect(await loadCustomMobileVyRecipesResult(kv, scopeB)).toEqual({ ok: false });
    expect(await loadCustomMobileVyRecipes(kv, scopeB)).toEqual([]);

    // Corrupt JSON returns { ok: false } safely so callers never overwrite saved data
    map.set(keyC!, '{not-valid-json');
    expect(await loadCustomMobileVyRecipesResult(kv, scopeC)).toEqual({ ok: false });
    expect(await loadCustomMobileVyRecipes(kv, scopeC)).toEqual([]);

    // Saving empty list clears base key + generation chunks
    expect(await saveCustomMobileVyRecipes(kv, scopeA, [])).toBe(true);
    expect(map.has(keyA!)).toBe(false);
    expect(map.has(`${keyA}.g1.0`)).toBe(false);

    // Storage exceptions return { ok: false } and save returns false
    const failingKv: KeyValue = {
      get: async () => {
        throw new Error('keychain locked');
      },
      set: async () => {
        throw new Error('keychain locked');
      },
      remove: async () => {
        throw new Error('keychain locked');
      },
    };
    expect(await loadCustomMobileVyRecipesResult(failingKv, scopeA)).toEqual({ ok: false });
    expect(await loadCustomMobileVyRecipes(failingKv, scopeA)).toEqual([]);
    expect(await saveCustomMobileVyRecipes(failingKv, scopeA, longRecipes.slice(0, 1))).toBe(false);
  });
});

describe('Mobile bounded Audio Clip range, ADR-0047 deep-link, and bound evaluator (#12058)', () => {
  const meetingUuid = '11111111-1111-4111-8111-111111111111';
  const otherMeetingUuid = '22222222-2222-4222-8222-222222222222';
  const highlightUuid = '33333333-3333-4333-8333-333333333333';
  const segmentUuid = '44444444-4444-4444-8444-444444444444';

  it('resolves non-zero bounded clip ranges using transcript segment ends or +15s fallback clamped to duration', () => {
    const withSegEnd = resolveMobileHighlightClipRange({
      highlight: { id: highlightUuid, startSeconds: 65, endSeconds: 65 },
      segments: [
        { startSeconds: 65, endSeconds: 78.2 },
        { startSeconds: 90, endSeconds: 105 },
      ],
      durationSeconds: 300,
    });
    expect(withSegEnd).toEqual({
      startSeconds: 65,
      endSeconds: 79,
      highlightId: highlightUuid,
    });
    expect(formatMobileClipRangeLabel(withSegEnd)).toBe('01:05 - 01:19');

    const fallbackTail = resolveMobileHighlightClipRange({
      highlight: { id: highlightUuid, startSeconds: 40, endSeconds: 40 },
      segments: [{ startSeconds: 40, endSeconds: null }],
      durationSeconds: 300,
    });
    expect(fallbackTail.startSeconds).toBe(40);
    expect(fallbackTail.endSeconds).toBe(40 + MOBILE_CLIP_DEFAULT_TAIL_SECONDS);

    const clampedNearEnd = resolveMobileHighlightClipRange({
      highlight: { startSeconds: 115, endSeconds: 115 },
      segments: [],
      durationSeconds: 120,
    });
    expect(clampedNearEnd).toEqual({ startSeconds: 115, endSeconds: 120 });

    const atDurationEnd = resolveMobileHighlightClipRange({
      highlight: { startSeconds: 130, endSeconds: 130 },
      segments: [],
      durationSeconds: 120,
    });
    expect(atDurationEnd).toEqual({ startSeconds: 119, endSeconds: 120 });

    const reversedAnchors = resolveMobileHighlightClipRange({
      highlight: { startSeconds: 90, endSeconds: 60 },
      segments: [],
      durationSeconds: 300,
    });
    expect(reversedAnchors).toEqual({ startSeconds: 60, endSeconds: 90 });
  });

  it('builds authorized in-org clip deep-links with zero media tickets or credentials (ADR-0047)', () => {
    const policy = serverPolicy('https://app.ludy.vn', 'false');
    const url = buildMobileClipDeepLinkUrl({
      serverUrl: 'https://app.ludy.vn/',
      orgSlug: 'acme-vn',
      meetingId: meetingUuid,
      startSeconds: 65,
      endSeconds: 80,
      highlightId: highlightUuid,
      policy,
    });
    expect(url).toBe(
      `https://app.ludy.vn/acme-vn/meetings/${meetingUuid}?tab=transcript&clip=65-80&hl=${highlightUuid}`,
    );
    expect(url).not.toMatch(/ticket|media_ticket|token|signature|sig=|auth=/i);

    const withSeg = buildMobileClipDeepLinkUrl({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme-vn',
      meetingId: meetingUuid,
      startSeconds: 65,
      endSeconds: 80,
      highlightId: highlightUuid,
      segmentId: segmentUuid,
      policy,
    });
    expect(withSeg).toBe(
      `https://app.ludy.vn/acme-vn/meetings/${meetingUuid}?tab=transcript&clip=65-80&hl=${highlightUuid}&seg=${segmentUuid}`,
    );
    const parsedWithSeg = new URL(withSeg!);
    expect(parsedWithSeg.searchParams.get('seg')).toBe(segmentUuid);
    const webRouterSrc = readFileSync(join(MOBILE_ROOT, '../app/src/router.tsx'), 'utf8');
    expect(webRouterSrc).toContain('typeof search.seg === \'string\'');

    const withoutHl = buildMobileClipDeepLinkUrl({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme-vn',
      meetingId: meetingUuid,
      startSeconds: 10,
      endSeconds: 25,
      highlightId: 'not-a-uuid',
      policy,
    });
    expect(withoutHl).toBe(
      `https://app.ludy.vn/acme-vn/meetings/${meetingUuid}?tab=transcript&clip=10-25`,
    );

    // Rejects disallowed host, path traversal orgSlug, invalid meetingId
    expect(
      buildMobileClipDeepLinkUrl({
        serverUrl: 'https://evil.example.test',
        orgSlug: 'acme-vn',
        meetingId: meetingUuid,
        startSeconds: 10,
        endSeconds: 25,
        policy,
      }),
    ).toBeNull();
    expect(
      buildMobileClipDeepLinkUrl({
        serverUrl: 'https://app.ludy.vn',
        orgSlug: '../other',
        meetingId: meetingUuid,
        startSeconds: 10,
        endSeconds: 25,
      }),
    ).toBeNull();
    expect(
      buildMobileClipDeepLinkUrl({
        serverUrl: 'https://app.ludy.vn',
        orgSlug: 'acme-vn',
        meetingId: 'bad-id',
        startSeconds: 10,
        endSeconds: 25,
      }),
    ).toBeNull();
  });

  it('evaluates clip end bounds deterministically with stop, loop, finish, and cross-meeting isolation', () => {
    const clip: ActiveMobileAudioClip = {
      meetingId: meetingUuid,
      startSeconds: 60,
      endSeconds: 75,
      highlightId: highlightUuid,
      loop: false,
    };

    expect(
      evaluateMobileClipBound({
        clip,
        meetingId: meetingUuid,
        snapshot: { status: 'playing', meetingId: meetingUuid, currentSeconds: 70, didJustFinish: false },
      }),
    ).toEqual({ action: 'noop' });

    expect(
      evaluateMobileClipBound({
        clip,
        meetingId: meetingUuid,
        snapshot: { status: 'playing', meetingId: meetingUuid, currentSeconds: 75.2, didJustFinish: false },
      }),
    ).toEqual({ action: 'stop', seekToSeconds: 60 });

    expect(
      evaluateMobileClipBound({
        clip: { ...clip, loop: true },
        meetingId: meetingUuid,
        snapshot: { status: 'playing', meetingId: meetingUuid, currentSeconds: 75, didJustFinish: false },
      }),
    ).toEqual({ action: 'loop', seekToSeconds: 60 });

    expect(
      evaluateMobileClipBound({
        clip: { ...clip, loop: true },
        meetingId: meetingUuid,
        snapshot: { status: 'paused', meetingId: meetingUuid, currentSeconds: 74, didJustFinish: true },
      }),
    ).toEqual({ action: 'loop', seekToSeconds: 60 });

    // Cross-meeting isolation: another meeting's audio snapshot never fires clip bounds
    expect(
      evaluateMobileClipBound({
        clip,
        meetingId: meetingUuid,
        snapshot: { status: 'playing', meetingId: otherMeetingUuid, currentSeconds: 99, didJustFinish: false },
      }),
    ).toEqual({ action: 'noop' });
  });
});

describe('Mobile static invariants and i18n parity for #12058', () => {
  const touchedSourceFiles = [
    'src/screens/meetings/vy-recipes.ts',
    'src/screens/meetings/clips.ts',
    'src/screens/meetings/AskVyMeetingCard.tsx',
    'src/screens/meetings/MeetingHighlightsCard.tsx',
    'src/screens/meetings/AudioMiniPlayerCard.tsx',
    'src/screens/meetings/MeetingDetailScreen.tsx',
    'src/i18n.ts',
  ];

  it('enforces SPDX, zero contract/forbidden imports, zero console, Hermes regex safety, zero em/en dashes, Vy-only, and zero UUID literals', () => {
    const forbiddenHermesTokens = [
      `\\${'p'}{`,
      `\\${'P'}{`,
      `(?<${'='}`,
      `(?<${'!'}`,
    ];
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    const forbiddenStorage = [
      'AsyncStorage',
      'expo-secure-store',
      'expo-file-system',
    ];

    for (const rel of touchedSourceFiles) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const codeOnly = src
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');
      expect(src.split('\n')[0], `${rel} SPDX`).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src, `${rel} em/en dash`).not.toMatch(/[\u2014\u2013]/);
      expect(src, `${rel} console`).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src, `${rel} kernel-contract`).not.toContain(forbiddenContract);
      expect(src, `${rel} coworker chat`).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty)\b/u);
      expect(src, `${rel} UUID literal`).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      for (const token of forbiddenHermesTokens) {
        expect(src, `${rel} Hermes token ${token}`).not.toContain(token);
      }
      for (const banned of forbiddenStorage) {
        expect(codeOnly, `${rel} storage ${banned}`).not.toContain(banned);
      }
    }
  });

  it('preserves existing component invariants (scopeRef effect, audio dispose, touch targets, tenant keys)', () => {
    const highlightsSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingHighlightsCard.tsx'),
      'utf8',
    );
    const askSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/AskVyMeetingCard.tsx'),
      'utf8',
    );
    const playerSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/AudioMiniPlayerCard.tsx'),
      'utf8',
    );
    const detailSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'),
      'utf8',
    );

    // scopeRef.current = write remains strictly inside useEffect in MeetingHighlightsCard.tsx
    const scopeAssignments = highlightsSrc.match(/scopeRef\.current\s*=(?!=)/g) ?? [];
    expect(scopeAssignments).toHaveLength(1);
    expect(highlightsSrc).toContain('minHeight: 44');
    expect(askSrc).toContain('minHeight: 48');
    expect(playerSrc).toContain('minHeight: 48');
    expect(detailSrc).toContain('activeAudioPort.dispose({ serverUrl, orgSlug, meetingId })');
    expect(detailSrc).toContain(
      "key={`highlights:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}",
    );
  });

  it('maintains vi/en i18n parity with identical placeholders and zero em/en dashes for all #12058 keys', () => {
    const keys = [
      'meetings.detail.audio.clipActiveLabel',
      'meetings.detail.audio.clipPausedLabel',
      'meetings.detail.audio.clipLoop',
      'meetings.detail.audio.clipLoopOnA11y',
      'meetings.detail.audio.clipLoopOffA11y',
      'meetings.detail.audio.clipClear',
      'meetings.detail.audio.clipClearA11y',
      'meetings.detail.ask.recipes.label',
      'meetings.detail.ask.recipes.chipA11y',
      'meetings.detail.ask.recipes.addToggle',
      'meetings.detail.ask.recipes.addToggleA11y',
      'meetings.detail.ask.recipes.closeToggle',
      'meetings.detail.ask.recipes.suggestionsHeading',
      'meetings.detail.ask.recipes.noMatch',
      'meetings.detail.ask.recipes.customCount',
      'meetings.detail.ask.recipes.slugA11y',
      'meetings.detail.ask.recipes.slugPlaceholder',
      'meetings.detail.ask.recipes.promptA11y',
      'meetings.detail.ask.recipes.promptPlaceholder',
      'meetings.detail.ask.recipes.save',
      'meetings.detail.ask.recipes.cancel',
      'meetings.detail.ask.recipes.remove',
      'meetings.detail.ask.recipes.removeA11y',
      'meetings.detail.ask.recipes.error.invalidSlug',
      'meetings.detail.ask.recipes.error.reservedSlug',
      'meetings.detail.ask.recipes.error.promptTooShort',
      'meetings.detail.ask.recipes.error.limitReached',
      'meetings.detail.ask.recipes.error.storageFailed',
      'meetings.detail.highlights.playClip',
      'meetings.detail.highlights.playingClip',
      'meetings.detail.highlights.playClipA11y',
      'meetings.detail.highlights.copyClipLink',
      'meetings.detail.highlights.clipLinkCopied',
      'meetings.detail.highlights.copyClipLinkA11y',
      'meetings.detail.highlights.clipLinkCopiedSuccess',
      'meetings.detail.highlights.clipLinkSharedSuccess',
    ] as const;

    for (const key of keys) {
      const vi = MESSAGES.vi[key];
      const en = MESSAGES.en[key];
      expect(typeof vi, `vi:${key}`).toBe('string');
      expect(typeof en, `en:${key}`).toBe('string');
      expect(vi.trim().length, `vi non-empty ${key}`).toBeGreaterThan(0);
      expect(en.trim().length, `en non-empty ${key}`).toBeGreaterThan(0);
      expect(vi, `vi dash ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(en, `en dash ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(extractPlaceholders(vi), `placeholders ${key}`).toEqual(extractPlaceholders(en));
    }
  });
});
