// SPDX-License-Identifier: AGPL-3.0-only
// Outbound 6-digit OTP email renderer and ephemeral worker-RAM AES-256-GCM transport wrapper
// for public read-only note share links (Wave 17A Slice 2, Refs #8344, Refs #8337, ADR-0034, ADR-0062).
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { zNoteShareOtpMailPayload, zNotebookShareOtpMailPayload } from '@ludy/kernel-contract';

const WRAP_KEY_BYTES = 32;
const WRAP_ALPHABET = 'abcdefghijklmnop';
const SEALED_OTP_SHAPE = /^gcm1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{22})$/;

function oneLine(raw: string, max: number): string {
  let out = '';
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    out += code < 32 || code === 127 ? ' ' : ch;
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, max);
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function decodeWrapKey(wrapKey: string): Buffer {
  if (!/^[a-p]{64}$/.test(wrapKey)) {
    throw new Error('Invalid ephemeral OTP wrap key');
  }
  const out = Buffer.allocUnsafe(WRAP_KEY_BYTES);
  for (let i = 0; i < WRAP_KEY_BYTES; i += 1) {
    const hi = wrapKey.charCodeAt(i * 2) - 97;
    const lo = wrapKey.charCodeAt(i * 2 + 1) - 97;
    out[i] = (hi << 4) | lo;
  }
  return out;
}

/** Generates a 256-bit throwaway symmetric key encoded strictly as [a-p]{64} (zero digits, compatible with CommandDef.sealedInput). */
export function generateNoteShareOtpWrapKey(): string {
  const bytes = randomBytes(WRAP_KEY_BYTES);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    out += WRAP_ALPHABET[b >> 4]! + WRAP_ALPHABET[b & 0x0f]!;
  }
  bytes.fill(0);
  return out;
}

/** Seals a 6-digit OTP code under an ephemeral worker-RAM key so plaintext OTPs never cross Runtime command outputs. */
export function sealNoteShareOtpCode(code: string, wrapKey: string, aad: string): string {
  const key = decodeWrapKey(wrapKey);
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `gcm1.${iv.toString('base64url')}.${ct.toString('base64url')}.${tag.toString('base64url')}`;
  } finally {
    key.fill(0);
  }
}

/** Opens an ephemerally sealed 6-digit OTP code in worker RAM using the same throwaway key and AAD. */
export function openNoteShareOtpCode(sealed: string, wrapKey: string, aad: string): string {
  const match = SEALED_OTP_SHAPE.exec(sealed);
  if (!match) {
    throw new Error('Malformed ephemeral OTP envelope');
  }
  const key = decodeWrapKey(wrapKey);
  try {
    const iv = Buffer.from(match[1]!, 'base64url');
    const ct = Buffer.from(match[2]!, 'base64url');
    const tag = Buffer.from(match[3]!, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } finally {
    key.fill(0);
  }
}

export function renderNoteShareOtpMail(
  raw: unknown,
  context: {
    brand?: string;
    code: string;
  },
): { text: string; html: string } {
  const mail = zNoteShareOtpMailPayload.parse(raw);
  const brand = oneLine(context.brand ?? 'Ludy', 80);
  const orgName = oneLine(mail.orgName, 200);
  const code = oneLine(context.code, 12);
  const isEn = mail.lang === 'en';

  if (isEn) {
    const text = [
      `Your verification code to view a shared note from ${orgName}`,
      '',
      `Verification code: ${code}`,
      '',
      'This code expires in 10 minutes. Enter it on the shared note page to continue.',
      'If you did not request this code, you can safely ignore this email.',
      '',
      brand,
    ].join('\n');

    const html = `<!doctype html><html lang="en"><body style="margin:0;padding:24px;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px">
    <p style="margin:0 0 8px;font-size:12px;font-weight:600;color:#64748b;text-transform:uppercase">${escapeHtml(brand)}</p>
    <h1 style="margin:0 0 12px;font-size:20px;color:#0f172a">Verification code</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6">Enter this 6-digit code to view the shared note from <strong>${escapeHtml(orgName)}</strong>:</p>
    <div style="margin:0 0 18px;padding:16px;background:#f1f5f9;border-radius:8px;text-align:center;font-size:28px;font-weight:700;letter-spacing:6px;color:#0f172a">${escapeHtml(code)}</div>
    <p style="margin:0;font-size:12px;color:#64748b">The code expires in 10 minutes. If you did not request this code, please ignore this email.</p>
  </div>
</body></html>`;
    return { text, html };
  }

  const text = [
    `Mã xác thực xem ghi chú được chia sẻ từ ${orgName}`,
    '',
    `Mã xác thực 6 số: ${code}`,
    '',
    'Mã có hiệu lực trong 10 phút. Nhập mã này trên trang ghi chú công khai để tiếp tục.',
    'Nếu bạn không yêu cầu mã này, bạn có thể bỏ qua email này.',
    '',
    brand,
  ].join('\n');

  const html = `<!doctype html><html lang="vi"><body style="margin:0;padding:24px;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px">
    <p style="margin:0 0 8px;font-size:12px;font-weight:600;color:#64748b;text-transform:uppercase">${escapeHtml(brand)}</p>
    <h1 style="margin:0 0 12px;font-size:20px;color:#0f172a">Mã xác thực xem ghi chú</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6">Nhập mã 6 số dưới đây để xem ghi chú được chia sẻ từ <strong>${escapeHtml(orgName)}</strong>:</p>
    <div style="margin:0 0 18px;padding:16px;background:#f1f5f9;border-radius:8px;text-align:center;font-size:28px;font-weight:700;letter-spacing:6px;color:#0f172a">${escapeHtml(code)}</div>
    <p style="margin:0;font-size:12px;color:#64748b">Mã có hiệu lực trong 10 phút. Nếu bạn không yêu cầu mã này, vui lòng bỏ qua email này.</p>
  </div>
</body></html>`;
  return { text, html };
}

export function renderNotebookShareOtpMail(
  raw: unknown,
  context: {
    brand?: string;
    code: string;
  },
): { text: string; html: string } {
  const mail = zNotebookShareOtpMailPayload.parse(raw);
  const brand = oneLine(context.brand ?? 'Ludy', 80);
  const orgName = oneLine(mail.orgName, 200);
  const code = oneLine(context.code, 12);
  const isEn = mail.lang === 'en';

  if (isEn) {
    const text = [
      `Your verification code to view a shared Wiki from ${orgName}`,
      '',
      `Verification code: ${code}`,
      '',
      'This code expires in 10 minutes. Enter it on the shared Wiki page to continue.',
      'If you did not request this code, you can safely ignore this email.',
      '',
      brand,
    ].join('\n');

    const html = `<!doctype html><html lang="en"><body style="margin:0;padding:24px;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px">
    <p style="margin:0 0 8px;font-size:12px;font-weight:600;color:#64748b;text-transform:uppercase">${escapeHtml(brand)}</p>
    <h1 style="margin:0 0 12px;font-size:20px;color:#0f172a">Wiki verification code</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6">Enter this 6-digit code to view the shared Wiki from <strong>${escapeHtml(orgName)}</strong>:</p>
    <div style="margin:0 0 18px;padding:16px;background:#f1f5f9;border-radius:8px;text-align:center;font-size:28px;font-weight:700;letter-spacing:6px;color:#0f172a">${escapeHtml(code)}</div>
    <p style="margin:0;font-size:12px;color:#64748b">The code expires in 10 minutes. If you did not request this code, please ignore this email.</p>
  </div>
</body></html>`;
    return { text, html };
  }

  const text = [
    `Mã xác thực xem Wiki được chia sẻ từ ${orgName}`,
    '',
    `Mã xác thực 6 số: ${code}`,
    '',
    'Mã có hiệu lực trong 10 phút. Nhập mã này trên trang Wiki công khai để tiếp tục.',
    'Nếu bạn không yêu cầu mã này, bạn có thể bỏ qua email này.',
    '',
    brand,
  ].join('\n');

  const html = `<!doctype html><html lang="vi"><body style="margin:0;padding:24px;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px">
    <p style="margin:0 0 8px;font-size:12px;font-weight:600;color:#64748b;text-transform:uppercase">${escapeHtml(brand)}</p>
    <h1 style="margin:0 0 12px;font-size:20px;color:#0f172a">Mã xác thực xem Wiki</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6">Nhập mã 6 số dưới đây để xem Wiki được chia sẻ từ <strong>${escapeHtml(orgName)}</strong>:</p>
    <div style="margin:0 0 18px;padding:16px;background:#f1f5f9;border-radius:8px;text-align:center;font-size:28px;font-weight:700;letter-spacing:6px;color:#0f172a">${escapeHtml(code)}</div>
    <p style="margin:0;font-size:12px;color:#64748b">Mã có hiệu lực trong 10 phút. Nếu bạn không yêu cầu mã này, vui lòng bỏ qua email này.</p>
  </div>
</body></html>`;
  return { text, html };
}
