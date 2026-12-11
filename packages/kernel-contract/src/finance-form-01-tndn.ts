// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for Circular 78/2014 & Circular 96/2015 Form 01/TNDN (purchases without invoice, Wave 70d, Refs #8128).
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const zForm01TndnInput = z
  .strictObject({
    from: zLocalDate,
    to: zLocalDate,
    legalEntityId: zId.optional(),
  })
  .refine((v) => v.from <= v.to, {
    message: 'from must be on or before to',
    path: ['to'],
  });
export type Form01TndnInput = z.infer<typeof zForm01TndnInput>;

export const zForm01TndnRow = z.strictObject({
  index: z.number().int().positive(),
  documentId: zId,
  purchaseDate: zLocalDate,
  sellerName: z.string(),
  sellerAddressOrId: z.string(),
  description: z.string(),
  quantity: z.string(),
  unitPrice: z.string(),
  totalAmount: z.string(),
  missingSellerInfo: z.boolean(),
});
export type Form01TndnContractRow = z.infer<typeof zForm01TndnRow>;

export const zForm01TndnReport = z.strictObject({
  legalEntityId: zId,
  from: zLocalDate,
  to: zLocalDate,
  rows: z.array(zForm01TndnRow),
  rowCount: z.number().int().nonnegative(),
  totalAmount: z.string(),
  missingSellerInfoCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type Form01TndnContractReport = z.infer<typeof zForm01TndnReport>;
