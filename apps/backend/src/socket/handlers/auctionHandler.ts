/**
 * apps/backend/src/socket/handlers/auctionHandler.ts
 *
 * MAJOR FUNCTION: Handles the auction:bid_placed event.
 * This is the hottest code path in the entire system — it processes every single bid.
 *
 * THE 12-STEP BID PIPELINE:
 * (Read this like a flowchart — each step is a gate. Failure at any step = early return.)
 *
 *  1.  Get bidder's franchise from socket.data (set in roomHandler when franchise was claimed)
 *  2.  Load FranchiseState from Redis (hot path — ~0.3ms)
 *  3.  Load current player from Redis (hot path — ~0.3ms)
 *  4.  Pre-lock validation (auction state, bid amount, salary caps) — fast, no lock
 *  5.  ACQUIRE distributed lock (Redis SETNX — ~0.3ms) — MAY FAIL → reject with BID_REJECTED
 *  6.  Re-read current bid from Redis INSIDE the lock (state may have changed)
 *  7.  Re-validate bid is still higher than current (double-check under lock)
 *  8.  Write new bid to Redis atomically (SET currentBid + SET currentBidder)
 *  9.  Update auction state to 'bidding' (first bid changes state from 'player_up')
 * 10.  RELEASE lock (Lua script — atomic token check + delete)
 * 11.  Broadcast auction:bid_update to ALL room members
 * 12.  Reset timer to 10 seconds (each bid extends the countdown)
 *      Async: write bid to PostgreSQL audit trail (fire-and-forget)
 *
 * SYSTEM CONCEPT — Why Pre-lock Validation?
 *   The distributed lock (step 5) has a ~0.3ms overhead per acquisition.
 *   If we acquire the lock for EVERY bid attempt including obviously invalid ones
 *   (wrong player, exhausted wallet), we serialize ALL requests through Redis.
 *   Pre-lock validation rejects 90% of invalid bids BEFORE touching the lock.
 *   Only valid-looking bids get to compete for the lock.
 *
 * SYSTEM CONCEPT — Why Re-validate Under the Lock?
 *   Between pre-lock validation (step 4) and lock acquisition (step 5),
 *   another bid may have been accepted. The pre-lock check read `currentBid = 500`.
 *   By the time we acquired the lock, another process set `currentBid = 600`.
 *   Without re-reading: we'd accept a bid of 550 even though 600 is already recorded.
 *   The re-read under the lock (step 6-7) guarantees we see the absolute latest state.
 *
 * SYSTEM CONCEPT — STATE_SYNC for Reconnection Recovery:
 *   When a socket reconnects (tab reopen, network glitch), it has lost all Zustand state.
 *   The handler responds to 'auction:state_sync_request' by emitting a full snapshot
 *   PRIVATELY to the reconnecting socket (not broadcast to the room).
 *   The snapshot is read from Redis in ~0.5ms — the client "snaps back" instantly.
 */
import type { Server } from 'socket.io';
import type { AuthenticatedSocket } from '../middleware/socketAuth';
import {
  SOCKET_EVENTS,
  BID_LOCK_TTL_MS,
  RATE_LIMIT_BID_MAX,
  RATE_LIMIT_WINDOW_MS,
  getBidRejectionMessage,
} from '@ipl-auction/shared';
import type {
  BidPlacedPayload,
  FranchiseName,
  Player,
} from '@ipl-auction/shared';
import { redis } from '../../redis/client';
import { REDIS_KEYS } from '../../redis/keys';
import { acquireLock, releaseLock } from '../../redis/lock';
import {
  loadFranchiseState,
  loadAllFranchiseStates,
} from '../../services/franchiseStateService';
import {
  validateBid,
  validateBidProgression,
} from '../../services/bidValidator';
import { getTimerService } from '../../services/timerService';
import { getAuctionEngine } from '../../services/auctionEngine';
import { getRoomByCode, isRoomMember } from '../../db/queries/rooms';
import { HostDeadManService } from '../../services/hostDeadManService';
import {
  insertBid,
  getRecentBidsForPlayer,
} from '../../db/queries/auction';

export function registerAuctionHandlers(
  io: Server,
  socket: AuthenticatedSocket
): void {
  const { id: userId, username } = socket.data.user;

  // ─── auction:bid_placed ─────────────────────────────────────────────────────
  socket.on(SOCKET_EVENTS.BID_PLACED, async (payload: BidPlacedPayload) => {
    const { roomCode, playerId, amountLakhs } = payload;
    let lockToken: string | null = null;

    try {
      // ── Step 1: Get franchise from socket.data ─────────────────────────────
      const franchise = socket.data.franchise as FranchiseName | undefined;
      if (!franchise) {
        socket.emit(SOCKET_EVENTS.BID_REJECTED, {
          reason: 'AUCTION_NOT_ACTIVE',
          humanMessage: 'You have not selected a franchise.',
        });
        return;
      }

      // ── Step 2: Get room from code (need roomId for Redis keys) ───────────
      const room = await getRoomByCode(roomCode);
      if (!room) return;
      const roomId = room.id;

      // ── Rate Limit Guard (max 10 bids per 5s window per user/room) ─────────
      const rateKey = REDIS_KEYS.bidRateLimit(roomId, userId);
      const hitCount = await redis.incr(rateKey);
      if (hitCount === 1) {
        await redis.expire(
          rateKey,
          Math.ceil(RATE_LIMIT_WINDOW_MS / 1_000)
        );
      }
      if (hitCount > RATE_LIMIT_BID_MAX) {
        socket.emit(SOCKET_EVENTS.BID_REJECTED, {
          reason: 'RATE_LIMITED',
          humanMessage: getBidRejectionMessage('RATE_LIMITED'),
        });
        return;
      }

      // ── Security Check: Verify member is active in this room ──────────────
      const isMember = await isRoomMember(roomId, userId);
      if (!isMember) {
        socket.emit(SOCKET_EVENTS.BID_REJECTED, {
          reason: 'AUCTION_NOT_ACTIVE',
          humanMessage: 'You are no longer an active participant in this room.',
        });
        return;
      }

      // ── Pause Check: Verify auction is not waiting for host ───────────────
      if (room.status === 'waiting_host') {
        socket.emit(SOCKET_EVENTS.BID_REJECTED, {
          reason: 'AUCTION_NOT_ACTIVE',
          humanMessage: 'Auction is temporarily paused waiting for host recovery.',
        });
        return;
      }

      // ── Step 3: Load FranchiseState from Redis ─────────────────────────────
      const franchiseState = await loadFranchiseState(roomId, franchise);
      if (!franchiseState) {
        socket.emit(SOCKET_EVENTS.BID_REJECTED, {
          reason: 'AUCTION_NOT_ACTIVE',
          humanMessage: 'Auction state not found. Please refresh.',
        });
        return;
      }

      // ── Step 4: Load current player from Redis ─────────────────────────────
      const playerJson = await redis.get(REDIS_KEYS.currentPlayer(roomId));
      if (!playerJson) {
        socket.emit(SOCKET_EVENTS.BID_REJECTED, {
          reason: 'AUCTION_NOT_ACTIVE',
          humanMessage: 'No player is currently up for auction.',
        });
        return;
      }
      const currentPlayer = JSON.parse(playerJson) as Player;

      // ── Step 5: Pre-lock validation (fast reject) ─────────────────────────
      const preValidation = await validateBid(
        roomId,
        playerId,
        amountLakhs,
        franchiseState,
        currentPlayer
      );
      if (!preValidation.valid) {
        socket.emit(SOCKET_EVENTS.BID_REJECTED, {
          reason: preValidation.reason,
          humanMessage: preValidation.humanMessage,
        });
        return;
      }

      // ── Step 6: Acquire distributed lock ─────────────────────────────────
      lockToken = await acquireLock(
        REDIS_KEYS.bidLock(roomId),
        BID_LOCK_TTL_MS
      );
      if (!lockToken) {
        // Lock is held by another bid processing concurrently — reject this one
        socket.emit(SOCKET_EVENTS.BID_REJECTED, {
          reason: 'AUCTION_NOT_ACTIVE',
          humanMessage: 'Another bid is being processed. Please try again.',
        });
        return;
      }

      // ── Step 7: Re-read auction state, active player, bid & bidder UNDER lock
      const [freshState, freshPlayerJson, freshBidStr, freshBidder] =
        await Promise.all([
          redis.get(REDIS_KEYS.auctionState(roomId)),
          redis.get(REDIS_KEYS.currentPlayer(roomId)),
          redis.get(REDIS_KEYS.currentBid(roomId)),
          redis.get(REDIS_KEYS.currentBidder(roomId)),
        ]);

      if (freshState !== 'player_up' && freshState !== 'bidding') {
        socket.emit(SOCKET_EVENTS.BID_REJECTED, {
          reason: 'AUCTION_NOT_ACTIVE',
          humanMessage: 'Bidding has closed for this player.',
        });
        return; // Will release lock in finally block
      }

      if (!freshPlayerJson) {
        socket.emit(SOCKET_EVENTS.BID_REJECTED, {
          reason: 'AUCTION_NOT_ACTIVE',
          humanMessage: 'No active player on the block.',
        });
        return;
      }

      const freshPlayer = JSON.parse(freshPlayerJson) as {
        id: string;
        name: string;
        basePriceLakhs: number;
      };
      if (freshPlayer.id !== playerId) {
        socket.emit(SOCKET_EVENTS.BID_REJECTED, {
          reason: 'AUCTION_NOT_ACTIVE',
          humanMessage: 'This player has already been resolved.',
        });
        return;
      }

      const freshBidLakhs = parseInt(freshBidStr ?? '0', 10);

      const lockProgression = validateBidProgression({
        bidderFranchise: franchise,
        amountLakhs,
        basePriceLakhs: freshPlayer.basePriceLakhs,
        currentBidLakhs: freshBidLakhs,
        currentBidder: freshBidder,
      });
      if (!lockProgression.valid) {
        socket.emit(SOCKET_EVENTS.BID_REJECTED, {
          reason: lockProgression.reason!,
          humanMessage: lockProgression.humanMessage,
        });
        return; // Will release lock in finally block
      }

      // ── Step 8: Write new bid to Redis atomically & reset timer under lock ─
      const pipeline = redis.pipeline();
      pipeline.set(REDIS_KEYS.currentBid(roomId), amountLakhs.toString());
      pipeline.set(REDIS_KEYS.currentBidder(roomId), franchise);
      pipeline.set(REDIS_KEYS.auctionState(roomId), 'bidding');
      await pipeline.exec();

      // Reset timer BEFORE releasing lock so an expiring timer callback waiting
      // on the mutex observes the updated timerDeadline and aborts safely.
      const engine = getAuctionEngine(roomId, io);
      const timerService = getTimerService(io);
      await timerService.resetTimer(roomId, async () => {
        const { getNextPlayer } = await import('../../services/queueManager');
        const entry = await getNextPlayer(roomId);
        if (entry) {
          await engine.handleTimerExpiry(entry);
        }
      });

      // ── Step 9: Release lock (BEFORE broadcasting — minimize lock hold time) ─
      await releaseLock(REDIS_KEYS.bidLock(roomId), lockToken);
      lockToken = null; // Mark as released — finally block won't double-release

      // ── Step 10: Broadcast bid_update to ALL in the room ─────────────────
      io.to(roomCode).emit(SOCKET_EVENTS.BID_UPDATE, {
        playerId,
        newBidLakhs: amountLakhs,
        newBidder: franchise,
        timestamp: Date.now(),
      });

      console.info(
        `[Auction] Bid accepted: ${franchise} bids ₹${amountLakhs}L on ${freshPlayer.name}`
      );

      // ── Step 12: Async write to PostgreSQL audit trail ────────────────────
      // getRoomMemberByFranchise + insertBid — fire-and-forget
      (async () => {
        try {
          const { getRoomMemberByFranchise } =
            await import('../../db/queries/auction');
          const member = await getRoomMemberByFranchise(roomId, franchise);
          if (member) {
            await insertBid({
              roomId,
              playerId,
              roomMemberId: member.id,
              amountLakhs,
              isWinningBid: false, // Will be updated to true if this bid wins
            });
          }
        } catch (dbErr) {
          console.error(
            '[Auction] Non-critical: failed to write bid to DB audit log:',
            dbErr
          );
        }
      })();
    } catch (err) {
      console.error(
        `[AuctionHandler] Unhandled error in bid_placed for ${username}:`,
        err
      );
      socket.emit(SOCKET_EVENTS.BID_REJECTED, {
        reason: 'AUCTION_NOT_ACTIVE',
        humanMessage: 'An unexpected error occurred. Please try again.',
      });
    } finally {
      // Safety net: always release lock if we still hold it
      if (lockToken) {
        const room = await getRoomByCode(payload.roomCode);
        if (room) {
          await releaseLock(REDIS_KEYS.bidLock(room.id), lockToken).catch(
            () => {}
          );
        }
      }
    }
  });

  // ─── auction:state_sync_request — Reconnection Recovery ─────────────────────
  socket.on(
    'auction:state_sync_request',
    async ({ roomCode }: { roomCode: string }) => {
      try {
        const room = await getRoomByCode(roomCode);
        if (!room) return;
        const roomId = room.id;

        // Auto-join room channels on state sync request (recovers connection on tab refresh)
        await socket.join(roomCode);
        await socket.join(roomId);
        socket.data.roomCode = roomCode;
        socket.data.roomId = roomId;

        // Mark user back online in Redis presence hash so disconnectHandler's
        // 60s delayed teardown does not fire for a reconnected socket.
        try {
          await redis.hset(REDIS_KEYS.presence(roomCode), userId, '1');
          await redis.expire(REDIS_KEYS.presence(roomCode), 7_200);
        } catch (redisErr) {
          console.warn(
            `[AuctionHandler] Failed to restore presence for ${username}:`,
            (redisErr as Error).message
          );
        }

        // If room is waiting for host and reconnecting user is host, resume auction!
        if (room.status === 'waiting_host' && room.host_user_id === userId) {
          await HostDeadManService.handleHostReconnect(roomId, userId, io);
        }

        // If franchise is missing from socket.data (page refresh), resolve it from DB membership
        let franchise = socket.data.franchise as FranchiseName | undefined;
        if (!franchise) {
          const { getMembersForRoom } = await import('../../db/queries/rooms');
          const members = await getMembersForRoom(roomId);
          const me = members.find((m) => m.user_id === socket.data.user.id);
          if (me?.franchise) {
            franchise = me.franchise as FranchiseName;
            socket.data.franchise = franchise;
          }
        }

        // Read entire auction state from Redis in parallel (~1ms total)
        const [playerJson, currentBidStr, currentBidder, auctionState] =
          await Promise.all([
            redis.get(REDIS_KEYS.currentPlayer(roomId)),
            redis.get(REDIS_KEYS.currentBid(roomId)),
            redis.get(REDIS_KEYS.currentBidder(roomId)),
            redis.get(REDIS_KEYS.auctionState(roomId)),
          ]);

        const timerService = getTimerService(io);
        const secondsLeft = await timerService.getRemainingSeconds(roomId);

        const currentPlayer = playerJson
          ? (JSON.parse(playerJson) as Player)
          : null;

        // Load franchise states (mine + all opponents) and active player bid history
        const [allFranchiseStates, bidHistory] = await Promise.all([
          loadAllFranchiseStates(roomId),
          currentPlayer
            ? getRecentBidsForPlayer(roomId, currentPlayer.id)
            : Promise.resolve([]),
        ]);

        const myFranchiseState = franchise
          ? allFranchiseStates[franchise] ?? (await loadFranchiseState(roomId, franchise))
          : null;

        const squadSummaries = Object.values(allFranchiseStates).map((fs) => ({
          franchise: fs.franchise,
          totalPlayersAcquired: fs.squadCount,
          walletRemainingLakhs: fs.walletRemainingLakhs,
        }));

        const effectiveAuctionState =
          room.status === 'terminated'
            ? ('terminated' as const)
            : (auctionState as
                | 'idle'
                | 'player_up'
                | 'bidding'
                | 'paused'
                | 'waiting_host'
                | 'terminated'
                | 'sold'
                | 'complete') ?? 'idle';

        // Get queue info
        const cachedQueue = await redis.get(REDIS_KEYS.auctionQueue(roomId));
        const queue = cachedQueue ? JSON.parse(cachedQueue) : [];
        const currentPosition = currentPlayer
          ? queue.findIndex(
              (e: { player: Player }) => e.player.id === currentPlayer.id
            ) + 1
          : 0;

        // Emit STATE_SYNC privately to the reconnecting socket (not broadcast)
        socket.emit(SOCKET_EVENTS.STATE_SYNC, {
          currentPlayer,
          currentBidLakhs: parseInt(currentBidStr ?? '0', 10),
          currentBidder: (currentBidder as FranchiseName | null) ?? null,
          secondsLeft,
          auctionPhase: queue[currentPosition - 1]?.phase ?? 'general',
          auctionState: effectiveAuctionState,
          myFranchiseState: myFranchiseState ?? undefined,
          squadSummaries,
          bidHistory,
          queuePosition: currentPosition,
          queueTotal: queue.length,
        });

        console.info(
          `[Auction] State sync sent to ${username} for room ${roomCode}`
        );

        // Notify other managers in the room that this user is active in the auction
        socket.to(roomCode).to(roomId).emit('auction:presence_alert', {
          userId,
          username,
          franchise,
          isAway: false,
          reason: 'returned',
          timestamp: Date.now(),
        });
      } catch (err) {
        console.error('[AuctionHandler] State sync error:', err);
      }
    }
  );

  // ─── auction:manager_presence (Tab switch, blur/focus, offline events) ───────
  socket.on(
    'auction:manager_presence',
    async (payload: { roomCode: string; isAway: boolean; reason?: string }) => {
      try {
        const { roomCode, isAway, reason } = payload;
        const franchise = socket.data.franchise || null;
        socket.to(roomCode).emit('auction:presence_alert', {
          userId,
          username,
          franchise,
          isAway,
          reason: reason || (isAway ? 'tab_switched' : 'active'),
          timestamp: Date.now(),
        });
      } catch (err) {
        console.error('[AuctionHandler] manager_presence error:', err);
      }
    }
  );

  // ─── host:control ───────────────────────────────────────────────────────────
  socket.on(
    'host:control',
    async (payload: {
      roomCode: string;
      action: 'pause' | 'resume' | 'skip' | 'extend' | 'end';
    }) => {
      try {
        const { roomCode, action } = payload;
        const room = await getRoomByCode(roomCode);
        if (!room) {
          socket.emit('room:error', { message: 'Room not found.' });
          return;
        }

        // ── Security Check: Verify requesting socket user is the room host ───────
        if (room.host_user_id !== socket.data.user.id) {
          console.warn(
            `[SecurityAlert] Non-host user ${socket.data.user.username} (${socket.data.user.id}) attempted host action '${action}' in room ${roomCode}`
          );
          socket.emit('room:error', {
            message: 'Unauthorized: Only the room host can execute auction controls.',
          });
          return;
        }

        const roomId = room.id;
        const engine = getAuctionEngine(roomId, io);
        const timerService = getTimerService(io);

        const expiryCallback = async () => {
          const { getNextPlayer } = await import('../../services/queueManager');
          const entry = await getNextPlayer(roomId);
          if (entry) {
            await engine.handleTimerExpiry(entry);
          }
        };

        if (action === 'pause') {
          const pausedSeconds = await timerService.pauseTimer(roomId);
          console.info(
            `[HostControl] Auction paused at ${pausedSeconds}s by host (${username}) for room ${roomCode}`
          );
        } else if (action === 'resume') {
          await timerService.resumeTimer(roomId, expiryCallback);
          console.info(
            `[HostControl] Auction resumed by host (${username}) for room ${roomCode}`
          );
        } else if (action === 'skip') {
          timerService.clearTimer(roomId);
          await redis.del(REDIS_KEYS.timerDeadline(roomId));
          await redis.del(`${REDIS_KEYS.timerDeadline(roomId)}:paused`);

          const { getNextPlayer } = await import('../../services/queueManager');
          const entry = await getNextPlayer(roomId);
          if (entry) {
            await engine.handleTimerExpiry(entry);
            console.info(
              `[HostControl] Player skipped/resolved by host (${username}) for room ${roomCode}`
            );
          }
        } else if (action === 'extend') {
          const newSeconds = await timerService.extendTimer(
            roomId,
            15,
            expiryCallback
          );
          console.info(
            `[HostControl] Timer extended to ${newSeconds}s (+15s) by host (${username}) for room ${roomCode}`
          );
        } else if (action === 'end') {
          timerService.clearTimer(roomId);
          await redis.del(REDIS_KEYS.timerDeadline(roomId));
          await redis.del(`${REDIS_KEYS.timerDeadline(roomId)}:paused`);
          await engine.endAuction();
          console.info(
            `[HostControl] Auction ended early by host (${username}) for room ${roomCode}`
          );
        }
      } catch (err) {
        console.error(`[HostControl] Error executing action '${payload.action}':`, err);
        socket.emit('room:error', { message: 'Failed to execute host action.' });
      }
    }
  );
}
