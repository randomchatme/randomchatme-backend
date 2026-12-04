# RandomChatMe — backend

Node.js + Express + Socket.io realtime backend for [randomchatme.github.io](https://randomchatme.github.io).

Moved here from `newslive365/randomchatme` (the old repo's GitHub connector access was revoked) so it lives
under the same `randomchatme` GitHub account as the frontend.

## Deploy on Render (free tier)

1. New Web Service → connect this repo (public URL works too: `https://github.com/randomchatme/randomchatme-backend`)
2. Root directory: `.` (leave blank)
3. Build command: `npm install`
4. Start command: `node index.js`
5. Instance type: **Free**
6. Environment variables:
   - `ADMIN_KEY` — a long random string (used to protect `/admin/*` routes)
   - `BANNED_WORDS` — optional, comma-separated extra words to filter (kept private, never commit the real list)
7. Deploy, then copy the live URL (e.g. `https://randomchatme-backend-xxxx.onrender.com`) into the frontend's
   `js/config.js` as `BACKEND_URL`.

Free tier sleeps after ~15 min of inactivity; the first request after that takes 30–50s to wake up.

## What's here

- `index.js` — Express + Socket.io server: matchmaking queue, text/voice/image relay, rate limiting,
  content filter, reports + bans, admin API.
- `filter.js` — word/pattern filter applied to text messages before relay.
- In-memory only (no database yet) — restarting the server clears the waiting queue, active pairings,
  and unreviewed reports. Fine for MVP traffic; move reports/bans to Postgres before this matters.

## Media (voice notes & photos)

- Voice notes: client records up to ~15s, sent as base64 audio over the socket. Server caps payload size
  and rate-limits like text.
- Photos: client resizes/compresses and runs a local NSFW classifier (nsfwjs) *before* sending — the server
  still enforces its own size cap regardless of what the client claims to have checked.
- Both are kept in a room's transcript (capped separately from text, since they're much bigger) so a
  **report** carries the actual media for admin review. A room's transcript is deleted once both people
  leave, so nothing but filed reports persists after that.
- This does **not** include live voice/video calls — see project notes on why that wasn't built.

## Legal note

If admin review ever turns up suspected child sexual abuse material, US law (18 U.S.C. §2258A) requires
reporting it to NCMEC, not just banning the user. This is a real legal duty, not optional moderation policy.
