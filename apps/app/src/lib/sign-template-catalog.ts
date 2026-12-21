// SPDX-License-Identifier: AGPL-3.0-only
// Pure UI helpers for eSign Wave 37A-2 External Template Catalog (#11284).

export function canManageTemplateCatalog(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function validateCatalogSourceForm(input: {
  name: string;
  baseUrl: string;
}): string | null {
  const name = input.name.trim();
  if (!name || name.length > 120) {
    return 'Tên nguồn mẫu phải từ 1 đến 120 ký tự.';
  }
  const rawUrl = input.baseUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return 'URL nguồn mẫu phải là địa chỉ HTTPS hợp lệ (ví dụ: https://luat.app/api/catalog).';
  }
  if (parsed.protocol !== 'https:') {
    return 'URL nguồn mẫu bắt buộc dùng giao thức HTTPS.';
  }
  if (parsed.username || parsed.password) {
    return 'URL nguồn mẫu không được chứa user:pass@.';
  }
  if (parsed.port && parsed.port !== '443') {
    return 'URL nguồn mẫu chỉ hỗ trợ cổng HTTPS mặc định (443).';
  }
  if (parsed.search || parsed.hash) {
    return 'URL nguồn mẫu không được chứa query string (?) hoặc fragment (#).';
  }
  return null;
}
