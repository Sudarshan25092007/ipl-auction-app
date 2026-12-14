import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { Client } from 'pg';
import { redis, rawRedis } from '../apps/backend/src/redis/client';
import { REDIS_KEYS } from '../apps/backend/src/redis/keys';
import { acquireLock, releaseLock } from '../apps/backend/src/redis/lock';
import {
  canBid,
  getBidIncrement,
  getBidRejectionMessage,
  SOCKET_EVENTS,
  type Player,
  type FranchiseState,
} from '../packages/shared/src';
import { validateBid } from '../apps/backend/src/services/bidValidator';
import { initAllFranchiseStates } from '../apps/backend/src/services/franchiseStateService';
import { createRoom } from '../apps/backend/src/db/queries/rooms';
import { registerAuctionHandlers } from '../apps/backend/src/socket/handlers/auctionHandler';
import { AuctionEngine } from '../apps/backend/src/services/auctionEngine';
import { getTimerService } from '../apps/backend/src/services/timerService';
import type { AuthenticatedSocket } from '../apps/backend/src/socket/middleware/socketAuth';

describe('Phase 6: Bidding Pipeline, Redis Mutex & Salary Cap Rules', () => {
  // ─── Suite 1: Pure Salary Cap & Increment Rules ─────────────────────────────
  describe('IPL Bid Increments & Pure Salary Cap Validator (canBid)', () => {
    const basePlayer: Player = {
      id: 'p-1',
      name: 'Jasprit Bumrah',
      category: 'Marquee Pacer',
      role: 'pacer',
      nationality: 'indian',
      isMarquee: true,
      isCapped: true,
      basePriceLakhs: 200,
    };

    const baseState: FranchiseState = {
      franchise: 'Mumbai Indians',
      walletRemainingLakhs: 12000,
      squadCount: 0,
      overseasCount: 0,
      uncappedCount: 0,
      wkCount: 0,
      batterCount: 0,
      bowlerCount: 0,
      allRounderCount: 0,
      tier25PlusCount: 0,
      tier20to25Count: 0,
      tier15to20Count: 0,
    };

    it('should calculate correct IPL bid increments across all price brackets', () => {
      // Under 50L -> +2L
      expect(getBidIncrement(20)).toBe(2);
      expect(getBidIncrement(48)).toBe(2);

      // 50L to 100L -> +5L
      expect(getBidIncrement(50)).toBe(5);
      expect(getBidIncrement(95)).toBe(5);

      // 100L to 200L -> +10L
      expect(getBidIncrement(100)).toBe(10);
      expect(getBidIncrement(190)).toBe(10);

      // 200L and above -> +20L
      expect(getBidIncrement(200)).toBe(20);
      expect(getBidIncrement(2480)).toBe(20);
    });

    it('should validate a standard legal bid', () => {
      const result = canBid(baseState, basePlayer, 300);
      expect(result.valid).toBe(true);
      expect(result.remainingAfterBid).toBe(11700);
    });

    it('Rule 1: should reject bid when squad is full (25 players)', () => {
      const fullSquadState: FranchiseState = { ...baseState, squadCount: 25 };
      const result = canBid(fullSquadState, basePlayer, 300);
      expect(result.valid).toBe(false);
      expect(result.reason).toBe('SQUAD_FULL');
      expect(getBidRejectionMessage(result.reason)).toContain('25 players');
    });

    it('Rule 2: should reject bid when wallet is exhausted', () => {
      const lowWalletState: FranchiseState = { ...baseState, walletRemainingLakhs: 250 };
      const result = canBid(lowWalletState, basePlayer, 300);
      expect(result.valid).toBe(false);
      expect(result.reason).toBe('WALLET_EXHAUSTED');
    });

    it('Rule 3: should enforce Tier 25+ Cr salary cap (max 1 player >= ₹25 Cr)', () => {
      const tier25State: FranchiseState = { ...baseState, tier25PlusCount: 1 };
      // Bidding ₹25 Cr (2500L)
      const result = canBid(tier25State, basePlayer, 2500);
      expect(result.valid).toBe(false);
      expect(result.reason).toBe('TIER_25_PLUS_LIMIT_REACHED');

      // But bidding ₹24.8 Cr (2480L) should still pass Tier 25+ check
      const resultUnder = canBid(tier25State, basePlayer, 2480);
      expect(resultUnder.valid).toBe(true);
    });

    it('Rule 4: should enforce Tier 20-25 Cr salary cap (max 2 players in ₹20-25 Cr)', () => {
      const tier20State: FranchiseState = { ...baseState, tier20to25Count: 2 };
      const result = canBid(tier20State, basePlayer, 2200);
      expect(result.valid).toBe(false);
      expect(result.reason).toBe('TIER_20_25_LIMIT_REACHED');
    });

    it('Rule 5: should enforce Tier 15-20 Cr salary cap (max 3 players in ₹15-20 Cr)', () => {
      const tier15State: FranchiseState = { ...baseState, tier15to20Count: 3 };
      const result = canBid(tier15State, basePlayer, 1700);
      expect(result.valid).toBe(false);
      expect(result.reason).toBe('TIER_15_20_LIMIT_REACHED');
    });

    it('Rule 6: should enforce Overseas player cap (max 8 overseas players)', () => {
      const overseasPlayer: Player = { ...basePlayer, nationality: 'overseas' };
      const maxOverseasState: FranchiseState = { ...baseState, overseasCount: 8 };

      const result = canBid(maxOverseasState, overseasPlayer, 300);
      expect(result.valid).toBe(false);
      expect(result.reason).toBe('OVERSEAS_LIMIT_REACHED');

      // Indian player should still be allowed
      const indianResult = canBid(maxOverseasState, basePlayer, 300);
      expect(indianResult.valid).toBe(true);
    });

    it('Rule 7: should enforce Wicketkeeper cap (max 4 wicketkeepers)', () => {
      const wkPlayer: Player = { ...basePlayer, role: 'wk' };
      const maxWkState: FranchiseState = { ...baseState, wkCount: 4 };

      const result = canBid(maxWkState, wkPlayer, 300);
      expect(result.valid).toBe(false);
      expect(result.reason).toBe('WK_LIMIT_REACHED');
    });

    it('Rule 8: should enforce CANNOT_COMPLETE_VALID_SQUAD solvency reserve check', () => {
      // Squad has 10 players, need 14 more players. Minimum base price is 20L each -> 14 * 20 = 280L reserve required.
      // Remaining wallet is 1000L. If bidding 800L, walletAfterBid = 200L (< 280L reserve) -> REJECT
      const lowPurseState: FranchiseState = {
        ...baseState,
        squadCount: 10,
        walletRemainingLakhs: 1000,
      };

      const result = canBid(lowPurseState, basePlayer, 800);
      expect(result.valid).toBe(false);
      expect(result.reason).toBe('CANNOT_COMPLETE_VALID_SQUAD');

      // Bidding 700L leaves 300L (> 280L reserve) -> ACCEPT
      const passResult = canBid(lowPurseState, basePlayer, 700);
      expect(passResult.valid).toBe(true);
    });

    it('Rule 9: should enforce WK_MIN = 1 so final squad slot (25th) is reserved if no WK acquired yet', () => {
      // 24 players signed, 0 WKs -> bidding on a non-WK (batter) for 25th slot would make a legal WK squad impossible
      const nearFullNoWk: FranchiseState = {
        ...baseState,
        squadCount: 24,
        wkCount: 0,
        walletRemainingLakhs: 1000,
      };
      const nonWkRejected = canBid(nearFullNoWk, basePlayer, 200);
      expect(nonWkRejected.valid).toBe(false);
      expect(nonWkRejected.reason).toBe('CANNOT_COMPLETE_VALID_SQUAD');

      // Bidding on a WK at 24 players is ALLOWED
      const wkPlayer: Player = { ...basePlayer, role: 'wk' };
      const wkAllowed = canBid(nearFullNoWk, wkPlayer, 200);
      expect(wkAllowed.valid).toBe(true);

      // At 23 players (still leaves slot 25 for a WK), bidding on a non-WK is ALLOWED
      const roomForWkLater: FranchiseState = {
        ...nearFullNoWk,
        squadCount: 23,
      };
      expect(canBid(roomForWkLater, basePlayer, 200).valid).toBe(true);
    });
  });

  // ─── Suite 2: Redis SETNX Distributed Mutex Lock ──────────────────────────
  describe('Redis SETNX Distributed Mutex Lock (lock.ts)', () => {
    const lockKey = 'test:lock:room-xyz';

    afterEach(async () => {
      await redis.del(lockKey);
    });

    it('should acquire lock with UUID token and reject concurrent acquisition', async () => {
      const isConnected = await redis.waitUntilReady();
      expect(isConnected).toBe(true);
      expect(redis.isHealthy).toBe(true);

      const [t1, t2] = await Promise.all([
        acquireLock(lockKey, 5000),
        acquireLock(lockKey, 5000),
      ]);
      const acquired = [t1, t2].filter((t): t is string => t !== null);
      expect(acquired.length).toBe(1);

      const token1 = acquired[0];

      // Release with token1
      const released = await releaseLock(lockKey, token1);
      expect(released).toBe(true);

      // Deleted key must return null (not stale memory)
      expect(await redis.get(lockKey)).toBeNull();

      // Now lock can be acquired again
      const token3 = await acquireLock(lockKey, 5000);
      expect(token3).toBeDefined();
      await releaseLock(lockKey, token3!);
    });

    it('should enforce lock mutual exclusion across two independent Redis connections (multi-instance)', async () => {
      const peerRedis = rawRedis.duplicate();

      try {
        const tokenA = await acquireLock(lockKey, 5000);
        expect(tokenA).not.toBeNull();

        // Second backend connection attempts SET NX on the exact same lock key
        const peerAttempt = await peerRedis.set(lockKey, 'peer-instance-token', 'EX', 5, 'NX');
        expect(peerAttempt).toBeNull();

        // Release from Instance A -> Instance B can now acquire
        expect(await releaseLock(lockKey, tokenA!)).toBe(true);
        const peerSuccess = await peerRedis.set(lockKey, 'peer-instance-token', 'EX', 5, 'NX');
        expect(peerSuccess).toBe('OK');
      } finally {
        await peerRedis.del(lockKey).catch(() => {});
        await peerRedis.quit().catch(() => {});
      }
    });

    it('should automatically expire lock TTL so another caller can acquire after timeout', async () => {
      const tokenA = await acquireLock(lockKey, 1000);
      expect(tokenA).not.toBeNull();

      // Immediately blocked before TTL expires
      const blockedToken = await acquireLock(lockKey, 1000);
      expect(blockedToken).toBeNull();

      // Wait past the 1s EX TTL
      await new Promise((resolve) => setTimeout(resolve, 1250));

      // Lock must now be expired and re-acquirable
      const tokenB = await acquireLock(lockKey, 1000);
      expect(tokenB).not.toBeNull();
      expect(tokenB).not.toBe(tokenA);
      await releaseLock(lockKey, tokenB!);
    }, 10000);

    it('should execute pipeline atomically via MULTI/EXEC against Redis', async () => {
      const k1 = 'test:pipe:k1';
      const k2 = 'test:pipe:k2';
      const pipe = redis.pipeline();
      pipe.set(k1, '100', 'EX', 30);
      pipe.set(k2, '200', 'EX', 30);
      const results = await pipe.exec();
      expect(results).toHaveLength(2);
      expect(results?.[0]?.[0]).toBeNull();
      expect(results?.[0]?.[1]).toBe('OK');
      expect(await redis.get(k1)).toBe('100');
      expect(await redis.get(k2)).toBe('200');
      await redis.del(k1, k2);
    });

    it('should fail to release lock if wrong token is provided (Lua safety guard)', async () => {
      const token = await acquireLock(lockKey, 5000);
      expect(token).toBeDefined();

      // Try releasing with a bogus token
      const fakeRelease = await releaseLock(lockKey, 'bogus-token-123');
      expect(fakeRelease).toBe(false);

      // Lock should still be held in Redis with the original token
      const currentVal = await redis.get(lockKey);
      expect(currentVal).toBe(token);

      // Clean up with genuine token
      await releaseLock(lockKey, token!);
    });

    it('should fall back to in-memory store in degraded mode if Redis command throws', async () => {
      const spy = vi.spyOn(rawRedis, 'set').mockRejectedValueOnce(new Error('Simulated Upstash drop'));
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const fallbackKey = 'test:lock:degraded-mode';
      const token = await acquireLock(fallbackKey, 5000);
      expect(token).toBeTruthy();
      expect(redis.isHealthy).toBe(false);

      await releaseLock(fallbackKey, token!);
      spy.mockRestore();
      warnSpy.mockRestore();

      // Re-restore healthy state for subsequent tests
      rawRedis.emit('ready');
    });
  });

  // ─── Suite 3: Authoritative Bid Pipeline & Concurrency ────────────────────
  describe('Authoritative Bid Pipeline & Socket Handler Integration', () => {
    let client: Client;
    let testUserId: string;
    let testCskUserId: string;
    let testRoomId: string;
    let testRoomCode: string;

    let testPlayer: Player;

    beforeAll(async () => {
      const dbUrl = process.env.DATABASE_URL;
      client = new Client({
        connectionString: dbUrl,
        ssl:
          dbUrl?.includes('supabase.co') || dbUrl?.includes('pooler.supabase.com')
            ? { rejectUnauthorized: false }
            : undefined,
      });
      await client.connect();

      // Get an existing player from DB for foreign-key valid bids
      const playerRes = await client.query('SELECT * FROM players LIMIT 1');
      if (playerRes.rows.length > 0) {
        const p = playerRes.rows[0];
        testPlayer = {
          id: p.id,
          name: p.name,
          category: p.category,
          role: p.role,
          nationality: p.nationality,
          isMarquee: p.is_marquee,
          isCapped: p.is_capped,
          basePriceLakhs: p.base_price_lakhs,
        };
      } else {
        testPlayer = {
          id: '00000000-0000-0000-0000-000000000001',
          name: 'Heinrich Klaasen',
          category: 'Marquee WK',
          role: 'wk',
          nationality: 'overseas',
          isMarquee: true,
          isCapped: true,
          basePriceLakhs: 200,
        };
      }

      // Create test users
      const userRes = await client.query(`
        INSERT INTO users (id, email, username, password_hash, created_at)
        VALUES (gen_random_uuid(), 'bid_pipeline_test@example.com', 'bid_tester', '$2a$12$dummyhash', NOW())
        ON CONFLICT (email) DO UPDATE SET username = 'bid_tester'
        RETURNING id
      `);
      testUserId = userRes.rows[0].id;

      const cskUserRes = await client.query(`
        INSERT INTO users (id, email, username, password_hash, created_at)
        VALUES (gen_random_uuid(), 'bid_pipeline_csk@example.com', 'bid_csk_tester', '$2a$12$dummyhash', NOW())
        ON CONFLICT (email) DO UPDATE SET username = 'bid_csk_tester'
        RETURNING id
      `);
      testCskUserId = cskUserRes.rows[0].id;

      // Create test room
      const room = await createRoom(testUserId);
      testRoomId = room.id;
      testRoomCode = room.invite_code;

      // Set host franchise claim & add CSK member so player resolution finds CSK row
      await client.query(
        `UPDATE room_members SET franchise = 'Sunrisers Hyderabad' WHERE room_id = $1 AND user_id = $2`,
        [testRoomId, testUserId]
      );
      await client.query(
        `INSERT INTO room_members (id, room_id, user_id, franchise, wallet_remaining_lakhs, joined_at)
         VALUES (gen_random_uuid(), $1, $2, 'Chennai Super Kings', 12000, NOW())`,
        [testRoomId, testCskUserId]
      );
    });

    afterAll(async () => {
      if (testRoomId) {
        await client.query(
          'DELETE FROM squad_players WHERE room_member_id IN (SELECT id FROM room_members WHERE room_id = $1)',
          [testRoomId]
        );
        await client.query('DELETE FROM auction_queue WHERE room_id = $1', [testRoomId]);
        await client.query('DELETE FROM bid_events WHERE room_id = $1', [testRoomId]);
        await client.query('DELETE FROM bids WHERE room_id = $1', [testRoomId]);
        await client.query('DELETE FROM room_members WHERE room_id = $1', [testRoomId]);
        await client.query('DELETE FROM rooms WHERE id = $1', [testRoomId]);
      }
      if (testUserId) {
        await client.query('DELETE FROM users WHERE id = $1', [testUserId]);
      }
      if (testCskUserId) {
        await client.query('DELETE FROM users WHERE id = $1', [testCskUserId]);
      }
      await client.end();
    });

    beforeEach(async () => {
      // Clear any residual squad_players from prior resolution test before next case
      await client.query(
        'DELETE FROM squad_players WHERE room_member_id IN (SELECT id FROM room_members WHERE room_id = $1)',
        [testRoomId]
      );
      // Initialize Redis state for the room
      await initAllFranchiseStates(testRoomId);
      await redis.set(REDIS_KEYS.currentPlayer(testRoomId), JSON.stringify(testPlayer));
      await redis.set(REDIS_KEYS.currentBid(testRoomId), '200');
      await redis.set(REDIS_KEYS.currentBidder(testRoomId), 'Chennai Super Kings');
      await redis.set(REDIS_KEYS.auctionState(testRoomId), 'player_up');
    });

    afterEach(async () => {
      const timerService = getTimerService({ to: () => ({ emit: () => {} }) } as any);
      timerService.clearTimer(testRoomId);
      await redis.del(REDIS_KEYS.currentPlayer(testRoomId));
      await redis.del(REDIS_KEYS.currentBid(testRoomId));
      await redis.del(REDIS_KEYS.currentBidder(testRoomId));
      await redis.del(REDIS_KEYS.auctionState(testRoomId));
      await redis.del(REDIS_KEYS.bidLock(testRoomId));
      await redis.del(REDIS_KEYS.timerDeadline(testRoomId));
      await redis.del(REDIS_KEYS.bidRateLimit(testRoomId, testUserId));
    });

    it('should validate and accept a higher bid via validateBid service', async () => {
      const franchiseState = {
        franchise: 'Sunrisers Hyderabad' as const,
        walletRemainingLakhs: 12000,
        squadCount: 2,
        overseasCount: 1,
        uncappedCount: 0,
        wkCount: 0,
        batterCount: 1,
        bowlerCount: 1,
        allRounderCount: 0,
        tier25PlusCount: 0,
        tier20to25Count: 0,
        tier15to20Count: 0,
      };

      // Bid 220L (> current 200L)
      const validation = await validateBid(
        testRoomId,
        testPlayer.id,
        220,
        franchiseState,
        testPlayer
      );

      expect(validation.valid).toBe(true);
      expect(validation.remainingAfterBid).toBe(11780);
    });

    it('should reject a bid lower than or equal to the current bid', async () => {
      const franchiseState = {
        franchise: 'Sunrisers Hyderabad' as const,
        walletRemainingLakhs: 12000,
        squadCount: 0,
        overseasCount: 0,
        uncappedCount: 0,
        wkCount: 0,
        batterCount: 0,
        bowlerCount: 0,
        allRounderCount: 0,
        tier25PlusCount: 0,
        tier20to25Count: 0,
        tier15to20Count: 0,
      };

      // Current bid is 200L. Trying to bid 200L or 190L should fail
      const validationEqual = await validateBid(
        testRoomId,
        testPlayer.id,
        200,
        franchiseState,
        testPlayer
      );
      expect(validationEqual.valid).toBe(false);
      expect(validationEqual.reason).toBe('BID_TOO_LOW');

      const validationLower = await validateBid(
        testRoomId,
        testPlayer.id,
        180,
        franchiseState,
        testPlayer
      );
      expect(validationLower.valid).toBe(false);
      expect(validationLower.reason).toBe('BID_TOO_LOW');
    });

    it('should process bid through socket handler, update Redis hot state, and broadcast BID_UPDATE', async () => {
      const emittedEvents: Array<{ channel: string; event: string; payload: any }> = [];
      const mockIo = {
        to: (channel: string) => ({
          emit: (event: string, payload: any) => {
            emittedEvents.push({ channel, event, payload });
          },
        }),
      } as any;

      const mockSocket = {
        data: {
          user: { id: testUserId, username: 'bid_tester', email: 'bid_pipeline_test@example.com' },
          roomCode: testRoomCode,
          roomId: testRoomId,
          franchise: 'Sunrisers Hyderabad',
        },
        emit: (event: string, payload: any) => {
          emittedEvents.push({ channel: 'private', event, payload });
        },
        on: vi.fn(),
      } as unknown as AuthenticatedSocket;

      // Capture registered listeners
      const listeners: Record<string, Function> = {};
      (mockSocket.on as any).mockImplementation((event: string, handler: Function) => {
        listeners[event] = handler;
      });

      registerAuctionHandlers(mockIo, mockSocket);

      // Invoke BID_PLACED with exact next IPL step (200 + 20 = 220L)
      expect(listeners[SOCKET_EVENTS.BID_PLACED]).toBeDefined();
      await listeners[SOCKET_EVENTS.BID_PLACED]({
        roomCode: testRoomCode,
        playerId: testPlayer.id,
        amountLakhs: 220,
      });

      // 1. Verify Redis hot state was updated
      const updatedBid = await redis.get(REDIS_KEYS.currentBid(testRoomId));
      expect(updatedBid).toBe('220');

      const updatedBidder = await redis.get(REDIS_KEYS.currentBidder(testRoomId));
      expect(updatedBidder).toBe('Sunrisers Hyderabad');

      const updatedState = await redis.get(REDIS_KEYS.auctionState(testRoomId));
      expect(updatedState).toBe('bidding');

      // 2. Verify BID_UPDATE was broadcast to the room channel
      const bidUpdateEvent = emittedEvents.find((e) => e.event === SOCKET_EVENTS.BID_UPDATE);
      expect(bidUpdateEvent).toBeDefined();
      expect(bidUpdateEvent?.payload).toMatchObject({
        playerId: testPlayer.id,
        newBidLakhs: 220,
        newBidder: 'Sunrisers Hyderabad',
      });
    });

    it('should allow at most one winner in a concurrent double-bid race for the same amount', async () => {
      const emittedEvents: Array<{ channel: string; event: string; payload: any }> = [];
      const mockIo = {
        to: (channel: string) => ({
          emit: (event: string, payload: any) => {
            emittedEvents.push({ channel, event, payload });
          },
        }),
      } as any;

      const buildBidder = (franchise: 'Sunrisers Hyderabad' | 'Mumbai Indians') => {
        const listeners: Record<string, Function> = {};
        const sock = {
          data: {
            user: { id: testUserId, username: franchise, email: 'bid_pipeline_test@example.com' },
            roomCode: testRoomCode,
            roomId: testRoomId,
            franchise,
          },
          emit: (event: string, payload: any) => {
            emittedEvents.push({ channel: `private:${franchise}`, event, payload });
          },
          on: vi.fn((event: string, handler: Function) => {
            listeners[event] = handler;
          }),
        } as unknown as AuthenticatedSocket;
        registerAuctionHandlers(mockIo, sock);
        return listeners[SOCKET_EVENTS.BID_PLACED];
      };

      const placeBidA = buildBidder('Sunrisers Hyderabad');
      const placeBidB = buildBidder('Mumbai Indians');

      await Promise.all([
        placeBidA({ roomCode: testRoomCode, playerId: testPlayer.id, amountLakhs: 220 }),
        placeBidB({ roomCode: testRoomCode, playerId: testPlayer.id, amountLakhs: 220 }),
      ]);

      const bidUpdates = emittedEvents.filter((e) => e.event === SOCKET_EVENTS.BID_UPDATE);
      const bidRejects = emittedEvents.filter((e) => e.event === SOCKET_EVENTS.BID_REJECTED);

      expect(bidUpdates).toHaveLength(1);
      expect(bidRejects).toHaveLength(1);
      expect(await redis.get(REDIS_KEYS.currentBid(testRoomId))).toBe('220');
    }, 20000);

    it('should reject late bid arriving after handleTimerExpiry resolves player without restarting timer', async () => {
      const emittedEvents: Array<{ channel: string; event: string; payload: any }> = [];
      const mockIo = {
        to: (channel: string) => ({
          emit: (event: string, payload: any) => {
            emittedEvents.push({ channel, event, payload });
          },
        }),
      } as any;

      await client.query('DELETE FROM auction_queue WHERE room_id = $1', [testRoomId]);
      await client.query(
        `INSERT INTO auction_queue (id, room_id, player_id, position, phase, status)
         VALUES (gen_random_uuid(), $1, $2, 1, 'marquee', 'active')`,
        [testRoomId, testPlayer.id]
      );
      await redis.set(
        REDIS_KEYS.auctionQueue(testRoomId),
        JSON.stringify([{ player: testPlayer, phase: 'marquee', position: 1 }])
      );

      const engine = new AuctionEngine(mockIo, testRoomId);
      vi.spyOn(engine as any, 'advanceToNextPlayer').mockImplementation(async () => {});

      const listeners: Record<string, Function> = {};
      const mockSocket = {
        data: {
          user: { id: testUserId, username: 'bid_tester', email: 'bid_pipeline_test@example.com' },
          roomCode: testRoomCode,
          roomId: testRoomId,
          franchise: 'Sunrisers Hyderabad',
        },
        emit: (event: string, payload: any) => {
          emittedEvents.push({ channel: 'private', event, payload });
        },
        on: vi.fn((event: string, handler: Function) => {
          listeners[event] = handler;
        }),
      } as unknown as AuthenticatedSocket;
      registerAuctionHandlers(mockIo, mockSocket);

      await engine.handleTimerExpiry({
        player: testPlayer,
        phase: 'marquee',
        position: 1,
      });

      // Clear deadline (simulating expired timer) before sending late bid during sold overlay window
      await redis.del(REDIS_KEYS.timerDeadline(testRoomId));

      await listeners[SOCKET_EVENTS.BID_PLACED]({
        roomCode: testRoomCode,
        playerId: testPlayer.id,
        amountLakhs: 220,
      });

      const rejected = emittedEvents.find((e) => e.event === SOCKET_EVENTS.BID_REJECTED);
      const lateUpdate = emittedEvents.find((e) => e.event === SOCKET_EVENTS.BID_UPDATE);

      expect(rejected?.payload?.reason).toBe('AUCTION_NOT_ACTIVE');
      expect(lateUpdate).toBeUndefined();
      expect(await redis.get(REDIS_KEYS.auctionState(testRoomId))).toBe('sold');
      expect(await redis.get(REDIS_KEYS.currentBid(testRoomId))).toBe('200');
      expect(await redis.get(REDIS_KEYS.timerDeadline(testRoomId))).toBeNull();
    }, 20000);

    it('should serialize concurrent handleTimerExpiry and BID_PLACED cleanly under bidLock', async () => {
      const emittedEvents: Array<{ channel: string; event: string; payload: any }> = [];
      const mockIo = {
        to: (channel: string) => ({
          emit: (event: string, payload: any) => {
            emittedEvents.push({ channel, event, payload });
          },
        }),
      } as any;

      await client.query('DELETE FROM auction_queue WHERE room_id = $1', [testRoomId]);
      await client.query(
        `INSERT INTO auction_queue (id, room_id, player_id, position, phase, status)
         VALUES (gen_random_uuid(), $1, $2, 1, 'marquee', 'active')`,
        [testRoomId, testPlayer.id]
      );
      await redis.set(
        REDIS_KEYS.auctionQueue(testRoomId),
        JSON.stringify([{ player: testPlayer, phase: 'marquee', position: 1 }])
      );

      const engine = new AuctionEngine(mockIo, testRoomId);
      vi.spyOn(engine as any, 'advanceToNextPlayer').mockImplementation(async () => {});

      const listeners: Record<string, Function> = {};
      const mockSocket = {
        data: {
          user: { id: testUserId, username: 'bid_tester', email: 'bid_pipeline_test@example.com' },
          roomCode: testRoomCode,
          roomId: testRoomId,
          franchise: 'Sunrisers Hyderabad',
        },
        emit: (event: string, payload: any) => {
          emittedEvents.push({ channel: 'private', event, payload });
        },
        on: vi.fn((event: string, handler: Function) => {
          listeners[event] = handler;
        }),
      } as unknown as AuthenticatedSocket;
      registerAuctionHandlers(mockIo, mockSocket);

      await Promise.all([
        engine.handleTimerExpiry({
          player: testPlayer,
          phase: 'marquee',
          position: 1,
        }),
        listeners[SOCKET_EVENTS.BID_PLACED]({
          roomCode: testRoomCode,
          playerId: testPlayer.id,
          amountLakhs: 220,
        }),
      ]);

      const finalState = await redis.get(REDIS_KEYS.auctionState(testRoomId));
      const finalBid = await redis.get(REDIS_KEYS.currentBid(testRoomId));
      const soldEvents = emittedEvents.filter((e) => e.event === SOCKET_EVENTS.PLAYER_SOLD);
      const bidUpdates = emittedEvents.filter((e) => e.event === SOCKET_EVENTS.BID_UPDATE);
      const bidRejects = emittedEvents.filter((e) => e.event === SOCKET_EVENTS.BID_REJECTED);

      // Must NEVER have both PLAYER_SOLD and BID_UPDATE accepted for the same player
      if (finalState === 'sold') {
        expect(soldEvents).toHaveLength(1);
        expect(bidUpdates).toHaveLength(0);
        expect(bidRejects).toHaveLength(1);
        expect(finalBid).toBe('200');
      } else {
        expect(finalState).toBe('bidding');
        expect(bidUpdates).toHaveLength(1);
        expect(soldEvents).toHaveLength(0);
        expect(finalBid).toBe('220');
      }
    }, 20000);

    it('should reject NaN, floats, negative bids, self-outbidding, and invalid increment steps', async () => {
      const franchiseState = {
        franchise: 'Sunrisers Hyderabad' as const,
        walletRemainingLakhs: 12000,
        squadCount: 0,
        overseasCount: 0,
        uncappedCount: 0,
        wkCount: 0,
        batterCount: 0,
        bowlerCount: 0,
        allRounderCount: 0,
        tier25PlusCount: 0,
        tier20to25Count: 0,
        tier15to20Count: 0,
      };

      // 1. NaN, float, negative -> INVALID_BID_AMOUNT (no silent pass or DB crash)
      const nanCheck = await validateBid(testRoomId, testPlayer.id, Number.NaN, franchiseState, testPlayer);
      expect(nanCheck.valid).toBe(false);
      expect(nanCheck.reason).toBe('INVALID_BID_AMOUNT');

      const floatCheck = await validateBid(testRoomId, testPlayer.id, 220.9, franchiseState, testPlayer);
      expect(floatCheck.valid).toBe(false);
      expect(floatCheck.reason).toBe('INVALID_BID_AMOUNT');

      const negCheck = await validateBid(testRoomId, testPlayer.id, -50, franchiseState, testPlayer);
      expect(negCheck.valid).toBe(false);
      expect(negCheck.reason).toBe('INVALID_BID_AMOUNT');

      // 2. Wrong IPL step increment (+1L or arbitrary jump +50L instead of +20L at 200L)
      const pennyStep = await validateBid(testRoomId, testPlayer.id, 201, franchiseState, testPlayer);
      expect(pennyStep.valid).toBe(false);
      expect(pennyStep.reason).toBe('INVALID_BID_AMOUNT');

      const jumpStep = await validateBid(testRoomId, testPlayer.id, 250, franchiseState, testPlayer);
      expect(jumpStep.valid).toBe(false);
      expect(jumpStep.reason).toBe('INVALID_BID_AMOUNT');

      // 3. Self-outbid rejected when franchise is already the current highest bidder
      await redis.set(REDIS_KEYS.currentBidder(testRoomId), 'Sunrisers Hyderabad');
      const selfBid = await validateBid(testRoomId, testPlayer.id, 220, franchiseState, testPlayer);
      expect(selfBid.valid).toBe(false);
      expect(selfBid.reason).toBe('SELF_OUTBID');

      // 4. Opening bid must match basePriceLakhs when currentBid === 0
      await redis.set(REDIS_KEYS.currentBid(testRoomId), '0');
      await redis.del(REDIS_KEYS.currentBidder(testRoomId));
      const badOpen = await validateBid(
        testRoomId,
        testPlayer.id,
        testPlayer.basePriceLakhs + 20,
        franchiseState,
        testPlayer
      );
      expect(badOpen.valid).toBe(false);
      expect(badOpen.reason).toBe('INVALID_BID_AMOUNT');

      const exactOpen = await validateBid(
        testRoomId,
        testPlayer.id,
        testPlayer.basePriceLakhs,
        franchiseState,
        testPlayer
      );
      expect(exactOpen.valid).toBe(true);
    }, 20000);

    it('should rate limit incoming bid_placed events after 10 hits per 5s window', async () => {
      const emittedEvents: Array<{ channel: string; event: string; payload: any }> = [];
      const mockIo = {
        to: (channel: string) => ({
          emit: (event: string, payload: any) => {
            emittedEvents.push({ channel, event, payload });
          },
        }),
      } as any;

      const listeners: Record<string, Function> = {};
      const mockSocket = {
        data: {
          user: { id: testUserId, username: 'bid_tester', email: 'bid_pipeline_test@example.com' },
          roomCode: testRoomCode,
          roomId: testRoomId,
          franchise: 'Sunrisers Hyderabad',
        },
        emit: (event: string, payload: any) => {
          emittedEvents.push({ channel: 'private', event, payload });
        },
        on: vi.fn((event: string, handler: Function) => {
          listeners[event] = handler;
        }),
      } as unknown as AuthenticatedSocket;
      registerAuctionHandlers(mockIo, mockSocket);

      // Reset counter cleanly then send 10 concurrent penny-increment bids (<1s << 5s TTL)
      await redis.del(REDIS_KEYS.bidRateLimit(testRoomId, testUserId));
      await Promise.all(
        Array.from({ length: 10 }, () =>
          listeners[SOCKET_EVENTS.BID_PLACED]({
            roomCode: testRoomCode,
            playerId: testPlayer.id,
            amountLakhs: 201,
          })
        )
      );

      // 11th bid event within the same 5s window MUST hit RATE_LIMITED (even with valid amount)
      await listeners[SOCKET_EVENTS.BID_PLACED]({
        roomCode: testRoomCode,
        playerId: testPlayer.id,
        amountLakhs: 220,
      });

      const rateLimitedEvent = emittedEvents.find(
        (e) => e.event === SOCKET_EVENTS.BID_REJECTED && e.payload?.reason === 'RATE_LIMITED'
      );
      expect(rateLimitedEvent).toBeDefined();
      expect(await redis.get(REDIS_KEYS.currentBid(testRoomId))).toBe('200');

      // Clearing window restores bidding ability
      await redis.del(REDIS_KEYS.bidRateLimit(testRoomId, testUserId));
      await listeners[SOCKET_EVENTS.BID_PLACED]({
        roomCode: testRoomCode,
        playerId: testPlayer.id,
        amountLakhs: 220,
      });
      expect(await redis.get(REDIS_KEYS.currentBid(testRoomId))).toBe('220');
    }, 20000);
  });
});
