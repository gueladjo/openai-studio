import { DEV_SERVER_HOST, DEV_SERVER_PORT } from './devServer.js';

const DEV_CONNECT_SOURCES = [
  `http://${DEV_SERVER_HOST}:${DEV_SERVER_PORT}`,
  `ws://${DEV_SERVER_HOST}:${DEV_SERVER_PORT}`,
  `http://localhost:${DEV_SERVER_PORT}`,
  `ws://localhost:${DEV_SERVER_PORT}`
];

const formatDirectives = (directives) => (
  directives.map(([name, value]) => `${name} ${value}`).join('; ')
);

export const buildContentSecurityPolicy = ({
  dev = false,
  includeFrameAncestors = false
} = {}) => {
  const directives = [
    ['default-src', "'self'"],
    ['script-src', dev ? "'self' 'unsafe-inline'" : "'self'"],
    ['style-src', "'self' 'unsafe-inline' https://fonts.googleapis.com"],
    ['font-src', "'self' data: https://fonts.gstatic.com"],
    ['img-src', "'self' data: blob:"],
    [
      'connect-src',
      dev
        ? `'self' https://api.openai.com ${DEV_CONNECT_SOURCES.join(' ')}`
        : "'self' https://api.openai.com"
    ],
    ['worker-src', "'self' blob:"],
    ['object-src', "'none'"],
    ['frame-src', "'none'"],
    ['base-uri', "'self'"],
    ['form-action', "'none'"]
  ];

  if (includeFrameAncestors) {
    directives.push(['frame-ancestors', "'none'"]);
  }

  return formatDirectives(directives);
};

export const isAppCspTarget = (url, { isDev, appUrl, appDirUrl }) => {
  try {
    const target = new URL(url);
    if (isDev) {
      return target.origin === new URL(appUrl).origin;
    }
    if (target.protocol !== 'file:') return false;
    return Boolean(appDirUrl) && target.href.startsWith(appDirUrl);
  } catch {
    return false;
  }
};

export const applyContentSecurityPolicyHeader = (responseHeaders, policy) => {
  const nextHeaders = {};
  for (const [key, value] of Object.entries(responseHeaders ?? {})) {
    if (key.toLowerCase() === 'content-security-policy') continue;
    nextHeaders[key] = value;
  }
  nextHeaders['Content-Security-Policy'] = [policy];
  return nextHeaders;
};
