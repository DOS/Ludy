// SPDX-License-Identifier: AGPL-3.0-only
// The payload of a VietQR code (NAPAS 247 transfer to an account, EMVCo merchant-presented QR, service code QRIBFTTA) for a transfer of a known amount with a memo (#6709). Pure and offline: no
// bank is called and nothing moves; the payload is only the text a banking app reads from the picture. The payload is built when, and only when, the bank has a verified NAPAS BIN (`VN_BANK_BINS` in
// banks.ts, sourced 2026-12-06, #6709 and #2535): a missing BIN or an input that does not fit the format gives null, and the caller sends its mail without a code. A BIN is never written from memory,
// because a wrong one sends a payment to the wrong bank.
import { Decimal } from 'decimal.js';
import { vietQrBinOf } from './banks.ts';

const NAPAS_GUID = 'A000000727';
const NAPAS_SERVICE_CODE = 'QRIBFTTA';
const CURRENCY_VND = '704';
const COUNTRY_VN = 'VN';
const BIN_PATTERN = /^[0-9]{6}$/;
const ACCOUNT_PATTERN = /^[A-Za-z0-9]{4,34}$/;
// The transfer note: letters and digits only (the alphabet every bank app keeps), at most 25 characters (the shortest note a bank app is known to keep whole).
export const VIETQR_MEMO_PATTERN = /^[A-Za-z0-9]{1,25}$/;
// The amount field holds 13 characters at most.
const AMOUNT_MAX_CHARS = 13;

/** CRC-16/CCITT-FALSE (polynomial 0x1021, initial value 0xFFFF, no final xor) of an ASCII text, as four capital hex digits: the checksum EMVCo puts at the end of a payload. */
export function crc16Ccitt(text: string): string {
  let crc = 0xffff;
  for (let i = 0; i < text.length; i += 1) {
    crc ^= (text.charCodeAt(i) & 0xff) << 8;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

// One tag-length-value field; every value here is ASCII, so its length is its characters.
function tlv(tag: string, value: string): string {
  return `${tag}${String(value.length).padStart(2, '0')}${value}`;
}

export interface VietQrInput {
  /** The receiving bank's verified 6-digit NAPAS BIN. */
  bin: string;
  /** The receiving account number: letters and digits, 4 to 34, spaces are dropped. */
  accountNumber: string;
  /** The amount in dong, a positive whole number as a decimal string. */
  amount: string;
  /** The transfer note (VIETQR_MEMO_PATTERN). */
  memo: string;
}

/**
 * The payload of a dynamic VietQR (point of initiation 12) for this transfer, or null when an input does not fit the format: a BIN that is not 6 digits, an account that is not 4 to 34 letters or digits,
 * an amount that is not a positive whole number of dong of 13 characters at most, or a note outside the bank-safe alphabet. Amounts are read with decimal.js, never a JS number.
 */
export function buildVietQrPayload(input: VietQrInput): string | null {
  const bin = input.bin.trim();
  const accountNumber = input.accountNumber.replace(/\s+/g, '');
  const memo = input.memo.trim();
  if (!BIN_PATTERN.test(bin) || !ACCOUNT_PATTERN.test(accountNumber) || !VIETQR_MEMO_PATTERN.test(memo)) return null;
  if (!/^\d+(\.\d+)?$/.test(input.amount.trim())) return null;
  const amount = new Decimal(input.amount.trim());
  if (!amount.isInteger() || amount.lte(0)) return null;
  const dong = amount.toFixed(0);
  if (dong.length > AMOUNT_MAX_CHARS) return null;
  const beneficiary = tlv('00', bin) + tlv('01', accountNumber);
  const merchantAccount = tlv('00', NAPAS_GUID) + tlv('01', beneficiary) + tlv('02', NAPAS_SERVICE_CODE);
  const unsigned = tlv('00', '01') + tlv('01', '12') + tlv('38', merchantAccount) + tlv('53', CURRENCY_VND) + tlv('54', dong) + tlv('58', COUNTRY_VN) + tlv('62', tlv('08', memo)) + '6304';
  return `${unsigned}${crc16Ccitt(unsigned)}`;
}

/** The sourced BIN of a bank of the list (`VN_BANK_BINS`), shaped as the lookup of `vietQrForBank`; undefined for a bank without one. */
const sourcedBin = (code: string): { napasBin: string } | undefined => {
  const napasBin = vietQrBinOf(code);
  return napasBin === undefined ? undefined : { napasBin };
};

/**
 * The payload for an account at a bank of the list (banks.ts), or null when the bank has no verified NAPAS BIN there (`VN_BANK_BINS`; a bank without one is named, with the reason, in that comment) or the code
 * is not a bank of the list. The caller sends its mail without a QR on null; nothing here fills a BIN in. `lookup` is the BIN source; a test passes its own.
 */
export function vietQrForBank(bankCode: string, input: Omit<VietQrInput, 'bin'>, lookup: (code: string) => { napasBin?: string | undefined } | undefined = sourcedBin): string | null {
  const bin = lookup(bankCode.trim().toUpperCase())?.napasBin;
  return bin === undefined ? null : buildVietQrPayload({ ...input, bin });
}
