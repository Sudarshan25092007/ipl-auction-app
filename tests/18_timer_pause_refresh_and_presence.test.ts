import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from 'pg';
import request from 'supertest';
import { sign } from 'jsonwebtoken';
import app from '../apps/backend/src/app';
import { createRoom, updateRoomStatus } from '../apps/backend/src/db/queries/rooms';
import { getTimerService } from '../apps/backend/src/services/timerService';
import { registerAuctionHandlers } from '../apps/backend/src/socket/handlers/auctionHandler';
import type { AuthenticatedSocket } from '../apps/backend/src/socket/middleware/socketAuth';
import { redis } from '../apps/backend/src/redis/client';
import { REDIS_KEYS } from '../apps/backend/src/redis/keys';

const mockIo = {
  to: (_channel: string) => ({
    to: (_secondChannel: string) => ({
      emit: (_event: string, _payload: any) => {},
    }),
    emit: (_event: string, _payload: any) => {},
  }),
} as any;

describe('Timer Pause Refresh Stability & Presence Alerts Tests', () => {
  let client: Client;
  let userId: string;
  let authToken: string;
  let testRoomId: string;
  let testRoomCode: string;
  const testEmail = `timer_test_${Date.now()}@test.com`;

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

    const u = await client.query(
      `INSERT INTO users (email, username, password_hash) VALUES ($1, 'TimerTester', 'hash') RETURNING id`,
      [testEmail]
    );
    userId = u.rows[0].id;

    authToken = sign(
      { sub: userId, email: testEmail, username: 'TimerTester' },
      process.env.JWT_SECRET!
    );

    const room = await createRoom(userId);
    testRoomId = room.id;
    testRoomCode = room.invite_code;
  }, 30000);

  afterAll(async () => {
    if (client) {
      await client.query(`DELETE FROM bid_events WHERE user_id IN (SELECT id FROM users WHERE email = $1)`, [testEmail]);
      await client.query(`DELETE FROM rooms WHERE host_user_id IN (SELECT id FROM users WHERE email = $1)`, [testEmail]);
      await client.query(`DELETE FROM users WHERE email = $1`, [testEmail]);
      await client.end();
    }
  }, 30000);

  it('should maintain exact paused seconds across time/refresh without decaying', async () => {
    const timerService = getTimerService(mockIo);

    // 1. Start a 30s timer
    await timerService.startTimer(testRoomId, 30, async () => {});

    // 2. Pause timer
    const pausedSeconds = await timerService.pauseTimer(testRoomId);
    expect(pausedSeconds).toBeGreaterThanOrEqual(28);

    // Verify Redis paused key exists and decaying deadline key was removed
    const pausedKeyVal = await redis.get(`${REDIS_KEYS.timerDeadline(testRoomId)}:paused`);
    expect(pausedKeyVal).toBe(pausedSeconds.toString());

    const activeDeadline = await redis.get(REDIS_KEYS.timerDeadline(testRoomId));
    expect(activeDeadline).toBeNull();

    // 3. Simulate wall-clock time passing (e.g. 1.5 seconds)
    await new Promise((resolve) => setTimeout(resolve, 1500));

    // 4. Simulate client refresh requesting remaining seconds
    const remainingOnRefresh = await timerService.getRemainingSeconds(testRoomId);

    // The remaining seconds MUST NOT have decayed!
    expect(remainingOnRefresh).toBe(pausedSeconds);

    // 5. Resume timer
    await timerService.resumeTimer(testRoomId, async () => {});

    // Paused key should be cleared
    const pausedAfterResume = await redis.get(`${REDIS_KEYS.timerDeadline(testRoomId)}:paused`);
    expect(pausedAfterResume).toBeNull();

    // Active deadline should be recreated
    const newDeadline = await redis.get(REDIS_KEYS.timerDeadline(testRoomId));
    expect(newDeadline).not.toBeNull();

    timerService.clearTimer(testRoomId);
    await redis.del(REDIS_KEYS.timerDeadline(testRoomId));
  }, 20000);

  it('should return readyMap in GET /rooms/:code for zero-latency lobby loading', async () => {
    // Set user ready in Redis
    const readyKey = `room:${testRoomCode}:ready`;
    await redis.hset(readyKey, userId, '1');

    const res = await request(app)
      .get(`/api/rooms/${testRoomCode}`)
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(res.body.readyMap).toBeDefined();
    expect(res.body.readyMap[userId]).toBe('1');

    await redis.del(readyKey);
  });

  it('should restore Redis presence to online on auction:state_sync_request after disconnect and hydrate bidHistory + squadSummaries', async () => {
    const presenceKey = REDIS_KEYS.presence(testRoomCode);
    await redis.hset(presenceKey, userId, '0');

    // Claim franchise & initialize franchise state + sample active player + bid in DB
    await client.query(
      `UPDATE room_members SET franchise = 'Mumbai Indians', wallet_remaining_lakhs = 11500 WHERE room_id = $1 AND user_id = $2`,
      [testRoomId, userId]
    );
    const memberRes = await client.query<{ id: string }>(
      `SELECT id FROM room_members WHERE room_id = $1 AND user_id = $2`,
      [testRoomId, userId]
    );
    const pRes = await client.query(`SELECT * FROM players LIMIT 1`);
    const pRow = pRes.rows[0];
    const samplePlayer = {
      id: pRow.id,
      name: pRow.name,
      category: pRow.category,
      role: pRow.role,
      nationality: pRow.nationality,
      isMarquee: pRow.is_marquee,
      isCapped: pRow.is_capped,
      basePriceLakhs: pRow.base_price_lakhs,
    };
    await redis.set(REDIS_KEYS.currentPlayer(testRoomId), JSON.stringify(samplePlayer));
    await redis.set(REDIS_KEYS.currentBid(testRoomId), '500');
    await redis.set(REDIS_KEYS.currentBidder(testRoomId), 'Mumbai Indians');
    await redis.set(REDIS_KEYS.auctionState(testRoomId), 'bidding');

    await client.query(
      `INSERT INTO bids (id, room_id, player_id, room_member_id, amount_lakhs, is_winning_bid, placed_at)
       VALUES (gen_random_uuid(), $1, $2, $3, 500, false, NOW())`,
      [testRoomId, samplePlayer.id, memberRes.rows[0].id]
    );

    const listeners: Record<string, Function> = {};
    const emitted: Array<{ event: string; payload: any }> = [];
    const mockSocket = {
      data: {
        user: { id: userId, email: testEmail, username: 'TimerTester' },
        roomCode: null,
        roomId: null,
        franchise: null,
      },
      join: async () => {},
      emit: (event: string, payload: any) => {
        emitted.push({ event, payload });
      },
      to: () => ({
        to: () => ({ emit: () => {} }),
        emit: () => {},
      }),
      on: (event: string, handler: Function) => {
        listeners[event] = handler;
      },
    } as unknown as AuthenticatedSocket;

    registerAuctionHandlers(mockIo, mockSocket);
    await listeners['auction:state_sync_request']({ roomCode: testRoomCode });

    const restoredPresence = await redis.hget(presenceKey, userId);
    expect(restoredPresence).toBe('1');

    const syncEvent = emitted.find((e) => e.event === 'auction:state_sync');
    expect(syncEvent).toBeDefined();
    expect(syncEvent?.payload?.bidHistory).toHaveLength(1);
    expect(syncEvent?.payload?.bidHistory[0]).toMatchObject({
      bidder: 'Mumbai Indians',
      amountLakhs: 500,
    });
    expect(syncEvent?.payload?.squadSummaries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          franchise: 'Mumbai Indians',
          walletRemainingLakhs: 11500,
        }),
      ])
    );

    await client.query(`DELETE FROM bids WHERE room_id = $1`, [testRoomId]);
    await redis.del(
      presenceKey,
      REDIS_KEYS.currentPlayer(testRoomId),
      REDIS_KEYS.currentBid(testRoomId),
      REDIS_KEYS.currentBidder(testRoomId),
      REDIS_KEYS.auctionState(testRoomId),
      REDIS_KEYS.franchiseState(testRoomId, 'Mumbai Indians')
    );
  }, 20000);
});
