// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant (#12670): public oRPC must never expose punch-item photo attachment
// with client-supplied storage keys. Site verification photos must be uploaded exclusively
// through the authenticated server HTTP multipart endpoint
// (/api/projects/:projectId/punch-items/:itemId/photos), which generates the org-scoped
// storage key server-side after validating file size, MIME magic bytes, and project access.
// Self-contained: imports only vitest and the contract under test.
import { describe, expect, it } from 'vitest';
import { contract } from '../../src/contract.ts';

describe('invariant (#12670): punch-item photo attachment stays off public oRPC', () => {
  it('does not expose attachPhoto or any photo-attach procedure on contract.projects.punchItems', () => {
    const keys = Object.keys(contract.projects.punchItems);
    expect('attachPhoto' in contract.projects.punchItems).toBe(false);
    expect('photoAttach' in contract.projects.punchItems).toBe(false);
    expect(keys.filter((k) => /attach/i.test(k))).toEqual([]);
  });
});
