# `@zcbiz/slider-captcha`

Zero-coupling, self-hosted slider jigsaw CAPTCHA toolkit designed for reuse across BMLive, Nodework, and future web services.

## Architecture & Reuse

- **Zero business coupling**: No BMLive-specific imports, schemas, or UI library dependencies.
- **Dual entry points**:
  - `@zcbiz/slider-captcha/server` — Procedural 2× Retina jigsaw puzzle generator (`sharp`), behavioral trajectory validation, single-use challenge & verification token issuance, per-network rate limiting, and a pluggable `SliderCaptchaStore` interface (`MemorySliderCaptchaStore` built in; swap in Redis/PostgreSQL for multi-instance deployments).
  - `@zcbiz/slider-captcha/dom` — Framework-agnostic Vanilla DOM modal (`openSliderCaptchaModal`) for Vue 3 (Nodework), Electron, Svelte, or plain HTML with zero framework dependencies.
  - `@zcbiz/slider-captcha/react` — Accessible, dark/light-aware triggered modal (`SliderCaptchaModal` + `useSliderCaptchaModal`) supporting desktop mouse and mobile touch via Pointer Events.
  - `@zcbiz/slider-captcha/protocol` — Pure TypeScript wire types for custom frontends or future standalone microservice wrappers.
  - `@zcbiz/slider-captcha/styles.css` — Self-contained scoped stylesheet that automatically adapts to `--control-*` theme tokens or falls back cleanly.

## Server Integration (Node.js)

```ts
import {
  createSliderCaptchaService,
  SliderCaptchaRateLimitError
} from '@zcbiz/slider-captcha/server';

const captcha = createSliderCaptchaService({
  secret: process.env.CAPTCHA_SECRET!,
  allowedPurposes: ['login', 'signup_email_code']
});

// 1. POST /public/captcha/challenge -> returns { captchaId, width, height, pieceWidth, pieceHeight, y, backgroundImageDataUrl, pieceImageDataUrl, expiresInSeconds }
const challenge = await captcha.issueChallenge('login', clientNetworkKey);

// 2. POST /public/captcha/verify -> validates slide coordinate + trajectory, returns single-use { verified: true, captchaToken, expiresInSeconds }
const verified = await captcha.verifyChallenge(requestBody, clientNetworkKey);

// 3. In protected endpoints (POST /login, POST /signup/email-code, ...):
const check = await captcha.consumeToken({ token: requestBody.captchaToken, purpose: 'login' });
if (!check.ok) {
  // Reject with HTTP 400 and check.code / check.message
}
```

## Frontend Integration (React)

```tsx
import { SliderCaptchaModal, useSliderCaptchaModal } from '@zcbiz/slider-captcha/react';
import '@zcbiz/slider-captcha/styles.css';

const captcha = useSliderCaptchaModal({
  fetchChallenge: purpose => postJson('/api/public/captcha/challenge', { purpose }),
  verifyChallenge: payload => postJson('/api/public/captcha/verify', payload)
});

async function handleSubmit() {
  const captchaToken = await captcha.verify('login');
  if (!captchaToken) return; // User dismissed modal
  await postJson('/api/auth/login', { email, password, captchaToken });
}

return (
  <>
    <form onSubmit={handleSubmit}>...</form>
    <SliderCaptchaModal {...captcha.modalProps} />
  </>
);
```

## Extracting for Nodework / Future Projects

1. **Direct package sharing**: Move `packages/slider-captcha` into a standalone Git repository (or publish to GitHub Packages / private npm registry) and install `@zcbiz/slider-captcha` in both BMLive and Nodework.
2. **Future standalone microservice (cross-language)**: Mount `issueChallenge`, `verifyChallenge`, and `consumeToken` behind a thin HTTP server with `appId`/`appSecret` authentication — all protocol types and store abstractions remain unchanged.
