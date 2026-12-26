// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 37D Slice 1 (#11750) client-side Notion ZIP, Markdown, and DOCX notes importer:
// fail-closed ZIP/DOCX security guards (zip-bomb, aggregate inflation, Zip64, encrypted, unsupported compression,
// path traversal, symlink, VBA macro, DOCTYPE/ENTITY), DOCX heading/list/table/inline conversion, Notion ZIP 32-hex
// suffix stripping, top-level notebook mapping, relative .md -> [[Page Title]] wikilink rewriting, bounded CSV pipe
// tables, remote tracking image stripping, dry-run preview, batching, Gate T12 compliance, and VI/EN i18n parity.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  MAX_ARCHIVE_BYTES,
  MAX_ENTRIES,
  MAX_ENTRY_BYTES,
  MAX_IMPORT_BATCH_BYTES,
  MAX_TOTAL_INFLATED_BYTES,
  buildArchiveDryRunPreview,
  chunkImportNotes,
  convertDocxDocumentToMarkdown,
  convertNotionCsvToTable,
  createEmptyResumeState,
  extractDocxBody,
  isDefiniteClientRejection,
  normalizeImportedMarkdown,
  readArchiveEntries,
  resolveStableBatchKeys,
  runChunkedArchiveImport,
  stripNotionIdSuffix,
  unpackImportedFiles,
  unpackNotionArchive,
} from '../src/lib/note-archive-import.ts';
import { crc32 } from '../src/lib/xlsx.ts';

const enc = new TextEncoder();

interface TestZipEntry {
  name: string;
  data: Uint8Array;
  method?: number;
  flags?: number;
  localFlags?: number;
  declaredSize?: number;
  declaredCompressedSize?: number;
  externalAttrs?: number;
}

function buildZip(entries: readonly TestZipEntry[], options: { eocdTotalOverride?: number; zip64Locator?: boolean } = {}): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const method = entry.method ?? 0;
    const flags = entry.flags ?? 0x0800;
    const localFlags = entry.localFlags ?? flags;
    const payload = method === 8 ? new Uint8Array(deflateRawSync(entry.data)) : entry.data;
    const crc = crc32(entry.data);
    const compSize = entry.declaredCompressedSize ?? payload.byteLength;
    const uncompSize = entry.declaredSize ?? entry.data.byteLength;

    const local = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, localFlags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compSize, true);
    lv.setUint32(22, uncompSize, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    local.set(nameBytes, 30);

    const central = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 0x0314, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compSize, true);
    cv.setUint32(24, uncompSize, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(38, entry.externalAttrs ?? 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    locals.push(local, payload);
    centrals.push(central);
    offset += local.byteLength + payload.byteLength;
  }

  const cdSize = centrals.reduce((sum, c) => sum + c.byteLength, 0);
  const zip64Loc = options.zip64Locator ? new Uint8Array(20) : new Uint8Array(0);
  if (options.zip64Locator) {
    new DataView(zip64Loc.buffer).setUint32(0, 0x07064b50, true);
  }
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  const count = options.eocdTotalOverride ?? entries.length;
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, count, true);
  ev.setUint16(10, count, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const totalLen = offset + cdSize + zip64Loc.byteLength + eocd.byteLength;
  const out = new Uint8Array(totalLen);
  let at = 0;
  for (const part of [...locals, ...centrals, zip64Loc, eocd]) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

describe('Wave 37D Slice 1 (#11750): fail-closed archive security guards', () => {
  it('rejects zip bombs even when central directory lies about uncompressed size', async () => {
    // 6 MiB of zeroes deflates to ~6 KiB, but must trip MAX_ENTRY_BYTES (5 MiB) while streaming.
    const bombPayload = new Uint8Array(MAX_ENTRY_BYTES + 256 * 1024);
    const zip = buildZip([
      {
        name: 'SOPs/bomb.md',
        data: bombPayload,
        method: 8,
        declaredSize: 128, // Lying central directory header
      },
    ]);
    expect(zip.byteLength).toBeLessThan(64 * 1024);
    const res = await unpackNotionArchive(zip);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('ENTRY_TOO_LARGE');
  });

  it('rejects aggregate inflation bombs exceeding 40 MiB total across entries', async () => {
    const chunk = new Uint8Array(4 * 1024 * 1024);
    chunk.fill(0x41);
    const entries: TestZipEntry[] = [];
    // 11 entries x 4 MiB = 44 MiB > 40 MiB, with lying headers of 100 bytes each.
    for (let i = 0; i < 11; i += 1) {
      entries.push({
        name: `Notes/page-${i}.md`,
        data: chunk,
        method: 8,
        declaredSize: 100,
      });
    }
    const zip = buildZip(entries);
    expect(zip.byteLength).toBeLessThan(512 * 1024);
    const res = await unpackNotionArchive(zip);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('INFLATED_TOO_LARGE');
  });

  it('rejects archives exceeding MAX_ARCHIVE_BYTES and MAX_ENTRIES', () => {
    const oversized = new Uint8Array(MAX_ARCHIVE_BYTES + 1);
    const overRes = readArchiveEntries(oversized);
    expect(overRes.ok).toBe(false);
    if (!overRes.ok) expect(overRes.code).toBe('ARCHIVE_TOO_LARGE');

    const many: TestZipEntry[] = [];
    for (let i = 0; i < MAX_ENTRIES + 1; i += 1) {
      many.push({ name: `n${i}.md`, data: enc.encode('hi') });
    }
    const manyRes = readArchiveEntries(buildZip(many));
    expect(manyRes.ok).toBe(false);
    if (!manyRes.ok) expect(manyRes.code).toBe('TOO_MANY_ENTRIES');
  });

  it('rejects Zip64, encrypted entries, and unsupported compression methods', () => {
    const zip64 = buildZip([{ name: 'a.md', data: enc.encode('hi') }], { zip64Locator: true });
    const zip64Res = readArchiveEntries(zip64);
    expect(zip64Res.ok).toBe(false);
    if (!zip64Res.ok) expect(zip64Res.code).toBe('ZIP64_UNSUPPORTED');

    const encrypted = buildZip([{ name: 'secret.md', data: enc.encode('hi'), flags: 0x0801 }]);
    const encRes = readArchiveEntries(encrypted);
    expect(encRes.ok).toBe(false);
    if (!encRes.ok) expect(encRes.code).toBe('ENCRYPTED_ENTRY');

    const localEncrypted = buildZip([{ name: 'secret2.md', data: enc.encode('hi'), flags: 0x0800, localFlags: 0x0001 }]);
    const localEncRes = readArchiveEntries(localEncrypted);
    expect(localEncRes.ok).toBe(false);
    if (!localEncRes.ok) expect(localEncRes.code).toBe('ENCRYPTED_ENTRY');

    const bzip2 = buildZip([{ name: 'a.md', data: enc.encode('hi'), method: 12 }]);
    const compRes = readArchiveEntries(bzip2);
    expect(compRes.ok).toBe(false);
    if (!compRes.ok) expect(compRes.code).toBe('UNSUPPORTED_COMPRESSION');
  });

  it('rejects path traversal, absolute paths, NUL bytes, and symlinks', () => {
    for (const badPath of ['../escape.md', 'SOPs/../../etc/passwd', '/etc/passwd', 'C:\\Windows\\win.ini', 'bad\u0000.md']) {
      const res = readArchiveEntries(buildZip([{ name: badPath, data: enc.encode('x') }]));
      expect(res.ok, badPath).toBe(false);
      if (!res.ok) expect(res.code, badPath).toBe('UNSAFE_PATH');
    }

    const symlinkZip = buildZip([{ name: 'link.md', data: enc.encode('/etc/passwd'), externalAttrs: 0xa1ff0000 }]);
    const symRes = readArchiveEntries(symlinkZip);
    expect(symRes.ok).toBe(false);
    if (!symRes.ok) expect(symRes.code).toBe('UNSAFE_PATH');
  });

  it('blocks Word VBA macros and DOCTYPE/ENTITY XXE payloads', async () => {
    const macroDocx = buildZip([
      { name: 'word/document.xml', data: enc.encode('<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>') },
      { name: 'word/vbaProject.bin', data: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]) },
    ]);
    const macroRes = await extractDocxBody(macroDocx, 'Handbook.docx');
    expect(macroRes.ok).toBe(false);
    if (!macroRes.ok) expect(macroRes.code).toBe('MACRO_BLOCKED');

    const xxeDocx = buildZip([
      {
        name: 'word/document.xml',
        data: enc.encode('<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>'),
      },
    ]);
    const xxeRes = await extractDocxBody(xxeDocx, 'Evil.docx');
    expect(xxeRes.ok).toBe(false);
    if (!xxeRes.ok) expect(xxeRes.code).toBe('UNSAFE_DOCTYPE');

    const entityOnly = convertDocxDocumentToMarkdown('<w:document><!ENTITY a "boom"><w:body/></w:document>');
    expect(entityOnly.ok).toBe(false);
    if (!entityOnly.ok) expect(entityOnly.code).toBe('UNSAFE_DOCTYPE');
  });

  it('enforces shared 40 MiB inflation budget across multi-file DOCX drops', async () => {
    // 11 DOCX files x 4 MiB inflated XML (comment-padded so body stays tiny) = 44 MiB > 40 MiB cap.
    const bigComment = 'A'.repeat(4 * 1024 * 1024);
    const docx = buildZip([
      {
        name: 'word/document.xml',
        data: enc.encode(`<w:document><w:body><!--${bigComment}--><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>`),
        method: 8,
        declaredSize: 100,
      },
    ]);
    const files = Array.from({ length: 11 }, (_, i) => ({
      name: `doc-${i}.docx`,
      bytes: docx,
    }));
    const res = await unpackImportedFiles(files);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('INFLATED_TOO_LARGE');
  });

  it('strips uppercase, unquoted, and entity-encoded remote images and unsafe schemes without quadratic stalls, while preserving inline code', () => {
    const adversarial =
      '<img SRC="https://tracker.example/upper.gif" alt="Upper" /> ' +
      '<img src=https://tracker.example/unquoted.gif alt=Unquoted> ' +
      '![ent](&#104;ttps://tracker.example/ent.png) ' +
      '[bad](javascript&#58;alert(1)) ' +
      '`<img src="https://example.com/code.png">` ' +
      '['.repeat(5000);
    const res = normalizeImportedMarkdown(adversarial, 'Security.md');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.strippedRemoteImages).toBe(3);
    expect(res.note.body).not.toContain('tracker.example');
    expect(res.note.body).not.toContain('javascript');
    expect(res.note.body).toContain('[Image: Upper]');
    expect(res.note.body).toContain('[Image: Unquoted]');
    expect(res.note.body).toContain('`<img src="https://example.com/code.png">`');
  });
});

describe('Wave 37D Slice 1 (#11750): DOCX, Notion ZIP, CSV, and Markdown conversion', () => {
  it('converts deflated DOCX headings, ordered/bullet lists, tables, bold/italic, and line breaks to Markdown', async () => {
    const numberingXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
        <w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>
        <w:num w:numId="10"><w:abstractNumId w:val="1"/></w:num>
        <w:num w:numId="20"><w:abstractNumId w:val="2"/></w:num>
      </w:numbering>`;
    const documentXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quy trình Onboarding</w:t></w:r></w:p>
          <w:p>
            <w:r><w:t xml:space="preserve">Chào mừng </w:t></w:r>
            <w:r><w:rPr><w:b/></w:rPr><w:t>nhân viên mới</w:t></w:r>
            <w:r><w:rPr><w:b w:val="0"/><w:i/></w:rPr><w:t xml:space="preserve"> tại Ludy &amp; Co</w:t></w:r>
            <w:r><w:br/><w:t>Dòng thứ hai</w:t></w:r>
          </w:p>
          <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Checklist ngày đầu</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="10"/></w:numPr></w:pPr><w:r><w:t>Nhận laptop</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="10"/></w:numPr></w:pPr><w:r><w:t>Cài đặt VPN</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="20"/></w:numPr></w:pPr><w:r><w:t>Đọc sổ tay công ty</w:t></w:r></w:p>
          <w:tbl>
            <w:tr>
              <w:tc><w:p><w:r><w:t>Bước</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Phụ trách | Ghi chú</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>HR</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
        </w:body>
      </w:document>`;

    const docx = buildZip([
      { name: 'word/document.xml', data: enc.encode(documentXml), method: 8 },
      { name: 'word/numbering.xml', data: enc.encode(numberingXml), method: 8 },
    ]);
    const res = await extractDocxBody(docx, 'SOP Onboarding.docx');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.note.title).toBe('SOP Onboarding');
    expect(res.note.body).toContain('# Quy trình Onboarding');
    expect(res.note.body).toContain('Chào mừng **nhân viên mới** *tại Ludy & Co*');
    expect(res.note.body).toContain('Dòng thứ hai');
    expect(res.note.body).toContain('## Checklist ngày đầu');
    expect(res.note.body).toContain('- Nhận laptop\n  - Cài đặt VPN\n1. Đọc sổ tay công ty');
    expect(res.note.body).toContain('| Bước | Phụ trách \\| Ghi chú |\n| --- | --- |\n| 1 | HR |');
  });

  it('preserves outer paragraph text around nested DOCX text boxes and skips mc:Fallback duplicates', () => {
    const txbxXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
        <w:body>
          <w:p>
            <w:r><w:t xml:space="preserve">Before box </w:t></w:r>
            <w:r>
              <mc:AlternateContent>
                <mc:Choice Requires="wps">
                  <w:drawing><w:txbxContent><w:p><w:r><w:t>Callout content</w:t></w:r></w:p></w:txbxContent></w:drawing>
                </mc:Choice>
                <mc:Fallback>
                  <w:pict><w:txbxContent><w:p><w:r><w:t>Callout content</w:t></w:r></w:p></w:txbxContent></w:pict>
                </mc:Fallback>
              </mc:AlternateContent>
            </w:r>
            <w:r><w:t>after box</w:t></w:r>
          </w:p>
        </w:body>
      </w:document>`;
    const converted = convertDocxDocumentToMarkdown(txbxXml);
    expect(converted.ok).toBe(true);
    if (!converted.ok) return;
    expect(converted.markdown).toContain('Before box after box');
    expect(converted.markdown.match(/Callout content/g)).toHaveLength(1);
  });

  it('unpacks Notion ZIP: strips 32-hex IDs, maps folders to notebooks, rewrites .md links to [[Wikilinks]], converts CSV, and strips remote tracking images', async () => {
    const idA = '0123456789abcdef0123456789abcdef';
    const idB = 'fedcba9876543210fedcba9876543210';
    const idCsv = '11223344556677889900aabbccddeeff';
    const folderId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    const innerZip = buildZip([
      {
        name: `HR Handbook ${folderId}/Onboarding Guide ${idA}.md`,
        data: enc.encode(
          [
            '# Onboarding Guide',
            '',
            `See [Leave Policy](Leave%20Policy%20${idB}.md) and [External](https://ludy.vn).`,
            '![pixel](https://tracker.example/pixel.gif)',
            '<img src="https://tracker.example/open.png" alt="Team photo" />',
            '[Click](javascript:alert(1))',
            '```md',
            `[Not a link](Leave%20Policy%20${idB}.md)`,
            '```',
          ].join('\n'),
        ),
        method: 8,
      },
      {
        name: `HR Handbook ${folderId}/Leave Policy ${idB}.md`,
        data: enc.encode('---\ntags: [HR, Policy]\n---\nAnnual leave is 12 days.'),
        method: 8,
      },
      {
        name: `HR Handbook ${folderId}/Equipment ${idCsv}.csv`,
        data: enc.encode('Item,Owner\nMacBook,An\n'),
      },
      {
        name: `HR Handbook ${folderId}/Equipment ${idCsv}_all.csv`,
        data: enc.encode('Item,Owner\nMacBook,An\nMonitor,"Bình, IT"\n'),
      },
      {
        name: 'Root Overview a1b2c3d4e5f60718293a4b5c6d7e8f90.md',
        data: enc.encode(`Start with [Onboarding](HR%20Handbook%20${folderId}/Onboarding%20Guide%20${idA}.md).`),
      },
      {
        name: '__MACOSX/._junk.md',
        data: enc.encode('ignored'),
      },
      {
        name: `HR Handbook ${folderId}/diagram.png`,
        data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      },
    ]);

    // Wrap in outer Notion export ZIP to verify 1-level nested archive unwrap.
    const outerZip = buildZip([{ name: 'Export-12345678-aaaa-bbbb-cccc-1234567890ab.zip', data: innerZip, method: 0 }]);
    const res = await unpackNotionArchive(outerZip);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.sourceKind).toBe('notion_zip');
    expect(res.notes).toHaveLength(4); // 2 HR md + 1 deduplicated _all csv + 1 root md
    expect(res.convertedWikilinks).toBe(2);
    expect(res.strippedRemoteImages).toBe(2);
    expect(res.warnings).toEqual(
      expect.arrayContaining([
        { kind: 'skipped_assets', count: 1 },
        { kind: 'stripped_remote_images', count: 2 },
      ]),
    );

    const onboarding = res.notes.find((n) => n.title === 'Onboarding Guide');
    expect(onboarding?.notebookName).toBe('HR Handbook');
    expect(onboarding?.body).toContain('See [[Leave Policy]] and [External](https://ludy.vn).');
    expect(onboarding?.body).not.toContain('https://tracker.example');
    expect(onboarding?.body).toContain('[Image: Team photo]');
    expect(onboarding?.body).not.toContain('javascript:');
    expect(onboarding?.body).toContain(`[Not a link](Leave%20Policy%20${idB}.md)`);

    const leave = res.notes.find((n) => n.title === 'Leave Policy');
    expect(leave?.tags).toEqual(['hr', 'policy']);

    const equipment = res.notes.find((n) => n.title === 'Equipment');
    expect(equipment?.notebookName).toBe('HR Handbook');
    expect(equipment?.body).toContain('| Item | Owner |\n| --- | --- |\n| MacBook | An |\n| Monitor | Bình, IT |');

    const rootNote = res.notes.find((n) => n.title === 'Root Overview');
    expect(rootNote?.notebookName).toBeNull();
    expect(rootNote?.body).toContain('[[Onboarding Guide]]');
  });

  it('bounds Notion CSV tables to 200 rows and 30 columns and supports multi-file Markdown drops', async () => {
    const csvLines = ['ColA,ColB'];
    for (let i = 0; i < 205; i += 1) csvLines.push(`Row ${i},Val ${i}`);
    const converted = convertNotionCsvToTable(csvLines.join('\n'));
    expect(converted.truncated).toBe(true);
    expect(converted.rowCount).toBe(200);
    expect(converted.markdown).toContain('Table truncated');

    expect(stripNotionIdSuffix('Sales SOP 0123456789abcdef0123456789abcdef')).toBe('Sales SOP');

    const multi = await unpackImportedFiles([
      {
        name: 'index.md',
        relativePath: 'Sales Playbook/index.md',
        bytes: enc.encode('---\ntitle: Sales Index\ntags: [sales, sop]\n---\nRead [Pricing](./pricing.md).'),
      },
      {
        name: 'pricing.md',
        relativePath: 'Sales Playbook/pricing.md',
        bytes: enc.encode('# Pricing Rules\nTier 1 = 1,000,000 VND'),
      },
    ]);
    expect(multi.ok).toBe(true);
    if (!multi.ok) return;
    expect(multi.sourceKind).toBe('markdown');
    expect(multi.convertedWikilinks).toBe(1);
    expect(multi.notes[0]?.notebookName).toBe('Sales Playbook');
    expect(multi.notes[0]?.body).toContain('[[pricing]]');

    const single = normalizeImportedMarkdown('Hello world', 'Quick Note.txt');
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.note.title).toBe('Quick Note');
      expect(single.note.body).toBe('Hello world');
    }

    // Leading horizontal rule (`---`) with prose must not be dropped as YAML frontmatter.
    const hrDoc = normalizeImportedMarkdown('---\nFirst section prose here.\n---\nSecond section.', 'RuleDoc.md');
    expect(hrDoc.ok).toBe(true);
    if (hrDoc.ok) {
      expect(hrDoc.note.body).toContain('First section prose here.');
      expect(hrDoc.note.body).toContain('Second section.');
    }

    // Unparseable Date + unrecognized key:value lines keep full text intact instead of dropping lines.
    const meetingCard = normalizeImportedMarkdown(
      '---\nDate: Monday\nAttendees: An, Binh\nDecision: ship\n---\nAction items below.',
      'Meeting.md',
    );
    expect(meetingCard.ok).toBe(true);
    if (meetingCard.ok) {
      expect(meetingCard.note.body).toContain('Date: Monday');
      expect(meetingCard.note.body).toContain('Attendees: An, Binh');
      expect(meetingCard.note.body).toContain('Decision: ship');
      expect(meetingCard.note.body).toContain('Action items below.');
    }

    // Valid date + unrecognized key + orphan bullet list inside `---` block keeps the entire document intact.
    const proseBulletsCard = normalizeImportedMarkdown(
      '---\nDate: 2026-05-01\nAttendees: An\n- Budget approved\n---\nBody',
      'BoardNotes.md',
    );
    expect(proseBulletsCard.ok).toBe(true);
    if (proseBulletsCard.ok) {
      expect(proseBulletsCard.note.body).toContain('- Budget approved');
      expect(proseBulletsCard.note.body).toContain('Attendees: An');
      expect(proseBulletsCard.note.body).toContain('Body');
    }

    // Skipped binary assets > 5 MiB inside Notion ZIP do not block importing the Markdown notes.
    const bigPng = new Uint8Array(MAX_ENTRY_BYTES + 1024);
    const zipWithLargeMedia = buildZip([
      { name: 'Docs/Guide 0123456789abcdef0123456789abcdef.md', data: enc.encode('# Guide\nReady') },
      { name: 'Docs/large-banner.png', data: bigPng, method: 8 },
    ]);
    const mediaRes = await unpackNotionArchive(zipWithLargeMedia);
    expect(mediaRes.ok).toBe(true);
    if (mediaRes.ok) {
      expect(mediaRes.notes).toHaveLength(1);
      expect(mediaRes.warnings).toEqual(expect.arrayContaining([{ kind: 'skipped_assets', count: 1 }]));
    }

    // Retry option lock helper treats 4xx (except 408/429) as definite rejections and network/5xx as ambiguous.
    expect(isDefiniteClientRejection({ status: 422 })).toBe(true);
    expect(isDefiniteClientRejection({ status: 400 })).toBe(true);
    expect(isDefiniteClientRejection({ status: 408 })).toBe(false);
    expect(isDefiniteClientRejection({ status: 429 })).toBe(false);
    expect(isDefiniteClientRejection({ status: 502 })).toBe(false);
    expect(isDefiniteClientRejection(new Error('Failed to fetch'))).toBe(false);

    // Obsidian frontmatter with recognized + unrecognized keys extracts title/tags AND preserves extra metadata.
    const obsidianDoc = normalizeImportedMarkdown(
      '---\ntitle: Release Runbook\ntags: [ops, release]\nstatus: active\nowner: An\naliases:\n  - Runbook V1\n---\nFollow steps 1-3.',
      'Runbook.md',
    );
    expect(obsidianDoc.ok).toBe(true);
    if (obsidianDoc.ok) {
      expect(obsidianDoc.note.title).toBe('Release Runbook');
      expect(obsidianDoc.note.tags).toEqual(['ops', 'release']);
      expect(obsidianDoc.note.body).toContain('status: active');
      expect(obsidianDoc.note.body).toContain('owner: An');
      expect(obsidianDoc.note.body).toContain('Runbook V1');
      expect(obsidianDoc.note.body).toContain('Follow steps 1-3.');
    }

    // Wide CSV tables truncate cleanly before exceeding NOTE_BODY_MAX (100,000 chars) instead of failing the archive.
    const wideCsvRows = ['ColA,ColB'];
    for (let i = 0; i < 180; i += 1) {
      wideCsvRows.push(`"Row ${i} ${'x'.repeat(400)}","Val ${i} ${'y'.repeat(400)}"`);
    }
    const wideConverted = convertNotionCsvToTable(wideCsvRows.join('\n'));
    expect(wideConverted.truncated).toBe(true);
    expect(wideConverted.markdown.length).toBeLessThanOrEqual(100_000);

    // Links to titles containing brackets/pipes stay as Markdown links rather than producing broken [[wikilinks]].
    const bracketMulti = await unpackImportedFiles([
      {
        name: 'Index.md',
        bytes: enc.encode('Check [Draft Plan](./Q1%20%5BDraft%5D.md).'),
      },
      {
        name: 'Q1 [Draft].md',
        bytes: enc.encode('Draft details'),
      },
    ]);
    expect(bracketMulti.ok).toBe(true);
    if (bracketMulti.ok) {
      expect(bracketMulti.convertedWikilinks).toBe(0);
      expect(bracketMulti.notes[0]?.body).toContain('[Draft Plan](./Q1%20%5BDraft%5D.md)');
    }

    // Links to ambiguous duplicate titles across folders stay as Markdown links rather than pointing to the wrong page.
    const dupTitles = await unpackImportedFiles([
      { name: 'Index.md', relativePath: 'Index.md', bytes: enc.encode('See [HR Overview](HR/Overview.md).') },
      { name: 'Overview.md', relativePath: 'HR/Overview.md', bytes: enc.encode('HR') },
      { name: 'Overview.md', relativePath: 'Sales/Overview.md', bytes: enc.encode('Sales') },
    ]);
    expect(dupTitles.ok).toBe(true);
    if (dupTitles.ok) {
      expect(dupTitles.convertedWikilinks).toBe(0);
      expect(dupTitles.notes[0]?.body).toContain('[HR Overview](HR/Overview.md)');
    }
  });

  it('computes dry-run preview counts and chunks >200 notes cleanly', () => {
    const notes = Array.from({ length: 450 }, (_, i) => ({
      title: i === 0 ? 'Existing SOP' : `SOP ${i}`,
      body: `Body ${i}`,
      tags: i % 2 === 0 ? ['sop'] : ['hr'],
      notebookName: i < 225 ? 'Operations' : 'New Team',
      createdAt: null,
      updatedAt: null,
    }));
    const preview = buildArchiveDryRunPreview(
      {
        ok: true,
        sourceKind: 'notion_zip',
        notes,
        convertedWikilinks: 12,
        strippedRemoteImages: 3,
        warnings: [{ kind: 'stripped_remote_images', count: 3 }],
      },
      [{ id: 'nb-ops', name: 'Operations' }],
      [{ title: 'existing sop', notebookId: 'nb-ops' }],
    );
    expect(preview.notesCount).toBe(450);
    expect(preview.notebooksExisting).toEqual(['Operations']);
    expect(preview.notebooksNew).toEqual(['New Team']);
    expect(preview.duplicateTitles).toBe(1);
    expect(preview.convertedWikilinks).toBe(12);
    expect(preview.strippedRemoteImages).toBe(3);
    expect(preview.tagsCount).toBe(2);
    expect(preview.batchCount).toBe(3);

    const chunks = chunkImportNotes(notes);
    expect(chunks.map((c) => c.length)).toEqual([200, 200, 50]);

    // Byte-aware chunking keeps large multibyte Vietnamese notes well under the 1 MiB RPC body limit.
    const largeVnNotes = Array.from({ length: 12 }, (_, i) => ({
      title: `Quy trình vận hành doanh nghiệp số ${i}`,
      body: 'Đoạn văn bản tiếng Việt có dấu đầy đủ để kiểm tra kích thước UTF-8. '.repeat(1400),
      tags: ['quy-trình'],
      notebookName: 'Sổ tay vận hành',
      createdAt: null,
      updatedAt: null,
    }));
    const vnChunks = chunkImportNotes(largeVnNotes);
    expect(vnChunks.length).toBeGreaterThan(1);
    for (const chunk of vnChunks) {
      const serializedBytes = enc.encode(JSON.stringify({ sourceKind: 'markdown', notes: chunk })).byteLength;
      expect(serializedBytes).toBeLessThanOrEqual(MAX_IMPORT_BATCH_BYTES + 2048);
      expect(serializedBytes).toBeLessThan(1024 * 1024);
    }

    // Stable per-batch idempotency keys reuse keys across retries and regenerate when options/files change.
    let seq = 0;
    const makeKey = () => `key-${++seq}`;
    const firstTry = resolveStableBatchKeys(null, 'org:1:auto:false:false', 2, makeKey);
    const retryAfterBatch2Fail = resolveStableBatchKeys(firstTry, 'org:1:auto:false:false', 2, makeKey);
    expect(retryAfterBatch2Fail.keys).toEqual(['key-1', 'key-2']);
    const optionsChanged = resolveStableBatchKeys(retryAfterBatch2Fail, 'org:1:auto:false:true', 2, makeKey);
    expect(optionsChanged.keys).toEqual(['key-3', 'key-4']);
  });

  it('resumes from batch 2 without re-importing batch 1 when batch 2 fails and target notebook changes, and reports mid-import org switch', async () => {
    const bigNotes = Array.from({ length: 10 }, (_, i) => ({
      title: `Batch Note ${i}`,
      body: 'Đoạn văn bản dài để chia thành 2 lượt tải lên. '.repeat(2000),
      tags: [],
      notebookName: `Folder ${i}`,
      createdAt: null,
      updatedAt: null,
    }));
    const unpacked = {
      ok: true as const,
      sourceKind: 'notion_zip' as const,
      notes: bigNotes,
      convertedWikilinks: 0,
      strippedRemoteImages: 0,
      warnings: [],
    };
    const chunks = chunkImportNotes(bigNotes);
    expect(chunks.length).toBeGreaterThanOrEqual(2);

    const resumeState = createEmptyResumeState();
    const sentPayloads: Array<{ targetNotebookId: string | null | undefined; count: number; key: string | undefined }> = [];
    let shouldFailSecond = true;

    await expect(
      runChunkedArchiveImport({
        unpacked,
        targetNotebookId: null,
        ignoreFileNotebooks: false,
        skipDuplicates: false,
        batchKeys: ['k1', 'k2', 'k3'],
        resumeState,
        isContextActive: () => true,
        sendBatch: async (payload) => {
          sentPayloads.push({ targetNotebookId: payload.targetNotebookId, count: payload.notes.length, key: payload.idempotencyKey });
          if (sentPayloads.length === 2 && shouldFailSecond) {
            shouldFailSecond = false;
            throw new Error('NOTEBOOK_LIMIT_REACHED');
          }
          return {
            sourceKind: payload.sourceKind,
            importedNotes: payload.notes.length,
            createdNotebooks: 1,
            reusedNotebooks: 0,
            skippedDuplicates: 0,
            noteIds: payload.notes.map((_, idx) => `id-${sentPayloads.length}-${idx}`),
            notebookIds: ['nb-1'],
          };
        },
      }),
    ).rejects.toThrow('NOTEBOOK_LIMIT_REACHED');

    expect(resumeState.nextChunkIndex).toBe(1);
    expect(resumeState.importedNotes).toBe(chunks[0]!.length);

    // User switches targetNotebookId to an existing notebook and retries: batch 1 is NOT re-sent!
    const resumed = await runChunkedArchiveImport({
      unpacked,
      targetNotebookId: 'nb-existing',
      ignoreFileNotebooks: false,
      skipDuplicates: false,
      batchKeys: ['k1-new', 'k2-new', 'k3-new'],
      resumeState,
      isContextActive: () => true,
      sendBatch: async (payload) => {
        sentPayloads.push({ targetNotebookId: payload.targetNotebookId, count: payload.notes.length, key: payload.idempotencyKey });
        return {
          sourceKind: payload.sourceKind,
          importedNotes: payload.notes.length,
          createdNotebooks: 0,
          reusedNotebooks: 1,
          skippedDuplicates: 0,
          noteIds: payload.notes.map((_, idx) => `id-resumed-${sentPayloads.length}-${idx}`),
          notebookIds: ['nb-existing'],
        };
      },
    });

    expect(resumed.abortedByOrgSwitch).toBe(false);
    expect(resumed.result.importedNotes).toBe(bigNotes.length);
    // Batch 1 ran once with targetNotebookId=null, batch 2 failed once, then resumed batches ran with nb-existing (never re-sending batch 1).
    expect(sentPayloads.filter((p) => p.targetNotebookId === null)).toHaveLength(2);
    expect(sentPayloads.filter((p) => p.targetNotebookId === 'nb-existing').map((p) => p.key)).toEqual(
      ['k2-new', 'k3-new'].slice(0, chunks.length - 1),
    );

    // Mid-import org switch sets abortedByOrgSwitch=true and preserves committed count.
    const switchState = createEmptyResumeState();
    let active = true;
    const aborted = await runChunkedArchiveImport({
      unpacked,
      targetNotebookId: null,
      ignoreFileNotebooks: false,
      skipDuplicates: false,
      batchKeys: ['s1', 's2', 's3'],
      resumeState: switchState,
      isContextActive: () => active,
      sendBatch: async (payload) => {
        active = false;
        return {
          sourceKind: payload.sourceKind,
          importedNotes: payload.notes.length,
          createdNotebooks: 0,
          reusedNotebooks: 0,
          skippedDuplicates: 0,
          noteIds: ['n1'],
          notebookIds: [],
        };
      },
    });
    expect(aborted.abortedByOrgSwitch).toBe(true);
    expect(aborted.result.importedNotes).toBe(chunks[0]!.length);
  });

  it('satisfies Gate T12 banned-parser checks and VI/EN i18n parity with zero em dashes', () => {
    const bannedPatterns = [
      /\b(?:class|function\*?)\s+(?:\w*(?:xml|sax|pdf|mime|html|multipart|formdata|mail|eml)\w*(?:parser|reader|tokeni[sz]er)|parse_?(?:xml|pdf|mime(?!type)|html|mail|eml|multipart)\w*)\b/i,
      /\b(?:const|let|var)\s+parse_?(?:xml|pdf|mime(?!type)|html|mail|eml|multipart)\w*\s*=/i,
      /^\s*(?:async\s+)?parse_?(?:xml|pdf|mime(?!type)|html|mail|eml|multipart)\w*\s*\([^)]*\)\s*\{/im,
      /\bnew\s+DOMParser\b|\.parseFromString\s*\(/,
      /\bstartxref\b/,
    ];
    for (const relPath of [
      '../src/lib/note-archive-import.ts',
      '../src/components/notes/note-archive-import-dialog.tsx',
      '../../../modules/notes/src/imports.ts',
    ]) {
      const source = readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8');
      for (const re of bannedPatterns) {
        expect(re.exec(source), `${relPath} matched ${re}`).toBeNull();
      }
      expect(source, `${relPath} em dash`).not.toContain('\u2014');
    }

    const viKeys = Object.keys(viMessages.notes.archiveImport).sort();
    const enKeys = Object.keys(enMessages.notes.archiveImport).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viMessages.commands.notes.note.import_markdown).toBeTruthy();
    expect(enMessages.commands.notes.note.import_markdown).toBeTruthy();
    for (const key of viKeys) {
      const viVal = (viMessages.notes.archiveImport as Record<string, string>)[key] ?? '';
      const enVal = (enMessages.notes.archiveImport as Record<string, string>)[key] ?? '';
      expect(viVal, `vi:${key}`).not.toContain('\u2014');
      expect(enVal, `en:${key}`).not.toContain('\u2014');
    }
    expect(MAX_TOTAL_INFLATED_BYTES).toBe(40 * 1024 * 1024);
  });
});
