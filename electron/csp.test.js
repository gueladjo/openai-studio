import { describe, expect, it } from 'vitest';
import {
  applyContentSecurityPolicyHeader,
  buildContentSecurityPolicy,
  isAppCspTarget
} from './csp.js';

describe('Content Security Policy helpers', () => {
  it('builds a strict production HTML policy without frame-ancestors', () => {
    const policy = buildContentSecurityPolicy({
      dev: false,
      includeFrameAncestors: false
    });

    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("script-src 'self'");
    expect(policy).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(policy).not.toContain('unsafe-eval');
    expect(policy).toContain("img-src 'self' data: blob:");
    expect(policy).not.toContain('google.com');
    expect(policy).toContain("connect-src 'self' https://api.openai.com");
    expect(policy).toContain("worker-src 'self' blob:");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("frame-src 'none'");
    expect(policy).toContain("base-uri 'self'");
    expect(policy).toContain("form-action 'none'");
    expect(policy).not.toContain('frame-ancestors');
  });

  it('includes frame-ancestors for HTTP header delivery and scopes dev relaxations', () => {
    const packagedHeader = buildContentSecurityPolicy({
      dev: false,
      includeFrameAncestors: true
    });
    expect(packagedHeader).toContain("script-src 'self'");
    expect(packagedHeader).toContain("frame-ancestors 'none'");

    const devHeader = buildContentSecurityPolicy({
      dev: true,
      includeFrameAncestors: true
    });
    expect(devHeader).toContain("script-src 'self' 'unsafe-inline'");
    expect(devHeader).toContain("img-src 'self' data: blob:");
    expect(devHeader).toContain('ws://127.0.0.1:5173');
    expect(devHeader).toContain('https://api.openai.com');
    expect(devHeader).toContain("frame-ancestors 'none'");
  });

  it('matches only app document and packaged dist URLs for header injection', () => {
    const packaged = {
      isDev: false,
      appUrl: 'file:///app/dist/index.html',
      appDirUrl: 'file:///app/dist/'
    };
    expect(isAppCspTarget('file:///app/dist/index.html', packaged)).toBe(true);
    expect(isAppCspTarget('file:///app/dist/assets/index.js', packaged)).toBe(true);
    expect(isAppCspTarget('file:///app/dist-other/index.html', packaged)).toBe(false);
    expect(isAppCspTarget('https://api.openai.com/v1/responses', packaged)).toBe(false);

    const dev = {
      isDev: true,
      appUrl: 'http://127.0.0.1:5173/',
      appDirUrl: 'file:///app/dist/'
    };
    expect(isAppCspTarget('http://127.0.0.1:5173/', dev)).toBe(true);
    expect(isAppCspTarget('http://127.0.0.1:5173/index.tsx', dev)).toBe(true);
    expect(isAppCspTarget('https://api.openai.com/v1/responses', dev)).toBe(false);
    expect(isAppCspTarget('https://fonts.googleapis.com/css2', dev)).toBe(false);
    expect(isAppCspTarget('not-a-url', dev)).toBe(false);
  });

  it('replaces any existing CSP header case-insensitively while preserving others', () => {
    const policy = "default-src 'self'";
    const headers = applyContentSecurityPolicyHeader(
      {
        'content-type': ['text/html'],
        'content-security-policy': ["default-src *"]
      },
      policy
    );

    expect(headers).toEqual({
      'content-type': ['text/html'],
      'Content-Security-Policy': [policy]
    });
  });
});
