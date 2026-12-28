// The parsers. Runs only inside a parser process started by sandbox.ts: no network, no file writes, no child
// processes, no environment and a capped heap. Every answer is checked against the shared contract before it
// leaves, so the worker never sees a shape it does not expect.
import PostalMime from 'postal-mime';
import type { Address } from 'postal-mime';
import { DocxMergeToPdfInputError, EXTRACT_LIMITS, MarketplaceColumnsInputError, PdfEmbedCmsInputError, PdfSealInputError, PdfTransformInputError, zExtractSuccess, type ExtractFailure, type ExtractKind, type ExtractResponse, type ExtractSuccess } from '@ludy/extract-contract';
import { embedPdfCms } from './cms.ts';
import { DsnError, readDsn } from './dsn.ts';
import { MailMimeError, readMailMime } from './mail-mime.ts';
import { DocxError, readDocxText } from './docx-text.ts';
import { readCsvText, readXlsxText } from './xlsx-text.ts';
import { XlsxError } from './xlsx.ts';
import { convertDocxToPdf, mergeDocxToPdf } from './docx-to-pdf.ts';
import { EInvoiceParseError, parseEInvoiceXml } from './einvoice-xml.ts';
import { HtmlMetaError, htmlText, readHtmlMeta } from './html-meta.ts';
import { FeedError, readFeed } from './feed.ts';
import { PortalListError, readPortalList } from './portal-list.ts';
import { ArchiveError, readZip } from './zip.ts';
import { readBankStatement } from './bank-statement.ts';
import { readMarketplaceColumns } from './marketplace-columns.ts';
import { readMarketplaceIncome } from './marketplace-income.ts';
import { readMarketplaceOrders } from './marketplace-orders.ts';
import { HrIdOcrError, readHrIdOcrDocument } from './id-ocr.ts';
import { ImageVisionError, prepareImageForVision } from './image-vision.ts';
import { MisaCatalogError, readMisaCatalog } from './misa-catalog.ts';
import { ClosingDossierPdfError, renderClosingDossierPdf } from './closing-dossier-pdf.ts';
import { HrReceiptOcrError, readHrReceiptOcrDocument } from './receipt-ocr.ts';
import { extractPageDeterministicTags, parseDeterministicTagToken } from './pdf-tags.ts';
import { extractPdfPagesText } from './pdf-pages-text.ts';
import { PptxError, readPptxPagesText } from './pptx-pages-text.ts';
import { transformPdfPages } from './pdf-prep.ts';
import { PdfSignError, inspectPdf, sealPdf } from './seal.ts';

export { extractPageDeterministicTags, parseDeterministicTagToken };

const MiB = 1024 * 1024;

export function failure(code: ExtractFailure['code'], message: string): ExtractFailure {
  return { ok: false, code, message: message.slice(0, EXTRACT_LIMITS.maxErrorChars) };
}

function cap(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value.slice(0, EXTRACT_LIMITS.maxStringChars);
}

const PDF_PASSWORD_MESSAGE = 'Tệp PDF có mật khẩu bảo vệ';

function isPdfPasswordError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: unknown; message?: unknown };
  if (err.name === 'PasswordException') return true;
  return typeof err.message === 'string' && /password|encrypted/i.test(err.message);
}

async function pdfText(bytes: Uint8Array): Promise<ExtractSuccess> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  // Never let pdf.js evaluate code from the document; the process also refuses code generation from strings.
  const pdf = await getDocumentProxy(bytes, { isEvalSupported: false } as Parameters<typeof getDocumentProxy>[1]);
  const { text, totalPages } = await extractText(pdf, { mergePages: true });
  const joined = Array.isArray(text) ? text.join('\n') : text;
  return { ok: true, kind: 'pdf_text', text: joined.slice(0, EXTRACT_LIMITS.maxTextChars), pages: totalPages };
}

function addressOf(address: Address | undefined): string | null {
  return address && typeof address.address === 'string' && address.address !== '' ? address.address : null;
}

// The Message-IDs a header names, "<id>" each: References holds a list, In-Reply-To one or more. Anything that is not an angle-bracketed id is
// dropped, so a header cannot smuggle text through; at most maxMailRefs, the last ones (the nearest ancestors) kept.
function messageIds(value: string | undefined): string[] {
  if (!value) return [];
  const found = value.match(/<[^<>\s]{1,300}>/g) ?? [];
  return [...new Set(found)].slice(-EXTRACT_LIMITS.maxMailRefs);
}

const AUTO_REPLY_HEADER_NAMES = new Set(['auto-submitted', 'precedence', 'x-auto-response-suppress']);
const AUTO_REPLY_HEADERS_MAX = 12;
const AUTO_REPLY_HEADER_VALUE_MAX = 120;

// Bounded auto-reply / suppression headers (#9691) forwarded to conversation intake so Dy bundle staging
// suppresses auto-replies (Auto-Submitted, Precedence, X-Auto-Response-Suppress) without dropping valid Inbox mail.
function autoReplyHeadersOf(
  headers: ReadonlyArray<{ key: string; value: string }>,
): Array<{ key: 'auto-submitted' | 'precedence' | 'x-auto-response-suppress'; value: string }> {
  const out: Array<{ key: 'auto-submitted' | 'precedence' | 'x-auto-response-suppress'; value: string }> = [];
  for (const h of headers) {
    const key = h.key.toLowerCase();
    if (!AUTO_REPLY_HEADER_NAMES.has(key)) continue;
    // oxlint-disable-next-line no-control-regex
    const value = h.value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, AUTO_REPLY_HEADER_VALUE_MAX);
    if (!value) continue;
    out.push({ key: key as 'auto-submitted' | 'precedence' | 'x-auto-response-suppress', value });
    if (out.length >= AUTO_REPLY_HEADERS_MAX) break;
  }
  return out;
}

// A bulk, list or auto-generated mail (RFC 3834 and the usual markers): the Inbox opens no conversation for it and never answers it.
function isAutomated(headers: ReadonlyArray<{ key: string; value: string }>): boolean {
  // Every header of the name counts, not the first only: a mail that starts "Auto-Submitted: no" and later carries "auto-replied" is automated.
  const values = (name: string): string[] => headers.filter((h) => h.key.toLowerCase() === name).map((h) => h.value.trim().toLowerCase());
  if (values('auto-submitted').some((value) => value !== 'no')) return true;
  // A value may carry a comment: "bulk (mailer)".
  if (values('precedence').some((value) => ['bulk', 'junk', 'list', 'auto_reply'].includes(value.replace(/\([^()]*\)/g, '').trim()))) return true;
  return ['list-id', 'list-unsubscribe', 'x-autoreply', 'x-autorespond'].some((name) => values(name).length > 0);
}

// Whether the From header (or more than one of them) names more than one mailbox: the parser reads the first one, a mailer reads them all, so the Inbox
// does not take such a mail for one customer's. A comma inside quotes, angle brackets or a comment does not count.
function multipleFrom(headers: ReadonlyArray<{ key: string; value: string }>): boolean {
  const from = headers.filter((h) => h.key.toLowerCase() === 'from');
  if (from.length > 1) return true;
  const value = from[0]?.value ?? '';
  let quoted = false;
  let angle = false;
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string;
    if (ch === '\\') i++;
    else if (depth > 0) depth += ch === '(' ? 1 : ch === ')' ? -1 : 0;
    else if (quoted) quoted = ch !== '"';
    else if (ch === '"') quoted = true;
    else if (ch === '(') depth = 1;
    else if (ch === '<') angle = true;
    else if (ch === '>') angle = false;
    else if ((ch === ',' || ch === ';') && !angle) return true;
  }
  return false;
}

// The Authentication-Results headers, topmost first (a receiving server adds its own on top) and unfolded; at most maxAuthResults. A header longer than
// maxAuthResultChars is never cut (a cut can turn "header.d=victim.test.evil.test" into "header.d=victim.test" and make a failure read as a pass): it is
// kept as its authserv-id and "none", so it still stands in its place in the order and vouches for nothing.
function authResultsOf(headers: ReadonlyArray<{ key: string; value: string }>): string[] {
  return headers
    .filter((h) => h.key.toLowerCase() === 'authentication-results')
    .slice(0, EXTRACT_LIMITS.maxAuthResults)
    .map((h) => {
      const value = h.value.replace(/\s+/g, ' ').trim();
      if (value.length <= EXTRACT_LIMITS.maxAuthResultChars) return value;
      return `${(value.split(/[;\s]/)[0] ?? '').slice(0, 255)}; none`;
    });
}

function sentAtOf(date: string | undefined): string | null {
  if (!date) return null;
  const time = Date.parse(date);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function base64Of(content: ArrayBuffer | Uint8Array | string, encoding: string | undefined): string {
  if (typeof content === 'string') return encoding === 'base64' ? content : Buffer.from(content, 'utf8').toString('base64');
  return Buffer.from(content instanceof Uint8Array ? content : new Uint8Array(content)).toString('base64');
}

// A mail's text (#779): its text/plain part, else its HTML reduced to text, at most maxMailTextChars; null when it has
// none. Control characters are dropped and blank lines collapse to one, so the text stays readable.
function mailText(text: string | undefined, html: string | undefined): string | null {
  const max = EXTRACT_LIMITS.maxMailTextChars;
  if (text && text.trim()) {
    const lines = text
      .replace(/\r\n?/g, '\n')
      // oxlint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd());
    const kept = lines.filter((line, i) => line !== '' || (i > 0 && lines[i - 1] !== '')).join('\n').trim();
    // Cut in UTF-16 units, never inside a surrogate pair: within the contract's length and the column's characters.
    const end = kept.length > max && kept.charCodeAt(max - 1) >= 0xd800 && kept.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max;
    if (kept) return kept.slice(0, end).trim() || null;
  }
  return html ? htmlText(html, max) : null;
}

async function mime(bytes: Uint8Array): Promise<ExtractSuccess> {
  const email = await PostalMime.parse(bytes, {
    attachmentEncoding: 'base64',
    maxNestingDepth: 32,
    maxHeadersSize: 1 * MiB,
    maxPartCount: 1000,
  });
  const autoReplyHeaders = autoReplyHeadersOf(email.headers);
  return {
    ok: true,
    kind: 'mime',
    email: {
      messageId: cap(email.messageId),
      from: cap(addressOf(email.from)),
      subject: cap(email.subject),
      text: mailText(email.text, email.html),
      deliveredTo: cap(email.deliveredTo),
      to: (email.to ?? [])
        .map(addressOf)
        .filter((a): a is string => a !== null)
        .slice(0, EXTRACT_LIMITS.maxRecipients)
        .map((a) => a.slice(0, EXTRACT_LIMITS.maxStringChars)),
      // Only the first parts are returned, as the worker has always read them.
      attachments: email.attachments.slice(0, EXTRACT_LIMITS.maxAttachments).map((a) => ({
        filename: cap(a.filename),
        content: base64Of(a.content, a.encoding),
      })),
      fromName: cap(email.from?.name?.trim() || null),
      sentAt: sentAtOf(email.date),
      inReplyTo: cap(messageIds(email.inReplyTo)[0] ?? null),
      // References, then every id In-Reply-To names (the nearest ancestors come last and are the ones kept when the list is cut).
      references: messageIds(`${email.references ?? ''} ${email.inReplyTo ?? ''}`),
      automated: isAutomated(email.headers),
      multipleFrom: multipleFrom(email.headers),
      authResults: authResultsOf(email.headers),
      ...(autoReplyHeaders.length > 0 ? { autoReplyHeaders } : {}),
    },
  };
}

// A bounce report (#539): the same MIME reader, then the delivery-status part.
async function dsn(bytes: Uint8Array): Promise<ExtractSuccess> {
  const email = await PostalMime.parse(bytes, { attachmentEncoding: 'base64', maxNestingDepth: 32, maxHeadersSize: 1 * MiB, maxPartCount: 1000 });
  return { ok: true, kind: 'dsn', report: readDsn(email) };
}

async function parseKind(kind: ExtractKind, bytes: Uint8Array): Promise<ExtractSuccess> {
  switch (kind) {
    case 'einvoice_xml':
      // fast-xml-parser decoding the predefined XML entities and character references (and HTML names, see its options);
      // DOCTYPE and ENTITY are refused before parsing, so no entity can be declared.
      return { ok: true, kind, invoice: { ...parseEInvoiceXml(bytes), source: 'einvoice_xml' } };
    case 'pdf_text':
      return pdfText(bytes);
    case 'pdf_pages_text': {
      const extracted = await extractPdfPagesText(bytes);
      return { ok: true, kind, totalPages: extracted.totalPages, pages: extracted.pages };
    }
    case 'docx_text':
      return { ok: true, kind, text: readDocxText(bytes) };
    case 'xlsx_text': {
      const sheetText = readXlsxText(bytes);
      return {
        ok: true,
        kind,
        text: sheetText.text,
        sheets: sheetText.sheets,
        ...(sheetText.truncated ? { truncated: true } : {}),
      };
    }
    case 'csv_text': {
      const csvText = readCsvText(bytes);
      return {
        ok: true,
        kind,
        text: csvText.text,
        sheets: csvText.sheets,
        ...(csvText.truncated ? { truncated: true } : {}),
      };
    }
    case 'pptx_pages_text': {
      // A partner's .pptx deck (#9552): each slide's text and speaker notes, numbered as the deck shows them.
      const deck = readPptxPagesText(bytes);
      return { ok: true, kind, totalPages: deck.totalPages, pages: deck.pages };
    }
    case 'docx_to_pdf':
      return convertDocxToPdf(bytes);
    case 'docx_merge_to_pdf':
      return mergeDocxToPdf(bytes);
    case 'pdf_inspect':
      return inspectPdf(bytes);
    case 'pdf_transform':
      return transformPdfPages(bytes);
    case 'pdf_seal':
      return sealPdf(bytes);
    case 'pdf_embed_cms':
      return embedPdfCms(bytes);
    case 'mime':
      return mime(bytes);
    case 'mail_mime':
      // Full Ludy Mail RFC 5322 MIME parsing and allowlist HTML pre-sanitization (#13416).
      return { ok: true, kind, message: await readMailMime(bytes) };
    case 'zip':
      // The entries come back as bytes; the worker sniffs and files each one, and each document is then read alone.
      return { ok: true, kind, archive: readZip(bytes) };
    case 'portal_invoice_list':
      // The tax portal's purchase list (#465): the first sheet of an .xlsx, read into checked rows.
      return { ok: true, kind, list: readPortalList(bytes) };
    case 'dsn':
      return dsn(bytes);
    case 'html_meta':
      // A web page's head, for a link preview (#641).
      return { ok: true, kind, page: readHtmlMeta(bytes) };
    case 'feed':
      // A blog's RSS or Atom feed, for Social drafts (#708).
      return { ok: true, kind, feed: readFeed(bytes) };
    case 'bank_statement':
      // A bank's statement (#2142): .xlsx or CSV, the lines read by the browser import's header detection.
      return { ok: true, kind, statement: readBankStatement(bytes) };
    case 'marketplace_orders':
      // A Shopee, TikTok Shop or Lazada order report (#2515): .xlsx or CSV, read through the platform's profile; only the allow-listed columns come back.
      return { ok: true, kind, orders: readMarketplaceOrders(bytes) };
    case 'marketplace_income':
      // A Shopee or TikTok Shop income report (#2516): .xlsx or CSV, the per-order table found on one of the first sheets and read through the platform's profile; only the allow-listed columns come back.
      return { ok: true, kind, income: readMarketplaceIncome(bytes) };
    case 'marketplace_columns':
      // A report no platform profile fits (#4035): the masked sheet for the column proposal, or the check of a confirmed mapping on the real file; the request is a JSON envelope.
      return { ok: true, kind, columns: readMarketplaceColumns(bytes) };
    case 'hr_id_ocr':
      // PDPL-safe offline CCCD/BHXH text/QR extraction (#5381 Stage 7D): memory-only, zero disk/network persistence.
      return readHrIdOcrDocument(bytes);
    case 'hr_receipt_ocr':
      // Sandboxed offline business trip receipt/invoice extraction (#5420 Stage 8A): memory-only, zero disk/network persistence.
      return readHrReceiptOcrDocument(bytes);
    case 'image_vision':
      // An image for a vision model, without its metadata (#13114 Phase 2): memory-only.
      return prepareImageForVision(bytes);
    case 'misa_catalog':
      // MISA 5-catalog .xlsx parser inside sandbox after ZIP-bomb/XXE and O(n) row normalization (#13401).
      return readMisaCatalog(bytes);
    case 'closing_dossier_pdf':
      // Deterministic Vietnamese monthly closing PDF dossier using bundled Be Vietnam Pro (#13401).
      return renderClosingDossierPdf(bytes);
  }
}

const UNREADABLE: Record<ExtractKind, string> = {
  einvoice_xml: 'Không đọc được XML hóa đơn điện tử',
  pdf_text: 'Không đọc được tệp PDF',
  pdf_pages_text: 'Không trích xuất được nội dung từng trang PDF',
  docx_text: 'Không đọc được tệp Word (.docx)',
  xlsx_text: 'Không đọc được tệp Excel (.xlsx)',
  csv_text: 'Không đọc được tệp CSV (.csv)',
  pptx_pages_text: 'Không đọc được tệp PowerPoint (.pptx)',
  docx_to_pdf: 'Không chuyển được tệp Word (.docx) sang PDF',
  docx_merge_to_pdf: 'Không trộn biến và chuyển tệp Word (.docx) sang PDF',
  pdf_inspect: 'Không kiểm tra được tệp PDF',
  pdf_transform: 'Không chỉnh sửa được trang của tệp PDF',
  pdf_seal: 'Không đóng dấu được tệp PDF',
  pdf_embed_cms: 'Không nhúng được chữ ký số CMS vào tệp PDF',
  mime: 'Không đọc được thư điện tử',
  mail_mime: 'Không đọc được nội dung thư điện tử',
  zip: 'Không mở được tệp ZIP',
  portal_invoice_list: 'Không đọc được danh sách hóa đơn từ cổng thuế',
  dsn: 'Không đọc được báo cáo trạng thái gửi thư',
  html_meta: 'Không đọc được trang web',
  feed: 'Không đọc được nguồn tin',
  bank_statement: 'Không đọc được sao kê ngân hàng',
  marketplace_orders: 'Không đọc được báo cáo đơn hàng của sàn',
  marketplace_income: 'Không đọc được báo cáo thu nhập của sàn',
  marketplace_columns: 'Không đọc được các cột của báo cáo đơn hàng của sàn',
  hr_id_ocr: 'Không đọc được tài liệu CCCD/BHXH',
  hr_receipt_ocr: 'Không đọc được chứng từ / hóa đơn công tác phí',
  image_vision: 'Không chuẩn bị được ảnh',
  misa_catalog: 'Không đọc được danh mục MISA (.xlsx)',
  closing_dossier_pdf: 'Không tạo được báo cáo khóa kỳ PDF',
};

export async function parse(kind: ExtractKind, bytes: Uint8Array): Promise<ExtractResponse> {
  let result: ExtractSuccess;
  try {
    result = await parseKind(kind, bytes);
  } catch (error) {
    // The e-invoice parser, eSign PDF handlers and ZIP reader explain what is wrong; other parser errors are not passed on.
    if (error instanceof DocxError) {
      return failure(error.reason === 'too_large' || error.reason === 'output_too_large' ? 'too_large' : 'invalid', error.message);
    }
    if (
      error instanceof EInvoiceParseError ||
      error instanceof ArchiveError ||
      error instanceof PortalListError ||
      error instanceof XlsxError ||
      error instanceof DsnError ||
      error instanceof MailMimeError ||
      error instanceof HtmlMetaError ||
      error instanceof FeedError ||
      error instanceof PptxError ||
      error instanceof PdfSignError ||
      error instanceof PdfSealInputError ||
      error instanceof PdfTransformInputError ||
      error instanceof PdfEmbedCmsInputError ||
      error instanceof DocxMergeToPdfInputError ||
      error instanceof MarketplaceColumnsInputError ||
      error instanceof HrIdOcrError ||
      error instanceof HrReceiptOcrError ||
      error instanceof ImageVisionError ||
      error instanceof MisaCatalogError ||
      error instanceof ClosingDossierPdfError
    ) {
      return failure('invalid', error.message);
    }
    if (kind === 'pdf_text' && isPdfPasswordError(error)) {
      return failure('invalid', PDF_PASSWORD_MESSAGE);
    }
    // A stack overflow (deeply nested input) or an impossible allocation: the input is beyond what we read.
    if (error instanceof RangeError) return failure('invalid', `${UNREADABLE[kind]}: tệp vượt giới hạn xử lý`);
    return failure('invalid', UNREADABLE[kind]);
  }
  const checked = zExtractSuccess.safeParse(result);
  if (!checked.success) return failure('invalid', `${UNREADABLE[kind]}: dữ liệu vượt giới hạn cho phép`);
  return checked.data;
}
