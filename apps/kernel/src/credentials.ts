// The open-source credential broker (crove-local, ADR-0025 decision 2): the vault, keyed from configuration. The key
// stays outside the database: in CREDENTIAL_KEY, or in the file CREDENTIAL_KEY_FILE names (created with a fresh key
// when missing, for the all-in-one container). docs/runbooks/credential-key.md has rotation and loss.
import {
  CredentialVault,
  DomainError,
  generateVaultKey,
  parseVaultKey,
  type CredentialBinding,
  type CredentialBroker,
  type SealedCredential,
} from '@ludy/kernel-runtime';
import type { Config } from './config.ts';
import { keyFromFile } from './key-file.ts';

// Channel provider id for the optional org + legal-entity scoped GDT e-invoice portal password (Wave 36-2, #13684).
// Stored encrypted in ludy_kernel.credential; never returned in plaintext; human always solves every CAPTCHA.
export const GDT_PORTAL_CREDENTIAL_PROVIDER = 'gdt_einvoice_portal';
const GDT_PORTAL_PASSWORD_MAX = 128;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function gdtPortalCredentialBinding(orgId: string, legalEntityId: string): CredentialBinding {
  const cleanOrg = orgId.trim().toLowerCase();
  const cleanEntity = legalEntityId.trim().toLowerCase();
  if (!cleanOrg || !cleanEntity || cleanOrg.includes('\u0000') || cleanEntity.includes('\u0000')) {
    throw new DomainError('INVALID', 400, 'Thiếu thông tin tổ chức hoặc pháp nhân cho mật khẩu cổng thuế');
  }
  return { orgId: cleanOrg, provider: GDT_PORTAL_CREDENTIAL_PROVIDER, externalAccountId: cleanEntity };
}

export function sealGdtPortalPassword(
  broker: CredentialBroker,
  orgId: string,
  legalEntityId: string,
  password: string,
): SealedCredential {
  if (!password || password.length > GDT_PORTAL_PASSWORD_MAX || hasControlChar(password)) {
    throw new DomainError('INVALID', 400, 'Mật khẩu cổng thuế không hợp lệ');
  }
  const binding = gdtPortalCredentialBinding(orgId, legalEntityId);
  return broker.seal(JSON.stringify({ v: 1, kind: GDT_PORTAL_CREDENTIAL_PROVIDER, password }), binding);
}

export function openGdtPortalPassword(
  broker: CredentialBroker,
  sealed: SealedCredential,
  orgId: string,
  legalEntityId: string,
): string {
  const binding = gdtPortalCredentialBinding(orgId, legalEntityId);
  try {
    const plain = broker.open(sealed, binding);
    const parsed = JSON.parse(plain) as { v?: unknown; kind?: unknown; password?: unknown } | null;
    if (
      !parsed ||
      parsed.v !== 1 ||
      parsed.kind !== GDT_PORTAL_CREDENTIAL_PROVIDER ||
      typeof parsed.password !== 'string' ||
      parsed.password.length === 0 ||
      parsed.password.length > GDT_PORTAL_PASSWORD_MAX ||
      hasControlChar(parsed.password)
    ) {
      throw new Error('invalid payload');
    }
    return parsed.password;
  } catch (error) {
    if (error instanceof DomainError && error.code === 'BROKER_NOT_CONFIGURED') throw error;
    throw new DomainError('PORTAL_CREDENTIAL_INVALID', 500, 'Không mở được mật khẩu cổng thuế đã mã hóa; hãy xóa và lưu lại');
  }
}

// Without a key nothing is sealed or opened: connecting a channel answers 503.
export const noCredentialBroker: CredentialBroker = {
  id: 'none',
  seal() {
    throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
  },
  open() {
    throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
  },
};

function credentialKeyFromFile(path: string): string {
  return keyFromFile(path, generateVaultKey, (created) =>
    console.warn(
      `[credentials] created a new credential key at ${created}. If this deployment had connected channels, its key file was lost and ` +
        'every channel must be reconnected; back the key up apart from the database (docs/runbooks/credential-key.md)',
    ),
  );
}

export function createCredentialBroker(config: Pick<Config, 'CREDENTIAL_KEY' | 'CREDENTIAL_KEY_FILE' | 'CREDENTIAL_KEY_PREVIOUS'>): CredentialBroker {
  const current = config.CREDENTIAL_KEY ?? (config.CREDENTIAL_KEY_FILE ? credentialKeyFromFile(config.CREDENTIAL_KEY_FILE) : null);
  if (!current) return noCredentialBroker;
  const keys = [parseVaultKey(current)];
  if (config.CREDENTIAL_KEY_PREVIOUS) {
    const previous = parseVaultKey(config.CREDENTIAL_KEY_PREVIOUS);
    if (previous.id !== keys[0]?.id) keys.push(previous);
  }
  return new CredentialVault(keys);
}
