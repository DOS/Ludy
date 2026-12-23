// SPDX-License-Identifier: AGPL-3.0-only
// Per-member, per-org pinned AppRail sub-apps contract (#12196, Phase A2).
import { z } from 'zod';

export const MAX_MEMBER_NAV_PINNED_PATHS = 50;
export const MEMBER_NAV_PINNED_PATH_RE = /^\/\$slug\/[a-z0-9/_-]+$/;

export const zMemberNavPinnedPath = z
  .string()
  .max(128)
  .regex(MEMBER_NAV_PINNED_PATH_RE, 'Must be a canonical org-relative /$slug/... nav path')
  .refine((value) => !value.includes('//') && !value.includes('..'), 'Path must not contain traversal or double slashes');

export const zMemberNavPrefsSetInput = z.strictObject({
  pinnedPaths: z
    .array(zMemberNavPinnedPath)
    .max(MAX_MEMBER_NAV_PINNED_PATHS)
    .refine((paths) => new Set(paths).size === paths.length, 'Duplicate pinned paths are not allowed'),
});
export type MemberNavPrefsSetInput = z.infer<typeof zMemberNavPrefsSetInput>;

export const zMemberNavPrefsView = z.strictObject({
  pinnedPaths: z.array(zMemberNavPinnedPath),
  updatedAt: z.string().nullable(),
});
export type MemberNavPrefsView = z.infer<typeof zMemberNavPrefsView>;
