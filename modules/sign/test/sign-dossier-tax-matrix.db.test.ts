// SPDX-License-Identifier: AGPL-3.0-only
// Unit & PostgreSQL 17 integration tests for eSign Wave 55A (#13134):
//   - Deterministic 4-piece Vietnam tax-deductibility completeness matrix
//     (contract, acceptance, VAT e-invoice/bill, bank proof)
//   - Confidential exclusion (hr_contract & meeting_minutes) in matrix & Vy AI candidate filter
//   - Formula-safe CSV columns (=, +, -, @, tab, CR, LF neutralized)
//   - PostgreSQL 17 integration: envelope_post_seal_state, envelope_deposit, envelope_installment,
//     completed child addendum acceptance, RLS tenant isolation, and can_read_sign_file gating
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type { SignDossierReadinessResult } from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  filterAuditReadinessCandidatesForAi,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';
import {
  buildAuditDossierCsv,
  classifyTaxAttachmentEvidence,
  computeDossierReadiness,
  computeTaxAuditMatrix,
  dossierCsvCell,
  type SignDossierEnvelopeItem,
} from '../src/dossier.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('eSign Wave 55A deterministic 4-piece tax audit matrix (#13134)', () => {
  it('keeps signer-uploaded invoice and bank-proof attachment filename matches unverified (no false 4/4)', () => {
    const matrix = computeTaxAuditMatrix({
      sourceKind: 'crm_order',
      status: 'completed',
      sealStatus: 'sealed',
      restrictedCoreFiles: false,
      parentEnvelopeId: null,
      hasChildAcceptance: true,
      postSealState: {
        salesInvoiceDraftId: '11111111-1111-4111-8111-111111111111',
        expenseBillRefId: null,
      },
      hasReadableInvoiceAttachment: true,
      hasReadableDepositProof: true,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: false,
    });

    expect(matrix).toEqual({
      applicable: true,
      completeCount: 3,
      totalCount: 4,
      isComplete: false,
      contract: { status: 'present', source: 'sealed_envelope' },
      acceptance: { status: 'present', source: 'child_acceptance' },
      invoice: { status: 'missing', source: 'attachment_invoice_unverified' },
      bankProof: { status: 'present', source: 'deposit_proof' },
      missingPieces: ['invoice'],
    });

    const renamedCombo = computeTaxAuditMatrix({
      sourceKind: 'crm_order',
      status: 'completed',
      sealStatus: 'sealed',
      restrictedCoreFiles: false,
      parentEnvelopeId: null,
      hasChildAcceptance: true,
      postSealState: null,
      hasReadableInvoiceAttachment: true,
      hasReadableDepositProof: false,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: true,
    });

    expect(renamedCombo).toEqual({
      applicable: true,
      completeCount: 2,
      totalCount: 4,
      isComplete: false,
      contract: { status: 'present', source: 'sealed_envelope' },
      acceptance: { status: 'present', source: 'child_acceptance' },
      invoice: { status: 'missing', source: 'attachment_invoice_unverified' },
      bankProof: { status: 'missing', source: 'attachment_bank_proof_unverified' },
      missingPieces: ['invoice', 'bank_proof'],
    });
  });

  it('keeps sales invoice draft and unverified manual paid installment missing (no false 4/4)', () => {
    const matrix = computeTaxAuditMatrix({
      sourceKind: 'crm_order',
      status: 'completed',
      sealStatus: 'sealed',
      restrictedCoreFiles: false,
      parentEnvelopeId: null,
      hasChildAcceptance: true,
      postSealState: {
        salesInvoiceDraftId: '11111111-1111-4111-8111-111111111111',
        expenseBillRefId: null,
      },
      hasReadableInvoiceAttachment: false,
      hasReadableDepositProof: false,
      hasPaidInstallment: true,
      hasReadableBankProofAttachment: false,
    });

    expect(matrix.completeCount).toBe(2);
    expect(matrix.isComplete).toBe(false);
    expect(matrix.invoice).toEqual({ status: 'missing', source: 'post_seal_sales_invoice_draft' });
    expect(matrix.bankProof).toEqual({ status: 'missing', source: 'paid_installment_unverified' });
    expect(matrix.missingPieces).toEqual(['invoice', 'bank_proof']);
  });

  it('requires completed sealed status and acceptance relationship for self-acceptance credit', () => {
    for (const status of ['draft', 'declined', 'voided'] as const) {
      const proj = computeTaxAuditMatrix({
        sourceKind: 'project_acceptance',
        title: 'Biên bản nghiệm thu dự án',
        status,
        sealStatus: null,
        parentEnvelopeId: null,
        hasChildAcceptance: false,
        postSealState: null,
        hasReadableInvoiceAttachment: false,
        hasReadableDepositProof: false,
        hasPaidInstallment: false,
        hasReadableBankProofAttachment: false,
      });
      expect(proj.acceptance).toEqual({ status: 'missing', source: 'none' });

      const term = computeTaxAuditMatrix({
        sourceKind: 'standalone',
        title: 'Biên bản thanh lý',
        status,
        sealStatus: null,
        parentEnvelopeId: '11111111-1111-4111-8111-111111111111',
        relationshipKind: 'termination',
        hasChildAcceptance: false,
        postSealState: null,
        hasReadableInvoiceAttachment: false,
        hasReadableDepositProof: false,
        hasPaidInstallment: false,
        hasReadableBankProofAttachment: false,
      });
      expect(term.acceptance).toEqual({ status: 'missing', source: 'none' });
    }

    for (const [relationshipKind, title] of [
      ['renewal', 'Gia hạn hợp đồng 2027'],
      ['revision', 'Sửa đổi điều khoản giá'],
      ['addendum', 'Phụ lục điều chỉnh nhân sự'],
      ['addendum', 'Phụ lục gia hạn thời gian bàn giao'],
      ['addendum', 'Phụ lục điều chỉnh điều khoản nghiệm thu'],
    ] as const) {
      const nonAcceptance = computeTaxAuditMatrix({
        sourceKind: 'standalone',
        title,
        status: 'completed',
        sealStatus: 'sealed',
        parentEnvelopeId: '11111111-1111-4111-8111-111111111111',
        relationshipKind,
        hasChildAcceptance: false,
        postSealState: null,
        hasReadableInvoiceAttachment: false,
        hasReadableDepositProof: false,
        hasPaidInstallment: false,
        hasReadableBankProofAttachment: false,
      });
      expect(nonAcceptance.acceptance).toEqual({ status: 'missing', source: 'none' });
    }

    const signedAddendumAcceptance = computeTaxAuditMatrix({
      sourceKind: 'standalone',
      title: 'Biên bản nghiệm thu đợt 1',
      status: 'completed',
      sealStatus: 'sealed',
      parentEnvelopeId: '11111111-1111-4111-8111-111111111111',
      relationshipKind: 'addendum',
      hasChildAcceptance: false,
      postSealState: null,
      hasReadableInvoiceAttachment: false,
      hasReadableDepositProof: false,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: false,
    });
    expect(signedAddendumAcceptance.acceptance).toEqual({
      status: 'present',
      source: 'parent_envelope',
    });

    const contractPrefixedAddendum = computeTaxAuditMatrix({
      sourceKind: 'standalone',
      title: 'Hợp đồng dịch vụ kèm biên bản nghiệm thu',
      status: 'completed',
      sealStatus: 'sealed',
      parentEnvelopeId: '11111111-1111-4111-8111-111111111111',
      hasSignedSealedParent: true,
      relationshipKind: 'addendum',
      hasChildAcceptance: false,
      postSealState: null,
      hasReadableInvoiceAttachment: false,
      hasReadableDepositProof: false,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: false,
    });
    expect(contractPrefixedAddendum.contract).toEqual({
      status: 'present',
      source: 'sealed_envelope',
    });
    expect(contractPrefixedAddendum.acceptance).toEqual({
      status: 'missing',
      source: 'none',
    });
  });

  it('recognizes external_archived, project_acceptance, post_seal expense bill, and bank-proof attachment', () => {
    const matrix = computeTaxAuditMatrix({
      sourceKind: 'project_acceptance',
      title: 'Project Handover Acceptance: Website Redesign',
      status: 'completed',
      sealStatus: 'sealed',
      parentEnvelopeId: null,
      hasChildAcceptance: false,
      postSealState: {
        salesInvoiceDraftId: null,
        expenseBillRefId: '22222222-2222-4222-8222-222222222222',
      },
      hasReadableInvoiceAttachment: false,
      hasReadableDepositProof: false,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: true,
    });

    // Standalone project_acceptance does not double-credit contract when no parent contract is linked,
    // and filename-matched bank-proof attachments stay unverified (missing).
    expect(matrix.completeCount).toBe(1);
    expect(matrix.isComplete).toBe(false);
    expect(matrix.contract).toEqual({ status: 'missing', source: 'none' });
    expect(matrix.acceptance).toEqual({ status: 'present', source: 'project_acceptance' });
    expect(matrix.invoice).toEqual({
      status: 'missing',
      source: 'post_seal_expense_bill_unverified',
    });
    expect(matrix.bankProof).toEqual({
      status: 'missing',
      source: 'attachment_bank_proof_unverified',
    });
    expect(matrix.missingPieces).toEqual(['contract', 'invoice', 'bank_proof']);

    for (const changeOrderTitle of [
      'Phụ lục phát sinh CO-01: Bổ sung hạng mục',
      'Change Order Addendum CO-02: Scope change',
    ]) {
      const changeOrder = computeTaxAuditMatrix({
        sourceKind: 'project_acceptance',
        title: changeOrderTitle,
        status: 'completed',
        sealStatus: 'sealed',
        parentEnvelopeId: null,
        hasChildAcceptance: false,
        postSealState: null,
        hasReadableInvoiceAttachment: false,
        hasReadableDepositProof: false,
        hasPaidInstallment: false,
        hasReadableBankProofAttachment: false,
      });
      expect(changeOrder.contract).toEqual({ status: 'present', source: 'sealed_envelope' });
      expect(changeOrder.acceptance).toEqual({ status: 'missing', source: 'none' });
    }

    const acceptanceReferencingAddendum = computeTaxAuditMatrix({
      sourceKind: 'project_acceptance',
      title: 'Biên bản nghiệm thu theo Phụ lục 01',
      status: 'completed',
      sealStatus: 'sealed',
      parentEnvelopeId: null,
      hasChildAcceptance: false,
      postSealState: null,
      hasReadableInvoiceAttachment: false,
      hasReadableDepositProof: false,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: false,
    });
    expect(acceptanceReferencingAddendum.contract).toEqual({ status: 'missing', source: 'none' });
    expect(acceptanceReferencingAddendum.acceptance).toEqual({
      status: 'present',
      source: 'project_acceptance',
    });

    const standaloneAcceptance = computeTaxAuditMatrix({
      sourceKind: 'standalone',
      title: 'Biên bản nghiệm thu đợt 1',
      status: 'completed',
      sealStatus: 'sealed',
      parentEnvelopeId: null,
      hasChildAcceptance: false,
      postSealState: null,
      hasReadableInvoiceAttachment: false,
      hasReadableDepositProof: false,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: false,
    });
    expect(standaloneAcceptance.contract).toEqual({ status: 'missing', source: 'none' });
    expect(standaloneAcceptance.acceptance).toEqual({
      status: 'present',
      source: 'standalone_acceptance',
    });

    const contractWithAcceptanceMention = computeTaxAuditMatrix({
      sourceKind: 'standalone',
      title: 'Hợp đồng dịch vụ kèm biên bản nghiệm thu',
      status: 'completed',
      sealStatus: 'sealed',
      parentEnvelopeId: null,
      hasChildAcceptance: false,
      postSealState: null,
      hasReadableInvoiceAttachment: false,
      hasReadableDepositProof: false,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: false,
    });
    expect(contractWithAcceptanceMention.contract).toEqual({
      status: 'present',
      source: 'sealed_envelope',
    });
    expect(contractWithAcceptanceMention.acceptance).toEqual({
      status: 'missing',
      source: 'none',
    });

    const protocolWithParentExtensionTitle = computeTaxAuditMatrix({
      sourceKind: 'standalone',
      title: 'Biên bản nghiệm thu - Phụ lục gia hạn hợp đồng',
      status: 'completed',
      sealStatus: 'sealed',
      parentEnvelopeId: '11111111-1111-4111-8111-111111111111',
      hasSignedSealedParent: true,
      relationshipKind: 'addendum',
      hasChildAcceptance: false,
      postSealState: null,
      hasReadableInvoiceAttachment: false,
      hasReadableDepositProof: false,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: false,
    });
    expect(protocolWithParentExtensionTitle.contract).toEqual({
      status: 'present',
      source: 'sealed_envelope',
    });
    expect(protocolWithParentExtensionTitle.acceptance).toEqual({
      status: 'present',
      source: 'parent_envelope',
    });

    for (const title of ['Thanh lý hợp đồng số 12', 'Nghiệm thu đợt 1']) {
      const bare = computeTaxAuditMatrix({
        sourceKind: 'standalone',
        title,
        status: 'completed',
        sealStatus: 'sealed',
        parentEnvelopeId: null,
        hasChildAcceptance: false,
        postSealState: null,
        hasReadableInvoiceAttachment: false,
        hasReadableDepositProof: false,
        hasPaidInstallment: false,
        hasReadableBankProofAttachment: false,
      });
      expect(bare.contract).toEqual({ status: 'missing', source: 'none' });
      expect(bare.acceptance).toEqual({ status: 'present', source: 'standalone_acceptance' });
    }

    const revisedAcceptance = computeTaxAuditMatrix({
      sourceKind: 'standalone',
      title: 'Biên bản nghiệm thu đợt 1',
      status: 'completed',
      sealStatus: 'sealed',
      parentEnvelopeId: '11111111-1111-4111-8111-111111111111',
      relationshipKind: 'revision',
      hasChildAcceptance: false,
      postSealState: null,
      hasReadableInvoiceAttachment: false,
      hasReadableDepositProof: false,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: false,
    });
    expect(revisedAcceptance.contract).toEqual({ status: 'missing', source: 'none' });
    expect(revisedAcceptance.acceptance).toEqual({
      status: 'present',
      source: 'standalone_acceptance',
    });

    const paperOnly = computeTaxAuditMatrix({
      sourceKind: 'external_archived',
      status: 'completed',
      sealStatus: null,
      parentEnvelopeId: null,
      hasChildAcceptance: false,
      postSealState: null,
      hasReadableInvoiceAttachment: true,
      hasReadableDepositProof: false,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: true,
    });

    expect(paperOnly.completeCount).toBe(1);
    expect(paperOnly.isComplete).toBe(false);
    expect(paperOnly.contract).toEqual({ status: 'present', source: 'external_archived' });
    expect(paperOnly.invoice).toEqual({
      status: 'missing',
      source: 'attachment_invoice_unverified',
    });
    expect(paperOnly.bankProof).toEqual({
      status: 'missing',
      source: 'attachment_bank_proof_unverified',
    });
    expect(paperOnly.missingPieces).toEqual(['acceptance', 'invoice', 'bank_proof']);
  });

  it('marks contract missing when unsealed or restricted and excludes confidential envelopes', () => {
    const unsealed = computeTaxAuditMatrix({
      sourceKind: 'standalone',
      status: 'completed',
      sealStatus: 'pending',
      restrictedCoreFiles: false,
      parentEnvelopeId: null,
      hasChildAcceptance: false,
      postSealState: null,
      hasReadableInvoiceAttachment: false,
      hasReadableDepositProof: false,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: false,
    });

    expect(unsealed.completeCount).toBe(0);
    expect(unsealed.missingPieces).toEqual(['contract', 'acceptance', 'invoice', 'bank_proof']);

    const restricted = computeTaxAuditMatrix({
      sourceKind: 'standalone',
      status: 'completed',
      sealStatus: 'sealed',
      restrictedCoreFiles: true,
      parentEnvelopeId: null,
      hasChildAcceptance: false,
      postSealState: null,
      hasReadableInvoiceAttachment: false,
      hasReadableDepositProof: false,
      hasPaidInstallment: false,
      hasReadableBankProofAttachment: false,
    });
    expect(restricted.contract).toEqual({ status: 'missing', source: 'none' });

    for (const sourceKind of ['hr_contract', 'meeting_minutes'] as const) {
      const conf = computeTaxAuditMatrix({
        sourceKind,
        status: 'completed',
        sealStatus: 'sealed',
        parentEnvelopeId: null,
        hasChildAcceptance: true,
        postSealState: {
          salesInvoiceDraftId: '11111111-1111-4111-8111-111111111111',
          expenseBillRefId: null,
        },
        hasReadableInvoiceAttachment: true,
        hasReadableDepositProof: true,
        hasPaidInstallment: true,
        hasReadableBankProofAttachment: true,
      });
      expect(conf).toEqual({
        applicable: false,
        completeCount: 0,
        totalCount: 0,
        isComplete: false,
        contract: { status: 'not_applicable', source: 'none' },
        acceptance: { status: 'not_applicable', source: 'none' },
        invoice: { status: 'not_applicable', source: 'none' },
        bankProof: { status: 'not_applicable', source: 'none' },
        missingPieces: [],
      });
    }
  });

  it('does not double-count bank-receipt.pdf or wire_receipt.pdf, nor match vat tu/vat lieu or vietqr', () => {
    expect(classifyTaxAttachmentEvidence(null, 'bank-receipt.pdf')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence('Chứng từ', 'wire_receipt.pdf')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence('Danh mục vật tư', 'danh-muc-vat-tu.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'danh.muc.vat.tu.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence('Biên bản giao nhận vật liệu', 'materials.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'vietqr.png')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence('Hóa đơn VAT', 'vat-invoice-001.pdf')).toEqual({
      isInvoice: true,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence('Thuế VAT', 'tax-doc.pdf')).toEqual({
      isInvoice: true,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'receipt-001.pdf')).toEqual({
      isInvoice: true,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence('Hóa đơn VAT và UNC', 'combo.pdf')).toEqual({
      isInvoice: true,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence('Bill chuyển khoản', 'ck.jpg')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence(null, 'UNC thanh toán hóa đơn 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence(null, 'UNC thanh toán hóa đơn VAT 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence(null, 'UNC thanh toán hóa đơn GTGT 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence(null, 'UNC thanh toán tiền hóa đơn 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Chuyển khoản hóa đơn 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence(null, 'UNC hóa đơn 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence(null, 'UNC thanh toán theo hóa đơn 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Ủy nhiệm chi HĐ 12 - hóa đơn GTGT 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence(null, 'payment proof invoice 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence('Thông tin xuất hóa đơn', 'info.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence('Giấy đề nghị xuất hóa đơn', 'req.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Giấy đề nghị thanh toán hóa đơn 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Giấy đề nghị thanh toán theo hóa đơn 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Đề nghị thanh toán tiền hóa đơn 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Thông tin chuyển khoản hóa đơn 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'payment request invoice 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Thông tin chuyển khoản.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Đề nghị chuyển khoản.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'UNC thanh toán hóa đơn 001 và 002.pdf')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(
      classifyTaxAttachmentEvidence(
        null,
        'UNC hóa đơn 001 Công ty Xây dựng và Thương mại ABC.pdf',
      ),
    ).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(
      classifyTaxAttachmentEvidence(null, 'Thanh toán hóa đơn 001 qua chuyển khoản.pdf'),
    ).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Bill of Lading.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'bill-of-materials.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'delivery-receipt.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Mã QR chuyển khoản.png')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Nội dung chuyển khoản.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Thông tin tài khoản chuyển khoản.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Proforma Invoice.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'draft-invoice.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Hóa đơn nháp.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Hoá đơn nháp.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Hóa đơn chiếu lệ.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence('Hóa đơn', 'hoa-don-nhap.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'hoa-don-nhap.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'hoa-don-tam.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'hoa-don-nhap-khau.pdf')).toEqual({
      isInvoice: true,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'hoa-don-tam-an.pdf')).toEqual({
      isInvoice: true,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Hóa đơn tạm ứng đợt 1.pdf')).toEqual({
      isInvoice: true,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'hoa-don-tam-ung.pdf')).toEqual({
      isInvoice: true,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Hợp đồng thuê vật tư.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'thue-vat-lieu.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Báo cáo thuế GTGT.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Bảng kê thuế GTGT.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Hóa đơn Tâm An 001.pdf')).toEqual({
      isInvoice: true,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Báo giá gồm VAT 10%.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Bảng giá chưa VAT.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Tờ khai VAT.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Biên bản hủy hóa đơn 001.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Yêu cầu ủy nhiệm chi.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Hướng dẫn UNC.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Mẫu ủy nhiệm chi.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'hoa.don.001.pdf')).toEqual({
      isInvoice: true,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'uy.nhiem.chi.pdf')).toEqual({
      isInvoice: false,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence('Hóa đơn và chứng từ chuyển khoản', 'combo.pdf')).toEqual({
      isInvoice: true,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence('Hóa đơn GTGT kèm bảng kê', 'hoa-don-gtgt-kem-bang-ke.pdf')).toEqual({
      isInvoice: true,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Hóa đơn GTGT kèm bảng kê.pdf')).toEqual({
      isInvoice: true,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Hóa đơn GTGT kèm bảng kê và chứng từ chuyển khoản.pdf')).toEqual({
      isInvoice: true,
      isBankProof: true,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Bảng kê hóa đơn GTGT.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Bảng kê hóa đơn GTGT kèm bảng kê.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Tổng hợp thuế GTGT và bảng kê hóa đơn đầu vào.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Báo giá VAT kèm bảng kê.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Thông tin chứng từ chuyển khoản.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
    expect(classifyTaxAttachmentEvidence(null, 'Hóa đơn nháp kèm bảng kê.pdf')).toEqual({
      isInvoice: false,
      isBankProof: false,
    });
  });

  it('strictly excludes hr_contract and meeting_minutes from Vy AI candidates', () => {
    const filtered = filterAuditReadinessCandidatesForAi([
      { envelopeId: '1', sourceKind: 'crm_order' },
      { envelopeId: '2', sourceKind: 'hr_contract' },
      { envelopeId: '3', sourceKind: 'meeting_minutes' },
      { envelopeId: '4', sourceKind: 'standalone' },
    ]);
    expect(filtered.map((x) => x.envelopeId)).toEqual(['1', '4']);
  });

  it('exports formula-safe 4/4 tax audit columns in audit dossier CSV', () => {
    expect(dossierCsvCell('=1+1')).toBe("'=1+1");
    expect(dossierCsvCell('+CMD|x')).toBe("'+CMD|x");
    expect(dossierCsvCell('-2*3')).toBe("'-2*3");
    expect(dossierCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(dossierCsvCell('  =1+1')).toBe("'  =1+1");
    expect(dossierCsvCell('\n=1+1')).toBe('"\'\n=1+1"');

    const readiness = computeDossierReadiness({
      envelopeId: '11111111-1111-4111-8111-111111111111',
      title: '=HYPERLINK("https://evil.example","HD")',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CS-TAX-001',
      sourceKind: 'standalone',
      parentEnvelopeId: null,
      sentAt: '2026-01-05T02:00:00.000Z',
      completedAt: '2026-01-06T03:00:00.000Z',
      obligation: null,
      formulaFields: [],
      taxCodeFields: [],
      kycChecks: [],
      hasChildFollowup: false,
      postSealState: {
        salesInvoiceDraftId: '22222222-2222-4222-8222-222222222222',
        expenseBillRefId: null,
      },
      hasReadableDepositProof: true,
      deposit: null,
    });

    const item: SignDossierEnvelopeItem = {
      envelopeId: readiness.envelopeId,
      folderName: '01-CS-TAX-001-hd',
      readiness,
      sealedSha256: 'a'.repeat(64),
      parentEnvelopeId: null,
      relationshipKind: null,
      files: [],
    };

    const csv = buildAuditDossierCsv([item]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('Tax Audit Score (4/4),Tax: Contract,Tax: Acceptance,Tax: VAT Invoice / Bill,Tax: Bank Proof,Tax: Missing Pieces');
    expect(csv).toContain(`"'=HYPERLINK(""https://evil.example"",""HD"")"`);
    expect(csv).toContain('2 of 4,present,missing,missing (draft),present,acceptance; invoice');

    const unverifiedReadiness = computeDossierReadiness({
      envelopeId: '33333333-3333-4333-8333-333333333333',
      title: 'HD tep chua xac minh',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CS-TAX-002',
      sourceKind: 'standalone',
      parentEnvelopeId: null,
      sentAt: '2026-01-05T02:00:00.000Z',
      completedAt: '2026-01-06T03:00:00.000Z',
      obligation: null,
      formulaFields: [],
      taxCodeFields: [],
      kycChecks: [],
      hasChildFollowup: false,
      hasReadableInvoiceAttachment: true,
      hasReadableBankProofAttachment: true,
      deposit: null,
    });
    const unverifiedCsv = buildAuditDossierCsv([
      {
        envelopeId: unverifiedReadiness.envelopeId,
        folderName: '02-CS-TAX-002-hd',
        readiness: unverifiedReadiness,
        sealedSha256: 'b'.repeat(64),
        parentEnvelopeId: null,
        relationshipKind: null,
        files: [],
      },
    ]);
    expect(unverifiedCsv).toContain(
      '1 of 4,present,missing,missing (attachment unverified),missing (attachment unverified),acceptance; invoice; bank_proof',
    );
  });
});

suite('eSign Wave 55A tax audit matrix on PostgreSQL 17 (#13134)', () => {
  const dbName = `ludy_test_sign_tax_matrix_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(
        `%PDF-1.4\n% tax-matrix-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
        'utf8',
      ),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = contentGeneration(sha256);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { fileId, sha256, storageKey, generation };
  }

  async function adminReplica(queryText: string, params: unknown[]) {
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(queryText, params);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function createSealedEnvelope(
    actorUserId: string,
    orgId: string,
    title: string,
    opts?: {
      sourceKind?: 'standalone' | 'hr_contract';
      parentEnvelopeId?: string;
      relationshipKind?: 'addendum' | 'termination' | 'revision';
    },
  ): Promise<string> {
    const sourceKind = opts?.sourceKind ?? 'standalone';
    const pdf = await ingestPdf(actorUserId, orgId, `${title}-${randomUUID()}`);
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title,
        routingMode: 'sequential',
        sourceKind,
        ...(sourceKind !== 'standalone' ? { sourceId: randomUUID() } : {}),
        sourceFileId: pdf.fileId,
      },
      { actor: asUser(actorUserId), orgId },
    );
    if (opts?.parentEnvelopeId && opts?.relationshipKind) {
      await adminReplica(
        `UPDATE ludy_sign.envelope
            SET parent_envelope_id = $2::uuid,
                relationship_kind = $3
          WHERE id = $1::uuid`,
        [created.envelopeId, opts.parentEnvelopeId, opts.relationshipKind],
      );
    }
    const sealed = await ingestPdf(actorUserId, orgId, `sealed-${title}-${randomUUID()}`);
    const cert = await ingestPdf(actorUserId, orgId, `cert-${title}-${randomUUID()}`);
    await adminReplica(
      `UPDATE ludy_sign.envelope
          SET status = 'completed',
              seal_status = 'sealed',
              sealed_file_id = $2::uuid,
              sealed_storage_key = $3,
              sealed_generation = $4,
              sealed_sha256 = $5,
              certificate_file_id = $6::uuid,
              certificate_storage_key = $7,
              certificate_generation = $8,
              certificate_sha256 = $9,
              certificate_code = $10,
              completed_at = '2026-04-10T03:00:00.000Z'
        WHERE id = $1::uuid`,
      [
        created.envelopeId,
        sealed.fileId,
        sealed.storageKey,
        sealed.generation,
        sealed.sha256,
        cert.fileId,
        cert.storageKey,
        cert.generation,
        cert.sha256,
        `CS-${randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase()}`,
      ],
    );
    return created.envelopeId;
  }

  beforeAll(async () => {
    const base = new URL(ADMIN!);
    const rootPool = createPool({ connectionString: ADMIN!, max: 2 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    const applied = await migrate({ adminUrl, dir: MIGRATIONS });
    expect(applied.length).toBeGreaterThan(0);

    await setRolePasswords(adminUrl, {
      ludy_app: 'pw_app_test',
      ludy_worker: 'pw_worker_test',
    });

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'pw_app_test';
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, {
      issuer: 'tax-matrix',
      subject: `ownerA-${randomUUID()}`,
      email: `tax-owner-a-${randomUUID()}@example.com`,
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'tax-matrix',
      subject: `ownerB-${randomUUID()}`,
      email: `tax-owner-b-${randomUUID()}@example.com`,
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Tax Matrix Org A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Tax Matrix Org B')).orgId;
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    const rootPool = createPool({ connectionString: ADMIN!, max: 2 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  }, 30_000);

  it('computes 4/4 completeness from post_seal_state, paid installments, and addendum acceptance with RLS isolation', async () => {
    const completeEnv = await createSealedEnvelope(ownerA, orgA, 'Hợp đồng dịch vụ Q2');
    await createSealedEnvelope(ownerA, orgA, 'Biên bản nghiệm thu đợt 1', {
      parentEnvelopeId: completeEnv,
      relationshipKind: 'addendum',
    });
    const partialEnv = await createSealedEnvelope(ownerA, orgA, 'Hợp đồng mua sắm thiếu chứng từ');
    const hrEnv = await createSealedEnvelope(ownerA, orgA, 'Hợp đồng lao động mật', {
      sourceKind: 'hr_contract',
    });
    await createSealedEnvelope(ownerA, orgA, 'Biên bản nghiệm thu mật', {
      parentEnvelopeId: hrEnv,
      relationshipKind: 'addendum',
    });
    await createSealedEnvelope(ownerA, orgA, 'Thanh lý hợp đồng lao động mật', {
      sourceKind: 'hr_contract',
      parentEnvelopeId: hrEnv,
      relationshipKind: 'termination',
    });

    await runtime.execute(
      'sign.post_seal.record_action',
      {
        envelopeId: completeEnv,
        contractDirection: 'revenue',
        salesInvoiceDraftId: randomUUID(),
        opsStatus: 'completed',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await adminReplica(
      `INSERT INTO ludy_sign.envelope_installment (
         org_id, envelope_id, seq, label, amount, currency, memo_token, status, paid_at
       ) VALUES ($1::uuid, $2::uuid, 1, 'Dot 1', 10000000, 'VND', 'TT-DOT1', 'paid', '2026-04-12T02:00:00.000Z')`,
      [orgA, completeEnv],
    );

    const resA = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      { dateFrom: '2026-04-01', dateTo: '2026-06-30', includeConfidential: true },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const completeItem = resA.items.find((i) => i.envelopeId === completeEnv);
    expect(completeItem?.taxAuditMatrix).toMatchObject({
      applicable: true,
      completeCount: 2,
      totalCount: 4,
      isComplete: false,
      contract: { status: 'present', source: 'sealed_envelope' },
      acceptance: { status: 'present', source: 'child_acceptance' },
      invoice: { status: 'missing', source: 'post_seal_sales_invoice_draft' },
      bankProof: { status: 'missing', source: 'paid_installment_unverified' },
      missingPieces: ['invoice', 'bank_proof'],
    });

    const partialItem = resA.items.find((i) => i.envelopeId === partialEnv);
    expect(partialItem?.taxAuditMatrix).toMatchObject({
      applicable: true,
      completeCount: 1,
      totalCount: 4,
      isComplete: false,
      contract: { status: 'present', source: 'sealed_envelope' },
      missingPieces: ['acceptance', 'invoice', 'bank_proof'],
    });

    // HR contract keeps hasChildFollowup: true for its completed hr_contract termination child,
    // while taxAuditMatrix stays excluded (applicable: false).
    const hrItem = resA.items.find((i) => i.envelopeId === hrEnv);
    expect(hrItem?.hasChildFollowup).toBe(true);
    expect(hrItem?.taxAuditMatrix).toMatchObject({
      applicable: false,
      completeCount: 0,
      totalCount: 0,
      isComplete: false,
    });

    // Cross-tenant isolation: Org B sees zero Org A envelopes
    const resB = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      { dateFrom: '2026-04-01', dateTo: '2026-06-30', includeConfidential: true },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(resB.items).toHaveLength(0);
  });

  it('requires sealed child acceptance and verifies deposit proof and readable attachments in DB', async () => {
    const parentPendingChild = await createSealedEnvelope(ownerA, orgA, 'HD co nghiem thu cho niem phong');
    const childPending = await createSealedEnvelope(ownerA, orgA, 'Biên bản nghiệm thu pending', {
      parentEnvelopeId: parentPendingChild,
      relationshipKind: 'addendum',
    });
    await adminReplica(
      `UPDATE ludy_sign.envelope SET seal_status = 'pending' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, childPending],
    );

    const parentFailedChild = await createSealedEnvelope(ownerA, orgA, 'HD co nghiem thu loi niem phong');
    const childFailed = await createSealedEnvelope(ownerA, orgA, 'Biên bản nghiệm thu failed', {
      parentEnvelopeId: parentFailedChild,
      relationshipKind: 'addendum',
    });
    await adminReplica(
      `UPDATE ludy_sign.envelope SET seal_status = 'failed' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, childFailed],
    );

    const fullEnv = await createSealedEnvelope(ownerA, orgA, 'HD du chung tu doc duoc');
    await createSealedEnvelope(ownerA, orgA, 'Biên bản nghiệm thu hoàn tất', {
      parentEnvelopeId: fullEnv,
      relationshipKind: 'addendum',
    });

    const proofPdf = await ingestPdf(ownerA, orgA, `deposit-proof-${randomUUID()}`);
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_deposit (
         org_id, envelope_id, amount, currency, memo_token, signer_proof_file_id, signer_proof_filename, signer_proof_sha256
       ) VALUES ($1::uuid, $2::uuid, 5000000, 'VND', 'CK-PROOF1', $3::uuid, 'unc-chuyen-khoan.pdf', $4)`,
      [orgA, fullEnv, proofPdf.fileId, proofPdf.sha256],
    );

    const signerId = randomUUID();
    const invoicePdf = await ingestPdf(ownerA, orgA, `hoa-don-gtgt-${randomUUID()}`);
    await adminReplica(
      `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, routing_order, signer_role, role_label, name, status)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'signer', 'Bên B', 'Signer B', 'signed')`,
      [orgA, signerId, fullEnv],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.field (
         org_id, envelope_id, signer_id, field_type, page_number, x_norm, y_norm, w_norm, h_norm,
         label, attachment_file_id, attachment_filename, attachment_content_type, attachment_size_bytes, attachment_sha256
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'attachment', 1, 0.1, 0.1, 0.2, 0.05,
         'Hóa đơn GTGT', $4::uuid, 'hoa-don-gtgt-001.pdf', 'application/pdf', 120, $5)`,
      [orgA, fullEnv, signerId, invoicePdf.fileId, invoicePdf.sha256],
    );

    const res = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      { dateFrom: '2026-04-01', dateTo: '2026-06-30' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    expect(res.items.find((i) => i.envelopeId === parentPendingChild)?.taxAuditMatrix).toMatchObject({
      completeCount: 1,
      acceptance: { status: 'missing', source: 'none' },
    });
    expect(res.items.find((i) => i.envelopeId === parentFailedChild)?.taxAuditMatrix).toMatchObject({
      completeCount: 1,
      acceptance: { status: 'missing', source: 'none' },
    });
    expect(res.items.find((i) => i.envelopeId === fullEnv)?.taxAuditMatrix).toMatchObject({
      applicable: true,
      completeCount: 3,
      totalCount: 4,
      isComplete: false,
      contract: { status: 'present', source: 'sealed_envelope' },
      acceptance: { status: 'present', source: 'child_acceptance' },
      invoice: { status: 'missing', source: 'attachment_invoice_unverified' },
      bankProof: { status: 'present', source: 'deposit_proof' },
      missingPieces: ['invoice'],
    });

    // Contract-prefixed addendum child must NOT grant acceptance credit to its parent.
    const parentContractPrefixedAddendum = await createSealedEnvelope(ownerA, orgA, 'HD cha co phu luc ten hop dong');
    await createSealedEnvelope(ownerA, orgA, 'Hợp đồng dịch vụ kèm biên bản nghiệm thu', {
      parentEnvelopeId: parentContractPrefixedAddendum,
      relationshipKind: 'addendum',
    });
    const resPrefixedAddendum = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      { dateFrom: '2026-04-01', dateTo: '2026-06-30' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(
      resPrefixedAddendum.items.find((i) => i.envelopeId === parentContractPrefixedAddendum)?.taxAuditMatrix,
    ).toMatchObject({
      completeCount: 1,
      contract: { status: 'present', source: 'sealed_envelope' },
      acceptance: { status: 'missing', source: 'none' },
    });

    // Cross-org unreadable attachment/proof must not credit invoice or bankProof
    const foreignEnv = await createSealedEnvelope(ownerA, orgA, 'HD tep khac org');
    const foreignSignerId = randomUUID();
    const foreignFile = await ingestPdf(ownerB, orgB, `foreign-invoice-${randomUUID()}`);
    await adminReplica(
      `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, routing_order, signer_role, role_label, name, status)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'signer', 'Bên B', 'Signer B', 'signed')`,
      [orgA, foreignSignerId, foreignEnv],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.field (
         org_id, envelope_id, signer_id, field_type, page_number, x_norm, y_norm, w_norm, h_norm,
         label, attachment_file_id, attachment_filename, attachment_content_type, attachment_size_bytes, attachment_sha256
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'attachment', 1, 0.1, 0.1, 0.2, 0.05,
         'Hóa đơn GTGT', $4::uuid, 'hoa-don-gtgt-foreign.pdf', 'application/pdf', 120, $5)`,
      [orgA, foreignEnv, foreignSignerId, foreignFile.fileId, foreignFile.sha256],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_deposit (
         org_id, envelope_id, amount, currency, memo_token, signer_proof_file_id, signer_proof_filename, signer_proof_sha256
       ) VALUES ($1::uuid, $2::uuid, 5000000, 'VND', 'CK-FOREIGN1', $3::uuid, 'unc-foreign.pdf', $4)`,
      [orgA, foreignEnv, foreignFile.fileId, foreignFile.sha256],
    );
    // Negative filename attachments (vat tu & vietqr) must not credit invoice or bankProof
    await adminReplica(
      `INSERT INTO ludy_sign.field (
         org_id, envelope_id, signer_id, field_type, page_number, x_norm, y_norm, w_norm, h_norm,
         label, attachment_file_id, attachment_filename, attachment_content_type, attachment_size_bytes, attachment_sha256
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'attachment', 1, 0.1, 0.2, 0.2, 0.05,
         'Danh mục vật tư', $4::uuid, 'danh-muc-vat-tu.pdf', 'application/pdf', 120, $5),
         ($1::uuid, $2::uuid, $3::uuid, 'attachment', 1, 0.1, 0.3, 0.2, 0.05,
         'Mã thanh toán', $4::uuid, 'vietqr.png', 'image/png', 120, $5)`,
      [orgA, foreignEnv, foreignSignerId, proofPdf.fileId, proofPdf.sha256],
    );

    const resForeign = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      { dateFrom: '2026-04-01', dateTo: '2026-06-30' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(resForeign.items.find((i) => i.envelopeId === foreignEnv)?.taxAuditMatrix).toMatchObject({
      completeCount: 1,
      invoice: { status: 'missing', source: 'none' },
      bankProof: { status: 'missing', source: 'none' },
    });

    // Linked termination child of a failed-seal parent must NOT earn contract: present
    const failedParent = await createSealedEnvelope(ownerA, orgA, 'HD cha niem phong loi');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET seal_status = 'failed' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, failedParent],
    );
    const termOfFailedParent = await createSealedEnvelope(ownerA, orgA, 'Biên bản thanh lý HD loi', {
      parentEnvelopeId: failedParent,
      relationshipKind: 'termination',
    });

    const resFailedParent = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      { dateFrom: '2026-04-01', dateTo: '2026-06-30' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(
      resFailedParent.items.find((i) => i.envelopeId === termOfFailedParent)?.taxAuditMatrix,
    ).toMatchObject({
      completeCount: 1,
      contract: { status: 'missing', source: 'none' },
      acceptance: { status: 'present', source: 'parent_envelope' },
    });

    // Revised acceptance addendum traversal: completed contract -> voided acceptance addendum -> sealed revision
    const rootContractSealed = await createSealedEnvelope(ownerA, orgA, 'HD goc co nghiem thu sua doi');
    const voidedAddendum = await createSealedEnvelope(ownerA, orgA, 'Biên bản nghiệm thu ban dau', {
      parentEnvelopeId: rootContractSealed,
      relationshipKind: 'addendum',
    });
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'voided' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, voidedAddendum],
    );
    const sealedRevision = await createSealedEnvelope(ownerA, orgA, 'Biên bản nghiệm thu ban dau', {
      parentEnvelopeId: voidedAddendum,
      relationshipKind: 'revision',
    });

    // Unsealed revision must NOT credit the root contract
    const rootContractUnsealedRev = await createSealedEnvelope(ownerA, orgA, 'HD goc co revision chua niem phong');
    const voidedAddendum2 = await createSealedEnvelope(ownerA, orgA, 'Biên bản nghiệm thu lan 2', {
      parentEnvelopeId: rootContractUnsealedRev,
      relationshipKind: 'addendum',
    });
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'voided' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, voidedAddendum2],
    );
    const pendingRevision = await createSealedEnvelope(ownerA, orgA, 'Biên bản nghiệm thu lan 2', {
      parentEnvelopeId: voidedAddendum2,
      relationshipKind: 'revision',
    });
    await adminReplica(
      `UPDATE ludy_sign.envelope SET seal_status = 'pending' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, pendingRevision],
    );

    const resRevised = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      { dateFrom: '2026-04-01', dateTo: '2026-06-30' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(
      resRevised.items.find((i) => i.envelopeId === rootContractSealed)?.taxAuditMatrix,
    ).toMatchObject({
      completeCount: 2,
      contract: { status: 'present', source: 'sealed_envelope' },
      acceptance: { status: 'present', source: 'child_acceptance' },
    });
    expect(
      resRevised.items.find((i) => i.envelopeId === sealedRevision)?.taxAuditMatrix,
    ).toMatchObject({
      completeCount: 2,
      contract: { status: 'present', source: 'sealed_envelope' },
      acceptance: { status: 'present', source: 'standalone_acceptance' },
    });
    expect(
      resRevised.items.find((i) => i.envelopeId === rootContractUnsealedRev)?.taxAuditMatrix,
    ).toMatchObject({
      completeCount: 1,
      contract: { status: 'present', source: 'sealed_envelope' },
      acceptance: { status: 'missing', source: 'none' },
    });

    // Revised contract chain: voided contract v1 -> sealed revision v2 -> acceptance addendum & termination
    const contractV1 = await createSealedEnvelope(ownerA, orgA, 'HD goc v1 da huy');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'voided' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, contractV1],
    );
    const contractV2 = await createSealedEnvelope(ownerA, orgA, 'HD goc v2 da ky', {
      parentEnvelopeId: contractV1,
      relationshipKind: 'revision',
    });
    const addendumOfV2 = await createSealedEnvelope(ownerA, orgA, 'Biên bản nghiệm thu v2', {
      parentEnvelopeId: contractV2,
      relationshipKind: 'addendum',
    });
    const termOfV2 = await createSealedEnvelope(ownerA, orgA, 'Biên bản thanh lý v2', {
      parentEnvelopeId: contractV2,
      relationshipKind: 'termination',
    });

    const resRevisedContract = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      { dateFrom: '2026-04-01', dateTo: '2026-06-30' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(
      resRevisedContract.items.find((i) => i.envelopeId === addendumOfV2)?.taxAuditMatrix,
    ).toMatchObject({
      completeCount: 2,
      contract: { status: 'present', source: 'sealed_envelope' },
      acceptance: { status: 'present', source: 'parent_envelope' },
    });
    expect(
      resRevisedContract.items.find((i) => i.envelopeId === termOfV2)?.taxAuditMatrix,
    ).toMatchObject({
      completeCount: 2,
      contract: { status: 'present', source: 'sealed_envelope' },
      acceptance: { status: 'present', source: 'parent_envelope' },
    });
  });
});
