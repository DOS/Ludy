// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant guardrails for Ludy Desktop fuses, packaging, renderer sandboxing, IPC/session permissions,
// and WASAPI helper boundaries (#6596). Self-contained under test/invariant/ with no imports outside Node and Vitest.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DESKTOP_ROOT = new URL('../../', import.meta.url);
const readDesktopFile = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, DESKTOP_ROOT)), 'utf8').replace(/\r\n/g, '\n');

const REGEX_PREV_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
// Non-whitespace, non-identifier, non-punctuator sentinel emitted at the end of masked
// string, template, and regex literals so division after a literal (e.g. `+'1' / 2` or
// `'a'! / 2`) is never misclassified as starting a regex literal.
const VALUE_SENTINEL = String.fromCharCode(1);

const canStartRegex = (maskedOut: readonly string[], endIdx: number = maskedOut.length - 1): boolean => {
  let j = endIdx;
  while (j >= 0 && /\s/.test(maskedOut[j] ?? '')) j--;
  if (j < 0) return true;
  const prev = maskedOut[j] ?? '';
  if (prev === VALUE_SENTINEL) return false;
  if (prev === ')') {
    let parenDepth = 0;
    let p = j;
    while (p >= 0) {
      const ch = maskedOut[p] ?? '';
      if (ch === ')') parenDepth++;
      else if (ch === '(') {
        parenDepth--;
        if (parenDepth === 0) break;
      }
      p--;
    }
    if (p <= 0) return false;
    let wEnd = p - 1;
    while (wEnd >= 0 && /\s/.test(maskedOut[wEnd] ?? '')) wEnd--;
    if (wEnd < 0 || !/[A-Za-z0-9_$]/.test(maskedOut[wEnd] ?? '')) return false;
    let wStart = wEnd;
    while (wStart >= 0 && /[A-Za-z0-9_$]/.test(maskedOut[wStart] ?? '')) wStart--;
    let beforeWord = wStart;
    while (beforeWord >= 0 && /\s/.test(maskedOut[beforeWord] ?? '')) beforeWord--;
    if (beforeWord >= 0 && maskedOut[beforeWord] === '.') return false;
    return CONTROL_PAREN_KEYWORDS.has(maskedOut.slice(wStart + 1, wEnd + 1).join(''));
  }
  if ((prev === '+' || prev === '-') && j > 0 && maskedOut[j - 1] === prev) return false;
  if (prev === '!') return canStartRegex(maskedOut, j - 1);
  if (/[([{},;:?&|=+\-*%^~<>]/.test(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let k = j;
    while (k >= 0 && /[A-Za-z0-9_$]/.test(maskedOut[k] ?? '')) k--;
    let beforeWord = k;
    while (beforeWord >= 0 && /\s/.test(maskedOut[beforeWord] ?? '')) beforeWord--;
    if (beforeWord >= 0 && maskedOut[beforeWord] === '.') return false;
    return REGEX_PREV_KEYWORDS.has(maskedOut.slice(k + 1, j + 1).join(''));
  }
  return false;
};

// Masks comments, string literals, template literal text (preserving nested ${...} expressions),
// and regex literals with spaces while keeping newlines intact so structural checks cannot be
// bypassed by decoy comments/strings or truncated by braces inside templates/regexes.
const maskCommentsStringsAndRegex = (src: string): string => {
  const out: string[] = [];
  const templateBraceStack: number[] = [];
  let braceDepth = 0;
  let i = 0;

  const pushBlank = (ch: string): void => {
    out.push(ch === '\n' ? '\n' : ' ');
  };

  while (i < src.length) {
    const ch = src.charAt(i);
    const next = src.charAt(i + 1);

    if (ch === '/' && next === '/') {
      while (i < src.length && src.charAt(i) !== '\n') {
        pushBlank(src.charAt(i));
        i++;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < src.length) {
        if (src.charAt(i) === '*' && src.charAt(i + 1) === '/') {
          out.push(' ', ' ');
          i += 2;
          break;
        }
        pushBlank(src.charAt(i));
        i++;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(' ');
      i++;
      while (i < src.length) {
        if (src.charAt(i) === '\\' && i + 1 < src.length) {
          pushBlank(src.charAt(i));
          pushBlank(src.charAt(i + 1));
          i += 2;
          continue;
        }
        const cur = src.charAt(i);
        i++;
        if (cur === quote) {
          out.push(VALUE_SENTINEL);
          break;
        }
        pushBlank(cur);
      }
      continue;
    }

    if (ch === '`') {
      out.push(' ');
      i++;
      while (i < src.length) {
        if (src.charAt(i) === '\\' && i + 1 < src.length) {
          pushBlank(src.charAt(i));
          pushBlank(src.charAt(i + 1));
          i += 2;
          continue;
        }
        if (src.charAt(i) === '$' && src.charAt(i + 1) === '{') {
          out.push(' ', '{');
          braceDepth++;
          templateBraceStack.push(braceDepth);
          i += 2;
          break;
        }
        const cur = src.charAt(i);
        i++;
        if (cur === '`') {
          out.push(VALUE_SENTINEL);
          break;
        }
        pushBlank(cur);
      }
      continue;
    }

    if (ch === '/' && next !== '/' && next !== '*' && canStartRegex(out)) {
      // ECMAScript forbids unescaped newlines inside regex literals (even inside [...]).
      // Only mask as a regex literal if a closing unescaped `/` outside `[...]` exists on the same line.
      let scan = i + 1;
      let inClass = false;
      let regexCloseIdx = -1;
      while (scan < src.length && src.charAt(scan) !== '\n') {
        const cur = src.charAt(scan);
        if (cur === '\\') {
          if (scan + 1 < src.length && src.charAt(scan + 1) !== '\n') {
            scan += 2;
            continue;
          }
          break;
        }
        if (cur === '[') inClass = true;
        else if (cur === ']') inClass = false;
        else if (cur === '/' && !inClass) {
          regexCloseIdx = scan;
          break;
        }
        scan++;
      }
      if (regexCloseIdx >= 0) {
        while (i <= regexCloseIdx) {
          out.push(' ');
          i++;
        }
        while (i < src.length && /[a-z]/i.test(src.charAt(i))) {
          out.push(' ');
          i++;
        }
        out[out.length - 1] = VALUE_SENTINEL;
        continue;
      }
      out.push('/');
      i++;
      continue;
    }

    if (ch === '{') {
      braceDepth++;
      out.push(ch);
      i++;
      continue;
    }

    if (ch === '}') {
      const closingTemplate = templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth;
      braceDepth--;
      out.push(ch);
      i++;
      if (closingTemplate) {
        templateBraceStack.pop();
        while (i < src.length) {
          if (src.charAt(i) === '\\' && i + 1 < src.length) {
            pushBlank(src.charAt(i));
            pushBlank(src.charAt(i + 1));
            i += 2;
            continue;
          }
          if (src.charAt(i) === '$' && src.charAt(i + 1) === '{') {
            out.push(' ', '{');
            braceDepth++;
            templateBraceStack.push(braceDepth);
            i += 2;
            break;
          }
          const cur = src.charAt(i);
          i++;
          if (cur === '`') {
            out.push(VALUE_SENTINEL);
            break;
          }
          pushBlank(cur);
        }
      }
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
};

const extractBalancedBlock = (src: string, openIdx: number, openChar: string, closeChar: string): string | null => {
  if (src.charAt(openIdx) !== openChar) return null;
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src.charAt(i);
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return src.slice(openIdx, i + 1);
    }
  }
  return null;
};

const extractNavigationGuardBody = (maskedSrc: string): { count: number; body: string | null } => {
  const matches = [...maskedSrc.matchAll(/\bfunction\s+isAllowedDesktopNavigationOrigin\s*\(/g)];
  if (matches.length !== 1) return { count: matches.length, body: null };
  if (/\basync\s+function\s+isAllowedDesktopNavigationOrigin\b/.test(maskedSrc)) return { count: 1, body: null };
  const match = matches[0];
  if (!match || match.index === undefined) return { count: 0, body: null };
  const startIdx = match.index;
  const openParenIdx = startIdx + match[0].length - 1;
  const params = extractBalancedBlock(maskedSrc, openParenIdx, '(', ')');
  if (params === null) return { count: 1, body: null };
  let i = openParenIdx + params.length;
  let angleDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let bodyOpenIdx = -1;
  while (i < maskedSrc.length) {
    const ch = maskedSrc.charAt(i);
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;
    else if (ch === '<') angleDepth++;
    else if (ch === '>') angleDepth = Math.max(0, angleDepth - 1);
    else if (ch === '{' && parenDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
      bodyOpenIdx = i;
      break;
    }
    i++;
  }
  if (bodyOpenIdx < 0) return { count: 1, body: null };
  const bodyBlock = extractBalancedBlock(maskedSrc, bodyOpenIdx, '{', '}');
  if (bodyBlock === null) return { count: 1, body: null };
  return { count: 1, body: maskedSrc.slice(startIdx, bodyOpenIdx + bodyBlock.length) };
};

describe('desktop security boundaries invariants', () => {
  it('enforces all six hardened Electron fuses in scripts/fuses.mjs and wires them into package.mjs and package-mac.mjs', () => {
    const fusesSrc = readDesktopFile('scripts/fuses.mjs');
    const winPkgSrc = readDesktopFile('scripts/package.mjs');
    const macPkgSrc = readDesktopFile('scripts/package-mac.mjs');

    expect(fusesSrc).toContain('[FuseV1Options.RunAsNode]: false');
    expect(fusesSrc).toContain('[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false');
    expect(fusesSrc).toContain('[FuseV1Options.EnableNodeCliInspectArguments]: false');
    expect(fusesSrc).toContain('[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true');
    expect(fusesSrc).toContain('[FuseV1Options.OnlyLoadAppFromAsar]: true');
    expect(fusesSrc).toContain('[FuseV1Options.GrantFileProtocolExtraPrivileges]: false');

    expect(fusesSrc).toContain("{ name: 'RunAsNode', option: FuseV1Options.RunAsNode, state: FuseState.DISABLE }");
    expect(fusesSrc).toContain('option: FuseV1Options.EnableNodeOptionsEnvironmentVariable,\n    state: FuseState.DISABLE');
    expect(fusesSrc).toContain("{ name: 'EnableNodeCliInspectArguments', option: FuseV1Options.EnableNodeCliInspectArguments, state: FuseState.DISABLE }");
    expect(fusesSrc).toContain("{ name: 'EnableEmbeddedAsarIntegrityValidation', option: FuseV1Options.EnableEmbeddedAsarIntegrityValidation, state: FuseState.ENABLE }");
    expect(fusesSrc).toContain("{ name: 'OnlyLoadAppFromAsar', option: FuseV1Options.OnlyLoadAppFromAsar, state: FuseState.ENABLE }");
    expect(fusesSrc).toContain("{ name: 'GrantFileProtocolExtraPrivileges', option: FuseV1Options.GrantFileProtocolExtraPrivileges, state: FuseState.DISABLE }");

    for (const [label, pkgSrc] of [
      ['scripts/package.mjs', winPkgSrc],
      ['scripts/package-mac.mjs', macPkgSrc],
    ] as const) {
      expect(pkgSrc, label).toContain("import { buildDesktopFusesAfterExtract, verifyDesktopFuses } from './fuses.mjs';");
      expect(pkgSrc, label).toContain('afterExtract: buildDesktopFusesAfterExtract()');
      expect(pkgSrc, label).toContain('await verifyDesktopFuses(');
      expect(pkgSrc, label).toMatch(/\basar:\s*(true|\{\s*unpackDir:\s*'bin'\s*\})/);
    }
  });

  it('locks BrowserWindow webPreferences, navigation, window-open, CSP, and preload surface in main.ts and preload.cjs', () => {
    const mainSrc = readDesktopFile('src/main.ts');
    const preloadSrc = readDesktopFile('src/capture/preload.cjs');
    const uiBundleSrc = readDesktopFile('src/capture/ui-bundle.ts');

    const browserWindows = mainSrc.match(/new BrowserWindow\(/g) ?? [];
    const hardenedWebPrefs =
      mainSrc.match(/webPreferences:\s*\{\s*preload:\s*preloadPath,\s*contextIsolation:\s*true,\s*nodeIntegration:\s*false,\s*sandbox:\s*true\s*\}/g) ?? [];
    expect(browserWindows.length).toBeGreaterThanOrEqual(5);
    expect(hardenedWebPrefs).toHaveLength(browserWindows.length);

    expect(mainSrc).not.toContain('nodeIntegration: true');
    expect(mainSrc).not.toContain('contextIsolation: false');
    expect(mainSrc).not.toContain('sandbox: false');
    expect(mainSrc).not.toContain('webSecurity: false');
    const maskedMainSrc = maskCommentsStringsAndRegex(mainSrc);
    const extractedGuard = extractNavigationGuardBody(maskedMainSrc);
    expect(extractedGuard.count, 'isAllowedDesktopNavigationOrigin must not be declared more than once').toBeLessThanOrEqual(1);
    const workspaceFilePath = fileURLToPath(new URL('src/workspace-window.ts', DESKTOP_ROOT));
    if (extractedGuard.count === 1) {
      expect(extractedGuard.body, 'isAllowedDesktopNavigationOrigin body must be brace-balanced').not.toBeNull();
      const guardBody = extractedGuard.body ?? '';
      expect(mainSrc).toContain("contents.on('will-navigate', (event, url) => {\n      if (!isAllowedDesktopNavigationOrigin(contents, url)) event.preventDefault();\n    });");
      expect(mainSrc).toContain("contents.on('will-redirect', (event, url) => {\n      if (!isAllowedDesktopNavigationOrigin(contents, url)) event.preventDefault();\n    });");
      expect(guardBody).toContain('isExpectedUiOrigin(url, CAPTURE_UI_SPECS.origin)');
      expect(guardBody).toContain('getWorkspaceWindow()');
      expect(guardBody).toContain('contents === workspaceWin.webContents');
      expect(guardBody).toContain('isExpectedUiOrigin(url, allowedOrigin)');
      expect(guardBody).toMatch(/\breturn\s+false\b/);
      const returnStmts = guardBody.match(/\breturn\b[^;}]*/g) ?? [];
      expect(returnStmts.length, 'isAllowedDesktopNavigationOrigin must contain explicit return statements').toBeGreaterThanOrEqual(2);
      for (const stmt of returnStmts) {
        expect(stmt.trim()).toMatch(/^return\s+(?:false|isExpectedUiOrigin\(\s*url\s*,\s*(?:allowedOrigin|CAPTURE_UI_SPECS\.origin)\s*\))$/);
      }
      expect(existsSync(workspaceFilePath), 'src/workspace-window.ts must exist when isAllowedDesktopNavigationOrigin is present').toBe(true);
    } else {
      expect(existsSync(workspaceFilePath), 'The legacy navigation check applies only when src/workspace-window.ts is absent').toBe(false);
      expect(mainSrc).toContain("contents.on('will-navigate', (event, url) => {\n      if (!isExpectedUiOrigin(url, CAPTURE_UI_SPECS.origin)) event.preventDefault();\n    });");
    }
    expect(mainSrc).toContain("contents.setWindowOpenHandler(() => ({ action: 'deny' }));");

    if (existsSync(workspaceFilePath)) {
      const workspaceSrc = readDesktopFile('src/workspace-window.ts');
      const maskedWorkspaceSrc = maskCommentsStringsAndRegex(workspaceSrc);
      const wsCtorMatches = [...maskedWorkspaceSrc.matchAll(/\bnew\s+BrowserWindow\s*\(/g)];
      expect(wsCtorMatches.length).toBeGreaterThanOrEqual(1);
      for (const ctorMatch of wsCtorMatches) {
        const openParenIdx = (ctorMatch.index ?? 0) + ctorMatch[0].length - 1;
        const ctorArgs = extractBalancedBlock(maskedWorkspaceSrc, openParenIdx, '(', ')');
        expect(ctorArgs, 'workspace BrowserWindow constructor call must be balanced').not.toBeNull();
        const webPrefsMatch = /\bwebPreferences\s*:\s*\{/.exec(ctorArgs ?? '');
        expect(webPrefsMatch, 'workspace BrowserWindow must pass webPreferences').not.toBeNull();
        const webPrefsOpenIdx = (webPrefsMatch?.index ?? 0) + (webPrefsMatch?.[0].length ?? 1) - 1;
        const webPrefsBlock = extractBalancedBlock(ctorArgs ?? '', webPrefsOpenIdx, '{', '}');
        expect(webPrefsBlock, 'workspace webPreferences block must be balanced').not.toBeNull();
        expect(webPrefsBlock).toMatch(/\bnodeIntegration\s*:\s*false\b/);
        expect(webPrefsBlock).toMatch(/\bcontextIsolation\s*:\s*true\b/);
        expect(webPrefsBlock).toMatch(/\bsandbox\s*:\s*true\b/);
        expect(webPrefsBlock).toMatch(/\bwebviewTag\s*:\s*false\b/);
        expect(webPrefsBlock).toMatch(/\bpreload\s*:\s*preloadPath\b/);
      }
      expect(maskedWorkspaceSrc).not.toMatch(/\bnodeIntegration\s*:\s*true\b/);
      expect(maskedWorkspaceSrc).not.toMatch(/\bcontextIsolation\s*:\s*false\b/);
      expect(maskedWorkspaceSrc).not.toMatch(/\bsandbox\s*:\s*false\b/);
      expect(maskedWorkspaceSrc).not.toMatch(/\bwebSecurity\s*:\s*false\b/);
      expect(maskedWorkspaceSrc).not.toMatch(/\bwebviewTag\s*:\s*true\b/);
      expect(workspaceSrc).toContain("win.webContents.on('will-attach-webview'");
      expect(workspaceSrc).toContain("win.webContents.on('will-redirect'");
      expect(workspaceSrc).toContain('isWindowMainFrameSender(event, getWorkspaceWindow(), allowedOrigin)');
      expect(workspaceSrc).toContain("if (target.protocol === 'https:')");
      expect(workspaceSrc).not.toContain("target.protocol === 'mailto:'");
      expect(workspaceSrc).not.toContain("target.protocol === 'tel:'");
      expect(workspaceSrc).toContain("return { action: 'deny' };");
      expect(workspaceSrc).toContain('void win.loadURL(url)');
    }

    expect(uiBundleSrc).toContain("default-src 'self'");
    expect(uiBundleSrc).toContain("script-src 'self'");
    expect(uiBundleSrc).toContain("connect-src 'none'");
    expect(uiBundleSrc).toContain("object-src 'none'");
    expect(uiBundleSrc).toContain("base-uri 'none'");
    expect(uiBundleSrc).toContain("form-action 'none'");
    expect(uiBundleSrc).toContain("frame-ancestors 'none'");

    expect(preloadSrc).toContain("contextBridge.exposeInMainWorld('ludyDesktopBridge'");
    expect(preloadSrc).not.toContain('node:fs');
    expect(preloadSrc).not.toContain('node:child_process');
    expect(preloadSrc).not.toMatch(/\brequire\(['"](?:fs|child_process|net|http|https|os|path)['"]\)/);
  });

  it('restricts capture permissions and one-shot system fallback to the active worker main frame', () => {
    const handlersSrc = readDesktopFile('src/capture/session-handlers.ts');
    const mainSrc = readDesktopFile('src/main.ts');

    expect(handlersSrc).toContain("if (permission !== 'media' && permission !== 'display-capture') return false;");
    expect(handlersSrc).toContain("if (permission !== 'media' && permission !== 'display-capture') return callback(false);");
    expect(handlersSrc).toContain("details?.isMainFrame === true");
    expect(handlersSrc).toContain('frame && frame.parent === null && frameWc?.mainFrame === frame');
    expect(handlersSrc).toContain('!state.consumeSystemFallbackArmed()');

    expect(mainSrc).toContain('installCaptureSessionHandlers(');
    expect(mainSrc).toContain('consumeSystemFallbackArmed: () => {\n      if (!systemFallbackArmed) return false;\n      systemFallbackArmed = false;\n      return true;\n    }');
  });

  it('enforces packaged helper fail-closed resolution and C++ native helper safety checks', () => {
    const windowsSrc = readDesktopFile('src/capture/windows.ts');
    const cppSrc = readDesktopFile('native/ludy-wasapi-loopback.cpp');

    expect(windowsSrc).toContain("join(options.resourcesPath, 'app.asar.unpacked', 'bin', 'ludy-wasapi-loopback.exe')");
    expect(windowsSrc).toMatch(/if \(options\.isPackaged === true\)[\s\S]*?return exists\(unpacked\) \? unpacked : null;/);

    expect(cppSrc).toContain("arg[0] < L'0' || arg[0] > L'9'");
    expect(cppSrc).toContain('errno = 0;');
    expect(cppSrc).toContain('errno == ERANGE');
    expect(cppSrc).toContain('static_cast<IAgileObject*>(this)');
    expect(cppSrc).toContain('DEVICE_INVALIDATED\\n');
    expect(cppSrc).toContain('std::fflush(stderr);');
  });

  it('rejects comment, multiline-return, and regex-lexing bypasses in the navigation guard extractor', () => {
    const allowedReturnRe = /^return\s+(?:false|isExpectedUiOrigin\(\s*url\s*,\s*(?:allowedOrigin|CAPTURE_UI_SPECS\.origin)\s*\))$/;
    const hasOnlyAllowedReturns = (src: string): boolean => {
      const extracted = extractNavigationGuardBody(maskCommentsStringsAndRegex(src));
      if (extracted.count !== 1 || extracted.body === null) return false;
      const stmts = extracted.body.match(/\breturn\b[^;}]*/g) ?? [];
      return stmts.length >= 1 && stmts.every((stmt) => allowedReturnRe.test(stmt.trim()));
    };

    expect(
      hasOnlyAllowedReturns('function isAllowedDesktopNavigationOrigin(c, url) { return false\n  || true; }'),
    ).toBe(false);
    expect(
      hasOnlyAllowedReturns('function isAllowedDesktopNavigationOrigin(c, url) { const a = x++ / 2; return true; // ok\n  return false; }'),
    ).toBe(false);
    expect(
      hasOnlyAllowedReturns('function isAllowedDesktopNavigationOrigin(c, url) { const a = x-- / 2; return true; // ok\n  return false; }'),
    ).toBe(false);
    expect(
      hasOnlyAllowedReturns('function isAllowedDesktopNavigationOrigin(c, url) { const a = x! / 2; return true; // ok\n  return false; }'),
    ).toBe(false);
    expect(
      hasOnlyAllowedReturns('function isAllowedDesktopNavigationOrigin(c, url) { const a = obj.in / 2; return true; // ok\n  return false; }'),
    ).toBe(false);
    expect(
      hasOnlyAllowedReturns("function isAllowedDesktopNavigationOrigin(c, url) { const n = +'1' / 2; return true; // ok\n  return false; }"),
    ).toBe(false);
    expect(
      hasOnlyAllowedReturns('function isAllowedDesktopNavigationOrigin(c, url) { const n = +`${1}` / 2; return true; // ok\n  return false; }'),
    ).toBe(false);
    expect(
      hasOnlyAllowedReturns("function isAllowedDesktopNavigationOrigin(c, url) { const n = 'a'! / 2; return true; // ok\n  return false; }"),
    ).toBe(false);
    expect(
      hasOnlyAllowedReturns('function isAllowedDesktopNavigationOrigin(c, url) { if (false) /}/.test(url); return true; }'),
    ).toBe(false);
    expect(
      hasOnlyAllowedReturns('async function isAllowedDesktopNavigationOrigin(c, url) { return false; }'),
    ).toBe(false);
    expect(
      hasOnlyAllowedReturns('/* function isAllowedDesktopNavigationOrigin(c, url) { return false; } */\nfunction isAllowedDesktopNavigationOrigin(c, url) { return true; }'),
    ).toBe(false);
    expect(
      hasOnlyAllowedReturns('function isAllowedDesktopNavigationOrigin(c, url) { const r = /}/; const t = `${`}`}`; return true; }'),
    ).toBe(false);
    expect(
      extractNavigationGuardBody(
        maskCommentsStringsAndRegex(
          'function isAllowedDesktopNavigationOrigin(c, url) { return false; }\nfunction isAllowedDesktopNavigationOrigin(c, url) { return true; }',
        ),
      ).count,
    ).toBe(2);
  });
});
