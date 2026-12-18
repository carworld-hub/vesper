# Security Summary

**Reviewed Files**: 19
**Issues Resolved**: 7

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Unrestricted Stranger Matching | `server/matchmaking.ts` | 253 | Any visitor could automatically pair with arbitrary strangers via an open FIFO queue. | High | Fixed | Replaced open queue with `server/roomCoordinator.ts` enforcing private, invite-only rooms (`room_...` + SHA-256 hashed 256-bit invite tokens) and strict 2-participant capacity limits. |
| Forged Session Identity | `server.ts` | 85 | Clients supplied an unverified `clientKey` query parameter, allowing impersonation and blocklist evasion. | High | Fixed | Server now issues and verifies HMAC-SHA256 signed participant session tokens (`server/security.ts`). |
| Unauthenticated TURN Exposure | `server.ts` | 68 | `GET /api/rtc-config` returned static TURN credentials to any unauthenticated HTTP caller. | Medium | Fixed | `/api/rtc-config` now enforces rate limiting, sets `Cache-Control: no-store`, falls back to public Google STUN for unauthenticated requests, and supports time-limited HMAC-SHA1 TURN REST credentials (`TURN_SHARED_SECRET`) scoped to verified participants. |
| Missing WebSocket Origin Check | `server.ts` | 75 | WebSocket upgrade requests were accepted regardless of browser `Origin`. | Medium | Fixed | Added explicit HTTP `upgrade` handler validating browser `Origin` against `Host`/`X-Forwarded-Host`, `APP_URL`, and `ALLOWED_ORIGINS`. |
| Volatility of In-Memory Room State | `server/matchmaking.ts` | 52 | Rooms, invite hashes, blocks, and moderation reports lived exclusively in process RAM and vanished on restart. | Medium | Fixed | Added atomic write-and-rename disk persistence (`server/store.ts`) reloading non-expired rooms, blocks, and reports on startup and pruning stale rooms. |
| Premature Connected Status | `src/hooks/useMatchmakingRtc.ts` | 299 | UI transitioned to `connected` immediately on SDP exchange before ICE/DTLS actually succeeded. | Medium | Fixed | Restricted `connected` strictly to verified `RTCPeerConnection.connectionState === 'connected'` / ICE connected events, with `reconnecting` ICE restart and `failed` states. |
| Open Report Room Reference | `firestore.rules` | 124 | Any signed-in user could file a report referencing an arbitrary `roomId` they had not joined. | Low | Fixed | Updated `firestore.rules` so `moderationReports` creation requires `isVerifiedUser()` and `isRoomParticipant(incoming().roomId)`. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Private Invite Access Control | `server/roomCoordinator.ts` | Invite tokens are hashed with SHA-256 and checked via timing-safe comparison; rooms enforce lock state, 2-participant capacity, and persistent blocklists. |
| Ephemeral Secret Handling | `server/security.ts` | Signing and TURN secrets stay strictly server-side (`process.env` with ephemeral CSPRNG fallback for session signing) and are never sent to browser code. |
| Security Headers & Rate Limits | `server.ts` | Applies `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Cache-Control: no-store`, and sliding-window rate limits across HTTP and WebSocket actions. |
| Firestore Access Rules | `firestore.rules` | Enforces default-deny catch-all, strict field allowlists, verified-user checks, immutable room creators, and participant-only reads/messages. |

## PoC Verification

### 1. Unauthorized Room Join Without Valid Invite Token
#### Summary
| Field | Value |
|---|---|
| Issue Type | Broken Room Access Control |
| Impact | High |
| Affected File | `server/roomCoordinator.ts:346` |
| Test Scenario | A third-party participant sends `{ type: "room:join", roomId: "<validRoomId>", inviteToken: "invalid_forged_token_0000" }` |

#### How It Was Fixed
`handleJoinRoom` hashes the supplied invite token and compares it with `room.inviteTokenHash` using `timingSafeEqualHex`, then verifies blocklist, room lock state, and participant capacity (`<= 2`).

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `room:join` message reaches `PrivateRoomCoordinator.handleJoinRoom` | Validates `roomId` format and looks up room in `DurableRoomStore` |
| 2 | `hashSecret(inviteToken)` compared via `timingSafeEqualHex` (`server/roomCoordinator.ts:378`) | Mismatch detected immediately |
| 3 | Sends `INVALID_INVITE` error and aborts join | **Handled Safely** |

#### Conclusion
**Fix Verified** - Joining a private room without the exact valid invite token is rejected on the server before any room binding or signaling occurs.

---

### 2. Unauthenticated Access to Permanent TURN Credentials
#### Summary
| Field | Value |
|---|---|
| Issue Type | Sensitive Configuration Exposure |
| Impact | Medium |
| Affected File | `server.ts:44` |
| Test Scenario | Unauthenticated `POST /api/rtc-config` (no `Authorization: Bearer <sessionToken>`) when `TURN_SHARED_SECRET` or `TURN_CREDENTIAL` is configured |

#### How It Was Fixed
`handleRtcConfig` calls `verifyParticipantToken` on the Bearer token and passes the verified `participantId` (or `null`) to `buildScopedIceServers`. When `participantId` is `null`, `buildScopedIceServers` returns only the Google STUN fallback; when verified and `TURN_SHARED_SECRET` is configured, it returns an ephemeral time-limited HMAC-SHA1 credential instead of the secret.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request arrives at `/api/rtc-config` (`server.ts:58`) | Rate limiter checked and `Cache-Control: no-store` set |
| 2 | `verifyParticipantToken(null)` returns `null` (`server.ts:62`) | Caller marked unverified |
| 3 | `buildScopedIceServers(null)` exits early (`server/security.ts:132`) | Returns public Google STUN only, `hasTurn: false` |

#### Conclusion
**Fix Verified** - Unauthenticated callers receive only public Google STUN servers, and permanent TURN shared secrets never leave the backend.
