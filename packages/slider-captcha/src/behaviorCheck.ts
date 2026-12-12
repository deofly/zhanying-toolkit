import type { SliderCaptchaTrailPoint } from './protocol.js';

export interface BehaviorValidationOptions {
  /** Allowed pixel tolerance around the target x coordinate. Default: 5. */
  tolerancePx?: number;
  /** Minimum plausible human slide duration in ms. Default: 180. */
  minDurationMs?: number;
  /** Maximum slide duration in ms. Default: 15_000. */
  maxDurationMs?: number;
  /** Minimum elapsed wall time on server since challenge issuance in ms. Default: 150. */
  minServerElapsedMs?: number;
  /** Minimum sampled trail points required. Default: 4. */
  minTrailPoints?: number;
  /** Maximum accepted trail points (guards memory / payload bloat). Default: 300. */
  maxTrailPoints?: number;
}

export interface BehaviorValidationInput {
  submittedX: unknown;
  targetX: number;
  maxX: number;
  durationMs: unknown;
  serverElapsedMs: number;
  trail: unknown;
}

export interface BehaviorValidationResult {
  ok: boolean;
  reason?: string;
}

export function validateSliderBehavior(
  input: BehaviorValidationInput,
  options: BehaviorValidationOptions = {}
): BehaviorValidationResult {
  const tolerancePx = options.tolerancePx ?? 5;
  const minDurationMs = options.minDurationMs ?? 180;
  const maxDurationMs = options.maxDurationMs ?? 15_000;
  const minServerElapsedMs = options.minServerElapsedMs ?? 150;
  const minTrailPoints = options.minTrailPoints ?? 4;
  const maxTrailPoints = options.maxTrailPoints ?? 300;

  if (typeof input.submittedX !== 'number' || !Number.isFinite(input.submittedX)) {
    return { ok: false, reason: 'invalid_x' };
  }
  if (input.submittedX < 0 || input.submittedX > input.maxX + tolerancePx) {
    return { ok: false, reason: 'x_out_of_bounds' };
  }
  if (Math.abs(input.submittedX - input.targetX) > tolerancePx) {
    return { ok: false, reason: 'position_mismatch' };
  }

  if (typeof input.durationMs !== 'number' || !Number.isFinite(input.durationMs)) {
    return { ok: false, reason: 'invalid_duration' };
  }
  if (input.durationMs < minDurationMs || input.durationMs > maxDurationMs) {
    return { ok: false, reason: 'duration_out_of_range' };
  }
  if (input.serverElapsedMs < minServerElapsedMs) {
    return { ok: false, reason: 'too_fast_for_server' };
  }

  if (!Array.isArray(input.trail)) {
    return { ok: false, reason: 'missing_trail' };
  }
  if (input.trail.length < minTrailPoints || input.trail.length > maxTrailPoints) {
    return { ok: false, reason: 'trail_length_invalid' };
  }

  const points: SliderCaptchaTrailPoint[] = [];
  for (const raw of input.trail) {
    if (!raw || typeof raw !== 'object') {
      return { ok: false, reason: 'invalid_trail_point' };
    }
    const candidate = raw as Record<string, unknown>;
    if (
      typeof candidate.x !== 'number' || !Number.isFinite(candidate.x)
      || typeof candidate.y !== 'number' || !Number.isFinite(candidate.y)
      || typeof candidate.t !== 'number' || !Number.isFinite(candidate.t)
    ) {
      return { ok: false, reason: 'invalid_trail_coordinates' };
    }
    if (candidate.t < 0 || candidate.t > maxDurationMs + 2_000) {
      return { ok: false, reason: 'trail_time_out_of_range' };
    }
    points.push({ x: candidate.x, y: candidate.y, t: candidate.t });
  }

  // Timestamps must be non-decreasing and span a meaningful fraction of the reported duration.
  for (let index = 1; index < points.length; index += 1) {
    if (points[index].t < points[index - 1].t) {
      return { ok: false, reason: 'trail_time_non_monotonic' };
    }
  }
  const first = points[0];
  const last = points[points.length - 1];
  const trailSpanMs = last.t - first.t;
  if (trailSpanMs < Math.min(minDurationMs * 0.5, 100)) {
    return { ok: false, reason: 'trail_span_too_short' };
  }

  // Must start near the left edge and finish consistent with submitted x.
  if (first.x < -4 || first.x > 24) {
    return { ok: false, reason: 'trail_start_invalid' };
  }
  if (Math.abs(last.x - input.submittedX) > 8) {
    return { ok: false, reason: 'trail_end_mismatch' };
  }

  // Reject single-jump teleports where almost the entire distance happens in one synthetic step.
  let maxStep = 0;
  for (let index = 1; index < points.length; index += 1) {
    const step = Math.abs(points[index].x - points[index - 1].x);
    if (step > maxStep) maxStep = step;
  }
  if (input.submittedX > 40 && points.length < 6 && maxStep / input.submittedX > 0.85) {
    return { ok: false, reason: 'teleport_detected' };
  }

  return { ok: true };
}
