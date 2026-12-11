/**
 * Pluggable persistence interface so deployments can start with the built-in
 * bounded in-memory store and later swap in Redis or PostgreSQL without
 * changing application routes or protocol.
 */

export interface StoredSliderChallenge {
  purpose: string;
  targetX: number;
  targetY: number;
  width: number;
  pieceWidth: number;
  createdAt: number;
  expiresAt: number;
}

export interface StoredVerifiedToken {
  purpose: string;
  expiresAt: number;
}

export interface SliderCaptchaStore {
  setChallenge(id: string, challenge: StoredSliderChallenge): void | Promise<void>;
  takeChallenge(id: string): StoredSliderChallenge | undefined | Promise<StoredSliderChallenge | undefined>;
  setVerifiedToken(tokenHash: string, entry: StoredVerifiedToken): void | Promise<void>;
  takeVerifiedToken(tokenHash: string): StoredVerifiedToken | undefined | Promise<StoredVerifiedToken | undefined>;
  checkAndRecordRateLimit(
    bucketKey: string,
    limit: number,
    windowMs: number,
    now: number
  ): boolean | Promise<boolean>;
}

export interface MemorySliderCaptchaStoreOptions {
  maxChallenges?: number;
  maxTokens?: number;
  maxRateBuckets?: number;
  now?: () => number;
}

export function createMemorySliderCaptchaStore(
  options: MemorySliderCaptchaStoreOptions = {}
): SliderCaptchaStore {
  const maxChallenges = options.maxChallenges ?? 10_000;
  const maxTokens = options.maxTokens ?? 10_000;
  const maxRateBuckets = options.maxRateBuckets ?? 10_000;
  const now = options.now ?? (() => Date.now());

  const challenges = new Map<string, StoredSliderChallenge>();
  const verifiedTokens = new Map<string, StoredVerifiedToken>();
  const rateBuckets = new Map<string, number[]>();

  const pruneMap = <T extends { expiresAt: number }>(
    map: Map<string, T>,
    maxSize: number,
    timestamp: number
  ) => {
    for (const [key, entry] of map) {
      if (entry.expiresAt <= timestamp) map.delete(key);
    }
    while (map.size >= maxSize) {
      const oldestKey = map.keys().next().value;
      if (!oldestKey) break;
      map.delete(oldestKey);
    }
  };

  return {
    setChallenge(id, challenge) {
      pruneMap(challenges, maxChallenges, now());
      challenges.set(id, challenge);
    },

    takeChallenge(id) {
      const entry = challenges.get(id);
      if (entry) challenges.delete(id);
      return entry;
    },

    setVerifiedToken(tokenHash, entry) {
      pruneMap(verifiedTokens, maxTokens, now());
      verifiedTokens.set(tokenHash, entry);
    },

    takeVerifiedToken(tokenHash) {
      const entry = verifiedTokens.get(tokenHash);
      if (entry) verifiedTokens.delete(tokenHash);
      return entry;
    },

    checkAndRecordRateLimit(bucketKey, limit, windowMs, timestamp) {
      if (limit <= 0) return true;
      const cutoff = timestamp - windowMs;
      const recent = (rateBuckets.get(bucketKey) ?? []).filter(time => time > cutoff);
      if (recent.length >= limit) {
        rateBuckets.set(bucketKey, recent);
        return false;
      }
      recent.push(timestamp);
      rateBuckets.delete(bucketKey);
      rateBuckets.set(bucketKey, recent);

      if (rateBuckets.size > maxRateBuckets) {
        for (const [key, entries] of rateBuckets) {
          if (entries.every(time => time <= cutoff)) rateBuckets.delete(key);
          if (rateBuckets.size <= maxRateBuckets) break;
        }
        while (rateBuckets.size > maxRateBuckets) {
          const oldestKey = rateBuckets.keys().next().value;
          if (!oldestKey) break;
          rateBuckets.delete(oldestKey);
        }
      }
      return true;
    }
  };
}
