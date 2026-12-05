require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const cors = require('cors');
const { Server } = require('socket.io');
const { redact } = require('./filter');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  maxHttpBufferSize: 3e6, // allow room for compressed voice/image payloads (base64)
});

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || 'changeme'; // set a real one on Render!
const START_TIME = Date.now();

// Running counters for the admin dashboard's "AI Moderation / Content
// Safety" panel. Incremented at the point each kind of message is accepted
// or blocked — see the relevant socket handlers below.
const moderationStats = {
  textChecked: 0,
  textBlocked: 0, // rule-based filter (filter.js): banned words, phone/email/url/social handles
  imagesRelayed: 0,
  imagesBlockedSize: 0, // server-side size cap rejection (separate from the client's own NSFW pre-check)
  voiceRelayed: 0,
  voiceBlockedSize: 0,
  gifsRelayed: 0,
  gifsBlockedHost: 0,
};

// Media payload caps (base64 string length, checked server-side regardless of
// what the client claims to have already compressed/filtered).
const MAX_IMAGE_B64 = 700_000; // ~525KB raw after client-side resize/compress
const MAX_VOICE_B64 = 1_200_000; // ~900KB raw, enough for ~15s compressed audio
const MAX_VOICE_SECONDS = 16;

// ---------------------------------------------------------------------
// In-memory state. Fine for an MVP / low traffic; swap for Postgres once
// reports/bans need to survive a server restart (see README.md).
// ---------------------------------------------------------------------
const waiting = []; // [{ socket, interest }]
const paired = new Map(); // socketId -> partnerSocketId
const rooms = new Map(); // socketId -> roomId
const transcripts = new Map(); // roomId -> [{ from, text, at }]
const reports = []; // [{ id, roomId, reason, transcript, reporterHash, at, reviewed }]
const bans = new Map(); // ipHash -> expiresAt ms (Infinity = permanent)
const rateState = new Map(); // socketId -> { count, windowStart }
const blocks = new Map(); // ipHash -> Set<ipHash> this person has blocked
const friends = new Map(); // ipHash -> Set<ipHash> mutually agreed to reconnect with
const lastMsg = new Map(); // socketId -> { text, count, at } for repeated-message spam detection
const feedbacks = []; // [{ id, rating, message, at }]

function ipHash(ip) {
  return crypto.createHash('sha256').update(String(ip)).digest('hex');
}

// One-directional check is enough for "don't match me with them again", but we
// check both ways so a block is mutual: once either side blocks, neither gets
// re-paired with the other.
function isBlockedPair(hashA, hashB) {
  if (!hashA || !hashB) return false;
  const setA = blocks.get(hashA);
  if (setA && setA.has(hashB)) return true;
  const setB = blocks.get(hashB);
  if (setB && setB.has(hashA)) return true;
  return false;
}

function isBanned(hash) {
  const exp = bans.get(hash);
  if (!exp) return false;
  if (exp === Infinity) return true;
  if (Date.now() > exp) {
    bans.delete(hash);
    return false;
  }
  return true;
}

function checkRate(id) {
  const now = Date.now();
  const st = rateState.get(id) || { count: 0, windowStart: now };
  if (now - st.windowStart > 5000) {
    st.count = 0;
    st.windowStart = now;
  }
  st.count += 1;
  rateState.set(id, st);
  return st.count <= 8; // max ~8 messages / 5s per socket
}

// Blocks repeated identical messages (flooding the same line over and over),
// on top of the overall per-socket rate limit above.
function checkSpamRepeat(id, text) {
  const now = Date.now();
  const rec = lastMsg.get(id);
  if (rec && rec.text === text && now - rec.at < 10000) {
    rec.count += 1;
    rec.at = now;
    return rec.count <= 2; // same line allowed twice in a row, blocked from the 3rd
  }
  lastMsg.set(id, { text, count: 1, at: now });
  return true;
}

// Genders are mutual-only: a preference only filters out a candidate if BOTH
// sides' stated preference/actual-gender are incompatible. This keeps the
// feature from being usable to unilaterally target one gender without their
// own filter also allowing it.
function genderCompatible(mine, theirs) {
  if (mine.genderPref && theirs.gender && mine.genderPref !== theirs.gender) return false;
  if (theirs.genderPref && mine.gender && theirs.genderPref !== mine.gender) return false;
  return true;
}

function findMatch(socket, prefs) {
  const { interest, country, language, gender, genderPref } = prefs;
  const myHash = socket.data.ipHash;
  const notBlocked = (w) => !isBlockedPair(myHash, w.socket.data.ipHash);
  const compatible = (w) => notBlocked(w) && genderCompatible(prefs, w);
  const myFriends = friends.get(myHash);

  const predicates = [];
  // 1. A mutually-agreed friend who happens to be waiting right now.
  if (myFriends && myFriends.size) {
    predicates.push((w) => compatible(w) && myFriends.has(w.socket.data.ipHash));
  }
  // 2. Same interest, and same country/language if either side set them.
  if (interest) {
    predicates.push((w) => compatible(w) && w.interest === interest
      && (!country || w.country === country) && (!language || w.language === language));
    predicates.push((w) => compatible(w) && w.interest === interest);
  }
  // 3. No shared interest, but country/language filters match.
  if (country || language) {
    predicates.push((w) => compatible(w) && (!country || w.country === country) && (!language || w.language === language));
  }
  // 4. Anyone compatible at all.
  predicates.push((w) => compatible(w));

  let idx = -1;
  for (const pred of predicates) {
    idx = waiting.findIndex(pred);
    if (idx !== -1) break;
  }

  if (idx === -1) {
    waiting.push({ socket, interest, country, language, gender, genderPref });
    socket.emit('status', { state: 'waiting' });
    return;
  }

  const partner = waiting.splice(idx, 1)[0];
  const roomId = `room_${socket.id}_${partner.socket.id}`;
  paired.set(socket.id, partner.socket.id);
  paired.set(partner.socket.id, socket.id);
  rooms.set(socket.id, roomId);
  rooms.set(partner.socket.id, roomId);
  transcripts.set(roomId, []);
  socket.join(roomId);
  partner.socket.join(roomId);
  socket.emit('status', {
    state: 'matched',
    partner: { nickname: partner.socket.data.nickname, avatar: partner.socket.data.avatar },
  });
  partner.socket.emit('status', {
    state: 'matched',
    partner: { nickname: socket.data.nickname, avatar: socket.data.avatar },
  });
}

function leaveRoom(socket) {
  const roomId = rooms.get(socket.id);
  const partnerId = paired.get(socket.id);
  if (partnerId) {
    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (partnerSocket) partnerSocket.emit('status', { state: 'partner_left' });
    paired.delete(partnerId);
    rooms.delete(partnerId);
  }
  paired.delete(socket.id);
  rooms.delete(socket.id);
  const qIdx = waiting.findIndex((w) => w.socket.id === socket.id);
  if (qIdx !== -1) waiting.splice(qIdx, 1);
  // Once a room ends, any report for it has already been captured into the
  // `reports` array (which keeps its own copy of the transcript). Free the
  // live transcript so voice/image payloads don't sit in memory forever.
  if (roomId) transcripts.delete(roomId);
}

// Images/voice notes are much heavier than text, so cap how many of them we
// keep per room in memory even before the 200-message overall cap kicks in
// (a chatty room sending lots of photos could otherwise use a lot of RAM on
// a free-tier instance).
const MAX_MEDIA_PER_ROOM = 6;
function trimTranscript(t) {
  if (t.length > 200) t.splice(0, t.length - 200);
  const mediaIdx = [];
  t.forEach((e, i) => { if (e.type === 'voice' || e.type === 'image') mediaIdx.push(i); });
  if (mediaIdx.length > MAX_MEDIA_PER_ROOM) {
    const removeIdx = new Set(mediaIdx.slice(0, mediaIdx.length - MAX_MEDIA_PER_ROOM));
    return t.filter((_, i) => !removeIdx.has(i));
  }
  return t;
}

io.on('connection', (socket) => {
  const rawIp =
    (socket.handshake.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    socket.handshake.address;
  const hash = ipHash(rawIp);

  if (isBanned(hash)) {
    socket.emit('status', { state: 'banned' });
    socket.disconnect(true);
    return;
  }
  socket.data.ipHash = hash;

  const GENDERS = ['male', 'female', 'other'];
  socket.on('find-partner', ({ interest, nickname, avatar, country, language, gender, genderPref } = {}) => {
    if (paired.has(socket.id)) return;
    socket.data.nickname = String(nickname || '').trim().slice(0, 16) || 'Stranger';
    socket.data.avatar = String(avatar || '🙂').slice(0, 4);
    const prefs = {
      interest: (interest || '').trim().toLowerCase().slice(0, 30),
      country: String(country || '').trim().toUpperCase().slice(0, 2),
      language: String(language || '').trim().toLowerCase().slice(0, 10),
      gender: GENDERS.includes(gender) ? gender : '',
      genderPref: GENDERS.includes(genderPref) ? genderPref : '',
    };
    socket.data.prefs = prefs;
    findMatch(socket, prefs);
  });

  socket.on('message', (text) => {
    const partnerId = paired.get(socket.id);
    if (!partnerId) return;
    if (!checkRate(socket.id)) {
      socket.emit('status', { state: 'rate_limited' });
      return;
    }
    moderationStats.textChecked += 1;
    const clean = redact(String(text || '').slice(0, 1000));
    if (clean === null) {
      moderationStats.textBlocked += 1;
      socket.emit('status', { state: 'blocked' });
      return;
    }
    if (!checkSpamRepeat(socket.id, clean)) {
      socket.emit('status', { state: 'rate_limited' });
      return;
    }
    const roomId = rooms.get(socket.id);
    const entry = { from: socket.id, type: 'text', text: clean, at: Date.now() };
    const t = transcripts.get(roomId) || [];
    t.push(entry);
    transcripts.set(roomId, trimTranscript(t));

    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (partnerSocket) partnerSocket.emit('message', { text: clean, at: entry.at });
  });

  // Voice note: { data: base64 audio, mime, duration (seconds) }
  socket.on('voice', ({ data, mime, duration } = {}) => {
    const partnerId = paired.get(socket.id);
    if (!partnerId) return;
    if (!checkRate(socket.id)) {
      socket.emit('status', { state: 'rate_limited' });
      return;
    }
    const b64 = String(data || '');
    const dur = Number(duration) || 0;
    if (!b64 || b64.length > MAX_VOICE_B64 || dur > MAX_VOICE_SECONDS) {
      moderationStats.voiceBlockedSize += 1;
      socket.emit('status', { state: 'blocked' });
      return;
    }
    moderationStats.voiceRelayed += 1;
    const roomId = rooms.get(socket.id);
    const entry = {
      from: socket.id,
      type: 'voice',
      data: b64,
      mime: String(mime || 'audio/webm').slice(0, 40),
      duration: dur,
      at: Date.now(),
    };
    const t = transcripts.get(roomId) || [];
    t.push(entry);
    transcripts.set(roomId, trimTranscript(t));

    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (partnerSocket) {
      partnerSocket.emit('voice', { data: entry.data, mime: entry.mime, duration: entry.duration, at: entry.at });
    }
  });

  // Image: { data: base64 image, mime }. Client is expected to have already
  // resized/compressed and run an NSFW pre-check before emitting this, but
  // the server never trusts that alone — it only enforces size caps and
  // rate limits, and every image is still recorded in the transcript so a
  // report carries it for human review.
  socket.on('image', ({ data, mime } = {}) => {
    const partnerId = paired.get(socket.id);
    if (!partnerId) return;
    if (!checkRate(socket.id)) {
      socket.emit('status', { state: 'rate_limited' });
      return;
    }
    const b64 = String(data || '');
    if (!b64 || b64.length > MAX_IMAGE_B64) {
      moderationStats.imagesBlockedSize += 1;
      socket.emit('status', { state: 'blocked' });
      return;
    }
    moderationStats.imagesRelayed += 1;
    const roomId = rooms.get(socket.id);
    const entry = {
      from: socket.id,
      type: 'image',
      data: b64,
      mime: String(mime || 'image/jpeg').slice(0, 40),
      at: Date.now(),
    };
    const t = transcripts.get(roomId) || [];
    t.push(entry);
    transcripts.set(roomId, trimTranscript(t));

    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (partnerSocket) {
      partnerSocket.emit('image', { data: entry.data, mime: entry.mime, at: entry.at });
    }
  });

  socket.on('typing', () => {
    const partnerId = paired.get(socket.id);
    if (!partnerId) return;
    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (partnerSocket) partnerSocket.emit('typing');
  });

  socket.on('stop-typing', () => {
    const partnerId = paired.get(socket.id);
    if (!partnerId) return;
    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (partnerSocket) partnerSocket.emit('stop-typing');
  });

  socket.on('skip', () => {
    leaveRoom(socket);
    socket.emit('status', { state: 'left' });
  });

  // Block: records a mutual "never match these two again" pair (keyed by
  // ipHash, same identity the ban system uses), then leaves the room like a
  // skip. Does not touch the `bans` map — this is a personal block, not a
  // moderation ban, so it has no effect on who else the blocked person can
  // talk to.
  socket.on('block', () => {
    const partnerId = paired.get(socket.id);
    const partnerSocket = partnerId ? io.sockets.sockets.get(partnerId) : null;
    if (partnerSocket && partnerSocket.data.ipHash) {
      const mySet = blocks.get(socket.data.ipHash) || new Set();
      mySet.add(partnerSocket.data.ipHash);
      blocks.set(socket.data.ipHash, mySet);
    }
    leaveRoom(socket);
    socket.emit('status', { state: 'left' });
  });

  // Mutual friend request: both sides must explicitly accept before a bond
  // is recorded. A bond just makes the pair higher-priority to re-match when
  // both happen to be online later — it never lets one side find or contact
  // the other outside of this matchmaking queue.
  socket.on('friend-request', () => {
    const partnerId = paired.get(socket.id);
    const partnerSocket = partnerId ? io.sockets.sockets.get(partnerId) : null;
    if (partnerSocket) {
      partnerSocket.emit('friend-request', { from: socket.data.nickname, avatar: socket.data.avatar });
    }
  });

  socket.on('friend-accept', () => {
    const partnerId = paired.get(socket.id);
    const partnerSocket = partnerId ? io.sockets.sockets.get(partnerId) : null;
    if (partnerSocket && partnerSocket.data.ipHash && socket.data.ipHash) {
      const mySet = friends.get(socket.data.ipHash) || new Set();
      mySet.add(partnerSocket.data.ipHash);
      friends.set(socket.data.ipHash, mySet);
      const theirSet = friends.get(partnerSocket.data.ipHash) || new Set();
      theirSet.add(socket.data.ipHash);
      friends.set(partnerSocket.data.ipHash, theirSet);
      socket.emit('friend-accepted');
      partnerSocket.emit('friend-accepted');
    }
  });

  socket.on('friend-decline', () => {
    const partnerId = paired.get(socket.id);
    const partnerSocket = partnerId ? io.sockets.sockets.get(partnerId) : null;
    if (partnerSocket) partnerSocket.emit('friend-declined');
  });

  // Moderated GIF relay: the client only ever sends a URL (from Giphy/Tenor's
  // own already-rated search results), never arbitrary uploaded bytes, and we
  // only forward it on if it actually points at one of those two CDNs.
  const GIF_HOST_RE = /^https:\/\/(media\d*\.giphy\.com|media\.tenor\.com|c\.tenor\.com)\//i;
  socket.on('gif', ({ url } = {}) => {
    const partnerId = paired.get(socket.id);
    if (!partnerId) return;
    if (!checkRate(socket.id)) {
      socket.emit('status', { state: 'rate_limited' });
      return;
    }
    const safeUrl = String(url || '');
    if (!GIF_HOST_RE.test(safeUrl)) {
      moderationStats.gifsBlockedHost += 1;
      socket.emit('status', { state: 'blocked' });
      return;
    }
    moderationStats.gifsRelayed += 1;
    const roomId = rooms.get(socket.id);
    const entry = { from: socket.id, type: 'gif', url: safeUrl, at: Date.now() };
    const t = transcripts.get(roomId) || [];
    t.push(entry);
    transcripts.set(roomId, trimTranscript(t));
    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (partnerSocket) partnerSocket.emit('gif', { url: safeUrl, at: entry.at });
  });

  socket.on('report', ({ reason } = {}) => {
    const roomId = rooms.get(socket.id);
    const t = roomId ? transcripts.get(roomId) || [] : [];
    const partnerId = paired.get(socket.id);
    const partnerSocket = partnerId ? io.sockets.sockets.get(partnerId) : null;
    reports.push({
      id: crypto.randomUUID(),
      roomId: roomId || null,
      reason: String(reason || 'unspecified').slice(0, 200),
      transcript: t,
      reporterHash: socket.data.ipHash,
      reportedHash: partnerSocket ? partnerSocket.data.ipHash : null,
      at: Date.now(),
      reviewed: false,
    });
    socket.emit('status', { state: 'reported' });
  });

  socket.on('disconnect', () => {
    leaveRoom(socket);
  });
});

app.get('/health', (req, res) => res.json({
  ok: true,
  waiting: waiting.length,
  uptimeSeconds: Math.floor((Date.now() - START_TIME) / 1000),
}));

// Lightweight public endpoint for the landing-page "X log online hain" counter.
// No auth needed — just a count, nothing identifying.
app.get('/stats', (req, res) => res.json({ online: io.engine.clientsCount }));

// User feedback: a simple rating + optional message, no auth needed to send.
const feedbackRate = new Map(); // ipHash -> last submit time
app.post('/feedback', (req, res) => {
  const rawIp = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
  const hash = ipHash(rawIp);
  const last = feedbackRate.get(hash) || 0;
  if (Date.now() - last < 30_000) return res.status(429).json({ error: 'slow down' });
  feedbackRate.set(hash, Date.now());

  const { rating, message } = req.body || {};
  const r = Number(rating);
  if (!r || r < 1 || r > 5) return res.status(400).json({ error: 'rating 1-5 required' });
  feedbacks.push({
    id: crypto.randomUUID(),
    rating: r,
    message: String(message || '').slice(0, 500),
    at: Date.now(),
  });
  if (feedbacks.length > 1000) feedbacks.splice(0, feedbacks.length - 1000);
  res.json({ ok: true });
});

// ---- minimal admin API, protected by ADMIN_KEY ----
function requireAdmin(req, res, next) {
  const key = req.query.key || req.headers['x-admin-key'];
  if (key !== ADMIN_KEY) return res.status(401).json({ error: 'unauthorized' });
  next();
}

app.get('/admin/reports', requireAdmin, (req, res) => {
  res.json(reports.slice(-200).reverse());
});

app.post('/admin/ban', requireAdmin, (req, res) => {
  const { hash, hours } = req.body || {};
  if (!hash) return res.status(400).json({ error: 'hash required' });
  const expiresAt = hours ? Date.now() + Number(hours) * 3600 * 1000 : Infinity;
  bans.set(hash, expiresAt);
  res.json({ ok: true });
});

// Real-time dashboard numbers: online users, active/waiting chats, the
// moderation queue size, ban counts, server uptime/memory, and the content-
// safety counters. Polled every few seconds by admin.html.
app.get('/admin/stats', requireAdmin, (req, res) => {
  let bannedPermanent = 0;
  let bannedTemporary = 0;
  for (const exp of bans.values()) {
    if (exp === Infinity) bannedPermanent += 1;
    else if (exp > Date.now()) bannedTemporary += 1;
  }
  const mem = process.memoryUsage();
  res.json({
    onlineUsers: io.engine.clientsCount,
    waiting: waiting.length,
    activeChats: Math.floor(paired.size / 2),
    totalReports: reports.length,
    unresolvedReports: reports.filter((r) => !r.reviewed).length,
    bannedPermanent,
    bannedTemporary,
    uptimeSeconds: Math.floor((Date.now() - START_TIME) / 1000),
    startedAt: START_TIME,
    memoryMB: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
    moderation: moderationStats,
  });
});

// List currently-active bans (expired temporary bans are pruned on read, same
// as the live isBanned() check does for individual connections).
app.get('/admin/bans', requireAdmin, (req, res) => {
  const now = Date.now();
  const list = [];
  for (const [hash, expiresAt] of bans.entries()) {
    if (expiresAt !== Infinity && expiresAt <= now) {
      bans.delete(hash);
      continue;
    }
    list.push({ hash, permanent: expiresAt === Infinity, expiresAt: expiresAt === Infinity ? null : expiresAt });
  }
  res.json(list);
});

app.post('/admin/unban', requireAdmin, (req, res) => {
  const { hash } = req.body || {};
  if (!hash) return res.status(400).json({ error: 'hash required' });
  bans.delete(hash);
  res.json({ ok: true });
});

app.get('/admin/feedback', requireAdmin, (req, res) => {
  res.json(feedbacks.slice(-200).reverse());
});

app.post('/admin/resolve', requireAdmin, (req, res) => {
  const { id } = req.body || {};
  const r = reports.find((rep) => rep.id === id);
  if (r) r.reviewed = true;
  res.json({ ok: true });
});

server.listen(PORT, () => console.log(`randomchatme backend listening on ${PORT}`));
