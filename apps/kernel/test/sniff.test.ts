import { describe, expect, it } from 'vitest';
import { isCsvName, safeFilename, sniffType } from '../src/sniff.ts';
const bytes = (...values: number[]) => new Uint8Array(values);
const text = (value: string) => new TextEncoder().encode(value);

describe('upload type detection', () => {
  it('recognises the accepted formats by content', () => {
    expect(sniffType(text('%PDF-1.7\n'))).toBe('application/pdf');
    expect(sniffType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe('image/png');
    expect(sniffType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
    expect(sniffType(text('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffType(new Uint8Array([0xef, 0xbb, 0xbf, ...text('\n  <?xml version="1.0"?><HDon/>')]))).toBe('application/xml');
    // A ZIP of documents (bulk intake, #314), empty or not; an Office file is a ZIP too, refused when it is opened.
    expect(sniffType(text('PK\x03\x04\x14\0'))).toBe('application/zip');
    expect(sniffType(text('PK\x05\x06'))).toBe('application/zip');
  });

  it('recognises CSV text by its content: two table lines with a delimiter, no control characters (#2142)', () => {
    expect(sniffType(text('Ngày giao dịch,Diễn giải,Ghi có\r\n01/09/2026,Thu tiền,100000\r\n'))).toBe('text/csv');
    expect(sniffType(new Uint8Array([0xef, 0xbb, 0xbf, ...text('Date;Amount;Ref\n01/09/2026;100000;FT1\n')]))).toBe('text/csv');
    // UTF-16 with its byte order mark, as Excel saves "Unicode text".
    const utf16 = new Uint8Array([0xff, 0xfe, ...[...'Date\tAmount\tRef\n01/09/2026\t100000\tFT1\n'].flatMap((c) => [c.charCodeAt(0), 0])]);
    expect(sniffType(utf16)).toBe('text/csv');
    // A statement as banks write it: a title and the account above the table, which have no delimiter.
    expect(
      sniffType(text('SAO KÊ TÀI KHOẢN\r\nSố tài khoản: 19880001234\r\n\r\nNgày giao dịch,Diễn giải,Ghi nợ,Ghi có,Số dư\r\n01/09/2026,Thu tiền hàng,,2000000,12000000\r\n')),
    ).toBe('text/csv');
    // A long preamble above the table does not hide it.
    const preamble = `${'Thông tin khách hàng và kỳ sao kê\n'.repeat(300)}Ngày,Số tiền\n01/09/2026,1500000\n`;
    expect(sniffType(text(preamble))).toBe('text/csv');
    // Prose, a single line, and binary bytes are no CSV.
    expect(sniffType(text('Xin chào\nĐây là một thư\n'))).toBeNull();
    expect(sniffType(text('a,b,c\n'))).toBeNull();
    // A statement with two columns, a date and an amount, under a title and an account line.
    expect(sniffType(text('Số tài khoản: 19880001234\nNgày,Số tiền\n01/09/2026,1500000\n'))).toBe('text/csv');
    expect(sniffType(bytes(0x61, 0x2c, 0x62, 0x0a, 0x01, 0x2c, 0x02, 0x0a))).toBeNull();
    expect(isCsvName('Sao-ke.CSV')).toBe(true);
    expect(isCsvName('sao-ke.csv.exe')).toBe(false);
    expect(safeFilename('sao-ke.txt', 'text/csv')).toBe('sao-ke.csv');
  });

  it('refuses HTML, XHTML, SVG and script markup instead of misclassifying it as XML or CSV (#14157)', () => {
    expect(sniffType(text('<!DOCTYPE html><html><body><p>a,b</p><p>c,d</p></body></html>'))).toBeNull();
    expect(sniffType(text('  <!doctype html>\n<html><body>Invoice</body></html>'))).toBeNull();
    expect(sniffType(text('<html><body><p>1,2</p><p>3,4</p></body></html>'))).toBeNull();
    expect(sniffType(new Uint8Array([0xef, 0xbb, 0xbf, ...text('<?xml version="1.0"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"/>')]))).toBeNull();
    expect(sniffType(text('<?xml version="1.0" encoding="UTF-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml"><body/></html>'))).toBeNull();
    expect(sniffType(text('<!-- comment -->\n<!DOCTYPE html>\n<html></html>'))).toBeNull();
    expect(sniffType(text('<!--><html></html>'))).toBeNull();
    expect(sniffType(text('<!---><html></html>'))).toBeNull();
    expect(sniffType(text('<!-- comment --!><html></html>'))).toBeNull();
    expect(sniffType(text('<!-- a --!><html></html><!-- b -->'))).toBeNull();
    expect(sniffType(text('<!-- a --> <!-- b --!> <!doctype html>'))).toBeNull();
    expect(sniffType(text('<!----!><html></html>'))).toBeNull();
    expect(sniffType(text('<!-- a ---!><svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffType(text('<!-- --!><?xml version="1.0"?><svg/>'))).toBeNull();
    expect(sniffType(text('<!-- comment --!><script>alert(1)</script>'))).toBeNull();
    expect(sniffType(text(`${'<!----!>'.repeat(5000)}<html></html>`))).toBeNull();
    expect(sniffType(text('<!-- a --!><HDon/>'))).toBe('application/xml');
    expect(sniffType(text('<!---!><html></html>'))).toBe('application/xml');
    expect(sniffType(text('<svg xmlns="http://www.w3.org/2000/svg"><text>x</text></svg>'))).toBeNull();
    expect(sniffType(text('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffType(text('<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg/>'))).toBeNull();
    expect(sniffType(text('<xhtml:html xmlns:xhtml="http://www.w3.org/1999/xhtml"/>'))).toBeNull();
    expect(sniffType(text('<svg:svg xmlns:svg="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffType(text('<script>alert(1)</script>'))).toBeNull();
    // Legitimate XML without an <?xml declaration and with processing instructions or comments stays XML.
    expect(sniffType(text('<HDon><DLHDon/></HDon>'))).toBe('application/xml');
    expect(sniffType(text('<!-- header -->\n<?xml-stylesheet type="text/xsl" href="invoice.xsl"?>\n<HDon/>'))).toBe('application/xml');
    expect(sniffType(text('<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?><Workbook/>'))).toBe('application/xml');
    expect(sniffType(text('<!DOCTYPE HDon [<!ELEMENT HDon EMPTY>]><HDon/>'))).toBe('application/xml');
    // Unclosed 64 KiB comment, processing instruction, or DOCTYPE fails closed instead of returning application/xml (#14282).
    const pad64k = 'a'.repeat(64 * 1024);
    expect(sniffType(text(`<!--${pad64k}--><html></html>`))).toBeNull();
    expect(sniffType(text(`<!--${'a'.repeat(64 * 1024 - 4)}`))).toBeNull();
    expect(sniffType(text(`<?xml version="1.0" ${pad64k}?><html></html>`))).toBeNull();
    expect(sniffType(text(`<!DOCTYPE foo [${pad64k}]><html></html>`))).toBeNull();
    expect(sniffType(text(`<!DOCTYPE foo [${pad64k}]><HDon/>`))).toBeNull();
    expect(sniffType(text(`<!DOCTYPE foo "${pad64k}"><html></html>`))).toBeNull();
    expect(sniffType(text(`<!DOCTYPE foo [<!--${pad64k}-->]><html></html>`))).toBeNull();
    expect(sniffType(text(`<!DOCTYPE ${' '.repeat(120)}html>`))).toBeNull();
    expect(sniffType(text('<!DOCTYPE foo [<!ENTITY x "y">]><script>alert(1)</script>'))).toBeNull();
    // Constructs closing right at or straddling the 64 KiB cap fail closed (#14282).
    expect(sniffType(text(`<!--${'a'.repeat(64 * 1024 - 7)}--><html></html>`))).toBeNull();
    expect(sniffType(text(`<?${'a'.repeat(64 * 1024 - 4)}?><html></html>`))).toBeNull();
    expect(sniffType(text(`<!DOCTYPE a [${'a'.repeat(64 * 1024 - 15)}]><html></html>`))).toBeNull();
    for (const token of ['<svg xmlns="http://www.w3.org/2000/svg"/>', '<html></html>', '<!DOCTYPE html><html></html>']) {
      for (let keep = 1; keep < 16 && keep <= token.length; keep += 1) {
        const prefixLen = 64 * 1024 - keep - 7;
        expect(sniffType(text(`<!--${'a'.repeat(prefixLen)}-->${token}`))).toBeNull();
      }
    }
    // Unclosed DOCTYPE under 64 KiB and PI containing quotes inside DOCTYPE internal subset fail closed (#14282).
    expect(sniffType(text('<!DOCTYPE foo [<!ENTITY x "y"'))).toBeNull();
    expect(sniffType(text("<!DOCTYPE x [<?p '?>]><svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>"))).toBeNull();
    expect(sniffType(text("<!DOCTYPE foo [<?pi ' ?>]><script>alert(1)</script>"))).toBeNull();
    expect(sniffType(text(`<!-- ok --><HDon>${pad64k}</HDon>`))).toBe('application/xml');
  });

  it('refuses anything else, whatever its name or declared type', () => {
    expect(sniffType(text('MZ\x90\0'))).toBeNull();
    expect(sniffType(text('Rar!\x1a\x07\0'))).toBeNull();
    expect(sniffType(new Uint8Array())).toBeNull();
  });

  it('forces the extension of the detected type', () => {
    expect(safeFilename('hoa-don.exe', 'application/pdf')).toBe('hoa-don.pdf');
    expect(safeFilename('../../etc/passwd', 'application/xml')).toBe('.._.._etc_passwd.xml');
    expect(safeFilename('', 'image/png')).toBe('tep.png');
    expect(safeFilename('thang-10.ZIP', 'application/zip')).toBe('thang-10.zip');
  });
});
