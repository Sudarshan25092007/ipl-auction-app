'use client';

/**
 * apps/frontend/src/hooks/useAuction.ts
 *
 * MAJOR FUNCTION: Binds Socket.IO events to the Zustand store.
 * Listeners subscribe to incoming server updates (bids, timers, player changes)
 * and route them directly to Zustand actions.
 *
 * SYSTEM CONCEPT — Event Delegation & Cleanup:
 *   If individual components subscribed to `socket.on(EVENT)`, they would create
 *   multiple parallel handlers. On re-renders, they could register duplicate handlers.
 *   By centering all subscriptions in this single custom hook at the page-root level:
 *   1. Exactly one subscription per event exists.
 *   2. The cleanup function (`socket.off`) is called on unmount, preventing memory leaks.
 *
 * SYSTEM CONCEPT — Reconnection Handshake:
 *   On mount or reconnection, it emits `auction:state_sync_request` to pull the
 *   authoritative state from the server.
 */

import { useEffect } from 'react';
import type { Socket } from 'socket.io-client';
import { SOCKET_EVENTS } from '@ipl-auction/shared';
import type {
  PlayerUpPayload,
  BidUpdatePayload,
  TimerTickPayload,
  PlayerSoldPayload,
  StateSyncPayload,
  BidRejectedPayload,
  WaitingHostPayload,
  AuctionTerminatedPayload,
  Player,
} from '@ipl-auction/shared';
import { useAuctionStore } from '../stores/auctionStore';

export function useAuction(
  socket: Socket | null,
  roomCode: string,
  isConnected: boolean
) {
  const {
    setPlayerUp,
    updateBid,
    setTimerTick,
    setAuctionPaused,
    setAuctionResumed,
    setBidRejected,
    setWaitingHost,
    markAuctionTerminated,
    markPlayerSold,
    markPlayerUnsold,
    markAuctionComplete,
    syncState,
    resetStore,
  } = useAuctionStore();

  useEffect(() => {
    if (!socket || !roomCode || !isConnected) return;

    // 1. Initial State Sync & Room Subscription
    socket.emit(SOCKET_EVENTS.JOIN_ROOM, { roomCode });
    socket.emit('auction:state_sync_request', { roomCode });

    // 2. Register Socket Listeners
    const handlePlayerUp = (payload: PlayerUpPayload) => {
      setPlayerUp(payload);
    };

    const handleBidUpdate = (payload: BidUpdatePayload) => {
      updateBid(payload);
    };

    const handleTimerTick = (payload: TimerTickPayload) => {
      setTimerTick(payload.secondsLeft);
    };

    const handlePlayerSold = (payload: PlayerSoldPayload) => {
      markPlayerSold(payload);
    };

    const handlePlayerUnsold = (payload: { player: Player }) => {
      markPlayerUnsold(payload.player);
    };

    const handleStateSync = (payload: StateSyncPayload) => {
      syncState(payload);
    };

    const handleAuctionPaused = (payload: { secondsLeft: number }) => {
      setAuctionPaused(payload.secondsLeft);
    };

    const handleAuctionResumed = (payload: { secondsLeft: number }) => {
      setAuctionResumed(payload.secondsLeft);
    };

    const handleAuctionExtended = (payload: { secondsLeft: number }) => {
      setTimerTick(payload.secondsLeft);
    };

    const handleBidRejected = (payload: BidRejectedPayload) => {
      setBidRejected(payload);
    };

    const handleWaitingHost = (payload: WaitingHostPayload) => {
      setWaitingHost(payload);
    };

    const handleAuctionTerminated = (payload: AuctionTerminatedPayload) => {
      markAuctionTerminated(payload);
    };

    const handleAuctionComplete = () => {
      markAuctionComplete();
    };

    socket.on(SOCKET_EVENTS.PLAYER_UP, handlePlayerUp);
    socket.on(SOCKET_EVENTS.BID_UPDATE, handleBidUpdate);
    socket.on(SOCKET_EVENTS.TIMER_TICK, handleTimerTick);
    socket.on(SOCKET_EVENTS.PLAYER_SOLD, handlePlayerSold);
    socket.on(SOCKET_EVENTS.PLAYER_UNSOLD, handlePlayerUnsold);
    socket.on(SOCKET_EVENTS.STATE_SYNC, handleStateSync);
    socket.on(SOCKET_EVENTS.AUCTION_COMPLETE, handleAuctionComplete);
    socket.on(SOCKET_EVENTS.BID_REJECTED, handleBidRejected);
    socket.on(SOCKET_EVENTS.AUCTION_WAITING_HOST, handleWaitingHost);
    socket.on(SOCKET_EVENTS.AUCTION_TERMINATED, handleAuctionTerminated);
    socket.on('auction:paused', handleAuctionPaused);
    socket.on('auction:resumed', handleAuctionResumed);
    socket.on('auction:extended', handleAuctionExtended);

    // Re-join room channels & request sync if socket reconnects in-place
    const handleReconnect = () => {
      socket.emit(SOCKET_EVENTS.JOIN_ROOM, { roomCode });
      socket.emit('auction:state_sync_request', { roomCode });
    };
    socket.on('connect', handleReconnect);

    // 3. Cleanup on Unmount / Change
    return () => {
      socket.off(SOCKET_EVENTS.PLAYER_UP, handlePlayerUp);
      socket.off(SOCKET_EVENTS.BID_UPDATE, handleBidUpdate);
      socket.off(SOCKET_EVENTS.TIMER_TICK, handleTimerTick);
      socket.off(SOCKET_EVENTS.PLAYER_SOLD, handlePlayerSold);
      socket.off(SOCKET_EVENTS.PLAYER_UNSOLD, handlePlayerUnsold);
      socket.off(SOCKET_EVENTS.STATE_SYNC, handleStateSync);
      socket.off(SOCKET_EVENTS.AUCTION_COMPLETE, handleAuctionComplete);
      socket.off(SOCKET_EVENTS.BID_REJECTED, handleBidRejected);
      socket.off(SOCKET_EVENTS.AUCTION_WAITING_HOST, handleWaitingHost);
      socket.off(SOCKET_EVENTS.AUCTION_TERMINATED, handleAuctionTerminated);
      socket.off('auction:paused', handleAuctionPaused);
      socket.off('auction:resumed', handleAuctionResumed);
      socket.off('auction:extended', handleAuctionExtended);
      socket.off('connect', handleReconnect);
      resetStore(); // reset store when leaving the auction view
    };
  }, [
    socket,
    roomCode,
    isConnected,
    setPlayerUp,
    updateBid,
    setTimerTick,
    setAuctionPaused,
    setAuctionResumed,
    setBidRejected,
    setWaitingHost,
    markAuctionTerminated,
    markPlayerSold,
    markPlayerUnsold,
    markAuctionComplete,
    syncState,
    resetStore,
  ]);
}
