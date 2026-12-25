import type http from "http";
import { getConnInfo } from "@hono/node-server/conninfo";
import { createMiddleware } from "hono/factory";
import { secureHeaders } from "hono/secure-headers";
import { MemoryStore, rateLimiter } from "hono-rate-limiter";
import { ALLOWED_HOSTS, ALLOWED_ORIGINS } from "@/server/config";
import { sendError } from "@/server/errors";
import { t } from "@/common/i18n";

export const isValidHost = (req: http.IncomingMessage) => {
  const host = req.headers.host;
  return host && ALLOWED_HOSTS.has(host);
};

export const validateHostHeader = createMiddleware(async (c, next) => {
  const host = c.req.header("host");
  if (!host || !ALLOWED_HOSTS.has(host)) {
    console.warn(`Blocked HTTP request with invalid Host header: ${host}`);
    return sendError(c, 403, "Forbidden (Invalid Host)");
  }
  await next();
});

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const validateUnsafeRequestOrigin = createMiddleware(async (c, next) => {
  if (SAFE_HTTP_METHODS.has(c.req.method.toUpperCase())) {
    await next();
    return;
  }

  const origin = c.req.header("origin");
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) {
    console.warn(`Blocked unsafe HTTP request from unauthorized origin: ${origin}`);
    return sendError(c, 403, "Forbidden (Invalid Origin)");
  }
  await next();
});

export const createSecureHeadersMiddleware = () =>
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      connectSrc: [
        "'self'",
        "ws:",
        "wss:",
        ...ALLOWED_ORIGINS.map((o) => o.replace("http", "ws").replace("https", "wss")),
      ],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "blob:"],
    },
    strictTransportSecurity: false,
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: false,
    originAgentCluster: false,
  });

const rateLimitStore = new MemoryStore();

const getForwardedForClient = (value: string | undefined) =>
  value?.split(",", 1)[0]?.trim().toLowerCase() || undefined;

const getRemoteAddress = (c: Parameters<typeof getConnInfo>[0]) => {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
};

const getClientKey = (c: Parameters<typeof getConnInfo>[0]) => {
  const remoteAddress = getRemoteAddress(c);
  if (process.env.TRUST_PROXY === "true") {
    return getForwardedForClient(c.req.header("x-forwarded-for")) ?? remoteAddress ?? "unknown";
  }
  return remoteAddress ?? "unknown";
};

export const createRateLimiter = () =>
  rateLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 6000,
    store: rateLimitStore,
    keyGenerator: getClientKey,
  });

export const KIFU_SEARCH_RATE_WINDOW_MS = 10_000;
// One search action sends a list/count pair; allow several such bursts.
export const KIFU_SEARCH_RATE_LIMIT = 12;
// Allow one tab to follow moves at the 300 ms debounce interval with room for retries.
export const KIFU_PRECEDENTS_RATE_LIMIT = 40;

export const createKifuSearchRateLimiter = (limit = KIFU_SEARCH_RATE_LIMIT) =>
  rateLimiter({
    windowMs: KIFU_SEARCH_RATE_WINDOW_MS,
    limit,
    store: new MemoryStore(),
    keyGenerator: getClientKey,
    handler: (c) => sendError(c, 429, t.serverKifuSearchRateLimit),
  });

// Search, count, statistics, export and batch preparation share one per-client budget.
export const kifuSearchRateLimiter = createKifuSearchRateLimiter();
export const kifuPrecedentsRateLimiter = createKifuSearchRateLimiter(KIFU_PRECEDENTS_RATE_LIMIT);
