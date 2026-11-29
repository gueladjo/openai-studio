import { describe, expect, it, vi } from 'vitest';
import {
  createSourceRecord,
  getSourcePresentation,
  MAX_SOURCE_TITLE_LENGTH,
  MAX_SOURCE_URL_LENGTH,
  parseSourceUrl
} from './sourceUrls';

describe('source URL safety', () => {
  it.each([
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///tmp/source.html',
    'mailto:person@example.com',
    '/relative/path',
    '//example.com/protocol-relative',
    'not a URL'
  ])('does not make unsafe or malformed URL %j clickable', (url) => {
    expect(parseSourceUrl(url)).toBeNull();
    expect(getSourcePresentation({ kind: 'web', title: 'Source', url }).href).toBeNull();
  });

  it('normalizes safe HTTP URLs for presentation', () => {
    expect(getSourcePresentation({
      kind: 'web',
      title: '  ',
      url: ' https://docs.example.com/path?q=1 '
    })).toEqual({
      href: 'https://docs.example.com/path?q=1',
      hostname: 'docs.example.com',
      label: 'docs.example.com',
      rawUrl: 'https://docs.example.com/path?q=1'
    });
  });

  it('retains an invalid source as inert text and reports its context', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const source = createSourceRecord(
      '',
      ' javascript:alert(1) ',
      'Web Search source'
    );

    expect(source).toEqual({
      kind: 'web',
      title: 'javascript:alert(1)',
      url: 'javascript:alert(1)'
    });
    expect(source && getSourcePresentation(source).href).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      'Web Search source: invalid source URL',
      'javascript:alert(1)'
    );
    warn.mockRestore();
  });

  it('bounds source titles to schema limits and drops URLs exceeding 16 KiB', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const longTitleSource = createSourceRecord(
      'T'.repeat(MAX_SOURCE_TITLE_LENGTH + 500),
      'https://docs.example.com/guide'
    );
    expect(longTitleSource?.title).toHaveLength(MAX_SOURCE_TITLE_LENGTH);

    const longUrl = `https://docs.example.com/${'a'.repeat(MAX_SOURCE_URL_LENGTH)}`;
    expect(createSourceRecord('Long URL', longUrl, 'OpenAI url_citation')).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      `OpenAI url_citation: source URL exceeds ${MAX_SOURCE_URL_LENGTH} characters`
    );

    warn.mockRestore();
  });
});
