import type {
  SliderCaptchaChallenge,
  SliderCaptchaTrailPoint,
  SliderCaptchaVerifyRequest,
  SliderCaptchaVerifyResponse
} from './protocol.js';

export interface OpenSliderCaptchaModalOptions {
  purpose: string;
  title?: string;
  hintText?: string;
  fetchChallenge: (purpose: string) => Promise<SliderCaptchaChallenge>;
  verifyChallenge: (input: SliderCaptchaVerifyRequest) => Promise<SliderCaptchaVerifyResponse>;
  /** Optional container element; defaults to document.body. */
  container?: HTMLElement;
}

const THUMB_WIDTH = 44;

const SHIELD_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>';
const REFRESH_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>';
const CLOSE_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
const ARROWS_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/><polyline points="15 18 21 12 15 6"/></svg>';
const CHECK_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
const FAIL_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';

type ModalStatus = 'loading' | 'ready' | 'dragging' | 'verifying' | 'success' | 'failed' | 'error';

/**
 * Framework-agnostic modal launcher for Vue, Svelte, Electron, and plain DOM apps.
 * Resolves with a single-use captchaToken on success, or null if the user cancels.
 */
export function openSliderCaptchaModal(
  options: OpenSliderCaptchaModalOptions
): Promise<string | null> {
  if (typeof document === 'undefined') {
    return Promise.reject(new Error('openSliderCaptchaModal requires a browser DOM environment.'));
  }

  const title = options.title ?? '安全验证';
  const hintText = options.hintText ?? '向右拖动滑块完成拼图';
  const mountTarget = options.container ?? document.body;

  return new Promise<string | null>(resolve => {
    let settled = false;
    let status: ModalStatus = 'loading';
    let challenge: SliderCaptchaChallenge | null = null;
    let requestSeq = 0;
    const timers: number[] = [];

    let dragState: {
      active: boolean;
      pointerId: number;
      startClientX: number;
      startClientY: number;
      startTime: number;
      maxTrackTravel: number;
      maxLogicalX: number;
      currentX: number;
      trail: SliderCaptchaTrailPoint[];
    } | null = null;

    const backdrop = document.createElement('div');
    backdrop.className = 'zcbiz-sc-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', title);

    const modal = document.createElement('div');
    modal.className = 'zcbiz-sc-modal is-loading';

    const header = document.createElement('header');
    header.className = 'zcbiz-sc-header';

    const titleBox = document.createElement('div');
    titleBox.className = 'zcbiz-sc-title';
    const shieldSpan = document.createElement('span');
    shieldSpan.className = 'zcbiz-sc-shield';
    shieldSpan.setAttribute('aria-hidden', 'true');
    shieldSpan.innerHTML = SHIELD_SVG;
    const titleSpan = document.createElement('span');
    titleSpan.textContent = title;
    titleBox.append(shieldSpan, titleSpan);

    const actions = document.createElement('div');
    actions.className = 'zcbiz-sc-header-actions';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'zcbiz-sc-icon-btn';
    refreshBtn.title = '换一张拼图';
    refreshBtn.setAttribute('aria-label', '刷新拼图');
    refreshBtn.innerHTML = REFRESH_SVG;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'zcbiz-sc-icon-btn';
    closeBtn.title = '关闭';
    closeBtn.setAttribute('aria-label', '关闭安全验证');
    closeBtn.innerHTML = CLOSE_SVG;

    actions.append(refreshBtn, closeBtn);
    header.append(titleBox, actions);

    const stage = document.createElement('div');
    stage.className = 'zcbiz-sc-stage';

    const track = document.createElement('div');
    track.className = 'zcbiz-sc-track is-loading';

    const trackFill = document.createElement('div');
    trackFill.className = 'zcbiz-sc-track-fill';

    const trackHint = document.createElement('span');
    trackHint.className = 'zcbiz-sc-track-hint';
    trackHint.textContent = hintText;

    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'zcbiz-sc-thumb';
    thumb.setAttribute('aria-label', hintText);
    thumb.innerHTML = ARROWS_SVG;

    track.append(trackFill, trackHint, thumb);
    modal.append(header, stage, track);
    backdrop.append(modal);
    mountTarget.append(backdrop);

    let pieceImg: HTMLImageElement | null = null;

    const clearTimers = () => {
      while (timers.length > 0) {
        const id = timers.pop();
        if (id !== undefined) window.clearTimeout(id);
      }
    };

    const schedule = (fn: () => void, ms: number) => {
      const id = window.setTimeout(fn, ms);
      timers.push(id);
    };

    const cleanup = (token: string | null) => {
      if (settled) return;
      settled = true;
      requestSeq += 1;
      clearTimers();
      window.removeEventListener('keydown', handleKeyDown);
      backdrop.remove();
      resolve(token);
    };

    const updateSlideVisual = (slideX: number) => {
      const maxLogicalX = challenge ? Math.max(1, challenge.width - challenge.pieceWidth) : 260;
      const progress = Math.min(1, Math.max(0, slideX / maxLogicalX));
      thumb.style.left = `calc(${(progress * 100).toFixed(3)}% - ${(progress * (THUMB_WIDTH + 4)).toFixed(2)}px + 2px)`;
      trackFill.style.width = progress > 0
        ? `calc(${(progress * 100).toFixed(3)}% - ${(progress * (THUMB_WIDTH + 4)).toFixed(2)}px + ${THUMB_WIDTH / 2 + 2}px)`
        : '0px';
      trackHint.style.opacity = progress > 0.04 || status !== 'ready' ? '0' : '1';
      if (pieceImg && challenge) {
        pieceImg.style.left = `${(slideX / challenge.width) * 100}%`;
      }
    };

    const setBanner = (kind: 'success' | 'failed' | null, message = '') => {
      const existing = stage.querySelector('.zcbiz-sc-banner');
      existing?.remove();
      if (!kind) return;
      const banner = document.createElement('div');
      banner.className = `zcbiz-sc-banner is-${kind}`;
      banner.setAttribute('role', kind === 'success' ? 'status' : 'alert');
      banner.textContent = message;
      stage.append(banner);
    };

    const applyStatus = (next: ModalStatus, message = '') => {
      status = next;
      modal.className = `zcbiz-sc-modal is-${next}`;
      track.className = `zcbiz-sc-track is-${next}`;
      const busy = next === 'loading' || next === 'verifying' || next === 'success';
      thumb.disabled = busy || !challenge;
      refreshBtn.disabled = busy;
      closeBtn.disabled = next === 'verifying' || next === 'success';

      if (next === 'success') {
        thumb.innerHTML = CHECK_SVG;
        trackHint.style.opacity = '0';
        setBanner('success', message || '验证通过');
      } else if (next === 'failed') {
        thumb.innerHTML = FAIL_SVG;
        trackHint.style.opacity = '0';
        setBanner('failed', message || '拼图位置未对齐，请重试');
      } else if (next === 'verifying') {
        thumb.innerHTML = '<span class="zcbiz-sc-spinner" aria-hidden="true"></span>';
        trackHint.textContent = '正在校验…';
        trackHint.style.opacity = '1';
        setBanner(null);
      } else {
        thumb.innerHTML = ARROWS_SVG;
        trackHint.textContent = hintText;
        setBanner(null);
      }
    };

    const renderEmptyStage = (message: string, allowRetry: boolean) => {
      stage.innerHTML = '';
      pieceImg = null;
      const empty = document.createElement('div');
      empty.className = 'zcbiz-sc-stage-empty';
      if (allowRetry) {
        const p = document.createElement('p');
        p.textContent = message;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'zcbiz-sc-retry-btn';
        retry.textContent = '重新加载';
        retry.addEventListener('click', () => { void loadChallenge(); });
        empty.append(p, retry);
      } else {
        const span = document.createElement('span');
        span.textContent = message;
        empty.append(span);
      }
      stage.append(empty);
    };

    const renderChallengeStage = (nextChallenge: SliderCaptchaChallenge) => {
      stage.innerHTML = '';
      const bg = document.createElement('img');
      bg.className = 'zcbiz-sc-bg';
      bg.src = nextChallenge.backgroundImageDataUrl;
      bg.alt = '安全拼图背景';
      bg.draggable = false;

      const piece = document.createElement('img');
      piece.className = 'zcbiz-sc-piece';
      piece.src = nextChallenge.pieceImageDataUrl;
      piece.alt = '';
      piece.setAttribute('aria-hidden', 'true');
      piece.draggable = false;
      piece.style.left = '0%';
      piece.style.top = `${(nextChallenge.y / nextChallenge.height) * 100}%`;
      piece.style.width = `${(nextChallenge.pieceWidth / nextChallenge.width) * 100}%`;
      piece.style.height = `${(nextChallenge.pieceHeight / nextChallenge.height) * 100}%`;

      pieceImg = piece;
      stage.append(bg, piece);
    };

    const loadChallenge = async () => {
      clearTimers();
      dragState = null;
      const seq = requestSeq + 1;
      requestSeq = seq;
      challenge = null;
      applyStatus('loading');
      updateSlideVisual(0);
      renderEmptyStage('正在加载安全拼图…', false);

      try {
        const next = await options.fetchChallenge(options.purpose);
        if (settled || requestSeq !== seq) return;
        challenge = next;
        renderChallengeStage(next);
        applyStatus('ready');
        updateSlideVisual(0);
      } catch (error) {
        if (settled || requestSeq !== seq) return;
        challenge = null;
        applyStatus('error');
        updateSlideVisual(0);
        renderEmptyStage(
          error instanceof Error ? error.message : '安全验证加载失败，请重试。',
          true
        );
      }
    };

    const finishDrag = async (finalX: number, durationMs: number, trail: SliderCaptchaTrailPoint[]) => {
      if (!challenge) return;
      if (finalX < 8) {
        applyStatus('ready');
        updateSlideVisual(0);
        return;
      }

      const seq = requestSeq;
      applyStatus('verifying');
      try {
        const verified: SliderCaptchaVerifyResponse = await options.verifyChallenge({
          captchaId: challenge.captchaId,
          purpose: challenge.purpose,
          x: Math.round(finalX * 10) / 10,
          durationMs: Math.max(1, Math.round(durationMs)),
          trail
        });
        if (settled || requestSeq !== seq) return;
        applyStatus('success', '验证通过');
        schedule(() => {
          if (!settled && requestSeq === seq) cleanup(verified.captchaToken);
        }, 340);
      } catch (error) {
        if (settled || requestSeq !== seq) return;
        applyStatus('failed', error instanceof Error ? error.message : '拼图位置未对齐，请重试');
        schedule(() => {
          if (!settled && requestSeq === seq) void loadChallenge();
        }, 680);
      }
    };

    thumb.addEventListener('pointerdown', event => {
      if (status !== 'ready' || !challenge) return;
      if (event.button !== 0 && event.pointerType === 'mouse') return;
      event.preventDefault();
      const rect = track.getBoundingClientRect();
      const maxTrackTravel = Math.max(1, rect.width - THUMB_WIDTH - 4);
      const maxLogicalX = Math.max(1, challenge.width - challenge.pieceWidth);

      thumb.setPointerCapture(event.pointerId);
      dragState = {
        active: true,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startTime: performance.now(),
        maxTrackTravel,
        maxLogicalX,
        currentX: 0,
        trail: [{ x: 0, y: 0, t: 0 }]
      };
      applyStatus('dragging');
    });

    thumb.addEventListener('pointermove', event => {
      const drag = dragState;
      if (!drag || !drag.active || drag.pointerId !== event.pointerId) return;
      const rawDeltaX = event.clientX - drag.startClientX;
      const clampedTrackOffset = Math.min(drag.maxTrackTravel, Math.max(0, rawDeltaX));
      const logicalX = (clampedTrackOffset / drag.maxTrackTravel) * drag.maxLogicalX;
      const deltaY = Math.round((event.clientY - drag.startClientY) * 10) / 10;
      const elapsed = Math.max(0, Math.round(performance.now() - drag.startTime));

      drag.currentX = logicalX;
      const last = drag.trail[drag.trail.length - 1];
      if (
        drag.trail.length < 240
        && (!last || elapsed - last.t >= 12 || Math.abs(logicalX - last.x) >= 1.5)
      ) {
        drag.trail.push({
          x: Math.round(logicalX * 10) / 10,
          y: deltaY,
          t: elapsed
        });
      }
      updateSlideVisual(logicalX);
    });

    const handlePointerEnd = (event: PointerEvent) => {
      const drag = dragState;
      if (!drag || !drag.active || drag.pointerId !== event.pointerId) return;
      drag.active = false;
      dragState = null;
      try {
        if (thumb.hasPointerCapture(event.pointerId)) {
          thumb.releasePointerCapture(event.pointerId);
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

    thumb.addEventListener('pointerup', handlePointerEnd);
    thumb.addEventListener('pointercancel', handlePointerEnd);

    refreshBtn.addEventListener('click', () => {
      if (status !== 'loading' && status !== 'verifying' && status !== 'success') {
        void loadChallenge();
      }
    });

    closeBtn.addEventListener('click', () => {
      if (status !== 'verifying' && status !== 'success') {
        cleanup(null);
      }
    });

    backdrop.addEventListener('click', event => {
      if (event.target === backdrop && status !== 'verifying' && status !== 'success') {
        cleanup(null);
      }
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && status !== 'verifying' && status !== 'success') {
        cleanup(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);

    void loadChallenge();
  });
}
