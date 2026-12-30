// SPDX-License-Identifier: AGPL-3.0-only
// Attaching a file to an email draft (#14033): over HTTP and not RPC, up to 25 MB.
import { MAIL_ATTACHMENTS_MAX_BYTES } from '@ludy/kernel-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/http-fetch.ts', () => ({ apiFetch }));

import { uploadMailDraftAttachment } from '../src/lib/attachments.ts';

const fileOf = (size: number) => {
  const file = new File(['x'], 'hop-dong.pdf', { type: 'application/pdf' });
  Object.defineProperty(file, 'size', { value: size });
  return file;
};

afterEach(() => apiFetch.mockReset());

describe('uploadMailDraftAttachment', () => {
  it('posts a file of exactly 25 MB as a form, for the draft and version given', async () => {
    const attachment = { draftVersion: 4 };
    apiFetch.mockResolvedValue(new Response(JSON.stringify({ attachment })));
    const file = fileOf(MAIL_ATTACHMENTS_MAX_BYTES);
    await expect(uploadMailDraftAttachment('m-1', 3, file, 'acme')).resolves.toEqual(attachment);
    const [url, init] = apiFetch.mock.calls[0] as [string, { method: string; body: FormData; orgSlug: string }];
    expect(url).toBe('/api/mail/drafts/m-1/attachments?draftVersion=3');
    expect(init).toMatchObject({ method: 'POST', orgSlug: 'acme' });
    expect((init.body.get('file') as File).name).toBe('hop-dong.pdf');
  });

  it('refuses an empty file and one over 25 MB without a request', async () => {
    await expect(uploadMailDraftAttachment('m-1', 1, fileOf(0))).rejects.toThrow();
    await expect(uploadMailDraftAttachment('m-1', 1, fileOf(MAIL_ATTACHMENTS_MAX_BYTES + 1))).rejects.toThrow();
    expect(apiFetch).not.toHaveBeenCalled();
  });
});
