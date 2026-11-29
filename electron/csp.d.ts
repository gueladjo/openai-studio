export function buildContentSecurityPolicy(options?: {
  dev?: boolean;
  includeFrameAncestors?: boolean;
}): string;

export function isAppCspTarget(
  url: string,
  options: {
    isDev: boolean;
    appUrl: string;
    appDirUrl?: string;
  }
): boolean;

export function applyContentSecurityPolicyHeader(
  responseHeaders: Record<string, string[]> | undefined,
  policy: string
): Record<string, string[]>;
