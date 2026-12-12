import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type {
  SliderCaptchaChallenge,
  SliderCaptchaTokenConsumeResult,
  SliderCaptchaVerifyResult
} from './protocol.js';
import {
  validateSliderBehavior,
  type BehaviorValidationOptions
} from './behaviorCheck.js';
import {
  renderSliderPuzzle,
  type PuzzleRenderOptions
} from './puzzleRenderer.js';
import {
  createMemorySliderCaptchaStore,
  type SliderCaptchaStore
} from './store.js';

export * from './protocol.js';
export * from './store.js';
export * from './behaviorCheck.js';
export { buildJigsawPath, pickRandomJigsawTabs, renderSliderPuzzle } from './puzzleRenderer.js';
export type { JigsawTabs, PuzzleRenderOptions, RenderedSliderPuzzle } from './puzzleRenderer.js';

const DEFAULT_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_TTL_MS = 2 * 60 * 1000;
const DEFAULT_ISSUE_RATE_LIMIT = 30;
const DEFAULT_VERIFY_RATE_LIMIT = 60;
const DEFAULT_RATE_WINDOW_MS = 60 * 1000;

export class SliderCaptchaRateLimitError extends Error {
  readonly code = 'SLIDER_CAPTCHA_RATE_LIMITED' as const;
  readonly statusCode = 429;
  constructor(message = '安全验证请求过于频繁，请稍后再试。') {
    super(message);
    this.name = 'SliderCaptchaRateLimitError';
  }
}

export interface SliderCaptchaIssuedEvent {
  captchaId: string;
  purpose: string;
  targetX: number;
  targetY: number;
}

export interface SliderCaptchaServiceOptions {
  /** Server-side HMAC secret (at least 16 chars recommended) used to hash verification tokens. */
  secret: string;
  /** Optional allow-list of valid purposes (e.g. ['login', 'signup_email_code']). */
  allowedPurposes?: readonly string[];
  /** Challenge validity duration in milliseconds. Default: 5 minutes. */
  challengeTtlMs?: number;
  /** Verified token validity duration in milliseconds. Default: 2 minutes. */
  tokenTtlMs?: number;
  /** Max challenge issues per network key per window. Default: 30 / 60s. */
  issueRateLimitMax?: number;
  /** Max verify attempts per network key per window. Default: 60 / 60s. */
  verifyRateLimitMax?: number;
  /** Sliding rate-limit window duration in milliseconds. Default: 60s. */
  rateLimitWindowMs?: number;
  /** Pluggable store (defaults to bounded MemorySliderCaptchaStore). */
  store?: SliderCaptchaStore;
  /** Behavior validation thresholds (tolerancePx, minDurationMs, etc.). */
  behavior?: BehaviorValidationOptions;
  /** Puzzle dimensions. */
  render?: PuzzleRenderOptions;
  /** Clock provider for deterministic testing. */
  now?: () => number;
  /** Test-only observability hook; targetX is never sent in HTTP payloads. */
  onIssued?: (event: SliderCaptchaIssuedEvent) => void;
}

export interface SliderCaptchaVerifyInput {
  captchaId: unknown;
  purpose: unknown;
  x: unknown;
  durationMs: unknown;
  trail: unknown;
}

export interface SliderCaptchaService {
  isAllowedPurpose(purpose: unknown): purpose is string;
  issueChallenge(purpose: string, networkKey?: string): Promise<SliderCaptchaChallenge>;
  verifyChallenge(
    input: SliderCaptchaVerifyInput,
    networkKey?: string
  ): Promise<SliderCaptchaVerifyResult>;
  consumeToken(input: {
    token: unknown;
    purpose: string;
  }): Promise<SliderCaptchaTokenConsumeResult>;
}

export function createSliderCaptchaService(
  options: SliderCaptchaServiceOptions
): SliderCaptchaService {
  const secret = options.secret;
  if (!secret || secret.length < 16) {
    throw new Error('Slider captcha secret must contain at least 16 characters.');
  }

  const allowedSet = options.allowedPurposes ? new Set(options.allowedPurposes) : undefined;
  const challengeTtlMs = options.challengeTtlMs ?? DEFAULT_CHALLENGE_TTL_MS;
  const tokenTtlMs = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
  const issueRateLimitMax = options.issueRateLimitMax ?? DEFAULT_ISSUE_RATE_LIMIT;
  const verifyRateLimitMax = options.verifyRateLimitMax ?? DEFAULT_VERIFY_RATE_LIMIT;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? DEFAULT_RATE_WINDOW_MS;
  const now = options.now ?? (() => Date.now());
  const store = options.store ?? createMemorySliderCaptchaStore({ now });

  const hashToken = (token: string, purpose: string): string =>
    createHmac('sha256', secret)
      .update(JSON.stringify(['zcbiz-slider-captcha-token-v1', purpose, token]))
      .digest('hex');

  const isAllowedPurpose = (purpose: unknown): purpose is string => {
    if (typeof purpose !== 'string') return false;
    const trimmed = purpose.trim();
    if (!trimmed || trimmed.length > 64) return false;
    return allowedSet ? allowedSet.has(trimmed) : true;
  };

  return {
    isAllowedPurpose,

    async issueChallenge(purpose, networkKey) {
      if (!isAllowedPurpose(purpose)) {
        throw new Error(`Unsupported slider captcha purpose: ${String(purpose)}`);
      }
      const timestamp = now();
      if (networkKey) {
        const allowed = await store.checkAndRecordRateLimit(
          `issue:${networkKey}`,
          issueRateLimitMax,
          rateLimitWindowMs,
          timestamp
        );
        if (!allowed) throw new SliderCaptchaRateLimitError();
      }

      const captchaId = randomUUID();
      const puzzle = await renderSliderPuzzle(options.render);
      await store.setChallenge(captchaId, {
        purpose,
        targetX: puzzle.targetX,
        targetY: puzzle.targetY,
        width: puzzle.width,
        pieceWidth: puzzle.pieceWidth,
        createdAt: timestamp,
        expiresAt: timestamp + challengeTtlMs
      });

      options.onIssued?.({
        captchaId,
        purpose,
        targetX: puzzle.targetX,
        targetY: puzzle.targetY
      });

      return {
        captchaId,
        purpose,
        width: puzzle.width,
        height: puzzle.height,
        pieceWidth: puzzle.pieceWidth,
        pieceHeight: puzzle.pieceHeight,
        y: puzzle.targetY,
        backgroundImageDataUrl: puzzle.backgroundImageDataUrl,
        pieceImageDataUrl: puzzle.pieceImageDataUrl,
        expiresInSeconds: Math.max(1, Math.floor(challengeTtlMs / 1000))
      };
    },

    async verifyChallenge(input, networkKey) {
      const timestamp = now();
      if (networkKey) {
        const allowed = await store.checkAndRecordRateLimit(
          `verify:${networkKey}`,
          verifyRateLimitMax,
          rateLimitWindowMs,
          timestamp
        );
        if (!allowed) throw new SliderCaptchaRateLimitError();
      }

      const captchaId = typeof input.captchaId === 'string' ? input.captchaId.trim() : '';
      const purpose = typeof input.purpose === 'string' ? input.purpose.trim() : '';
      if (!captchaId || !isAllowedPurpose(purpose)) {
        return {
          ok: false,
          code: 'SLIDER_CAPTCHA_INVALID',
          message: '安全验证已失效，请刷新拼图重试。'
        };
      }

      // Single-use: consume the challenge immediately before checking coordinates.
      const entry = await store.takeChallenge(captchaId);
      if (!entry || entry.purpose !== purpose) {
        return {
          ok: false,
          code: 'SLIDER_CAPTCHA_INVALID',
          message: '安全验证已失效，请刷新拼图重试。'
        };
      }
      if (entry.expiresAt <= timestamp) {
        return {
          ok: false,
          code: 'SLIDER_CAPTCHA_EXPIRED',
          message: '安全验证已过期，请刷新拼图重试。'
        };
      }

      const check = validateSliderBehavior(
        {
          submittedX: input.x,
          targetX: entry.targetX,
          maxX: entry.width - entry.pieceWidth,
          durationMs: input.durationMs,
          serverElapsedMs: timestamp - entry.createdAt,
          trail: input.trail
        },
        options.behavior
      );
      if (!check.ok) {
        return {
          ok: false,
          code: 'SLIDER_CAPTCHA_FAILED',
          message: '拼图位置未对齐，请重试。'
        };
      }

      const captchaToken = `scv1_${randomBytes(24).toString('base64url')}`;
      await store.setVerifiedToken(hashToken(captchaToken, purpose), {
        purpose,
        expiresAt: timestamp + tokenTtlMs
      });

      return {
        ok: true,
        captchaToken,
        expiresInSeconds: Math.max(1, Math.floor(tokenTtlMs / 1000))
      };
    },

    async consumeToken(input) {
      const token = typeof input.token === 'string' ? input.token.trim() : '';
      if (!token) {
        return {
          ok: false,
          code: 'SLIDER_CAPTCHA_REQUIRED',
          message: '请先完成安全拼图验证。'
        };
      }
      const entry = await store.takeVerifiedToken(hashToken(token, input.purpose));
      if (!entry || entry.purpose !== input.purpose) {
        return {
          ok: false,
          code: 'SLIDER_CAPTCHA_INVALID',
          message: '安全验证已失效，请重新完成拼图验证。'
        };
      }
      if (entry.expiresAt <= now()) {
        return {
          ok: false,
          code: 'SLIDER_CAPTCHA_EXPIRED',
          message: '安全验证已过期，请重新完成拼图验证。'
        };
      }
      return { ok: true };
    }
  };
}
