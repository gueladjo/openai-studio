import { Source, WebCitationSource } from '../types';

const CLICKABLE_PROTOCOLS = new Set(['http:', 'https:']);
export const MAX_SOURCE_TITLE_LENGTH = 4096;
export const MAX_SOURCE_URL_LENGTH = 16 * 1024;

const normalizeSourceUrl = (url?: string | null): string | null => {
  const trimmedUrl = url?.trim();
  return trimmedUrl ? trimmedUrl : null;
};

export const parseSourceUrl = (url?: string | null): URL | null => {
  const normalizedUrl = normalizeSourceUrl(url);
  if (!normalizedUrl) return null;

  try {
    const parsedUrl = new URL(normalizedUrl);
    return CLICKABLE_PROTOCOLS.has(parsedUrl.protocol) ? parsedUrl : null;
  } catch {
    return null;
  }
};

export const createSourceRecord = (
  title: string | undefined,
  url: string | undefined | null,
  context?: string
): WebCitationSource | null => {
  const normalizedUrl = normalizeSourceUrl(url);
  if (!normalizedUrl) return null;
  if (normalizedUrl.length > MAX_SOURCE_URL_LENGTH) {
    if (context) {
      console.warn(`${context}: source URL exceeds ${MAX_SOURCE_URL_LENGTH} characters`);
    }
    return null;
  }

  const parsedUrl = parseSourceUrl(normalizedUrl);
  if (!parsedUrl && context) {
    console.warn(`${context}: invalid source URL`, normalizedUrl);
  }

  const normalizedTitle = title?.trim();

  return {
    kind: 'web',
    title: (normalizedTitle || parsedUrl?.hostname || normalizedUrl).slice(0, MAX_SOURCE_TITLE_LENGTH),
    url: normalizedUrl
  };
};

export const getSourcePresentation = (source: Source): {
  href: string | null;
  hostname: string | null;
  label: string;
  rawUrl: string;
} => {
  if (source.kind === 'file') {
    return {
      href: null,
      hostname: null,
      label: source.filename,
      rawUrl: source.fileId
    };
  }
  const rawUrl = source.url.trim();
  const parsedUrl = parseSourceUrl(rawUrl);
  const normalizedTitle = source.title?.trim();

  return {
    href: parsedUrl?.toString() ?? null,
    hostname: parsedUrl?.hostname ?? null,
    label: normalizedTitle || parsedUrl?.hostname || rawUrl || source.url,
    rawUrl: rawUrl || source.url
  };
};
