import crypto from "node:crypto";

export interface PreviewTokenPayload {
  conversationId?: string;
  workspaceRoot?: string;
  expiresAt: number;
}

const MAX_TOKENS = 2000;
const tokenStore = new Map<string, PreviewTokenPayload>();

function pruneExpired(now = Date.now()) {
  for (const [k, v] of tokenStore.entries()) {
    if (now > v.expiresAt) {
      tokenStore.delete(k);
    }
  }
  while (tokenStore.size >= MAX_TOKENS) {
    const oldestKey = tokenStore.keys().next().value;
    if (!oldestKey) break;
    tokenStore.delete(oldestKey);
  }
}

/**
 * Creates a compact, opaque, URL-safe, read-only preview token scoped to a single
 * conversation and/or workspace directory so sandboxed iframe previews (`origin: null`)
 * can load sibling CSS, JS, JSON, image, and font files without sharing auth cookies
 * or exposing local filesystem paths in iframe URLs.
 */
export function createPreviewToken(
  params: { conversationId?: string; workspaceRoot?: string },
  ttlMs = 2 * 60 * 60 * 1000
): string {
  pruneExpired();
  const token = crypto.randomBytes(16).toString("hex");
  const payload: PreviewTokenPayload = {
    ...(params.conversationId ? { conversationId: params.conversationId } : {}),
    ...(params.workspaceRoot ? { workspaceRoot: params.workspaceRoot } : {}),
    expiresAt: Date.now() + ttlMs,
  };
  tokenStore.set(token, payload);
  return token;
}

/**
 * Verifies an artifact preview token and returns its scoped payload, or null if invalid/expired.
 */
export function verifyPreviewToken(token: string): PreviewTokenPayload | null {
  if (!token || typeof token !== "string") return null;
  if (!/^[a-f0-9]{32}$/.test(token)) return null;

  const entry = tokenStore.get(token);
  if (!entry) return null;

  if (Date.now() > entry.expiresAt) {
    tokenStore.delete(token);
    return null;
  }
  if (!entry.conversationId && !entry.workspaceRoot) {
    return null;
  }
  return entry;
}
