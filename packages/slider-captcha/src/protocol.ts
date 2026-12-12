/**
 * Framework-agnostic wire protocol shared by @zhanying/slider-captcha server and clients.
 * Keeping the protocol pure TypeScript with zero runtime dependencies allows any
 * frontend (React, Vue, Vanilla) or backend (Node, Go, Python) to interoperate.
 */

export interface SliderCaptchaTrailPoint {
  /** Horizontal slider offset in logical CSS pixels (0 .. width - pieceWidth). */
  x: number;
  /** Vertical pointer offset relative to drag start in logical CSS pixels. */
  y: number;
  /** Elapsed milliseconds since drag start. */
  t: number;
}

export interface SliderCaptchaChallenge {
  captchaId: string;
  purpose: string;
  /** Logical canvas width in CSS pixels (rendered at 2x PNG). */
  width: number;
  /** Logical canvas height in CSS pixels (rendered at 2x PNG). */
  height: number;
  /** Logical puzzle piece width in CSS pixels. */
  pieceWidth: number;
  /** Logical puzzle piece height in CSS pixels. */
  pieceHeight: number;
  /** Logical vertical offset (top) of the puzzle piece inside the canvas. */
  y: number;
  /** Base64 PNG data URL for the background image with the puzzle cutout. */
  backgroundImageDataUrl: string;
  /** Base64 transparent PNG data URL for the movable puzzle piece. */
  pieceImageDataUrl: string;
  expiresInSeconds: number;
}

export interface SliderCaptchaVerifyRequest {
  captchaId: string;
  purpose: string;
  /** Submitted final horizontal piece offset in logical CSS pixels. */
  x: number;
  /** Total drag duration in milliseconds. */
  durationMs: number;
  /** Sampled pointer trail recorded during the slide gesture. */
  trail: SliderCaptchaTrailPoint[];
}

export interface SliderCaptchaVerifyResponse {
  verified: true;
  /** Single-use, purpose-bound verification token consumed by protected endpoints. */
  captchaToken: string;
  expiresInSeconds: number;
}

export type SliderCaptchaErrorCode =
  | 'SLIDER_CAPTCHA_PURPOSE_INVALID'
  | 'SLIDER_CAPTCHA_RATE_LIMITED'
  | 'SLIDER_CAPTCHA_REQUIRED'
  | 'SLIDER_CAPTCHA_INVALID'
  | 'SLIDER_CAPTCHA_EXPIRED'
  | 'SLIDER_CAPTCHA_FAILED';

export interface SliderCaptchaFailure {
  ok: false;
  code: SliderCaptchaErrorCode;
  message: string;
}

export type SliderCaptchaVerifyResult =
  | {
      ok: true;
      captchaToken: string;
      expiresInSeconds: number;
    }
  | SliderCaptchaFailure;

export type SliderCaptchaTokenConsumeResult =
  | { ok: true }
  | SliderCaptchaFailure;
