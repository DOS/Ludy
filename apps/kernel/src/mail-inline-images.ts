// SPDX-License-Identifier: AGPL-3.0-only
// Shows the pictures an email embeds by Content-ID in GET /api/mail/message-preview (#13671, docs/plan/ludy-mail.md Section 7).
// The preview's CSP allows only data: images, so each <img src="cid:..."> gets the picture's bytes as a data: URI.
import {
  EXTRACT_LIMITS,
  mailCidImageRefs,
  mailInlineImageType,
  normalizeMailCid,
  replaceMailCidImages,
  sniffMailInlineImage,
} from '@ludy/extract-contract';
import type { MailPreviewPart } from '@ludy/kernel-contract';
import { mailKey, readVerified, type BlobStore } from '@ludy/kernel-runtime';

/**
 * Returns the sanitized HTML with its cid: pictures embedded. `parts` must come from a query that already checked the
 * caller may read this message. A picture that is missing, changed, too large or not a raster type is left as it is, which
 * the browser shows as its alt text; the rest of the email still opens.
 *
 * The byte cap counts every use of a picture, not every picture: the sender controls the HTML, and one large picture named
 * thousands of times would otherwise make a response of any size. Each picture's first use is reserved in the order of
 * `parts` (inline parts first), then repeats take what is left: the reader hides inline parts from the file list, so none
 * of them may lose its place to a repeat or to a part that is listed anyway.
 */
export async function embedMailInlineImages(
  sanitizedHtml: string,
  parts: readonly MailPreviewPart[],
  deps: { orgId: string; store: BlobStore },
): Promise<string> {
  const refs = mailCidImageRefs(sanitizedHtml);
  if (refs.length === 0 || parts.length === 0) return sanitizedHtml;

  const referenced = new Set(refs);
  const chosen = new Map<string, MailPreviewPart>();
  let plannedBytes = 0;
  const reserve = (part: MailPreviewPart): boolean => {
    if (plannedBytes + part.sizeBytes > EXTRACT_LIMITS.maxMailInlineImagesTotalBytes) return false;
    plannedBytes += part.sizeBytes;
    return true;
  };
  for (const part of parts) {
    const cid = normalizeMailCid(part.contentId);
    if (cid === null || !referenced.has(cid) || chosen.has(cid) || mailInlineImageType(part.contentType) === null) continue;
    if (part.sizeBytes <= 0 || part.sizeBytes > EXTRACT_LIMITS.maxMailInlineImageBytes) continue;
    // The file must be this org's, under the address its hash gives.
    if (part.storageKey.toLowerCase() !== mailKey(deps.orgId.toLowerCase(), part.sha256.toLowerCase())) continue;
    if (reserve(part)) chosen.set(cid, part);
  }

  const used = new Set<string>();
  const planned = refs.map((cid) => {
    const part = cid === null ? undefined : chosen.get(cid);
    if (cid === null || !part) return null;
    if (used.has(cid) && !reserve(part)) return null;
    used.add(cid);
    return cid;
  });

  const sources = new Map<string, string>();
  await Promise.all(
    Array.from(chosen, async ([cid, part]) => {
      try {
        const bytes = await readVerified(
          deps.store,
          { key: part.storageKey, generation: null, sha256: part.sha256.toLowerCase() },
          part.sizeBytes,
        );
        const type = sniffMailInlineImage(bytes);
        if (type) sources.set(cid, `data:${type};base64,${Buffer.from(bytes).toString('base64')}`);
      } catch (error) {
        console.warn(`[mail-preview] an embedded picture could not be read (${error instanceof Error ? error.name : 'unknown'})`);
      }
    }),
  );

  return replaceMailCidImages(sanitizedHtml, (index) => {
    const cid = planned[index];
    return cid ? (sources.get(cid) ?? null) : null;
  });
}
