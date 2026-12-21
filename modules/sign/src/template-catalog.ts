// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 37A-2 (Slice 103 Part 2, #11284):
// Opt-in open-standard External Template Catalog adapter (disabled by default, $0 self-host,
// zero hardcoded cloud service).
//   - Commands (through Runtime.execute):
//     * sign.template_catalog.upsert
//     * sign.template_catalog.delete
//     * sign.template_catalog.import_item
//   - Queries (through Runtime.query):
//     * sign.template_catalog.list
//     * sign.template_catalog.read_for_fetch (internal kernel fetch helper)
//   - Pure PDF renderer renderExternalCatalogTemplatePdf() using modules/sign/src/pdf/writer.ts
//     so imported blank templates + {{variable}} schemas render cleanly with Vietnamese diacritics.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  SIGN_DOCX_VAR_KEY_PATTERN,
  SIGN_MAX_PAGES,
  SIGN_TEMPLATE_CATALOG_ITEM_ID_PATTERN,
  SIGN_TEMPLATE_CATALOG_MAX_FIELDS,
  SIGN_TEMPLATE_CATALOG_MAX_SOURCES,
  SIGN_TEMPLATE_CATALOG_MAX_VARIABLES,
  tableWrite,
  zId,
  zSignTemplateCatalogDeleteInput,
  zSignTemplateCatalogListInput,
  type SignTemplateCatalogDeleteResult,
  type SignTemplateCatalogImportItemResult,
  type SignTemplateCatalogListResult,
  type SignTemplateCatalogRemoteDefaultField,
  type SignTemplateCatalogRemoteItemDetail,
  type SignTemplateCatalogSourceView,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
} from '@ludy/kernel-runtime';
import { neutralizeContractInputText } from './contract-drafter.ts';
import { signManifest } from './manifest.ts';
import { signContractFonts, type SignPdfFontSet, type SignPdfFontWeight } from './pdf/fonts.ts';
import {
  SIGN_PDF_A4_HEIGHT,
  SIGN_PDF_A4_WIDTH,
  SignPdfDocument,
  type SignPdfPage,
  type SignPdfRgb,
} from './pdf/writer.ts';
import {
  SIGN_READERS,
  SIGN_WRITERS,
  assertUser,
  assertUserQuery,
  formatSignMicroNorm,
  requireSignSourceFile,
  toSignMicroNorm,
  userIdOf,
  type SignCommandList,
  type SignQueryList,
} from './shared.ts';

const OWNER_ADMIN = ['owner', 'admin'] as const;

const PAGE_MARGIN = 54;
const PAGE_TOP = SIGN_PDF_A4_HEIGHT - 54;
const PAGE_BOTTOM = 60;
const CONTENT_WIDTH = SIGN_PDF_A4_WIDTH - PAGE_MARGIN * 2;
const TITLE_SIZE = 14;
const SUBTITLE_SIZE = 10;
const BODY_SIZE = 10;
const BODY_LEADING = 14.5;
const INK: SignPdfRgb = [0.09, 0.11, 0.15];
const MUTED: SignPdfRgb = [0.36, 0.4, 0.47];
const BORDER: SignPdfRgb = [0.76, 0.79, 0.84];

const TEMPLATE_CATALOG_SOURCE_WRITE = tableWrite(
  signManifest.tables,
  'ludy_sign',
  'template_catalog_source',
  [
    'org_id',
    'name',
    'base_url',
    'enabled',
    'credential_key_id',
    'credential_ciphertext',
    'credential_hint',
    'created_by',
    'updated_by',
    'created_at',
    'updated_at',
  ],
);

const IMPORT_TEMPLATE_WRITES = [
  tableWrite(signManifest.tables, 'ludy_sign', 'template', [
    'org_id',
    'title',
    'description',
    'routing_mode',
    'approval_mode',
    'allow_delegation',
    'subject',
    'message',
    'expires_in_hours',
    'source_file_id',
    'source_storage_key',
    'source_generation',
    'source_sha256',
    'source_docx_file_id',
    'source_docx_storage_key',
    'source_docx_generation',
    'source_docx_sha256',
    'merge_variables_json',
    'inspect_status',
    'page_count',
    'page_dimensions_json',
    'detected_tags_json',
    'share_summary_with_signers',
    'shared_summary_json',
    'status',
    'created_by',
    'created_at',
    'updated_at',
  ]),
  tableWrite(signManifest.tables, 'ludy_sign', 'template_document', [
    'org_id',
    'template_id',
    'doc_index',
    'title',
    'file_id',
    'storage_key',
    'generation',
    'source_sha256',
    'source_docx_file_id',
    'source_docx_storage_key',
    'source_docx_generation',
    'source_docx_sha256',
    'merge_variables_json',
    'inspect_status',
    'inspect_error',
    'page_count',
    'page_dimensions_json',
    'detected_tags_json',
    'created_at',
    'updated_at',
  ]),
  tableWrite(signManifest.tables, 'ludy_sign', 'template_role', [
    'org_id',
    'template_id',
    'role_key',
    'signer_role',
    'role_label',
    'routing_order',
    'delivery_mode',
    'require_email_otp',
    'fixed_user_id',
    'created_at',
    'updated_at',
  ]),
  tableWrite(signManifest.tables, 'ludy_sign', 'template_field', [
    'org_id',
    'template_id',
    'template_role_id',
    'doc_index',
    'field_type',
    'page_number',
    'x_norm',
    'y_norm',
    'w_norm',
    'h_norm',
    'label',
    'required',
    'font_size_pt',
    'options_json',
    'field_key',
    'condition_json',
    'formula_json',
    'validation_json',
    'created_at',
    'updated_at',
  ]),
];

export function normalizeCatalogBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DomainError(
      'SIGN_CATALOG_INVALID_URL',
      422,
      'URL nguồn mẫu phải là địa chỉ HTTPS hợp lệ (ví dụ: https://catalog.example.com/v1)',
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new DomainError(
      'SIGN_CATALOG_HTTPS_REQUIRED',
      422,
      'URL nguồn mẫu bắt buộc sử dụng giao thức HTTPS',
    );
  }
  if (parsed.username || parsed.password) {
    throw new DomainError(
      'SIGN_CATALOG_URL_USERINFO_FORBIDDEN',
      422,
      'URL nguồn mẫu không được chứa thông tin đăng nhập (user:pass@)',
    );
  }
  if (parsed.port && parsed.port !== '443') {
    throw new DomainError(
      'SIGN_CATALOG_PORT_FORBIDDEN',
      422,
      'URL nguồn mẫu chỉ hỗ trợ cổng HTTPS mặc định (443)',
    );
  }
  if (parsed.search || parsed.hash) {
    throw new DomainError(
      'SIGN_CATALOG_URL_QUERY_FORBIDDEN',
      422,
      'URL nguồn mẫu không được chứa query string (?) hoặc fragment (#)',
    );
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  const result = `${parsed.origin}${normalizedPath}`;
  if (result.length < 8 || result.length > 2048) {
    throw new DomainError('SIGN_CATALOG_INVALID_URL', 422, 'Độ dài URL nguồn mẫu không hợp lệ');
  }
  return result;
}

export interface ExternalCatalogPreplacedField {
  readonly roleKey: 'r1' | 'r2' | 'r3' | 'r4';
  readonly fieldType: 'signature' | 'initials' | 'date' | 'text' | 'checkbox';
  readonly pageNumber: number;
  readonly xNorm: number;
  readonly yNorm: number;
  readonly wNorm: number;
  readonly hNorm: number;
  readonly label: string;
  readonly required: boolean;
  readonly fontSizePt?: number;
}

export interface RenderedExternalCatalogPdf {
  readonly title: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly pageCount: number;
  readonly pageDimensions: ReadonlyArray<{ page: number; widthPt: number; heightPt: number }>;
  readonly preplacedFields: ReadonlyArray<ExternalCatalogPreplacedField>;
  readonly variableKeys: readonly string[];
}

function roundNorm(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function clampNorm(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function wrapLine(
  fonts: SignPdfFontSet,
  text: string,
  weight: SignPdfFontWeight,
  size: number,
  maxWidth: number,
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (fonts.measure(candidate, weight, size) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) {
      lines.push(current);
      current = '';
    }
    if (fonts.measure(word, weight, size) <= maxWidth) {
      current = word;
      continue;
    }
    let chunk = '';
    for (const ch of word) {
      const next = chunk + ch;
      if (chunk && fonts.measure(next, weight, size) > maxWidth) {
        lines.push(chunk);
        chunk = ch;
      } else {
        chunk = next;
      }
    }
    current = chunk;
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [''];
}

class CatalogPdfCursor {
  readonly doc: SignPdfDocument;
  readonly fonts: SignPdfFontSet;
  page: SignPdfPage;
  y: number;

  constructor(fonts: SignPdfFontSet, title: string) {
    this.fonts = fonts;
    this.doc = new SignPdfDocument(fonts, {
      title,
      author: 'Ludy eSign External Template Catalog',
      subject: title,
    });
    this.page = this.doc.addPage();
    this.y = PAGE_TOP;
  }

  addPageChecked(): void {
    if (this.doc.pages.length >= SIGN_MAX_PAGES) {
      throw new DomainError(
        'SIGN_CATALOG_TEMPLATE_TOO_LONG',
        422,
        `Mẫu hợp đồng ngoài vượt quá giới hạn ${SIGN_MAX_PAGES} trang PDF`,
      );
    }
    this.page = this.doc.addPage();
    this.y = PAGE_TOP;
  }

  ensureSpace(requiredPt: number): void {
    if (this.y - requiredPt < PAGE_BOTTOM) {
      this.addPageChecked();
    }
  }

  writeParagraph(
    text: string,
    opts: {
      weight?: SignPdfFontWeight;
      size?: number;
      color?: SignPdfRgb;
      align?: 'left' | 'center';
      gapAfter?: number;
    } = {},
  ): void {
    const weight = opts.weight ?? 'regular';
    const size = opts.size ?? BODY_SIZE;
    const color = opts.color ?? INK;
    const leading = Math.max(BODY_LEADING, size * 1.42);
    const wrapped = wrapLine(this.fonts, text, weight, size, CONTENT_WIDTH);
    for (const line of wrapped) {
      this.ensureSpace(leading);
      this.y -= size;
      const x =
        opts.align === 'center'
          ? PAGE_MARGIN + Math.max(0, (CONTENT_WIDTH - this.fonts.measure(line, weight, size)) / 2)
          : PAGE_MARGIN;
      this.page.text(x, this.y, line, { weight, size, color });
      this.y -= leading - size;
    }
    if (opts.gapAfter) {
      this.y -= opts.gapAfter;
    }
  }
}

function pdfRectToNorm(pdfLeft: number, pdfBottom: number, pdfWidth: number, pdfTop: number): {
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
} {
  const clampedLeft = Math.max(0, Math.min(SIGN_PDF_A4_WIDTH - 1, pdfLeft));
  const clampedWidth = Math.max(1, Math.min(SIGN_PDF_A4_WIDTH - clampedLeft, pdfWidth));
  const clampedTop = Math.max(1, Math.min(SIGN_PDF_A4_HEIGHT, pdfTop));
  const clampedBottom = Math.max(0, Math.min(clampedTop - 1, pdfBottom));
  const xNorm = roundNorm(clampedLeft / SIGN_PDF_A4_WIDTH);
  const wNorm = roundNorm(Math.min(1 - xNorm, clampedWidth / SIGN_PDF_A4_WIDTH));
  const yNorm = roundNorm((SIGN_PDF_A4_HEIGHT - clampedTop) / SIGN_PDF_A4_HEIGHT);
  const hNorm = roundNorm(Math.min(1 - yNorm, (clampedTop - clampedBottom) / SIGN_PDF_A4_HEIGHT));
  return { xNorm, yNorm, wNorm, hNorm };
}

function sanitizeFilename(itemId: string): string {
  const slug = itemId.replace(/[^A-Za-z0-9_.-]/g, '-').replace(/-+/g, '-').slice(0, 80);
  return `${slug || 'catalog-template'}.pdf`;
}

function extractVariableKeys(detail: SignTemplateCatalogRemoteItemDetail): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of detail.variables) {
    if (SIGN_DOCX_VAR_KEY_PATTERN.test(v.key) && !seen.has(v.key)) {
      seen.add(v.key);
      out.push(v.key);
      if (out.length >= SIGN_TEMPLATE_CATALOG_MAX_VARIABLES) break;
    }
  }
  const regex = /\{\{\s*([A-Za-z][A-Za-z0-9_.-]{0,63})\s*\}\}/g;
  let match: RegExpExecArray | null = regex.exec(detail.bodyText);
  while (match !== null && out.length < SIGN_TEMPLATE_CATALOG_MAX_VARIABLES) {
    const key = match[1];
    if (key && SIGN_DOCX_VAR_KEY_PATTERN.test(key) && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
    match = regex.exec(detail.bodyText);
  }
  return out;
}

function sanitizeCatalogBodyLine(raw: string): string {
  return raw
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/(?![\t\n\r])\p{Cc}/gu, ' ')
    .replace(/[\u2013\u2014]/g, '-')
    .trim();
}

function resolvePreplacedFields(
  defaultFields: readonly SignTemplateCatalogRemoteDefaultField[],
  pageCount: number,
  fallbackFields: readonly ExternalCatalogPreplacedField[],
): readonly ExternalCatalogPreplacedField[] {
  if (defaultFields.length === 0) return fallbackFields;
  const fallbackByRoleType = new Map<string, ExternalCatalogPreplacedField>();
  for (const fb of fallbackFields) {
    fallbackByRoleType.set(`${fb.roleKey}:${fb.fieldType}`, fb);
  }
  const resolved: ExternalCatalogPreplacedField[] = [];
  for (let i = 0; i < Math.min(defaultFields.length, SIGN_TEMPLATE_CATALOG_MAX_FIELDS); i++) {
    const f = defaultFields[i]!;
    const matched = fallbackByRoleType.get(`${f.roleKey}:${f.fieldType}`);
    const pageNumber = Math.max(1, Math.min(pageCount, f.pageNumber ?? matched?.pageNumber ?? pageCount));
    const defaultX = matched?.xNorm ?? (f.roleKey === 'r2' || f.roleKey === 'r4' ? 0.54 : 0.09);
    const defaultY = matched?.yNorm ?? Math.min(0.86, 0.72 + (i % 3) * 0.06);
    const defaultW = matched?.wNorm ?? (f.fieldType === 'checkbox' ? 0.04 : f.fieldType === 'date' ? 0.24 : 0.34);
    const defaultH = matched?.hNorm ?? (f.fieldType === 'signature' ? 0.07 : f.fieldType === 'checkbox' ? 0.03 : 0.035);
    const xNorm = roundNorm(clampNorm(f.xNorm ?? defaultX, 0, 0.95));
    const yNorm = roundNorm(clampNorm(f.yNorm ?? defaultY, 0, 0.95));
    const wNorm = roundNorm(clampNorm(f.wNorm ?? defaultW, 0.02, Math.max(0.02, 1 - xNorm)));
    const hNorm = roundNorm(clampNorm(f.hNorm ?? defaultH, 0.02, Math.max(0.02, 1 - yNorm)));
    resolved.push({
      roleKey: f.roleKey,
      fieldType: f.fieldType,
      pageNumber,
      xNorm,
      yNorm,
      wNorm,
      hNorm,
      label: (f.label ? neutralizeContractInputText(f.label) : `${f.fieldType} (${f.roleKey})`).slice(0, 120),
      required: f.required,
      fontSizePt: 10,
    });
  }
  return resolved;
}

export function renderExternalCatalogTemplatePdf(
  detail: SignTemplateCatalogRemoteItemDetail,
  fonts: SignPdfFontSet = signContractFonts(),
): RenderedExternalCatalogPdf {
  const safeTitle = (neutralizeContractInputText(detail.title) || 'Mẫu hợp đồng').slice(0, 300);
  const cursor = new CatalogPdfCursor(fonts, safeTitle);

  cursor.writeParagraph(safeTitle, {
    weight: 'bold',
    size: TITLE_SIZE,
    align: 'center',
    gapAfter: 6,
  });

  if (detail.category) {
    const safeCategory = neutralizeContractInputText(detail.category).slice(0, 120);
    if (safeCategory) {
      cursor.writeParagraph(safeCategory, {
        weight: 'regular',
        size: SUBTITLE_SIZE,
        color: MUTED,
        align: 'center',
        gapAfter: 4,
      });
    }
  }

  if (detail.description) {
    const safeDesc = neutralizeContractInputText(detail.description).slice(0, 600);
    if (safeDesc) {
      cursor.writeParagraph(safeDesc, {
        weight: 'regular',
        size: 9.5,
        color: MUTED,
        align: 'center',
        gapAfter: 10,
      });
    }
  }

  cursor.page.line(PAGE_MARGIN, cursor.y, SIGN_PDF_A4_WIDTH - PAGE_MARGIN, cursor.y, {
    width: 0.6,
    color: BORDER,
  });
  cursor.y -= 14;

  const rawLines = detail.bodyText.replace(/\r\n/g, '\n').split('\n');
  for (const rawLine of rawLines) {
    const cleanLine = sanitizeCatalogBodyLine(rawLine);
    if (!cleanLine) {
      cursor.y -= 6;
      if (cursor.y < PAGE_BOTTOM) {
        cursor.addPageChecked();
      }
      continue;
    }
    const isHeading = /^(Điều\s+\d+|CHƯƠNG\s+|PHẦN\s+|MỤC\s+|ARTICLE\s+\d+|SECTION\s+\d+)/i.test(cleanLine);
    cursor.writeParagraph(cleanLine, {
      weight: isHeading ? 'bold' : 'regular',
      size: BODY_SIZE,
      gapAfter: isHeading ? 3 : 4,
    });
  }

  const variableKeys = extractVariableKeys(detail);
  if (detail.variables.length > 0) {
    cursor.ensureSpace(40);
    cursor.y -= 8;
    cursor.writeParagraph('Danh sách biến mẫu ({{variable}}):', {
      weight: 'bold',
      size: 9.5,
      color: MUTED,
      gapAfter: 3,
    });
    for (const v of detail.variables.slice(0, SIGN_TEMPLATE_CATALOG_MAX_VARIABLES)) {
      const safeLabel = neutralizeContractInputText(v.label).slice(0, 120);
      const reqSuffix = v.required ? ' (bắt buộc)' : '';
      cursor.writeParagraph(`- {{${v.key}}}: ${safeLabel} [${v.type}]${reqSuffix}`, {
        weight: 'regular',
        size: 9,
        color: MUTED,
        gapAfter: 2,
      });
    }
  }

  // Reserve a clean two-column signature block at the end of the final page.
  const sigBlockHeight = 128;
  cursor.ensureSpace(sigBlockHeight + 16);
  cursor.y -= 14;
  const boxTop = cursor.y;
  const boxBottom = boxTop - sigBlockHeight;
  const colGap = 24;
  const colWidth = (CONTENT_WIDTH - colGap) / 2;
  const leftX = PAGE_MARGIN;
  const rightX = PAGE_MARGIN + colWidth + colGap;

  cursor.page.rect(leftX, boxBottom, colWidth, sigBlockHeight, { stroke: BORDER, lineWidth: 0.6 });
  cursor.page.rect(rightX, boxBottom, colWidth, sigBlockHeight, { stroke: BORDER, lineWidth: 0.6 });
  cursor.page.text(leftX + 10, boxTop - 16, 'ĐẠI DIỆN BÊN A', { weight: 'bold', size: 9.5, color: INK });
  cursor.page.text(rightX + 10, boxTop - 16, 'ĐẠI DIỆN BÊN B', { weight: 'bold', size: 9.5, color: INK });
  cursor.page.text(leftX + 10, boxBottom + 10, 'Ngày ký:', { weight: 'regular', size: 8.5, color: MUTED });
  cursor.page.text(rightX + 10, boxBottom + 10, 'Ngày ký:', { weight: 'regular', size: 8.5, color: MUTED });

  const pageCount = cursor.doc.pages.length;
  const sigFieldTop = boxTop - 26;
  const sigFieldBottom = boxBottom + 32;
  const dateFieldTop = boxBottom + 24;
  const dateFieldBottom = boxBottom + 6;
  const padX = 10;

  const fallbackFields: ExternalCatalogPreplacedField[] = [
    {
      roleKey: 'r1',
      fieldType: 'signature',
      pageNumber: pageCount,
      ...pdfRectToNorm(leftX + padX, sigFieldBottom, colWidth - padX * 2, sigFieldTop),
      label: 'Chữ ký Bên A',
      required: true,
      fontSizePt: 10,
    },
    {
      roleKey: 'r1',
      fieldType: 'date',
      pageNumber: pageCount,
      ...pdfRectToNorm(leftX + 52, dateFieldBottom, colWidth - 62, dateFieldTop),
      label: 'Ngày ký Bên A',
      required: true,
      fontSizePt: 10,
    },
    {
      roleKey: 'r2',
      fieldType: 'signature',
      pageNumber: pageCount,
      ...pdfRectToNorm(rightX + padX, sigFieldBottom, colWidth - padX * 2, sigFieldTop),
      label: 'Chữ ký Bên B',
      required: true,
      fontSizePt: 10,
    },
    {
      roleKey: 'r2',
      fieldType: 'date',
      pageNumber: pageCount,
      ...pdfRectToNorm(rightX + 52, dateFieldBottom, colWidth - 62, dateFieldTop),
      label: 'Ngày ký Bên B',
      required: true,
      fontSizePt: 10,
    },
  ];

  const preplacedFields = resolvePreplacedFields(detail.defaultFields, pageCount, fallbackFields);
  const bytes = cursor.doc.toBytes();
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const pageDimensions = Array.from({ length: pageCount }, (_, i) => ({
    page: i + 1,
    widthPt: SIGN_PDF_A4_WIDTH,
    heightPt: SIGN_PDF_A4_HEIGHT,
  }));

  return {
    title: safeTitle,
    filename: sanitizeFilename(detail.id),
    bytes,
    sha256,
    pageCount,
    pageDimensions,
    preplacedFields,
    variableKeys,
  };
}

function toSourceView(row: {
  id: string;
  name: string;
  base_url: string;
  enabled: boolean;
  credential_key_id: string | null;
  credential_hint: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}): SignTemplateCatalogSourceView {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    enabled: Boolean(row.enabled),
    credentialConfigured: Boolean(row.credential_key_id),
    credentialHint: row.credential_hint ?? null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

const zCatalogUpsertCommandInput = z.strictObject({
  sourceId: zId.optional(),
  name: z.string().trim().min(1).max(120),
  baseUrl: z.string().trim().min(8).max(2048),
  enabled: z.boolean().default(false),
  credentialKeyId: z.string().min(1).max(128).optional(),
  credentialEnvelopeBase64: z.string().min(1).max(16_384).optional(),
  credentialHint: z.string().min(1).max(64).optional(),
  clearApiKey: z.boolean().optional(),
});

const catalogUpsertCommand = defineCommand({
  name: 'sign.template_catalog.upsert',
  input: zCatalogUpsertCommandInput,
  risk: 'R2',
  sideEffect: 'external',
  access: OWNER_ADMIN,
  writes: [TEMPLATE_CATALOG_SOURCE_WRITE],
  handler: async (ctx, input): Promise<SignTemplateCatalogSourceView> => {
    assertUser(ctx);
    const userId = userIdOf(ctx);
    const normalizedUrl = normalizeCatalogBaseUrl(input.baseUrl);
    const hasSealedPatch = Boolean(input.credentialKeyId && input.credentialEnvelopeBase64);
    if (Boolean(input.credentialKeyId) !== Boolean(input.credentialEnvelopeBase64)) {
      throw new DomainError(
        'SIGN_CATALOG_CREDENTIAL_INCOMPLETE',
        422,
        'Thông tin mã hóa khóa API nguồn mẫu không đầy đủ',
      );
    }

    if (input.sourceId) {
      const existing = await ctx.trx
        .selectFrom('ludy_sign.template_catalog_source')
        .select(['id', 'base_url', 'credential_key_id', 'credential_ciphertext', 'credential_hint'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.sourceId)
        .forUpdate()
        .executeTakeFirst();
      if (!existing) {
        throw new DomainError('SIGN_CATALOG_SOURCE_NOT_FOUND', 404, 'Không tìm thấy nguồn mẫu hợp đồng ngoài');
      }

      // If baseUrl changed without supplying a new API key, clear the previous provider's credential so
      // it can never be replayed to a different host.
      const urlChanged = normalizedUrl !== existing.base_url;
      const clearCred = Boolean(input.clearApiKey) || urlChanged;
      const nextKeyId = hasSealedPatch
        ? input.credentialKeyId!
        : clearCred
          ? null
          : existing.credential_key_id;
      const nextCiphertext = hasSealedPatch
        ? Buffer.from(input.credentialEnvelopeBase64!, 'base64')
        : clearCred
          ? null
          : existing.credential_ciphertext;
      const nextHint = hasSealedPatch
        ? (input.credentialHint ?? null)
        : clearCred
          ? null
          : existing.credential_hint;

      const updated = await ctx.trx
        .updateTable('ludy_sign.template_catalog_source')
        .set({
          name: input.name,
          base_url: normalizedUrl,
          enabled: input.enabled,
          credential_key_id: nextKeyId,
          credential_ciphertext: nextCiphertext,
          credential_hint: nextHint,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.sourceId)
        .returning([
          'id',
          'name',
          'base_url',
          'enabled',
          'credential_key_id',
          'credential_hint',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirstOrThrow();

      return toSourceView(updated);
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`sign.template_catalog.upsert:${ctx.orgId}`}, 0))`.execute(ctx.trx);

    const existingRows = await ctx.trx
      .selectFrom('ludy_sign.template_catalog_source')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .execute();
    if (existingRows.length >= SIGN_TEMPLATE_CATALOG_MAX_SOURCES) {
      throw new DomainError(
        'SIGN_CATALOG_SOURCE_LIMIT',
        422,
        `Mỗi tổ chức chỉ được cấu hình tối đa ${SIGN_TEMPLATE_CATALOG_MAX_SOURCES} nguồn mẫu ngoài`,
      );
    }

    const created = await ctx.trx
      .insertInto('ludy_sign.template_catalog_source')
      .values({
        org_id: ctx.orgId,
        name: input.name,
        base_url: normalizedUrl,
        enabled: input.enabled,
        credential_key_id: hasSealedPatch ? input.credentialKeyId! : null,
        credential_ciphertext: hasSealedPatch ? Buffer.from(input.credentialEnvelopeBase64!, 'base64') : null,
        credential_hint: hasSealedPatch ? (input.credentialHint ?? null) : null,
        created_by: userId,
        updated_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'name',
        'base_url',
        'enabled',
        'credential_key_id',
        'credential_hint',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    return toSourceView(created);
  },
});

const catalogDeleteCommand = defineCommand({
  name: 'sign.template_catalog.delete',
  input: zSignTemplateCatalogDeleteInput,
  risk: 'R2',
  sideEffect: 'external',
  access: OWNER_ADMIN,
  writes: [TEMPLATE_CATALOG_SOURCE_WRITE],
  target: (input) => ({ type: 'sign.template_catalog_source', id: input.sourceId }),
  handler: async (ctx, input): Promise<SignTemplateCatalogDeleteResult> => {
    assertUser(ctx);
    const deleted = await ctx.trx
      .deleteFrom('ludy_sign.template_catalog_source')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sourceId)
      .returning(['id'])
      .executeTakeFirst();
    if (!deleted) {
      throw new DomainError('SIGN_CATALOG_SOURCE_NOT_FOUND', 404, 'Không tìm thấy nguồn mẫu hợp đồng ngoài');
    }
    return { deleted: true, sourceId: deleted.id };
  },
});

const zCatalogImportFieldInput = z.strictObject({
  roleKey: z.enum(['r1', 'r2', 'r3', 'r4']),
  fieldType: z.enum(['signature', 'initials', 'date', 'text', 'checkbox']),
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES),
  xNorm: z.number().min(0).max(0.99),
  yNorm: z.number().min(0).max(0.99),
  wNorm: z.number().min(0.01).max(1),
  hNorm: z.number().min(0.01).max(1),
  label: z.string().trim().min(1).max(120),
  required: z.boolean(),
  fontSizePt: z.number().int().min(6).max(36).optional(),
});

const zCatalogImportCommandInput = z.strictObject({
  sourceId: zId,
  itemId: z.string().regex(SIGN_TEMPLATE_CATALOG_ITEM_ID_PATTERN),
  sourceFileId: zId,
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(2000).nullable().optional(),
  pageCount: z.number().int().min(1).max(SIGN_MAX_PAGES),
  pageDimensions: z.array(
    z.strictObject({
      page: z.number().int().min(1).max(SIGN_MAX_PAGES),
      widthPt: z.number().positive(),
      heightPt: z.number().positive(),
    }),
  ),
  variableKeys: z.array(z.string().regex(SIGN_DOCX_VAR_KEY_PATTERN)).max(SIGN_TEMPLATE_CATALOG_MAX_VARIABLES),
  fields: z.array(zCatalogImportFieldInput).max(SIGN_TEMPLATE_CATALOG_MAX_FIELDS),
});

const ROLE_LABELS: Record<'r1' | 'r2' | 'r3' | 'r4', string> = {
  r1: 'Bên A',
  r2: 'Bên B',
  r3: 'Bên C',
  r4: 'Bên D',
};

const catalogImportItemCommand = defineCommand({
  name: 'sign.template_catalog.import_item',
  input: zCatalogImportCommandInput,
  risk: 'R1',
  sideEffect: 'none',
  access: SIGN_WRITERS,
  writes: IMPORT_TEMPLATE_WRITES,
  target: (input) => ({ type: 'sign.template_catalog_source', id: input.sourceId }),
  handler: async (ctx, input): Promise<SignTemplateCatalogImportItemResult> => {
    assertUser(ctx);
    const userId = userIdOf(ctx);

    const source = await ctx.trx
      .selectFrom('ludy_sign.template_catalog_source')
      .select(['id', 'name', 'enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sourceId)
      .executeTakeFirst();
    if (!source) {
      throw new DomainError('SIGN_CATALOG_SOURCE_NOT_FOUND', 404, 'Không tìm thấy nguồn mẫu hợp đồng ngoài');
    }
    if (!source.enabled) {
      throw new DomainError('SIGN_CATALOG_SOURCE_DISABLED', 409, 'Nguồn mẫu hợp đồng ngoài đang tắt');
    }

    const file = await requireSignSourceFile(ctx, input.sourceFileId);
    const varsSummary =
      input.variableKeys.length > 0
        ? `Biến mẫu: ${input.variableKeys.map((k) => `{{${k}}}`).join(', ')}`
        : '';
    const baseDescription = input.description ?? `Nhập từ nguồn ngoài: ${source.name}`;
    const fullDescription = varsSummary
      ? `${baseDescription}\n${varsSummary}`.slice(0, 2000)
      : baseDescription.slice(0, 2000);

    // Follow ludy_sign.template_guard(): user-created templates enter inspect_status = 'pending'
    // with null page_count/page_dimensions_json and keep merge_variables_json = '[]' (no source DOCX).
    const tpl = await ctx.trx
      .insertInto('ludy_sign.template')
      .values({
        org_id: ctx.orgId,
        title: input.title,
        description: fullDescription,
        routing_mode: 'parallel',
        approval_mode: 'sequential',
        allow_delegation: false,
        subject: null,
        message: null,
        expires_in_hours: null,
        source_file_id: file.id,
        source_storage_key: file.storage_key,
        source_generation: file.generation,
        source_sha256: file.sha256,
        source_docx_file_id: null,
        source_docx_storage_key: null,
        source_docx_generation: null,
        source_docx_sha256: null,
        merge_variables_json: '[]',
        inspect_status: 'pending',
        page_count: null,
        page_dimensions_json: null,
        detected_tags_json: null,
        share_summary_with_signers: false,
        shared_summary_json: null,
        status: 'draft',
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'title', 'status'])
      .executeTakeFirstOrThrow();

    await ctx.trx
      .insertInto('ludy_sign.template_document')
      .values({
        org_id: ctx.orgId,
        template_id: tpl.id,
        doc_index: 1,
        title: input.title,
        file_id: file.id,
        storage_key: file.storage_key,
        generation: file.generation,
        source_sha256: file.sha256,
        source_docx_file_id: null,
        source_docx_storage_key: null,
        source_docx_generation: null,
        source_docx_sha256: null,
        merge_variables_json: '[]',
        inspect_status: 'pending',
        inspect_error: null,
        page_count: null,
        page_dimensions_json: null,
        detected_tags_json: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    const neededRoleKeys = new Set<'r1' | 'r2' | 'r3' | 'r4'>(
      input.fields.length > 0 ? input.fields.map((f) => f.roleKey) : ['r1', 'r2'],
    );
    const orderedRoleKeys = (['r1', 'r2', 'r3', 'r4'] as const).filter((rk) => neededRoleKeys.has(rk));
    const insertedRoles = await ctx.trx
      .insertInto('ludy_sign.template_role')
      .values(
        orderedRoleKeys.map((roleKey, idx) => ({
          org_id: ctx.orgId,
          template_id: tpl.id,
          role_key: roleKey,
          signer_role: 'signer' as const,
          role_label: ROLE_LABELS[roleKey],
          routing_order: idx + 1,
          delivery_mode: 'link' as const,
          require_email_otp: false,
          fixed_user_id: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })),
      )
      .returning(['id', 'role_key'])
      .execute();

    const roleIdByKey = new Map(insertedRoles.map((r) => [r.role_key, r.id]));

    if (input.fields.length > 0) {
      await ctx.trx
        .insertInto('ludy_sign.template_field')
        .values(
          input.fields.map((f) => {
            const roleId = roleIdByKey.get(f.roleKey);
            if (!roleId) {
              throw new DomainError('SIGN_ROLE_NOT_FOUND', 422, `Unknown template role ${f.roleKey}`);
            }
            return {
              org_id: ctx.orgId,
              template_id: tpl.id,
              template_role_id: roleId,
              doc_index: 1,
              field_type: f.fieldType,
              page_number: Math.min(input.pageCount, Math.max(1, f.pageNumber)),
              x_norm: formatSignMicroNorm(toSignMicroNorm(f.xNorm)),
              y_norm: formatSignMicroNorm(toSignMicroNorm(f.yNorm)),
              w_norm: formatSignMicroNorm(toSignMicroNorm(f.wNorm)),
              h_norm: formatSignMicroNorm(toSignMicroNorm(f.hNorm)),
              label: f.label,
              required: f.required,
              font_size_pt: f.fontSizePt ?? 10,
              options_json: null,
              field_key: null,
              condition_json: null,
              formula_json: null,
              validation_json: null,
              created_at: ctx.now,
              updated_at: ctx.now,
            };
          }),
        )
        .execute();
    }

    await ctx.emit('sign.template.inspect_queued', { templateId: tpl.id });

    return {
      templateId: tpl.id,
      title: tpl.title,
      sourceId: input.sourceId,
      itemId: input.itemId,
      pageCount: input.pageCount,
      variableCount: input.variableKeys.length,
      fieldCount: input.fields.length,
      status: tpl.status === 'active' ? 'active' : 'draft',
    };
  },
});

const catalogListQuery = defineQuery({
  name: 'sign.template_catalog.list',
  input: zSignTemplateCatalogListInput,
  access: SIGN_READERS,
  handler: async (ctx, input): Promise<SignTemplateCatalogListResult> => {
    assertUserQuery(ctx);
    let q = ctx.trx
      .selectFrom('ludy_sign.template_catalog_source')
      .select([
        'id',
        'name',
        'base_url',
        'enabled',
        'credential_key_id',
        'credential_hint',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId);

    if (input.onlyEnabled) {
      q = q.where('enabled', '=', true);
    }

    const rows = await q.orderBy('updated_at', 'desc').orderBy('id', 'asc').execute();
    return { items: rows.map(toSourceView) };
  },
});

export interface SignTemplateCatalogFetchSourceRecord {
  id: string;
  name: string;
  baseUrl: string;
  enabled: boolean;
  credentialKeyId: string | null;
  credentialEnvelopeBase64: string | null;
}

const catalogReadForFetchQuery = defineQuery({
  name: 'sign.template_catalog.read_for_fetch',
  input: z.strictObject({ sourceId: zId }),
  access: SIGN_WRITERS,
  handler: async (ctx, input): Promise<SignTemplateCatalogFetchSourceRecord | null> => {
    assertUserQuery(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.template_catalog_source')
      .select([
        'id',
        'name',
        'base_url',
        'enabled',
        'credential_key_id',
        'credential_ciphertext',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sourceId)
      .executeTakeFirst();
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      baseUrl: row.base_url,
      enabled: Boolean(row.enabled),
      credentialKeyId: row.credential_key_id ?? null,
      credentialEnvelopeBase64: row.credential_ciphertext
        ? Buffer.from(row.credential_ciphertext).toString('base64')
        : null,
    };
  },
});

export const signTemplateCatalogCommands: SignCommandList = [
  catalogUpsertCommand,
  catalogDeleteCommand,
  catalogImportItemCommand,
];

export const signTemplateCatalogQueries: SignQueryList = [
  catalogListQuery,
  catalogReadForFetchQuery,
];
