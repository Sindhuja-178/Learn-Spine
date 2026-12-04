import crypto from 'crypto';
import type { StudyMaterial } from '@/types';

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

const rateLimitStore = new Map<string, RateLimitBucket>();

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * Extracts best-effort client IP from request headers.
 */
export function getClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  const realIp = request.headers.get('x-real-ip');
  if (realIp) return realIp.trim();
  return 'unknown-ip';
}

/**
 * In-memory sliding/fixed-window rate limiter for API cost protection.
 */
export function checkRateLimit(key: string, maxRequests: number, windowMs: number): RateLimitResult {
  const now = Date.now();
  const existing = rateLimitStore.get(key);

  if (!existing || existing.resetAt <= now) {
    rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - 1),
      retryAfterSeconds: Math.ceil(windowMs / 1000),
    };
  }

  if (existing.count >= maxRequests) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }

  existing.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - existing.count),
    retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
  };
}

// ============================================================
// Duplicate-Input Study Material Cache (30-min TTL, max 100 items)
// ============================================================

interface CachedGeneration {
  materials: StudyMaterial;
  createdAt: number;
}

const generationCache = new Map<string, CachedGeneration>();
const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_ENTRIES = 100;

export function buildGenerationCacheKey(
  rawText: string,
  quizCount: number,
  flashcardCount: number,
  focusKey = ''
): string {
  const normalized = rawText.replace(/\s+/g, ' ').trim();
  const normalizedFocus = focusKey.replace(/\s+/g, ' ').trim().toLowerCase();
  return crypto
    .createHash('sha256')
    .update(`v3-exactcount:${quizCount}:${flashcardCount}:${normalizedFocus}:${normalized}`)
    .digest('hex');
}

export function getCachedStudyMaterial(cacheKey: string): StudyMaterial | null {
  const entry = generationCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > CACHE_TTL_MS) {
    generationCache.delete(cacheKey);
    return null;
  }
  return entry.materials;
}

export function setCachedStudyMaterial(cacheKey: string, materials: StudyMaterial): void {
  if (generationCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = generationCache.keys().next().value;
    if (oldestKey) generationCache.delete(oldestKey);
  }
  generationCache.set(cacheKey, {
    materials,
    createdAt: Date.now(),
  });
}

// ============================================================
// Signed Guest Trial Cookie Helper (prevents trivial cookie tampering)
// ============================================================

const GUEST_COOKIE_NAME = 'ls_guest_trials';

function getCookieSecret(): string {
  return (
    process.env.GUEST_TRIAL_SECRET ||
    process.env.STRIPE_WEBHOOK_SECRET ||
    process.env.GEMINI_API_KEY ||
    'learnspine-dev-guest-secret'
  ).trim();
}

export function readGuestTrialCount(request: Request): number {
  const cookieHeader = request.headers.get('cookie') || '';
  const cookies = cookieHeader.split(';').map((c) => c.trim());
  const match = cookies.find((c) => c.startsWith(`${GUEST_COOKIE_NAME}=`));
  if (!match) return 0;

  const rawVal = decodeURIComponent(match.slice(GUEST_COOKIE_NAME.length + 1));
  const [countStr, sig] = rawVal.split('.');
  if (!countStr || !sig) return 0;

  const expectedSig = crypto
    .createHmac('sha256', getCookieSecret())
    .update(countStr)
    .digest('hex')
    .slice(0, 16);

  if (sig !== expectedSig) return 0;
  const parsed = parseInt(countStr, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function buildGuestTrialCookieHeader(newCount: number): string {
  const countStr = String(newCount);
  const sig = crypto
    .createHmac('sha256', getCookieSecret())
    .update(countStr)
    .digest('hex')
    .slice(0, 16);
  const val = encodeURIComponent(`${countStr}.${sig}`);
  return `${GUEST_COOKIE_NAME}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`;
}

