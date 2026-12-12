import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type {
  SliderCaptchaChallenge,
  SliderCaptchaTrailPoint,
  SliderCaptchaVerifyRequest,
  SliderCaptchaVerifyResponse
} from './protocol.js';

export interface SliderCaptchaModalProps {
  open: boolean;
  purpose: string;
  title?: string;
  hintText?: string;
  fetchChallenge: (purpose: string) => Promise<SliderCaptchaChallenge>;
  verifyChallenge: (input: SliderCaptchaVerifyRequest) => Promise<SliderCaptchaVerifyResponse>;
  onSuccess: (result: SliderCaptchaVerifyResponse) => void;
  onCancel: () => void;
}

type ModalStatus = 'loading' | 'ready' | 'dragging' | 'verifying' | 'success' | 'failed' | 'error';

const THUMB_WIDTH = 44;

export function SliderCaptchaModal({
  open,
  purpose,
  title = '安全验证',
  hintText = '向右拖动滑块完成拼图',
  fetchChallenge,
  verifyChallenge,
  onSuccess,
  onCancel
}: SliderCaptchaModalProps) {
  const [challenge, setChallenge] = useState<SliderCaptchaChallenge | null>(null);
  const [status, setStatus] = useState<ModalStatus>('loading');
  const [slideX, setSlideX] = useState(0);
  const [feedbackMessage, setFeedbackMessage] = useState('');

  const trackRef = useRef<HTMLDivElement | null>(null);
  const requestSeqRef = useRef(0);
  const timersRef = useRef<number[]>([]);
  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startTime: number;
    maxTrackTravel: number;
    maxLogicalX: number;
    currentX: number;
    trail: SliderCaptchaTrailPoint[];
  } | null>(null);

  const clearTimers = useCallback(() => {
    for (const id of timersRef.current) {
      window.clearTimeout(id);
    }
    timersRef.current = [];
  }, []);

  const scheduleTimer = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current = timersRef.current.filter(item => item !== id);
      fn();
    }, ms);
    timersRef.current.push(id);
  }, []);

  const loadChallenge = useCallback(async () => {
    clearTimers();
    dragRef.current = null;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setStatus('loading');
    setSlideX(0);
    setFeedbackMessage('');
    try {
      const next = await fetchChallenge(purpose);
      if (requestSeqRef.current !== seq) return;
      setChallenge(next);
      setStatus('ready');
    } catch (error) {
      if (requestSeqRef.current !== seq) return;
      setChallenge(null);
      setStatus('error');
      setFeedbackMessage(error instanceof Error ? error.message : '安全验证加载失败，请重试。');
    }
  }, [clearTimers, fetchChallenge, purpose]);

  useEffect(() => {
    if (!open) {
      clearTimers();
      requestSeqRef.current += 1;
      dragRef.current = null;
      return;
    }
    void loadChallenge();
    return () => {
      clearTimers();
      requestSeqRef.current += 1;
    };
  }, [clearTimers, loadChallenge, open]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && status !== 'verifying' && status !== 'success') {
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onCancel, open, status]);

  const maxLogicalX = challenge ? Math.max(1, challenge.width - challenge.pieceWidth) : 260;
  const progress = Math.min(1, Math.max(0, slideX / maxLogicalX));

  const finishDrag = useCallback(async (finalX: number, durationMs: number, trail: SliderCaptchaTrailPoint[]) => {
    if (!challenge) return;
    if (finalX < 8) {
      setSlideX(0);
      setStatus('ready');
      return;
    }

    const seq = requestSeqRef.current;
    setStatus('verifying');
    setFeedbackMessage('');

    try {
      const result = await verifyChallenge({
        captchaId: challenge.captchaId,
        purpose: challenge.purpose,
        x: Math.round(finalX * 10) / 10,
        durationMs: Math.max(1, Math.round(durationMs)),
        trail
      });
      if (requestSeqRef.current !== seq) return;
      setStatus('success');
      setFeedbackMessage('验证通过');
      scheduleTimer(() => {
        if (requestSeqRef.current === seq) {
          onSuccess(result);
        }
      }, 340);
    } catch (error) {
      if (requestSeqRef.current !== seq) return;
      setStatus('failed');
      setFeedbackMessage(error instanceof Error ? error.message : '拼图位置未对齐，请重试');
      scheduleTimer(() => {
        if (requestSeqRef.current === seq) {
          void loadChallenge();
        }
      }, 680);
    }
  }, [challenge, loadChallenge, onSuccess, scheduleTimer, verifyChallenge]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (status !== 'ready' || !challenge || !trackRef.current) return;
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    event.preventDefault();
    const trackRect = trackRef.current.getBoundingClientRect();
    const maxTrackTravel = Math.max(1, trackRect.width - THUMB_WIDTH - 4);
    const logicalMax = Math.max(1, challenge.width - challenge.pieceWidth);

    event.currentTarget.setPointerCapture(event.pointerId);
    const startTime = performance.now();
    dragRef.current = {
      active: true,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startTime,
      maxTrackTravel,
      maxLogicalX: logicalMax,
      currentX: 0,
      trail: [{ x: 0, y: 0, t: 0 }]
    };
    setStatus('dragging');
    setFeedbackMessage('');
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || !drag.active || drag.pointerId !== event.pointerId) return;
    const rawDeltaX = event.clientX - drag.startClientX;
    const clampedTrackOffset = Math.min(drag.maxTrackTravel, Math.max(0, rawDeltaX));
    const logicalX = (clampedTrackOffset / drag.maxTrackTravel) * drag.maxLogicalX;
    const deltaY = Math.round((event.clientY - drag.startClientY) * 10) / 10;
    const elapsed = Math.max(0, Math.round(performance.now() - drag.startTime));

    drag.currentX = logicalX;
    const lastPoint = drag.trail[drag.trail.length - 1];
    if (
      drag.trail.length < 240
      && (!lastPoint || elapsed - lastPoint.t >= 12 || Math.abs(logicalX - lastPoint.x) >= 1.5)
    ) {
      drag.trail.push({
        x: Math.round(logicalX * 10) / 10,
        y: deltaY,
        t: elapsed
      });
    }
    setSlideX(logicalX);
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || !drag.active || drag.pointerId !== event.pointerId) return;
    drag.active = false;
    dragRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore release errors when pointer already left capture.
    }
    const elapsed = Math.max(1, Math.round(performance.now() - drag.startTime));
    const finalX = Math.round(drag.currentX * 10) / 10;
    const finalY = Math.round((event.clientY - drag.startClientY) * 10) / 10;
    const last = drag.trail[drag.trail.length - 1];
    if (!last || last.x !== finalX || last.t !== elapsed) {
      drag.trail.push({ x: finalX, y: finalY, t: elapsed });
    }
    void finishDrag(finalX, elapsed, drag.trail);
  };

  if (!open) return null;

  const pieceLeftPercent = challenge ? (slideX / challenge.width) * 100 : 0;
  const pieceTopPercent = challenge ? (challenge.y / challenge.height) * 100 : 0;
  const pieceWidthPercent = challenge ? (challenge.pieceWidth / challenge.width) * 100 : 18.75;
  const pieceHeightPercent = challenge ? (challenge.pieceHeight / challenge.height) * 100 : 37.5;
  const thumbLeftStyle = `calc(${(progress * 100).toFixed(3)}% - ${(progress * (THUMB_WIDTH + 4)).toFixed(2)}px + 2px)`;
  const fillWidthStyle = `calc(${(progress * 100).toFixed(3)}% - ${(progress * (THUMB_WIDTH + 4)).toFixed(2)}px + ${THUMB_WIDTH / 2 + 2}px)`;
  const busy = status === 'loading' || status === 'verifying' || status === 'success';

  return (
    <div
      className="zcbiz-sc-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={event => {
        if (event.target === event.currentTarget && status !== 'verifying' && status !== 'success') {
          onCancel();
        }
      }}
    >
      <div className={`zcbiz-sc-modal is-${status}`}>
        <header className="zcbiz-sc-header">
          <div className="zcbiz-sc-title">
            <span className="zcbiz-sc-shield" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                <path d="m9 12 2 2 4-4" />
              </svg>
            </span>
            <span>{title}</span>
          </div>
          <div className="zcbiz-sc-header-actions">
            <button
              type="button"
              className="zcbiz-sc-icon-btn"
              title="换一张拼图"
              aria-label="刷新拼图"
              disabled={status === 'loading' || status === 'verifying' || status === 'success'}
              onClick={() => void loadChallenge()}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <polyline points="21 3 21 9 15 9" />
              </svg>
            </button>
            <button
              type="button"
              className="zcbiz-sc-icon-btn"
              title="关闭"
              aria-label="关闭安全验证"
              disabled={status === 'verifying' || status === 'success'}
              onClick={onCancel}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        </header>

        <div className="zcbiz-sc-stage">
          {challenge ? (
            <>
              <img
                className="zcbiz-sc-bg"
                src={challenge.backgroundImageDataUrl}
                alt="安全拼图背景"
                draggable={false}
              />
              <img
                className="zcbiz-sc-piece"
                src={challenge.pieceImageDataUrl}
                alt=""
                aria-hidden="true"
                draggable={false}
                style={{
                  left: `${pieceLeftPercent}%`,
                  top: `${pieceTopPercent}%`,
                  width: `${pieceWidthPercent}%`,
                  height: `${pieceHeightPercent}%`
                }}
              />
            </>
          ) : (
            <div className="zcbiz-sc-stage-empty">
              {status === 'error' ? (
                <>
                  <p>{feedbackMessage || '拼图加载失败'}</p>
                  <button
                    type="button"
                    className="zcbiz-sc-retry-btn"
                    onClick={() => void loadChallenge()}
                  >
                    重新加载
                  </button>
                </>
              ) : (
                <span>正在加载安全拼图…</span>
              )}
            </div>
          )}

          {status === 'success' ? (
            <div className="zcbiz-sc-banner is-success" role="status">
              验证通过
            </div>
          ) : status === 'failed' ? (
            <div className="zcbiz-sc-banner is-failed" role="alert">
              {feedbackMessage || '拼图位置未对齐，请重试'}
            </div>
          ) : null}
        </div>

        <div ref={trackRef} className={`zcbiz-sc-track is-${status}`}>
          <div
            className="zcbiz-sc-track-fill"
            style={{ width: progress > 0 ? fillWidthStyle : '0px' }}
          />
          <span
            className="zcbiz-sc-track-hint"
            style={{ opacity: progress > 0.04 || status !== 'ready' ? 0 : 1 }}
          >
            {status === 'verifying' ? '正在校验…' : hintText}
          </span>
          <button
            type="button"
            className="zcbiz-sc-thumb"
            aria-label={hintText}
            disabled={busy || !challenge}
            style={{ left: thumbLeftStyle }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerEnd}
            onPointerCancel={handlePointerEnd}
          >
            {status === 'success' ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : status === 'failed' ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            ) : status === 'verifying' ? (
              <span className="zcbiz-sc-spinner" aria-hidden="true" />
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="9 18 15 12 9 6" />
                <polyline points="15 18 21 12 15 6" />
              </svg>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface UseSliderCaptchaModalOptions {
  fetchChallenge: (purpose: string) => Promise<SliderCaptchaChallenge>;
  verifyChallenge: (input: SliderCaptchaVerifyRequest) => Promise<SliderCaptchaVerifyResponse>;
  title?: string;
  hintText?: string;
}

export function useSliderCaptchaModal(options: UseSliderCaptchaModalOptions) {
  const [state, setState] = useState<{ open: boolean; purpose: string }>({
    open: false,
    purpose: 'login'
  });
  const resolverRef = useRef<((token: string | null) => void) | null>(null);

  const settle = useCallback((token: string | null) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setState(current => ({ ...current, open: false }));
    resolve?.(token);
  }, []);

  useEffect(() => () => {
    if (resolverRef.current) {
      resolverRef.current(null);
      resolverRef.current = null;
    }
  }, []);

  const verify = useCallback((purpose: string): Promise<string | null> => {
    if (resolverRef.current) {
      resolverRef.current(null);
      resolverRef.current = null;
    }
    setState({ open: true, purpose });
    return new Promise<string | null>(resolve => {
      resolverRef.current = resolve;
    });
  }, []);

  const modalProps: SliderCaptchaModalProps = {
    open: state.open,
    purpose: state.purpose,
    title: options.title,
    hintText: options.hintText,
    fetchChallenge: options.fetchChallenge,
    verifyChallenge: options.verifyChallenge,
    onSuccess: result => settle(result.captchaToken),
    onCancel: () => settle(null)
  };

  return {
    verify,
    modalProps
  };
}
