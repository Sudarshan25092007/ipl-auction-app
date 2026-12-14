import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Client } from 'pg';
import { createRoom, updateRoomStatus, getRoomById } from '../apps/backend/src/db/queries/rooms';
import { HostDeadManService } from '../apps/backend/src/services/hostDeadManService';
import { getTimerService } from '../apps/backend/src/services/timerService';
import {
  HOST_DISCONNECT_GRACE_MS,
  registerDisconnectHandler,
} from '../apps/backend/src/socket/handlers/disconnectHandler';
import { SOCKET_EVENTS } from '../packages/shared/src';
import { redis } from '../apps/backend/src/redis/client';
import { REDIS_KEYS } from '../apps/backend/src/redis/keys';
import type { AuthenticatedSocket } from '../apps/backend/src/socket/middleware/socketAuth';

const mockIo = {
  to: (_channel: string) => ({
    to: (_secondChannel: string) => ({
      emit: (_event: string, _payload: any) => {},
    }),
    emit: (_event: string, _payload: any) => {},
  }),
} as any;

describe("Host Dead Man's Switch Integration Tests", () => {
  let client: Client;
  let hostUserId: string;
  let participantUserId: string;
  let testRoomId: string;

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

    const h = await client.query(
      `INSERT INTO users (email, username, password_hash) VALUES ('deadman_host@test.com', 'DeadManHost', 'hash') RETURNING id`
    );
    const p = await client.query(
      `INSERT INTO users (email, username, password_hash) VALUES ('deadman_part@test.com', 'DeadManPart', 'hash') RETURNING id`
    );
    hostUserId = h.rows[0].id;
    participantUserId = p.rows[0].id;
  }, 30000);

  afterAll(async () => {
    if (client) {
      await client.query(`DELETE FROM bid_events WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'deadman_%')`);
      await client.query(`DELETE FROM rooms WHERE host_user_id IN (SELECT id FROM users WHERE email LIKE 'deadman_%')`);
      await client.query(`DELETE FROM users WHERE email LIKE 'deadman_%'`);
      await client.end();
    }
  }, 30000);

  it('should freeze timer and set room to waiting_host when host disconnects during active auction', async () => {
    const room = await createRoom(hostUserId);
    testRoomId = room.id;
    await updateRoomStatus(testRoomId, 'active');

    // Start a 30s timer
    const timerService = getTimerService(mockIo);
    await timerService.startTimer(testRoomId, 30, async () => {});

    const remainingBefore = await timerService.getRemainingSeconds(testRoomId);
    expect(remainingBefore).toBeGreaterThan(0);

    // Host disconnects
    await HostDeadManService.handleHostDisconnect(testRoomId, hostUserId, mockIo);

    // Verify room status changed to waiting_host
    const updatedRoom = await getRoomById(testRoomId);
    expect(updatedRoom?.status).toBe('waiting_host');

    // Verify recovery token set in Redis
    const token = await redis.get(REDIS_KEYS.hostDeadmanToken(testRoomId));
    expect(token).toBeDefined();

    // Verify timer is paused
    const pausedStr = await redis.get(`${REDIS_KEYS.timerDeadline(testRoomId)}:paused`);
    expect(pausedStr).toBeDefined();
    expect(parseInt(pausedStr!, 10)).toBeGreaterThan(0);
  }, 20000);

  it('should resume timer and restore active status when host reconnects within recovery window', async () => {
    // Reconnect host
    const reconnected = await HostDeadManService.handleHostReconnect(testRoomId, hostUserId, mockIo);
    expect(reconnected).toBe(true);

    // Verify room status back to active
    const activeRoom = await getRoomById(testRoomId);
    expect(activeRoom?.status).toBe('active');

    // Verify recovery token deleted from Redis
    const token = await redis.get(REDIS_KEYS.hostDeadmanToken(testRoomId));
    expect(token).toBeNull();

    // Verify paused timer cleared
    const pausedStr = await redis.get(`${REDIS_KEYS.timerDeadline(testRoomId)}:paused`);
    expect(pausedStr).toBeNull();
  }, 20000);

  it('should NOT trigger dead man switch if a non-host participant disconnects', async () => {
    const room = await createRoom(hostUserId);
    await updateRoomStatus(room.id, 'active');

    await HostDeadManService.handleHostDisconnect(room.id, participantUserId, mockIo);

    const checkRoom = await getRoomById(room.id);
    expect(checkRoom?.status).toBe('active'); // status remains active
  }, 20000);

  it('should terminate the room when host recovery window times out', async () => {
    const room = await createRoom(hostUserId);
    await updateRoomStatus(room.id, 'active');

    await HostDeadManService.handleHostDisconnect(room.id, hostUserId, mockIo);
    const token = (await redis.get(REDIS_KEYS.hostDeadmanToken(room.id)))!;

    // Trigger timeout with expected token
    await HostDeadManService.handleHostTimeout(room.id, token, mockIo);

    const terminatedRoom = await getRoomById(room.id);
    expect(terminatedRoom?.status).toBe('terminated');
  }, 20000);

  it('should allow only one concurrent handleHostReconnect call to resume the auction', async () => {
    const emitted: Array<{ event: string; payload: any }> = [];
    const trackingIo = {
      to: (_channel: string) => ({
        to: (_secondChannel: string) => ({
          emit: (event: string, payload: any) => {
            emitted.push({ event, payload });
          },
        }),
        emit: (event: string, payload: any) => {
          emitted.push({ event, payload });
        },
      }),
    } as any;

    const room = await createRoom(hostUserId);
    await updateRoomStatus(room.id, 'active');

    const timerService = getTimerService(trackingIo);
    await timerService.startTimer(room.id, 30, async () => {});

    await HostDeadManService.handleHostDisconnect(room.id, hostUserId, trackingIo);

    const results = await Promise.all([
      HostDeadManService.handleHostReconnect(room.id, hostUserId, trackingIo),
      HostDeadManService.handleHostReconnect(room.id, hostUserId, trackingIo),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter((r) => !r)).toHaveLength(1);

    const resumedEvents = emitted.filter((e) => e.event === SOCKET_EVENTS.AUCTION_RESUMED);
    // timerService.resumeTimer emits 'auction:resumed' once + HostDeadManService emits AUCTION_RESUMED once
    // Critically, a second concurrent handleHostReconnect must NOT double-fire HostDeadManService's event.
    const deadmanResumedPayloads = resumedEvents.filter((e) => e.payload?.roomId === room.id);
    expect(deadmanResumedPayloads).toHaveLength(1);

    const activeRoom = await getRoomById(room.id);
    expect(activeRoom?.status).toBe('active');
    timerService.clearTimer(room.id);
    await redis.del(REDIS_KEYS.timerDeadline(room.id));
  }, 20000);

  it('should absorb brief host disconnect during grace period when host reconnects quickly', async () => {
    const trackingIo = {
      to: (_channel: string) => ({
        to: (_secondChannel: string) => ({ emit: () => {} }),
        emit: () => {},
      }),
    } as any;

    const room = await createRoom(hostUserId);
    await updateRoomStatus(room.id, 'active');

    const listeners: Record<string, Function> = {};
    const mockHostSocket = {
      data: {
        user: { id: hostUserId, username: 'DeadManHost', email: 'deadman_host@test.com' },
        roomCode: room.invite_code,
        roomId: room.id,
        franchise: null,
      },
      on: vi.fn((event: string, handler: Function) => {
        listeners[event] = handler;
      }),
    } as unknown as AuthenticatedSocket;

    registerDisconnectHandler(trackingIo, mockHostSocket);
    await listeners['disconnect']('client namespace disconnect');

    // Simulate host remounting /auction within navigation grace period
    await redis.hset(REDIS_KEYS.presence(room.invite_code), hostUserId, '1');

    // Wait past HOST_DISCONNECT_GRACE_MS and verify dead man switch did NOT falsely pause room
    await new Promise((resolve) => setTimeout(resolve, HOST_DISCONNECT_GRACE_MS + 350));

    const stillActiveRoom = await getRoomById(room.id);
    expect(stillActiveRoom?.status).toBe('active');
    await redis.del(REDIS_KEYS.presence(room.invite_code));
  }, 20000);

  it('should terminate stale active and waiting_host rooms on server boot cleanup without affecting lobby rooms', async () => {
    const activeRoom = await createRoom(hostUserId);
    const waitingRoom = await createRoom(hostUserId);
    const lobbyRoom = await createRoom(hostUserId);

    await updateRoomStatus(activeRoom.id, 'active');
    await updateRoomStatus(waitingRoom.id, 'waiting_host');

    await redis.set(REDIS_KEYS.timerDeadline(activeRoom.id), (Date.now() + 30000).toString());
    await redis.set(REDIS_KEYS.hostDeadmanToken(waitingRoom.id), 'stale-token-123');

    const cleanedIds = await HostDeadManService.cleanupStaleRoomsOnBoot();

    expect(cleanedIds).toContain(activeRoom.id);
    expect(cleanedIds).toContain(waitingRoom.id);
    expect(cleanedIds).not.toContain(lobbyRoom.id);

    expect((await getRoomById(activeRoom.id))?.status).toBe('terminated');
    expect((await getRoomById(waitingRoom.id))?.status).toBe('terminated');
    expect((await getRoomById(lobbyRoom.id))?.status).toBe('lobby');

    expect(await redis.get(REDIS_KEYS.timerDeadline(activeRoom.id))).toBeNull();
    expect(await redis.get(REDIS_KEYS.hostDeadmanToken(waitingRoom.id))).toBeNull();
    expect(await redis.get(REDIS_KEYS.auctionState(activeRoom.id))).toBe('complete');

    const auditRes = await client.query(
      `SELECT payload FROM bid_events WHERE room_id = $1 AND event_type = 'auction_completed'`,
      [activeRoom.id]
    );
    expect(auditRes.rows.some((r) => r.payload?.reason === 'server_restart')).toBe(true);

    await redis.del(REDIS_KEYS.auctionState(activeRoom.id));
    await redis.del(REDIS_KEYS.auctionState(waitingRoom.id));
  }, 20000);
});
