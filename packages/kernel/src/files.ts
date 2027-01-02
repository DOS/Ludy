// Recording a stored file (plan §7.6, ADR-0013), shared by kernel.file.ingest (uploads and email attachments) and
// kernel.file.archive.record (the entries of a ZIP, #314).
import { sql } from 'kysely';
import { z } from 'zod';
import { ACCEPTED_ARCHIVE_TYPES, zId } from '@ludy/kernel-contract';
import { DomainError, GENERATION_PATTERN, contentGeneration, fileKey, type CommandContext } from '@ludy/kernel-runtime';
import { releaseOrgStorageReservation } from './billing-quotas.ts';

// A file reference is the triple (storageKey, generation, sha256) of plan §7.6 (ADR-0013): generation is what the
// store's put returned for the bytes it wrote.
export const zIngestFile = z.object({
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1).max(100),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  storageKey: z.string().min(1),
  generation: z.string().regex(GENERATION_PATTERN),
  // social: an image or video for a Social post (#372, #409), stored like any file but never sent to extraction.
  // import: a spreadsheet for a module's import (#465), also never sent to extraction.
  // meeting_audio, meeting_video: encrypted meeting media (issue #2576, ADR-0047), never sent to extraction.
  // sign_document, sign_sealed, sign_certificate, sign_attachment, sign_deposit_qr, sign_template_docx: eSign PDFs, canonical certificate JSON, verified signer supporting attachments, org VietQR bank assets, and source .docx templates (#3323, #3818, #4723, #5436), never sent to Finance extraction.
  // agreement: the signed agreement of an e-invoice correction (#2504), an evidence file, never sent to extraction.
  // expense_receipt: a standalone receipt attached to a TK 141 expense claim (#13193), never sent to extraction.
  // hr_evidence: HR certificate, training, and skill evidence (#13235), never sent to extraction.
  source: z.enum(['upload', 'email', 'social', 'import', 'meeting_audio', 'meeting_video', 'sign_document', 'sign_sealed', 'sign_certificate', 'sign_attachment', 'sign_deposit_qr', 'sign_template_docx', 'agreement', 'expense_receipt', 'hr_evidence']),
  // hr_self_document: set when an employee self-upload (stored as source 'hr_evidence') enters through the
  // dedicated self-service purpose (#14515 Option B), keeping raw source 'hr_evidence' owner/admin-only.
  uploadPurpose: z.enum(['hr_self_document']).optional(),
  // A video's duration, read by the server from the file (#409).
  durationMs: z.number().int().min(0).max(86_400_000).optional(),
  // An image's size as shown, read by the server from its header (#636); both or neither.
  imageWidth: z.number().int().min(1).max(100_000).optional(),
  imageHeight: z.number().int().min(1).max(100_000).optional(),
  // The legal entity the uploader books the document in (#1764): its first reading, and so its proposal, belong there.
  // One the uploader can see; chosen once, never changed. Omitted: the uploader's own entity when limited to one, else
  // the default entity.
  legalEntityId: zId.optional(),
  // The mail this attachment came in (#2196): set only by the receive path (kernel.inbound.receive, a system command), for
  // a file stored from an email. Never from a member's upload, which has no mail.
  inboundMessageId: zId.optional(),
});
export type IngestFile = z.infer<typeof zIngestFile>;

// Sources whose files are accounting documents, read by the extraction job.
const isDocumentSource = (source: string) => source === 'upload' || source === 'email';
const SIGN_FILE_SOURCES: readonly IngestFile['source'][] = ['sign_document', 'sign_sealed', 'sign_certificate', 'sign_attachment', 'sign_deposit_qr', 'sign_template_docx'];
// Sources whose files are kept apart from every other use of the same bytes: eSign artifacts, the signed agreement of an invoice correction (#2504),
// and HR evidence (#13235), which must never be an Inbox document (nor collide with agreements or other sources).
const ISOLATED_FILE_SOURCES: readonly IngestFile['source'][] = [...SIGN_FILE_SOURCES, 'agreement', 'hr_evidence'];
const isIsolatedSource = (source: string): boolean => (ISOLATED_FILE_SOURCES as readonly string[]).includes(source);

// A ZIP archive (#314): stored and recorded like a document, then opened by the worker instead of being read.
export function isArchiveType(contentType: string): boolean {
  return ACCEPTED_ARCHIVE_TYPES.includes(contentType);
}

// Checks whether the caller may upload an employee self-service HR vault document (#14515 Option B).
// Non-extension, non-MCP users only; HR app must be enabled for the org; owner/admin are allowed directly,
// while member role must be linked to an active, un-erased ludy_hr.payroll_employee row.
export async function assertCanUploadHrSelfDocument(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'actor'>,
): Promise<{ role: 'owner' | 'admin' | 'member'; legalEntityId: string | null }> {
  if (ctx.actor.type !== 'user' || ctx.actor.extension || ctx.actor.mcp) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng đăng nhập trực tiếp mới tải lên tài liệu hồ sơ nhân sự');
  }
  const { rows: ctxRows } = await sql<{ kind: string | null }>`
    SELECT (ludy_kernel.ctx_verified()) ->> 'kind' AS kind
  `.execute(ctx.trx);
  const kind = ctxRows[0]?.kind ?? '';
  if (kind.startsWith('mcp_') || kind === 'member_vy') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng đăng nhập trực tiếp mới tải lên tài liệu hồ sơ nhân sự');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'hr') AS enabled
  `.execute(ctx.trx);
  if (!appRows[0]?.enabled) {
    throw new DomainError('NOT_FOUND', 404, 'Mục đích tải lên không hợp lệ');
  }
  const memberRow = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', ctx.actor.userId)
    .executeTakeFirst();
  if (!memberRow || (memberRow.role !== 'owner' && memberRow.role !== 'admin' && memberRow.role !== 'member')) {
    throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền tải lên tài liệu hồ sơ nhân sự');
  }
  if (memberRow.role === 'owner' || memberRow.role === 'admin') {
    return { role: memberRow.role, legalEntityId: null };
  }
  const empRows = await sql<{ legal_entity_id: string }>`
    SELECT e.legal_entity_id::text AS legal_entity_id
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = ${ctx.orgId}::uuid
       AND e.user_id = ${ctx.actor.userId}::uuid
       AND e.status = 'active'
       AND e.erased_at IS NULL
     LIMIT 1
  `.execute(ctx.trx);
  const legalEntityId = empRows.rows[0]?.legal_entity_id ?? null;
  if (!legalEntityId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ nhân viên đang làm việc đã liên kết hồ sơ mới tải lên tài liệu tự nộp');
  }
  return { role: 'member', legalEntityId };
}

// Inserts the file row, or finds the org's file with the same bytes (files are deduplicated by content), and queues
// a new document for reading. createdBy is the user who supplied the bytes: approval counts them as an author of
// whatever is read from the file (P10), so callers take it from the actor or from a row the database holds, never
// from command input.
export async function ingestFileRow(ctx: CommandContext, input: IngestFile, createdBy: string | null): Promise<{ fileId: string; duplicate: boolean }> {
  if (input.storageKey !== fileKey(ctx.orgId, input.sha256)) throw new DomainError('INVALID_STORAGE_KEY', 400, 'Khóa lưu trữ không hợp lệ');
  // Generated eSign evidence and public ceremony attachments can only be recorded by system actors.
  if ((input.source === 'sign_sealed' || input.source === 'sign_certificate' || input.source === 'sign_attachment') && ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới ghi nhận được tài liệu đã niêm phong, chứng nhận ký hoặc tệp đính kèm người ký');
  }
  if (input.source === 'sign_deposit_qr' && ctx.actor.type !== 'system') {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới tải lên ảnh VietQR cấu hình ký kết');
    }
    const memberRow = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('role')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', ctx.actor.userId)
      .executeTakeFirst();
    if (!memberRow || (memberRow.role !== 'owner' && memberRow.role !== 'admin')) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới tải lên ảnh VietQR cấu hình ký kết');
    }
  }
  let hrSelfUploader: { role: 'owner' | 'admin' | 'member'; legalEntityId: string | null } | null = null;
  if (input.uploadPurpose === 'hr_self_document') {
    if (input.source !== 'hr_evidence') {
      throw new DomainError('INVALID_PURPOSE', 400, 'Mục đích tệp không khớp với nguồn lưu trữ');
    }
    hrSelfUploader = await assertCanUploadHrSelfDocument(ctx);
    if (
      hrSelfUploader.role === 'member' &&
      input.legalEntityId !== undefined &&
      input.legalEntityId !== hrSelfUploader.legalEntityId
    ) {
      throw new DomainError('LEGAL_ENTITY_NOT_ALLOWED', 403, 'Bạn không có quyền với sổ sách của pháp nhân này');
    }
  } else if (input.source === 'hr_evidence' && ctx.actor.type !== 'system') {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới tải lên minh chứng nhân sự');
    }
    const memberRow = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('role')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', ctx.actor.userId)
      .executeTakeFirst();
    if (!memberRow || (memberRow.role !== 'owner' && memberRow.role !== 'admin')) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới tải lên minh chứng nhân sự');
    }
  }
  const effectiveLegalEntityId =
    input.uploadPurpose === 'hr_self_document' && hrSelfUploader?.role === 'member'
      ? (input.legalEntityId ?? hrSelfUploader.legalEntityId ?? undefined)
      : input.legalEntityId;
  // The link to a mail is the receive path's alone: a member could otherwise name any mail of the org as the source of
  // their upload, and the Inbox would show that mail's sender next to it.
  if (input.inboundMessageId !== undefined && (ctx.actor.type !== 'system' || input.source !== 'email')) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thư gửi đến mới gắn được tệp với thư');
  }
  if (input.generation.startsWith('content:') && input.generation !== contentGeneration(input.sha256)) {
    throw new DomainError('INVALID_GENERATION', 400, 'Phiên bản lưu trữ không khớp nội dung tệp');
  }
  // An entity the writer sees (read under its own policies): one that does not exist and one hidden from it answer the
  // same. The database checks it again (file_upload_entity).
  if (effectiveLegalEntityId !== undefined) {
    const entity = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('id').where('org_id', '=', ctx.orgId).where('id', '=', effectiveLegalEntityId).executeTakeFirst();
    if (!entity) throw new DomainError('LEGAL_ENTITY_NOT_ALLOWED', 403, 'Bạn không có quyền với sổ sách của pháp nhân này');
  }
  const inserted = await ctx.trx
    .insertInto('ludy_kernel.file')
    .values({
      org_id: ctx.orgId,
      sha256: input.sha256,
      storage_key: input.storageKey,
      generation: input.generation,
      filename: input.filename,
      content_type: input.contentType,
      size_bytes: String(input.sizeBytes),
      source: input.source,
      duration_ms: input.durationMs === undefined ? null : String(input.durationMs),
      ...(input.imageWidth !== undefined && input.imageHeight !== undefined ? { image_width: input.imageWidth, image_height: input.imageHeight } : {}),
      created_by: createdBy,
      // A file stored again (the same bytes) keeps the mail of its first arrival: the conflict below does nothing.
      ...(input.inboundMessageId !== undefined ? { inbound_message_id: input.inboundMessageId } : {}),
      // A file stored again (the same bytes) keeps the entity of its first upload.
      ...(effectiveLegalEntityId !== undefined ? { upload_entity_id: effectiveLegalEntityId } : {}),
    })
    .onConflict((oc) => oc.columns(['org_id', 'sha256']).doNothing())
    .returning('id')
    .executeTakeFirst();
  await releaseOrgStorageReservation(ctx.trx, ctx.orgId, input.sha256);
  if (!inserted) {
    // The row that blocked the insert is read back under row-level security. A meeting media row (source meeting_audio, meeting_video) is hidden from everyone but
    // the meeting's readers (#2874), so this read cannot see one. That is harmless: meeting media is ciphertext sealed in the browser, so a user's bytes never share
    // a sha256 with it, and this path is the generic ingest, which refuses those sources.
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'source', 'original_deleted_at', 'erased_at', 'upload_entity_id', 'promoted_at', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('sha256', '=', input.sha256)
      .forUpdate()
      .executeTakeFirstOrThrow();
    // Permanently tombstoned hr_evidence files (#13285) cannot be re-ingested as usable duplicates (409 without
    // disclosing PDPL erasure details).
    if (existing.source === 'hr_evidence' && existing.erased_at !== null) {
      throw new DomainError('FILE_SOURCE_CONFLICT', 409, 'Tệp này không còn khả dụng trong tổ chức; hãy tải lên tệp khác');
    }
    // Member self-uploads never collide silently with another user's, wrong-entity, or other-employee hr_evidence file (#14515 Option B).
    if (
      input.uploadPurpose === 'hr_self_document' &&
      hrSelfUploader?.role === 'member' &&
      ctx.actor.type === 'user' &&
      existing.source === 'hr_evidence'
    ) {
      if (
        existing.created_by !== ctx.actor.userId ||
        existing.upload_entity_id === null ||
        existing.upload_entity_id !== hrSelfUploader.legalEntityId
      ) {
        throw new DomainError('FILE_SOURCE_CONFLICT', 409, 'Tệp này không còn khả dụng trong tổ chức; hãy tải lên tệp khác');
      }
      const otherAttached = await sql<{ attached: boolean }>`
        SELECT ludy_hr.is_file_attached_to_other_employee(${existing.id}::uuid) AS attached
      `.execute(ctx.trx);
      if (otherAttached.rows[0]?.attached !== false) {
        throw new DomainError('FILE_SOURCE_CONFLICT', 409, 'Tệp này không còn khả dụng trong tổ chức; hãy tải lên tệp khác');
      }
    }
    // Isolated user_avatar files (#13783) never collide with direct uploads, social media, imports, or other purposes.
    if (existing.source === 'user_avatar' && input.source !== 'email') {
      throw new DomainError('FILE_SOURCE_CONFLICT', 409, 'Tệp này đã tồn tại với mục đích khác trong tổ chức; hãy dùng tệp khác');
    }
    // The original of a marketplace report deleted after 90 days (#2516, ADR-0045 point 8): the same bytes arriving again were stored under the same content-addressed key, so the original
    // is back. The marker is cleared so the file reads and downloads again, and the nightly run deletes this copy again; left set, the copy would be kept for ever.
    if (existing.original_deleted_at) await sql`SELECT ludy_kernel.file_original_restore(${existing.id}::uuid)`.execute(ctx.trx);
    // Files are deduplicated by content, so the same bytes can arrive as a document and as an image for a Social
    // post (#372). A document is never offered for publishing: an image upload of a document's bytes is refused.
    if (input.source === 'social' && existing.source !== 'social') {
      throw new DomainError('FILE_IS_DOCUMENT', 409, 'Tệp này đã có trong chứng từ kế toán của tổ chức, hãy dùng tệp khác cho bài đăng');
    }
    // A spreadsheet stored for an import (#465) and a document are told apart by how they were first stored, and the
    // file row keeps that (#506). Bytes first stored as an import are recorded as an .xlsx workbook, so reading them
    // as a document would open the workbook's own parts as a ZIP of documents: a direct upload of those bytes as a
    // document is refused with the reason instead of answering "duplicate" and reading nothing. An emailed copy stays
    // a duplicate (refusing it would refuse the whole message). A ZIP's entries (source upload) never reach this: only
    // entries the worker sniffed as a document type are filed, and the same bytes sniff as a ZIP for an import. The
    // other way round, an import upload of a document's bytes is refused here too, and finance.portal_list.import
    // takes only files stored as an import.
    if (input.source === 'upload' && existing.source === 'import') {
      throw new DomainError('FILE_IS_IMPORT', 409, 'Tệp này đã được tải lên làm danh sách hóa đơn từ cổng thuế nên không được đọc như chứng từ; nếu đây là tệp ZIP chứng từ, hãy nén lại thành tệp mới rồi tải lên');
    }
    if (input.source === 'import' && existing.source !== 'import') {
      throw new DomainError('FILE_IS_NOT_IMPORT', 409, 'Tệp này đã có trong chứng từ của tổ chức nên không nhập làm danh sách được; hãy xuất lại danh sách từ cổng thuế rồi tải lên');
    }
    // Emailed copies (direct attachments or entries inside an emailed archive) of an existing eSign artifact stay a
    // duplicate (preserving the sign source so one colliding PDF never fails the whole inbound message, #506/#3323).
    // Direct uploads or sign writes with mismatched sources still fail with FILE_SOURCE_CONFLICT.
    if ((isIsolatedSource(input.source) || (isIsolatedSource(existing.source) && input.source !== 'email')) && input.source !== existing.source) {
      throw new DomainError('FILE_SOURCE_CONFLICT', 409, 'Tệp này đã tồn tại với mục đích khác trong tổ chức; hãy dùng tệp khác');
    }
    // Standalone expense-claim receipts (#13193) may reuse an existing receipt or accounting document (upload/email)
    // without triggering extraction, while staying isolated from agreements, eSign artifacts, imports, and social media.
    if (input.source === 'expense_receipt' && existing.source !== 'expense_receipt' && !isDocumentSource(existing.source)) {
      throw new DomainError('FILE_SOURCE_CONFLICT', 409, 'Tệp này đã tồn tại với mục đích khác trong tổ chức; hãy dùng tệp khác');
    }
    // A document whose bytes were first uploaded as a post image or standalone expense receipt is still read as a document, once.
    // Gated atomically by the org-wide monotonic promoted_at column (never le_scope-filtered extraction/activity) so an
    // entity-scoped member cannot double-emit or hijack upload_entity_id after another entity promoted the file (#13193).
    if (isDocumentSource(input.source) && (existing.source === 'social' || existing.source === 'expense_receipt') && existing.promoted_at === null) {
      let canPromote = true;
      if (existing.upload_entity_id !== null) {
        if (input.legalEntityId !== undefined && existing.upload_entity_id !== input.legalEntityId) {
          canPromote = false;
        } else {
          const visibleExistingEntity = await ctx.trx
            .selectFrom('ludy_kernel.legal_entity')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.upload_entity_id)
            .executeTakeFirst();
          if (!visibleExistingEntity) canPromote = false;
        }
      }
      if (canPromote) {
        await sql`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`.execute(ctx.trx);
        const promoted = await sql<{ id: string }>`
          UPDATE ludy_kernel.file
             SET promoted_at = pg_catalog.now(),
                 upload_entity_id = COALESCE(upload_entity_id, ${input.legalEntityId ?? null}::uuid)
           WHERE org_id = ${ctx.orgId}::uuid
             AND id = ${existing.id}::uuid
             AND promoted_at IS NULL
          RETURNING id
        `.execute(ctx.trx);
        await sql`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '', true)`.execute(ctx.trx);
        if (promoted.rows.length > 0) {
          await ctx.activity('kernel.file', existing.id, 'file.received', 'Nhận chứng từ');
          await ctx.emit('kernel.file.ingested', { fileId: existing.id });
          return { fileId: existing.id, duplicate: false };
        }
      }
    }
    return { fileId: existing.id, duplicate: true };
  }
  if (!isDocumentSource(input.source)) return { fileId: inserted.id, duplicate: false };
  await ctx.activity('kernel.file', inserted.id, 'file.received', 'Nhận chứng từ');
  await ctx.emit('kernel.file.ingested', { fileId: inserted.id });
  return { fileId: inserted.id, duplicate: false };
}
