// The order kernel.file.archive.record files an archive's entries in (#314): by content, so two archives that share
// files lock the same file rows in the same order whatever their directories say, and the first copy in an archive
// is the one filed.
import { describe, expect, it } from 'vitest';
import { archiveIngestOrder, type ArchiveEntryInput } from '@ludy/kernel';
import { entryName, portalZipScope, truncateText } from '../src/archive.ts';

const stored = (name: string, sha: string): ArchiveEntryInput => ({
  outcome: 'stored',
  name,
  file: { filename: name, contentType: 'application/xml', sizeBytes: 1, sha256: sha.repeat(64), storageKey: 'k', generation: `content:${sha.repeat(64)}` },
});
const rejected = (name: string): ArchiveEntryInput => ({ outcome: 'rejected', name, reason: 'nested_archive' });

describe('archive ingest order', () => {
  it('files stored entries by sha256, then by their place in the archive, and skips rejected ones', () => {
    const entries = [stored('c.xml', 'c'), rejected('x.zip'), stored('a.xml', 'a'), stored('copy-of-c.xml', 'c'), stored('b.xml', 'b')];
    expect(archiveIngestOrder(entries)).toEqual([2, 4, 0, 3]);
  });

  it('takes the same rows in the same order for two archives that list shared files differently', () => {
    const one = [stored('a.xml', 'a'), stored('b.xml', 'b'), stored('c.xml', 'c')];
    const two = [stored('c.xml', 'c'), stored('a.xml', 'a'), stored('b.xml', 'b')];
    const shas = (entries: ArchiveEntryInput[]) => archiveIngestOrder(entries).map((i) => (entries[i] as Extract<ArchiveEntryInput, { outcome: 'stored' }>).file.sha256);
    expect(shas(one)).toEqual(shas(two));
  });
});

describe('archive entry names', () => {
  it('cut at 255 UTF-16 units never leave half of a surrogate pair, which jsonb refuses', () => {
    const name = `${'a'.repeat(254)}😀.xml`;
    expect(name.charCodeAt(254)).toBeGreaterThanOrEqual(0xd800);
    const cut = entryName(name);
    expect(cut).toBe('a'.repeat(254));
    expect(cut.isWellFormed()).toBe(true);
    expect(truncateText(`${'b'.repeat(253)}😀x`, 255)).toBe(`${'b'.repeat(253)}😀`);
    expect(entryName('')).toBe('(không tên)');
    expect(entryName('thang-10/hd.xml')).toBe('thang-10/hd.xml');
    // A lone surrogate in the middle of a name, as an untrusted sandbox answer could carry.
    expect(entryName('hd-\ud800-1.xml')).toBe('hd-\ufffd-1.xml');
    expect(entryName('hd-\ud800-1.xml').isWellFormed()).toBe(true);
  });
});

describe('portalZipScope', () => {
  it('scopes only tax-portal invoice ZIPs by innermost segment, leaving non-portal and mixed archives null (#14157)', () => {
    expect(portalZipScope('thang-10.zip', 'hd-0101234564-C26TAB-9101.zip/invoice.xml')).toBe('hd-0101234564-c26tab-9101.zip');
    expect(portalZipScope('thang-10.zip', './hd-0101234564-C26TAB-9101.zip/img/logo.png')).toBe('hd-0101234564-c26tab-9101.zip');
    expect(portalZipScope('thang-10.zip', 'thang-10\\HD-0101234564-C26TAB-9101.ZIP\\invoice.html')).toBe('thang-10/hd-0101234564-c26tab-9101.zip');
    // Two inner ZIPs under an outer .zip segment never share a scope.
    expect(portalZipScope('outer.zip', 'thang-10.zip/hd-0101234564-C26TAB-9101.zip/logo.png')).toBe('thang-10.zip/hd-0101234564-c26tab-9101.zip');
    expect(portalZipScope('outer.zip', 'thang-10.zip/photos.zip/receipt.jpg')).toBeNull();
    // Non-portal inner ZIPs (mixed bulk folders) stay null so real receipt photos are never dropped.
    expect(portalZipScope('thang-10.zip', 'batch-thang-10.zip/hd-1.xml')).toBeNull();
    expect(portalZipScope('thang-10.zip', 'HD-1.ZIP/img/logo.png')).toBeNull();
    expect(portalZipScope('thang-10.zip', 'photos.zip\\receipt-1.jpg')).toBeNull();
    expect(portalZipScope('hd-0101234564-C26TAB-9101.zip', 'invoice.xml')).toBe('');
    expect(portalZipScope('hd-0101234564-001-C26TAB-9101.zip', 'img/logo.png')).toBe('');
    expect(portalZipScope('hd-001099012345-K26TBB-78.zip', 'invoice.html')).toBe('');
    expect(portalZipScope('thang-10.zip', 'thang-10/hd-001.xml')).toBeNull();
    expect(portalZipScope('anh-hoa-don.zip', 'receipt-1.jpg')).toBeNull();
    expect(portalZipScope('hd-not-a-portal-zip.zip', 'receipt-1.png')).toBeNull();
    expect(portalZipScope('outer.zip', 'hd-0101234564-C26TAB-9101.zip/nested.zip/receipt.jpg')).toBeNull();
  });

  it('normalizes ., .. and repeated separators before matching parent portal ZIP segments (#14222)', () => {
    expect(portalZipScope('outer.zip', 'hd-0101234564-C26TAB-9101.zip/../other.png')).toBeNull();
    expect(portalZipScope('outer.zip', 'hd-0101234564-C26TAB-9101.zip/..\\other.png')).toBeNull();
    expect(portalZipScope('outer.zip', 'hd-0101234564-C26TAB-9101.zip/img/../../other.png')).toBeNull();
    expect(portalZipScope('outer.zip', 'hd-0101234564-C26TAB-9101.zip/../nested.zip/receipt.jpg')).toBeNull();
    expect(portalZipScope('outer.zip', '../hd-0101234564-C26TAB-9101.zip/logo.png')).toBeNull();
    expect(portalZipScope('hd-0101234564-C26TAB-9101.zip', 'hd-0101234564-C26TAB-9101.zip/../../evil.png')).toBeNull();
    expect(portalZipScope('outer.zip', 'hd-0101234564-C26TAB-9101.zip/')).toBeNull();
    expect(portalZipScope('outer.zip', 'hd-0101234564-C26TAB-9101.zip/sub/../logo.png')).toBe('hd-0101234564-c26tab-9101.zip');
    expect(portalZipScope('outer.zip', 'a/./hd-0101234564-C26TAB-9101.zip/./img/../logo.png')).toBe('a/hd-0101234564-c26tab-9101.zip');
    expect(portalZipScope('outer.zip', 'hd-0101234564-C26TAB-9101.zip/nested.zip/../logo.png')).toBe('hd-0101234564-c26tab-9101.zip');
    expect(portalZipScope('outer.zip', 'hd-0101234564-C26TAB-9101.zip/../hd-0101234564-C26TAB-9101.zip/invoice.xml')).toBe('hd-0101234564-c26tab-9101.zip');
    expect(portalZipScope('hd-0101234564-C26TAB-9101.zip', 'dir/../invoice.xml')).toBe('');
  });
});
