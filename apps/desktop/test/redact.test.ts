// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { createLogger, redact } from '../src/redact.ts';

describe('redact', () => {
  it('redacts desktop tokens, one-time codes, and Bearer headers case-insensitively', () => {
    const token = `crx_${'a'.repeat(43)}`;
    const code = `crc_${'b'.repeat(43)}`;
    expect(redact(`auth failed for ${token} and ${code}`)).toBe('auth failed for [redacted] and [redacted]');
    expect(redact('Authorization: Bearer secret-jwt-value')).toBe('Authorization: [redacted]');
    expect(redact('authorization: bearer lower-case-secret')).toBe('authorization: [redacted]');
    expect(redact('AUTHORIZATION: BEARER UPPER-CASE-SECRET')).toBe('AUTHORIZATION: [redacted]');
  });

  it('redacts OAuth and presigned URL query/KV secrets while keeping non-secret diagnostics intact', () => {
    const url =
      'https://s3.example.vn/bucket/audio.webm?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261205&X-Amz-Security-Token=FwoGZXIvYXdzE&X-Amz-Signature=deadbeef1234&Signature=sig9876';
    const redactedUrl = redact(url);
    expect(redactedUrl).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256');
    expect(redactedUrl).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(redactedUrl).not.toContain('FwoGZXIvYXdzE');
    expect(redactedUrl).not.toContain('deadbeef1234');
    expect(redactedUrl).not.toContain('sig9876');
    expect(redactedUrl).toContain('X-Amz-Credential=[redacted]');
    expect(redactedUrl).toContain('X-Amz-Security-Token=[redacted]');
    expect(redactedUrl).toContain('X-Amz-Signature=[redacted]');
    expect(redactedUrl).toContain('Signature=[redacted]');

    const oauthCallback = 'GET /ludy-desktop/callback?code=authcode123&state=csrfstate456&code_verifier=pkce789&token=tok000';
    expect(redact(oauthCallback)).toBe(
      'GET /ludy-desktop/callback?code=[redacted]&state=[redacted]&code_verifier=[redacted]&token=[redacted]',
    );
    expect(redact(`token=crx_${'a'.repeat(43)}`)).toBe('token=[redacted]');

    const jsonLine = '{"code_verifier":"v-secret","code":"c-secret","state":"s-secret","token":"t-secret","status":400}';
    const redactedJson = redact(jsonLine);
    expect(redactedJson).not.toContain('v-secret');
    expect(redactedJson).not.toContain('c-secret');
    expect(redactedJson).not.toContain('s-secret');
    expect(redactedJson).not.toContain('t-secret');
    expect(redactedJson).toContain('"status":400');

    expect(redact('wasapi helper exited mid-capture (code 1)')).toBe('wasapi helper exited mid-capture (code 1)');
    expect(redact('upload failed with status code: 503')).toBe('upload failed with status code: 503');
  });

  it('createLogger redacts every message passed to the writer', () => {
    const lines: string[] = [];
    const log = createLogger((line) => lines.push(line));
    log('callback failed code_verifier=myverifier state=mystate Bearer tok123');
    expect(lines).toEqual(['callback failed code_verifier=[redacted] state=[redacted] [redacted]']);
  });
});
