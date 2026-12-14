<div align="center">

# 🏏 IPL Mock Auction Platform

**Real-time multiplayer IPL auction engine engineered with Redis distributed locks, server-authoritative countdown clocks, shared pure salary-cap rules, and crash-safe host recovery.**

[![CI Pipeline](https://github.com/Sudarshan25092007/ipl-auction-app/actions/workflows/ci.yml/badge.svg)](https://github.com/Sudarshan25092007/ipl-auction-app/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-16.2-000000?style=for-the-badge&logo=nextdotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.4%2B-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-Upstash%20%2F%207%2B-DC382D?style=for-the-badge&logo=redis&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-15%2B-4169E1?style=for-the-badge&logo=postgresql&logoColor=white)
![Vitest](https://img.shields.io/badge/Vitest-18%20Suites%20%C2%B7%20101%20Passing-6E9F18?style=for-the-badge&logo=vitest&logoColor=white)

</div>

---

## ⚡ 5-Second Engineering Snapshot

| Core Problem Solved | Implementation in This Repo | Verified Proof |
| :--- | :--- | :--- |
| **Concurrent Bid Collisions** | `SET key token NX EX 5` mutex + atomic Lua token-checked `DEL` (`lock.ts`) | Serializes concurrent bids & expiry; rejects stale/self/non-step bids |
| **Client Clock Drift & Cheating** | Server epoch deadline (`Date.now() + ms`) in Redis + pure shared `canBid()` (`@ipl-auction/shared`) | Zero client timer authority; blocks `NaN`, floats, jump bids & wallet bypass |
| **Host Disconnects & Page Reloads** | 60s Host Dead Man's Switch (`HostDeadManService`) + navigation grace + full `STATE_SYNC` | Reloads hydrate active player, live bid feed, all wallets & frozen timer |
| **Durability vs Hot-Path Speed** | **Hot Lane** (Redis mutex, timer, wallets, rate limit) + **Cold Lane** (PostgreSQL ACID sale TX) | `recordPlayerSold()` updates squad, wallet, `is_winning_bid`, and audit logs atomically |

---

## 🏗️ System Architecture

![IPL Mock Auction Platform — Real-Time Architecture](assets/ipl-auction-architecture.jpg)

### Component Topology & Data Lanes (Mermaid)

```mermaid
flowchart TB
    subgraph Clients["Clients (Next.js 16.2 + React 19 + Zustand)"]
        B1["Host Browser"]
        B2["Bidder Browsers"]
    end

    subgraph Backend["Node.js Backend (Express + Socket.IO Gateway)"]
        REST["REST Router (/auth, /rooms, /players, /history)"]
        WS["Socket.IO Handlers (roomHandler, auctionHandler, disconnectHandler)"]
        SVC["Core Services (AuctionEngine, TimerService, BidValidator, HostDeadManService, TeardownService, QueueManager)"]
        SHARED["@ipl-auction/shared (canBid, getBidIncrement, SOCKET_EVENTS)"]
    end

    subgraph Redis["Hot Lane — Upstash Redis / Redis 7+"]
        LOCK["SET NX EX Bid Lock + Lua Release"]
        RATE["Rate Limiter (INCR 10 bids / 5s)"]
        HOT["Current Bid, Bidder, Epoch Deadline, Franchise Cache, Presence"]
        MEM["In-Memory Degraded Fallback"]
    end

    subgraph Postgres["Cold Lane — Supabase PostgreSQL 15+"]
        CORE["users, rooms, room_members (UNIQUE franchise)"]
        POOL["players (250) & auction_queue"]
        LEDGER["bids (is_winning_bid), squad_players, bid_events"]
    end

    B1 & B2 -->|"REST HTTPS + JWT"| REST
    B1 & B2 <-->|"WebSockets + JWT Handshake"| WS
    REST & WS --> SVC
    SVC --> SHARED
    SVC -->|"Lock, Cache & Rate Limit"| LOCK & RATE & HOT
    HOT -.->|"Fallback if Redis drops"| MEM
    SVC -->|"ACID Sale TX & Async Audit"| CORE & POOL & LEDGER
```

---

## 🔒 Concurrent Bid Pipeline & Expiry Serialization

Every `auction:bid_placed` and timer resolution flows through the same Redis mutex (`auction:{roomId}:bid_lock`) so a winning bid and countdown expiry can never overwrite each other:

```mermaid
sequenceDiagram
    autonumber
    participant A as "Bidder A"
    participant B as "Bidder B"
    participant S as "Socket Gateway (auctionHandler / AuctionEngine)"
    participant R as "Upstash Redis"
    participant DB as "PostgreSQL"

    A->>S: "auction:bid_placed (₹220L)"
    B->>S: "auction:bid_placed (₹220L)"
    S->>R: "INCR ratelimit:bid:{roomId}:{userId} (max 10 / 5s)"
    S->>R: "Pre-lock validateBid() (state, integer/step, self-outbid, canBid)"
    S->>R: "SET auction:{roomId}:bid_lock uuidA EX 5 NX (Bidder A wins lock)"
    R-->>S: "OK (uuidA)"
    S->>R: "SET auction:{roomId}:bid_lock uuidB EX 5 NX (Bidder B fails)"
    R-->>S: "null"
    S-->>B: "auction:bid_rejected (concurrent lock / BID_TOO_LOW)"
    S->>R: "Re-read state, playerId, currentBid, currentBidder under lock"
    S->>R: "MULTI/EXEC SET current_bid, current_bidder, state=bidding + resetTimer(10s)"
    S->>R: "Lua EVAL (GET == uuidA -> DEL)"
    S-->>A: "Broadcast auction:bid_update to room"
    S-->>DB: "Async INSERT INTO bids (is_winning_bid = false)"
```

On timer expiry (`TimerService` → `AuctionEngine.handleTimerExpiry`), the engine acquires the same `bidLock` (`acquireBidLockWithRetry`), verifies that `auctionState` is active, `currentPlayer.id` matches, and `timerDeadline` has not been reset into the future, locks `auctionState` to `'sold'`/`'unsold'` **before** releasing the mutex, and runs `recordPlayerSold()` (updating `squad_players`, deducting `room_members.wallet_remaining_lakhs`, setting `bids.is_winning_bid = true`, and writing `bid_events` in one SQL transaction).

---

## 🔄 Room Lifecycle & Failure Recovery State Machine

```mermaid
stateDiagram-v2
    [*] --> lobby : "POST /rooms (Host creates room)"
    lobby --> active : "room:start_auction (Atomic lobby -> active SQL lock)"
    active --> completed : "Queue exhausted or host:control end"
    active --> waiting_host : "Host offline > 5s grace window"
    waiting_host --> active : "Host reconnects < 60s (Atomic status restore + timer resume)"
    waiting_host --> terminated : "60s dead-man window expires (auction:terminated -> /results)"
    active --> terminated : "Server boot recovery (cleanupStaleRoomsOnBoot)"
    waiting_host --> terminated : "Server boot recovery (cleanupStaleRoomsOnBoot)"
```

* **Navigation Grace Window (`HOST_DISCONNECT_GRACE_MS = 5000ms`):** Absorbs `/lobby` → `/auction` route transitions and fast browser refreshes so the auction clock is not falsely paused on Player 1.
* **Non-Host Offline Teardown (`OFFLINE_GRACE_MS = 60000ms`):** Reconnecting within 60 seconds restores Redis `presence:{roomCode}` to `'1'` via `room:join` and `auction:state_sync_request`; otherwise `TeardownService.teardownManager()` executes idempotent cleanup (`wasRemoved: true` frees franchise slots in `lobby`, while `wasRemoved: false` preserves DB foreign-key integrity during `active` auctions).

---

## ⚖️ Authoritative State Design (Redis vs PostgreSQL)

| Concern | Authoritative Store | Behavior & Guarantee |
| :--- | :--- | :--- |
| **Bid Concurrency Mutex** | **Redis** | `SETNX` + `EX 5` + Lua UUID-checked release (`apps/backend/src/redis/lock.ts`) |
| **Bid Rate Limiting** | **Redis** | Fixed 5-second counter per `(roomId, userId)` capped at `10` bids (`RATE_LIMIT_BID_MAX`) |
| **Auction Countdown & Pause** | **Redis** | Epoch `timer_deadline` while running; cleared & frozen in `timer_deadline:paused` on pause |
| **Hot Bidding State & Wallets** | **Redis** | `current_bid`, `current_bidder`, `current_player`, and cached `FranchiseState` JSON |
| **Reconnect Hydration (`STATE_SYNC`)** | **Redis + PostgreSQL** | Restores `currentPlayer`, `secondsLeft`, `myFranchiseState`, all `squadSummaries`, and `bidHistory` |
| **Auth, Rooms & Franchises** | **PostgreSQL** | `users`, `rooms`, `room_members` (`UNIQUE NULLS NOT DISTINCT (room_id, franchise)`) |
| **Squads, Ledger & Audit** | **PostgreSQL** | Transactional `squad_players` + `wallet_remaining_lakhs` + `bids.is_winning_bid` + `bid_events` |

---

## 🧮 Auction Rules & Pool Calibration (`@ipl-auction/shared`)

### 1. Scarcity-Calibrated Pool (`queueManager.ts`)
Rather than running an uncalibrated full dump regardless of lobby size, each room computes pool size dynamically from manager count $N$:

$$\text{targetCount} = \text{clamp}\big(\text{round}(N \times 25 \times 1.4),\, 50,\, 250\big)$$

Players are partitioned by category (20% Marquee min 10, balanced Batters / Pacers / Spinners / All-Rounders / WKs) and ordered with an in-place **Fisher-Yates shuffle**.

### 2. Shared Pure Eligibility Rules (`canBid()` & `validateBidProgression()`)
1. **Strict Integer & Step Enforcement:** Rejects `NaN`, non-integers, `<= 0`, self-outbids (`SELF_OUTBID`), opening bids `!== basePriceLakhs`, and increments not matching IPL brackets (`<50L: +2L`, `50-99L: +5L`, `100-199L: +10L`, `200L+: +20L`).
2. **Squad Size & Composition Caps:** Max `25` players, max `8` overseas, max `4` wicketkeepers.
3. **Price-Tier Salary Caps:** Max `1` player `>= ₹25 Cr`, max `2` in `₹20–24.99 Cr`, max `3` in `₹15–19.99 Cr`.
4. **Solvency & Mandatory WK Reserve:** Ensures remaining slots can cover at least `WK_MIN = 1` wicketkeeper and `₹20L` minimum base price per remaining slot up to `SQUAD_MAX_SIZE = 25`.

---

## 🗄️ Database & Redis Registry

![Schema Tables](apps/backend/src/db/IPL-DB-TABLES.png)

<details>
<summary><strong>Redis Key Registry (apps/backend/src/redis/keys.ts) & Socket.IO Event Contract</strong></summary>

* `presence:{roomCode}` — Hash `{ userId: '1' | '0' }` (2h TTL)
* `room:{roomCode}:ready` — Hash `{ userId: '1' | '0' }`
* `ratelimit:bid:{roomId}:{userId}` — Per-user 5s bid rate counter (`10` max)
* `auction:{roomId}:bid_lock` — Distributed mutex UUID token (`EX 5`)
* `auction:{roomId}:teardown_lock:{userId}` — Idempotent teardown lock (`PX 3000`)
* `auction:{roomId}:timer_deadline` / `:paused` — Epoch ms deadline / frozen pause seconds
* `auction:{roomId}:host_deadman_token` / `_deadline` — Host recovery token & deadline
* `auction:{roomId}:state`, `current_player`, `current_bid`, `current_bidder`, `queue`, `franchise:{name}`

**Core Events:** `room:join`, `room:leave`, `room:franchise_select`, `room:ready_toggle`, `room:start_auction`, `auction:bid_placed`, `auction:bid_update` (`{ playerId, newBidLakhs, newBidder, timestamp }`), `auction:bid_rejected`, `auction:player_up`, `auction:player_sold`, `auction:player_unsold`, `auction:waiting_host`, `auction:resumed`, `auction:terminated`, `auction:state_sync`, `host:control`.

</details>

---

## 🛡️ Known Production Boundaries (Honest Engineering Scope)

* **Single-Node Runtime:** `TimerService` `setInterval` handles, `AuctionEngine` loops, and Dead Man timers live inside a single Node.js process (`@socket.io/redis-adapter` is not wired yet). On server restart, `HostDeadManService.cleanupStaleRoomsOnBoot()` cleanly transitions orphaned `'active'` / `'waiting_host'` rooms to `'terminated'` and records `'server_restart'` in `bid_events`.
* **Redis Latency & Fallback:** Against hosted Upstash TLS (`rediss://`), Redis lock/state calls incur WAN TLS RTT (not local sub-millisecond memory latency). If Redis becomes unreachable, `client.ts` logs `[Redis] Degraded to in-memory fallback` so single-node execution degrades rather than crashing silently.
* **Verification Scope:** All **18 Vitest suites (101 tests)** exercise PostgreSQL, Upstash/local Redis, Socket handlers, Zustand store sync, and Supertest HTTP endpoints (`tests/01`–`tests/18`), alongside TypeScript (`tsc --noEmit`), backend ESLint (`eslint`), and `turbo run build`. Automated Chromium E2E tests (Playwright) and high-concurrency WebSocket load benchmarks (`k6` / `Artillery`) are not yet added.
* **Auth & Dataset Notes:** Socket `auction:bid_placed` is Redis rate-limited, whereas REST `/auth/*` routes rely on payload caps and bcrypt timing protection rather than Express HTTP rate-limiting. The `250`-player pool combines `238` players parsed from `IPL MOCK UPDATED AUCTION.xlsx` plus `12` supplemental seeded entries (`seedPlayers.ts`).

---

## 🚀 Getting Started

### Prerequisites
* **Node.js** `>= 20.0.0` & **pnpm** `>= 9.0.0` (`11.5.2` workspace manager)
* **PostgreSQL** `15+` (uses `UNIQUE NULLS NOT DISTINCT`) & **Redis** `7+` (local Docker or Upstash `rediss://`)

### Quick Local Setup

```bash
# 1. Install monorepo dependencies
pnpm install

# 2. Configure environment variables (copy & fill DATABASE_URL, REDIS_URL, JWT_SECRET)
cp .env.example .env

# 3. Start local Redis (if not using Upstash)
docker run -d --name ipl-redis -p 6379:6379 redis:7-alpine

# 4. Build shared package, run PostgreSQL migrations, seed 250 players, and verify count
pnpm --filter @ipl-auction/shared build
pnpm --filter @ipl-auction/database run migrate
pnpm --filter @ipl-auction/database run seed
pnpm run verify:seed

# 5. Start Next.js frontend (http://localhost:3000) & Backend (http://localhost:3001)
pnpm dev
```

---

## 🧪 Testing, Lint & CI

Automated CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs on every push and PR to `main` using Node `20`, health-checked `postgres:15` and `redis:7` service containers, database migrations/seeding, typecheck, `18` test suites (`101` tests), and full monorepo build.

```bash
pnpm --filter @ipl-auction/shared build   # Compile @ipl-auction/shared types & validators
pnpm run typecheck                      # Monorepo-wide TypeScript check
pnpm --filter @ipl-auction/backend run lint
pnpm run test:backend                   # Run all 18 Vitest suites (101 tests)
pnpm run build                          # Turborepo production build (shared, backend, frontend)
```

---

## 📄 License

MIT © Sudarshan Patil H J
