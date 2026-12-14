/**
 * apps/backend/src/redis/client.ts
 *
 * MAJOR FUNCTION: Resilient Redis client with explicit degraded-mode in-memory fallback.
 * Connects eagerly on startup when REDIS_URL is configured; uses real Redis as the
 * authoritative store whenever healthy and falls back to process-local memory only if
 * Redis is unreachable or throws at runtime.
 */
import Redis from 'ioredis';
import '../config/dotenv';

// ─── In-Memory Degraded Fallback Store ───────────────────────────────────────
interface MemoryEntry {
  value: string;
  expiresAt?: number;
}

const memoryStore = new Map<string, MemoryEntry>();
const memoryHashes = new Map<string, Map<string, string>>();

function getMemoryValue(key: string): string | null {
  const entry = memoryStore.get(key);
  if (!entry) return null;
  if (entry.expiresAt && Date.now() > entry.expiresAt) {
    memoryStore.delete(key);
    return null;
  }
  return entry.value;
}

function setMemoryValue(
  key: string,
  value: string,
  ttlSeconds?: number,
  nx = false
): boolean {
  if (nx) {
    const existing = getMemoryValue(key);
    if (existing !== null) return false;
  }
  const expiresAt = ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined;
  memoryStore.set(key, { value, expiresAt });
  return true;
}

function deleteMemoryKey(key: string): number {
  const deleted = memoryStore.delete(key) ? 1 : 0;
  memoryHashes.delete(key);
  return deleted;
}

function parseSetOptions(args: (string | number)[]): {
  ttlSeconds?: number;
  isNx: boolean;
} {
  let ttlSeconds: number | undefined;
  let isNx = false;

  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]).toUpperCase();
    if (arg === 'EX' && args[i + 1] !== undefined) {
      ttlSeconds = Number(args[i + 1]);
      i++;
    } else if (arg === 'PX' && args[i + 1] !== undefined) {
      ttlSeconds = Math.ceil(Number(args[i + 1]) / 1000);
      i++;
    } else if (arg === 'NX') {
      isNx = true;
    }
  }

  return { ttlSeconds, isNx };
}

// ─── Raw ioredis Instance ────────────────────────────────────────────────────
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';

export const rawRedis = new Redis(redisUrl, {
  lazyConnect: true,
  maxRetriesPerRequest: 1, // Fail fast to degraded fallback rather than hanging indefinitely
  enableReadyCheck: false,
  connectTimeout: 5000,
  tls: redisUrl.startsWith('rediss://')
    ? { rejectUnauthorized: false }
    : undefined,
  retryStrategy: (times) => Math.min(times * 100, 2_000),
});

let isRedisHealthy = false;
let hasLoggedHealthy = false;
let hasLoggedDegraded = false;

function markHealthy(): void {
  isRedisHealthy = true;
  hasLoggedDegraded = false;
  if (!hasLoggedHealthy) {
    hasLoggedHealthy = true;
    console.info('[Redis] Connected and healthy');
  }
}

function markDegraded(reason: string): void {
  isRedisHealthy = false;
  hasLoggedHealthy = false;
  if (!hasLoggedDegraded) {
    hasLoggedDegraded = true;
    console.warn(`[Redis] Degraded to in-memory fallback: ${reason}`);
  }
}

rawRedis.on('ready', () => {
  markHealthy();
});

rawRedis.on('error', (err) => {
  markDegraded(err.message);
});

rawRedis.on('close', () => {
  markDegraded('connection closed');
});

rawRedis.on('end', () => {
  markDegraded('connection ended');
});

rawRedis.on('reconnecting', () => {
  isRedisHealthy = false;
});

// Initiate connection immediately on module load; never emit unhandled rejection if offline.
const initialConnectPromise: Promise<void> = rawRedis
  .connect()
  .then(() => {
    if (rawRedis.status === 'ready') {
      markHealthy();
    }
  })
  .catch((err: Error) => {
    markDegraded(err.message);
  });

async function ensureInitialized(): Promise<void> {
  await initialConnectPromise;
}

// ─── Resilient Proxy Wrapper ─────────────────────────────────────────────────
export const redis = {
  /** Check if Redis server connection is actively ready */
  get isHealthy() {
    return isRedisHealthy;
  },

  /** Await the initial startup connection attempt (resolves even if degraded) */
  async waitUntilReady(): Promise<boolean> {
    await ensureInitialized();
    return isRedisHealthy;
  },

  async get(key: string): Promise<string | null> {
    await ensureInitialized();
    if (isRedisHealthy) {
      try {
        const val = await rawRedis.get(key);
        if (val !== null) {
          setMemoryValue(key, val);
          return val;
        }
        deleteMemoryKey(key);
        return null;
      } catch (err) {
        markDegraded(`get('${key}') failed: ${(err as Error).message}`);
      }
    }
    return getMemoryValue(key);
  },

  async set(
    key: string,
    value: string,
    ...args: (string | number)[]
  ): Promise<'OK' | null> {
    await ensureInitialized();
    const { ttlSeconds, isNx } = parseSetOptions(args);

    if (isRedisHealthy) {
      try {
        const res = await (
          rawRedis.set as unknown as (
            ...a: (string | number)[]
          ) => Promise<'OK' | null>
        )(key, value, ...args);
        if (res === 'OK') {
          setMemoryValue(key, value, ttlSeconds, false);
        }
        return res;
      } catch (err) {
        markDegraded(`set('${key}') failed: ${(err as Error).message}`);
      }
    }

    const memorySet = setMemoryValue(key, value, ttlSeconds, isNx);
    return isNx && !memorySet ? null : 'OK';
  },

  async del(...keys: string[]): Promise<number> {
    await ensureInitialized();
    let count = 0;
    for (const key of keys) {
      count += deleteMemoryKey(key);
    }

    if (isRedisHealthy && keys.length > 0) {
      try {
        return await rawRedis.del(...keys);
      } catch (err) {
        markDegraded(`del failed: ${(err as Error).message}`);
      }
    }

    return count;
  },

  async hset(key: string, ...args: unknown[]): Promise<number> {
    await ensureInitialized();
    let hash = memoryHashes.get(key);
    if (!hash) {
      hash = new Map<string, string>();
      memoryHashes.set(key, hash);
    }

    if (args.length === 2) {
      const [field, val] = args;
      hash.set(String(field), String(val));
    } else if (typeof args[0] === 'object' && args[0] !== null) {
      for (const [k, v] of Object.entries(args[0] as Record<string, unknown>)) {
        hash.set(k, String(v));
      }
    }

    if (isRedisHealthy) {
      try {
        return await (rawRedis.hset as (...a: unknown[]) => Promise<number>)(key, ...args);
      } catch (err) {
        markDegraded(`hset('${key}') failed: ${(err as Error).message}`);
      }
    }

    return 1;
  },

  async hget(key: string, field: string): Promise<string | null> {
    await ensureInitialized();
    if (isRedisHealthy) {
      try {
        const val = await rawRedis.hget(key, field);
        const hash = memoryHashes.get(key);
        if (val !== null) {
          if (hash) hash.set(field, val);
          return val;
        }
        hash?.delete(field);
        return null;
      } catch (err) {
        markDegraded(`hget('${key}') failed: ${(err as Error).message}`);
      }
    }

    const hash = memoryHashes.get(key);
    return hash?.get(field) ?? null;
  },

  async hdel(key: string, ...fields: string[]): Promise<number> {
    await ensureInitialized();
    const hash = memoryHashes.get(key);
    let count = 0;
    if (hash) {
      for (const f of fields) {
        if (hash.delete(f)) count++;
      }
    }

    if (isRedisHealthy && fields.length > 0) {
      try {
        return await rawRedis.hdel(key, ...fields);
      } catch (err) {
        markDegraded(`hdel('${key}') failed: ${(err as Error).message}`);
      }
    }

    return count;
  },

  async hgetall(key: string): Promise<Record<string, string>> {
    await ensureInitialized();
    if (isRedisHealthy) {
      try {
        const val = await rawRedis.hgetall(key);
        memoryHashes.set(key, new Map(Object.entries(val ?? {})));
        return val ?? {};
      } catch (err) {
        markDegraded(`hgetall('${key}') failed: ${(err as Error).message}`);
      }
    }

    const hash = memoryHashes.get(key);
    if (!hash) return {};
    const obj: Record<string, string> = {};
    for (const [k, v] of hash.entries()) {
      obj[k] = v;
    }
    return obj;
  },

  async expire(key: string, seconds: number): Promise<number> {
    await ensureInitialized();
    const entry = memoryStore.get(key);
    if (entry) {
      entry.expiresAt = Date.now() + seconds * 1000;
    }

    if (isRedisHealthy) {
      try {
        return await rawRedis.expire(key, seconds);
      } catch (err) {
        markDegraded(`expire('${key}') failed: ${(err as Error).message}`);
      }
    }

    return entry ? 1 : 0;
  },

  async incr(key: string): Promise<number> {
    await ensureInitialized();
    if (isRedisHealthy) {
      try {
        const nextVal = await rawRedis.incr(key);
        const existing = memoryStore.get(key);
        memoryStore.set(key, {
          value: nextVal.toString(),
          expiresAt: existing?.expiresAt,
        });
        return nextVal;
      } catch (err) {
        markDegraded(`incr('${key}') failed: ${(err as Error).message}`);
      }
    }

    const current = getMemoryValue(key);
    const nextVal = (parseInt(current ?? '0', 10) || 0) + 1;
    const existing = memoryStore.get(key);
    memoryStore.set(key, {
      value: nextVal.toString(),
      expiresAt: existing?.expiresAt,
    });
    return nextVal;
  },

  async eval(
    script: string,
    numKeys: number,
    ...args: (string | number)[]
  ): Promise<unknown> {
    await ensureInitialized();
    if (isRedisHealthy) {
      try {
        const result = await rawRedis.eval(script, numKeys, ...args);
        if (result === 1 && args[0] !== undefined) {
          deleteMemoryKey(String(args[0]));
        }
        return result;
      } catch (err) {
        markDegraded(`eval failed: ${(err as Error).message}`);
      }
    }

    // Degraded fallback for token-checked lock release script
    const [key, token] = args;
    if (key && token) {
      const current = getMemoryValue(String(key));
      if (current === String(token)) {
        deleteMemoryKey(String(key));
        return 1;
      }
    }
    return 0;
  },

  pipeline() {
    type QueuedOp =
      | { kind: 'set'; key: string; value: string; args: (string | number)[] }
      | { kind: 'get'; key: string }
      | { kind: 'del'; keys: string[] };

    const ops: QueuedOp[] = [];
    const chain = {
      set(key: string, value: string, ...args: (string | number)[]) {
        ops.push({ kind: 'set', key, value, args });
        return chain;
      },
      get(key: string) {
        ops.push({ kind: 'get', key });
        return chain;
      },
      del(...keys: string[]) {
        ops.push({ kind: 'del', keys });
        return chain;
      },
      async exec(): Promise<Array<[Error | null, unknown]> | null> {
        await ensureInitialized();
        if (isRedisHealthy && ops.length > 0) {
          try {
            const multi = rawRedis.multi();
            for (const op of ops) {
              if (op.kind === 'set') {
                (multi.set as (...a: unknown[]) => unknown)(op.key, op.value, ...op.args);
              } else if (op.kind === 'get') {
                multi.get(op.key);
              } else {
                multi.del(...op.keys);
              }
            }
            const results = await multi.exec();
            if (results) {
              // Mirror committed writes locally for read/fallback consistency
              ops.forEach((op, idx) => {
                const [err, res] = results[idx] ?? [];
                if (err) return;
                if (op.kind === 'set' && res === 'OK') {
                  const { ttlSeconds } = parseSetOptions(op.args);
                  setMemoryValue(op.key, op.value, ttlSeconds, false);
                } else if (op.kind === 'del') {
                  op.keys.forEach(deleteMemoryKey);
                }
              });
              return results;
            }
          } catch (err) {
            markDegraded(`pipeline/multi failed: ${(err as Error).message}`);
          }
        }

        // Degraded mode sequential memory fallback
        const results: Array<[Error | null, unknown]> = [];
        for (const op of ops) {
          try {
            if (op.kind === 'set') {
              const { ttlSeconds, isNx } = parseSetOptions(op.args);
              const ok = setMemoryValue(op.key, op.value, ttlSeconds, isNx);
              results.push([null, isNx && !ok ? null : 'OK']);
            } else if (op.kind === 'get') {
              results.push([null, getMemoryValue(op.key)]);
            } else {
              let count = 0;
              for (const k of op.keys) count += deleteMemoryKey(k);
              results.push([null, count]);
            }
          } catch (err) {
            results.push([err as Error, null]);
          }
        }
        return results;
      },
    };
    return chain;
  },

  on(event: string, listener: (...args: unknown[]) => void) {
    rawRedis.on(event, listener);
  },
};
