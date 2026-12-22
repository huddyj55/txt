// txt - private texting app server
// Node 22.5+ (uses the built-in node:sqlite), Express and Socket.IO.

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SESSION_DAYS = 30;
const MAX_MESSAGE = 2000;
const SECURE_COOKIE = process.env.SECURE_COOKIE === 'true';

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'txt.db'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  pass_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS friend_requests (
  from_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (from_id, to_id)
);
CREATE TABLE IF NOT EXISTS friends (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, friend_id)
);
CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT,
  is_group INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_members (
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, user_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, id);
CREATE INDEX IF NOT EXISTS idx_members_user ON chat_members(user_id);
`);

// ---------- helpers ----------
const now = () => Date.now();
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash, salt };
}
function checkPassword(password, user) {
  const { hash } = hashPassword(password, user.salt);
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.pass_hash, 'hex'));
}

function parseCookies(header = '') {
  const out = {};
  header.split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > -1) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .run(sha256(token), userId, now() + SESSION_DAYS * 864e5);
  return token;
}
function userFromToken(token) {
  if (!token) return null;
  const row = db.prepare(`SELECT u.id, u.username, u.display_name FROM sessions s
    JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?`).get(sha256(token), now());
  return row ? { id: row.id, username: row.username, displayName: row.display_name } : null;
}
function setSessionCookie(req, res, token) {
  const parts = [`txt_session=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${SESSION_DAYS * 86400}`];
  if (SECURE_COOKIE || req.secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

const publicUser = (u) => u && ({ id: u.id, username: u.username, displayName: u.display_name ?? u.displayName });

function areFriends(a, b) {
  return !!db.prepare('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?').get(a, b);
}
function isMember(chatId, userId) {
  return !!db.prepare('SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?').get(chatId, userId);
}
function memberIds(chatId) {
  return db.prepare('SELECT user_id FROM chat_members WHERE chat_id = ?').all(chatId).map((r) => r.user_id);
}

function chatSummary(chatId, userId) {
  const chat = db.prepare('SELECT id, name, is_group, created_at FROM chats WHERE id = ?').get(chatId);
  if (!chat) return null;
  const members = db.prepare(`SELECT u.id, u.username, u.display_name FROM chat_members m
    JOIN users u ON u.id = m.user_id WHERE m.chat_id = ? ORDER BY u.display_name`).all(chatId).map(publicUser);
  const me = db.prepare('SELECT last_read_id FROM chat_members WHERE chat_id = ? AND user_id = ?').get(chatId, userId);
  const last = db.prepare('SELECT id, chat_id, user_id, body, created_at FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 1').get(chatId);
  const unread = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND id > ? AND (user_id IS NULL OR user_id != ?)')
    .get(chatId, me ? me.last_read_id : 0, userId).n;
  return {
    id: chat.id,
    name: chat.name,
    isGroup: !!chat.is_group,
    createdAt: chat.created_at,
    members,
    lastMessage: last ? formatMessage(last) : null,
    unread,
  };
}
function formatMessage(m) {
  return { id: m.id, chatId: m.chat_id, userId: m.user_id, body: m.body, createdAt: m.created_at };
}

// Simple in-memory rate limiter for login/signup
const attempts = new Map();
function rateLimited(key, limit = 10, windowMs = 10 * 60 * 1000) {
  const t = now();
  const list = (attempts.get(key) || []).filter((x) => t - x < windowMs);
  list.push(t);
  attempts.set(key, list);
  return list.length > limit;
}

// ---------- app ----------
const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.disable('x-powered-by');
// Hosting sites (Railway, Render, ...) put one proxy in front of the app.
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'");
  next();
});
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res, next) => {
  req.user = userFromToken(parseCookies(req.headers.cookie).txt_session);
  next();
});
const auth = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Please log in.' }));

const emitTo = (userId, event, data) => io.to(`user:${userId}`).emit(event, data);

// --- accounts ---
app.post('/api/signup', (req, res) => {
  if (rateLimited('signup:' + req.ip, 20)) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
  let { username, password, displayName } = req.body || {};
  username = String(username || '').trim();
  displayName = String(displayName || '').trim() || username;
  password = String(password || '');
  if (!/^[a-zA-Z0-9_.]{3,20}$/.test(username))
    return res.status(400).json({ error: 'Username must be 3-20 letters, numbers, _ or .' });
  if (displayName.length > 40) return res.status(400).json({ error: 'Name is too long (40 max).' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username))
    return res.status(409).json({ error: 'That username is taken.' });
  const { hash, salt } = hashPassword(password);
  const r = db.prepare('INSERT INTO users (username, display_name, pass_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(username, displayName, hash, salt, now());
  setSessionCookie(req, res, createSession(Number(r.lastInsertRowid)));
  res.json({ user: { id: Number(r.lastInsertRowid), username, displayName } });
});

app.post('/api/login', (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (rateLimited('login:' + req.ip + ':' + username.toLowerCase()))
    return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || !checkPassword(password, user)) return res.status(401).json({ error: 'Wrong username or password.' });
  setSessionCookie(req, res, createSession(user.id));
  res.json({ user: publicUser(user) });
});

app.post('/api/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie).txt_session;
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  res.setHeader('Set-Cookie', 'txt_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => res.json({ user: req.user }));

app.patch('/api/me', auth, (req, res) => {
  const displayName = String(req.body?.displayName || '').trim();
  if (!displayName || displayName.length > 40) return res.status(400).json({ error: 'Name must be 1-40 characters.' });
  db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(displayName, req.user.id);
  res.json({ user: { ...req.user, displayName } });
});

// --- friends ---
function friendsPayload(userId) {
  return {
    friends: db.prepare(`SELECT u.id, u.username, u.display_name FROM friends f JOIN users u ON u.id = f.friend_id
      WHERE f.user_id = ? ORDER BY u.display_name COLLATE NOCASE`).all(userId).map(publicUser),
    incoming: db.prepare(`SELECT u.id, u.username, u.display_name FROM friend_requests r JOIN users u ON u.id = r.from_id
      WHERE r.to_id = ? ORDER BY r.created_at DESC`).all(userId).map(publicUser),
    outgoing: db.prepare(`SELECT u.id, u.username, u.display_name FROM friend_requests r JOIN users u ON u.id = r.to_id
      WHERE r.from_id = ? ORDER BY r.created_at DESC`).all(userId).map(publicUser),
  };
}
const pushFriends = (...ids) => ids.forEach((id) => emitTo(id, 'friends', friendsPayload(id)));

app.get('/api/friends', auth, (req, res) => res.json(friendsPayload(req.user.id)));

app.post('/api/friends/request', auth, (req, res) => {
  const username = String(req.body?.username || '').trim();
  const other = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (!other) return res.status(404).json({ error: 'No one has that username.' });
  if (other.id === req.user.id) return res.status(400).json({ error: "That's you!" });
  if (areFriends(req.user.id, other.id)) return res.status(400).json({ error: 'You are already friends.' });
  // If they already asked me, just accept.
  if (db.prepare('SELECT 1 FROM friend_requests WHERE from_id = ? AND to_id = ?').get(other.id, req.user.id)) {
    makeFriends(req.user.id, other.id);
  } else {
    db.prepare('INSERT OR IGNORE INTO friend_requests (from_id, to_id, created_at) VALUES (?, ?, ?)').run(req.user.id, other.id, now());
  }
  pushFriends(req.user.id, other.id);
  res.json(friendsPayload(req.user.id));
});

function makeFriends(a, b) {
  db.prepare('DELETE FROM friend_requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)').run(a, b, b, a);
  const ins = db.prepare('INSERT OR IGNORE INTO friends (user_id, friend_id, created_at) VALUES (?, ?, ?)');
  ins.run(a, b, now());
  ins.run(b, a, now());
}

app.post('/api/friends/accept', auth, (req, res) => {
  const otherId = Number(req.body?.userId);
  if (!db.prepare('SELECT 1 FROM friend_requests WHERE from_id = ? AND to_id = ?').get(otherId, req.user.id))
    return res.status(404).json({ error: 'No request from that person.' });
  makeFriends(req.user.id, otherId);
  pushFriends(req.user.id, otherId);
  res.json(friendsPayload(req.user.id));
});

// Decline an incoming request, cancel an outgoing one, or unfriend.
app.post('/api/friends/remove', auth, (req, res) => {
  const otherId = Number(req.body?.userId);
  db.prepare('DELETE FROM friend_requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)')
    .run(req.user.id, otherId, otherId, req.user.id);
  db.prepare('DELETE FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)')
    .run(req.user.id, otherId, otherId, req.user.id);
  pushFriends(req.user.id, otherId);
  res.json(friendsPayload(req.user.id));
});

// --- chats ---
app.get('/api/chats', auth, (req, res) => {
  const ids = db.prepare('SELECT chat_id FROM chat_members WHERE user_id = ?').all(req.user.id).map((r) => r.chat_id);
  const chats = ids.map((id) => chatSummary(id, req.user.id)).filter(Boolean);
  chats.sort((a, b) => (b.lastMessage?.createdAt || b.createdAt) - (a.lastMessage?.createdAt || a.createdAt));
  res.json({ chats });
});

app.post('/api/chats', auth, (req, res) => {
  const ids = [...new Set((req.body?.memberIds || []).map(Number))].filter((id) => id && id !== req.user.id);
  const name = String(req.body?.name || '').trim().slice(0, 50) || null;
  if (ids.length === 0) return res.status(400).json({ error: 'Pick at least one friend.' });
  if (ids.length > 50) return res.status(400).json({ error: 'Too many people (50 max).' });
  for (const id of ids) if (!areFriends(req.user.id, id)) return res.status(403).json({ error: 'You can only chat with friends.' });

  const isGroup = ids.length > 1 || !!name;
  if (!isGroup) {
    // Reuse an existing 1-on-1 chat if there is one.
    const existing = db.prepare(`SELECT c.id FROM chats c
      JOIN chat_members a ON a.chat_id = c.id AND a.user_id = ?
      JOIN chat_members b ON b.chat_id = c.id AND b.user_id = ?
      WHERE c.is_group = 0 LIMIT 1`).get(req.user.id, ids[0]);
    if (existing) return res.json({ chat: chatSummary(existing.id, req.user.id) });
  }
  const r = db.prepare('INSERT INTO chats (name, is_group, created_by, created_at) VALUES (?, ?, ?, ?)')
    .run(name, isGroup ? 1 : 0, req.user.id, now());
  const chatId = Number(r.lastInsertRowid);
  const add = db.prepare('INSERT INTO chat_members (chat_id, user_id) VALUES (?, ?)');
  [req.user.id, ...ids].forEach((id) => add.run(chatId, id));
  [req.user.id, ...ids].forEach((id) => emitTo(id, 'chat', chatSummary(chatId, id)));
  res.json({ chat: chatSummary(chatId, req.user.id) });
});

app.get('/api/chats/:id/messages', auth, (req, res) => {
  const chatId = Number(req.params.id);
  if (!isMember(chatId, req.user.id)) return res.status(404).json({ error: 'Chat not found.' });
  const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
  const rows = db.prepare('SELECT * FROM messages WHERE chat_id = ? AND id < ? ORDER BY id DESC LIMIT 50').all(chatId, before);
  res.json({ messages: rows.reverse().map(formatMessage), hasMore: rows.length === 50 });
});

app.post('/api/chats/:id/read', auth, (req, res) => {
  const chatId = Number(req.params.id);
  if (!isMember(chatId, req.user.id)) return res.status(404).json({ error: 'Chat not found.' });
  const last = db.prepare('SELECT MAX(id) AS id FROM messages WHERE chat_id = ?').get(chatId).id || 0;
  db.prepare('UPDATE chat_members SET last_read_id = ? WHERE chat_id = ? AND user_id = ?').run(last, chatId, req.user.id);
  res.json({ ok: true });
});

app.post('/api/chats/:id/rename', auth, (req, res) => {
  const chatId = Number(req.params.id);
  if (!isMember(chatId, req.user.id)) return res.status(404).json({ error: 'Chat not found.' });
  const chat = db.prepare('SELECT is_group FROM chats WHERE id = ?').get(chatId);
  if (!chat.is_group) return res.status(400).json({ error: 'Only group chats can be renamed.' });
  const name = String(req.body?.name || '').trim().slice(0, 50) || null;
  db.prepare('UPDATE chats SET name = ? WHERE id = ?').run(name, chatId);
  memberIds(chatId).forEach((id) => emitTo(id, 'chat', chatSummary(chatId, id)));
  res.json({ chat: chatSummary(chatId, req.user.id) });
});

app.post('/api/chats/:id/leave', auth, (req, res) => {
  const chatId = Number(req.params.id);
  if (!isMember(chatId, req.user.id)) return res.status(404).json({ error: 'Chat not found.' });
  db.prepare('DELETE FROM chat_members WHERE chat_id = ? AND user_id = ?').run(chatId, req.user.id);
  const left = memberIds(chatId);
  if (left.length === 0) db.prepare('DELETE FROM chats WHERE id = ?').run(chatId);
  else left.forEach((id) => emitTo(id, 'chat', chatSummary(chatId, id)));
  emitTo(req.user.id, 'chatRemoved', { chatId });
  res.json({ ok: true });
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ---------- realtime ----------
io.use((socket, next) => {
  const user = userFromToken(parseCookies(socket.handshake.headers.cookie).txt_session);
  if (!user) return next(new Error('unauthorized'));
  socket.user = user;
  next();
});

io.on('connection', (socket) => {
  const me = socket.user;
  socket.join(`user:${me.id}`);

  socket.on('send', (data, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const chatId = Number(data?.chatId);
    const body = String(data?.body || '').trim();
    if (!body) return reply({ error: 'Empty message.' });
    if (body.length > MAX_MESSAGE) return reply({ error: `Messages can be ${MAX_MESSAGE} characters max.` });
    if (!isMember(chatId, me.id)) return reply({ error: 'Chat not found.' });
    const r = db.prepare('INSERT INTO messages (chat_id, user_id, body, created_at) VALUES (?, ?, ?, ?)')
      .run(chatId, me.id, body, now());
    const id = Number(r.lastInsertRowid);
    db.prepare('UPDATE chat_members SET last_read_id = ? WHERE chat_id = ? AND user_id = ?').run(id, chatId, me.id);
    const msg = formatMessage(db.prepare('SELECT * FROM messages WHERE id = ?').get(id));
    memberIds(chatId).forEach((uid) => emitTo(uid, 'message', msg));
    reply({ message: msg });
  });

  socket.on('typing', (data) => {
    const chatId = Number(data?.chatId);
    if (!isMember(chatId, me.id)) return;
    memberIds(chatId).filter((id) => id !== me.id)
      .forEach((id) => emitTo(id, 'typing', { chatId, userId: me.id, name: me.displayName }));
  });
});

// Clean up expired sessions once an hour.
setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now()), 3600e3).unref();

server.listen(PORT, () => console.log(`txt is running on http://localhost:${PORT}`));
