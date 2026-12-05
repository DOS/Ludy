// SPDX-License-Identifier: AGPL-3.0-only
// Nothing secret reaches a log line: the shell's tokens (`crx_`), one-time codes (`crc_`) and anything shaped like a PKCE verifier are
// replaced before a message is written. The logger is the only place the shell writes text outside the tray.
const SECRET = /\b(?:crx|crc)_[A-Za-z0-9_-]{8,}|\bBearer\s+\S+/gi;
const QUERY_KV_SECRET =
  /([?&;,\s({[]|^)(code_verifier|code|state|token|x-amz-signature|x-amz-credential|x-amz-security-token|signature)=(?!\[redacted\])("[^"]*"|'[^']*'|[^&\s;,)}\]"']+)/gi;
const COLON_KV_SECRET =
  /((?:^|[{,\s])["']?(?:code_verifier|token|x-amz-signature|x-amz-credential|x-amz-security-token|signature)["']?\s*:\s*)(?!\[redacted\])("[^"]*"|'[^']*'|[^\s,}\]]+)/gi;
const QUOTED_COLON_SECRET =
  /((?:^|[{,\s])["'](?:code|state)["']\s*:\s*)(?!\[redacted\])("[^"]*"|'[^']*'|[^\s,}\]]+)/gi;

export function redact(text: string): string {
  return text
    .replace(SECRET, '[redacted]')
    .replace(QUERY_KV_SECRET, '$1$2=[redacted]')
    .replace(COLON_KV_SECRET, '$1[redacted]')
    .replace(QUOTED_COLON_SECRET, '$1[redacted]');
}

export type Logger = (message: string) => void;

export function createLogger(write: (line: string) => void): Logger {
  return (message) => write(redact(message));
}
