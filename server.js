import express from 'express';
import cors from 'cors';
import { createClient } from '@libsql/client';

const app = express();
const PORT = Number(process.env.PORT) || 10000;
const ADMIN_USERNAME = 'ADMIN';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Webb1202954';

if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
  console.error('Missing TURSO_DATABASE_URL or TURSO_AUTH_TOKEN environment variables.');
  process.exit(1);
}

const db = createClient({
  url: process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN
});

app.use(cors());
app.use(express.json({ limit: '1mb' }));

async function initSchema() {
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS users (
        username TEXT PRIMARY KEY,
        password TEXT NOT NULL,
        color TEXT NOT NULL,
        bg_style TEXT NOT NULL,
        last_seen INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        code TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        owner TEXT NOT NULL,
        is_public INTEGER NOT NULL DEFAULT 1
      )`,
      `CREATE TABLE IF NOT EXISTS room_members (
        room_id TEXT NOT NULL,
        username TEXT NOT NULL,
        PRIMARY KEY (room_id, username)
      )`,
      `CREATE TABLE IF NOT EXISTS room_banned (
        room_id TEXT NOT NULL,
        username TEXT NOT NULL,
        PRIMARY KEY (room_id, username)
      )`,
      `CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        text TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        is_system INTEGER NOT NULL DEFAULT 0
      )`
    ],
    'write'
  );
}

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

function makeId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

async function getSnapshot(now = Date.now()) {
  const [usersRes, roomsRes, membersRes, bannedRes, msgsRes] = await Promise.all([
    db.execute('SELECT username, password, color, bg_style, last_seen FROM users'),
    db.execute('SELECT id, code, name, description, owner, is_public FROM rooms'),
    db.execute('SELECT room_id, username FROM room_members'),
    db.execute('SELECT room_id, username FROM room_banned'),
    db.execute('SELECT id, room_id, sender, text, timestamp, is_system FROM messages ORDER BY timestamp ASC')
  ]);

  const presence = {};
  const users = usersRes.rows.map(r => {
    const u = String(r.username);
    const seen = Number(r.last_seen || 0);
    if (seen > 0) presence[u] = seen;
    return {
      username: u,
      password: String(r.password),
      color: String(r.color),
      bgStyle: String(r.bg_style)
    };
  });

  const membersByRoom = {};
  for (const r of membersRes.rows) {
    const rid = String(r.room_id);
    if (!membersByRoom[rid]) membersByRoom[rid] = [];
    membersByRoom[rid].push(String(r.username));
  }

  const bannedByRoom = {};
  for (const r of bannedRes.rows) {
    const rid = String(r.room_id);
    if (!bannedByRoom[rid]) bannedByRoom[rid] = [];
    bannedByRoom[rid].push(String(r.username));
  }

  const msgsByRoom = {};
  for (const r of msgsRes.rows) {
    const rid = String(r.room_id);
    if (!msgsByRoom[rid]) msgsByRoom[rid] = [];
    msgsByRoom[rid].push({
      id: String(r.id),
      sender: String(r.sender),
      text: String(r.text),
      timestamp: Number(r.timestamp),
      system: Number(r.is_system) === 1
    });
  }

  const rooms = roomsRes.rows.map(r => {
    const id = String(r.id);
    return {
      id,
      code: String(r.code),
      name: String(r.name),
      description: String(r.description || ''),
      owner: String(r.owner),
      isPublic: Number(r.is_public) === 1,
      members: membersByRoom[id] || [],
      banned: bannedByRoom[id] || [],
      messages: msgsByRoom[id] || []
    };
  });

  return { serverTime: now, users, rooms, presence };
}

app.get('/api/health', async (_req, res) => {
  try {
    await db.execute('SELECT 1');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err && err.message ? err.message : String(err) });
  }
});

app.all('/api/action', async (req, res) => {
  const payload = req.method === 'GET' ? (req.query || {}) : (req.body || {});
  const action = String(payload.action || 'sync').trim();
  const now = Date.now();

  try {
    if (action === 'sync' || action === 'ping') {
      return res.json({ ok: true, state: await getSnapshot(now) });
    }

    if (action === 'signup') {
      const username = String(payload.username || '').trim().toLowerCase();
      const password = String(payload.password || '');
      const color = String(payload.color || 'bg-emerald-600');
      const bgStyle = 'background: #f8fafc;';

      if (!username || username.length < 3) throw new Error('Username must be at least 3 characters.');
      if (username === ADMIN_USERNAME.toLowerCase() || username === ADMIN_USERNAME) {
        throw new Error('That username is reserved.');
      }
      if (!password || password.length < 4) throw new Error('Password must be at least 4 characters.');

      const existing = await db.execute({ sql: 'SELECT username FROM users WHERE username = ?', args: [username] });
      if (existing.rows.length > 0) throw new Error('That username is already taken.');

      await db.execute({
        sql: 'INSERT INTO users (username, password, color, bg_style, last_seen) VALUES (?, ?, ?, ?, ?)',
        args: [username, password, color, bgStyle, now]
      });

      const user = { username, password, color, bgStyle };
      return res.json({ ok: true, user, state: await getSnapshot(now) });
    }

    if (action === 'signin') {
      const rawUser = String(payload.username || '').trim();
      const password = String(payload.password || '');

      if (rawUser === ADMIN_USERNAME) {
        if (password !== ADMIN_PASSWORD) throw new Error('Invalid ADMIN password.');
        const adminUser = { username: ADMIN_USERNAME, color: 'bg-slate-900', bgStyle: 'background: #f8fafc;' };
        return res.json({ ok: true, user: adminUser, state: await getSnapshot(now) });
      }

      const username = rawUser.toLowerCase();
      const found = await db.execute({
        sql: 'SELECT username, password, color, bg_style FROM users WHERE username = ? AND password = ?',
        args: [username, password]
      });
      if (found.rows.length === 0) throw new Error('Invalid username or password.');

      await db.execute({ sql: 'UPDATE users SET last_seen = ? WHERE username = ?', args: [now, username] });
      const row = found.rows[0];
      const user = {
        username: String(row.username),
        password: String(row.password),
        color: String(row.color),
        bgStyle: String(row.bg_style)
      };
      return res.json({ ok: true, user, state: await getSnapshot(now) });
    }

    if (action === 'heartbeat') {
      const username = String(payload.username || '').trim();
      const leaving = payload.leaving === true || payload.leaving === 'true';
      if (username && username !== ADMIN_USERNAME) {
        await db.execute({
          sql: 'UPDATE users SET last_seen = ? WHERE username = ?',
          args: [leaving ? 0 : now, username]
        });
      }
      return res.json({ ok: true, state: await getSnapshot(now) });
    }

    if (action === 'create_room') {
      const owner = String(payload.owner || '').trim();
      const name = String(payload.name || '').trim();
      const description = String(payload.description || '').trim();
      const isPublic = payload.isPublic === false || payload.isPublic === 'false' ? 0 : 1;

      if (!owner) throw new Error('Missing room owner.');
      if (!name) throw new Error('Room name is required.');

      const id = makeId('room');
      const code = generateCode();
      const msgId = makeId('msg');

      await db.batch(
        [
          {
            sql: 'INSERT INTO rooms (id, code, name, description, owner, is_public) VALUES (?, ?, ?, ?, ?, ?)',
            args: [id, code, name, description, owner, isPublic]
          },
          {
            sql: 'INSERT INTO room_members (room_id, username) VALUES (?, ?)',
            args: [id, owner]
          },
          {
            sql: 'INSERT INTO messages (id, room_id, sender, text, timestamp, is_system) VALUES (?, ?, ?, ?, ?, 1)',
            args: [msgId, id, 'system', `${owner} created room "${name}".`, now]
          }
        ],
        'write'
      );

      const snap = await getSnapshot(now);
      const room = snap.rooms.find(r => r.id === id);
      return res.json({ ok: true, room, state: snap });
    }

    if (action === 'join_room') {
      const username = String(payload.username || '').trim();
      const code = String(payload.code || '').trim().toUpperCase();
      const roomId = String(payload.roomId || '').trim();

      if (!username) throw new Error('Missing username.');

      const roomRes = roomId
        ? await db.execute({ sql: 'SELECT id, name FROM rooms WHERE id = ?', args: [roomId] })
        : await db.execute({ sql: 'SELECT id, name FROM rooms WHERE code = ?', args: [code] });

      if (roomRes.rows.length === 0) throw new Error('Room not found.');
      const targetId = String(roomRes.rows[0].id);
      const roomName = String(roomRes.rows[0].name);

      const bannedRes = await db.execute({
        sql: 'SELECT username FROM room_banned WHERE room_id = ? AND username = ?',
        args: [targetId, username]
      });
      if (bannedRes.rows.length > 0) throw new Error(`You are banned from "${roomName}".`);

      const memRes = await db.execute({
        sql: 'SELECT username FROM room_members WHERE room_id = ? AND username = ?',
        args: [targetId, username]
      });
      if (memRes.rows.length === 0) {
        const msgId = makeId('msg');
        await db.batch(
          [
            { sql: 'INSERT INTO room_members (room_id, username) VALUES (?, ?)', args: [targetId, username] },
            {
              sql: 'INSERT INTO messages (id, room_id, sender, text, timestamp, is_system) VALUES (?, ?, ?, ?, ?, 1)',
              args: [msgId, targetId, 'system', `${username} joined the room.`, now]
            }
          ],
          'write'
        );
      }

      const snap = await getSnapshot(now);
      const room = snap.rooms.find(r => r.id === targetId);
      return res.json({ ok: true, room, state: snap });
    }

    if (action === 'leave_room') {
      const username = String(payload.username || '').trim();
      const roomId = String(payload.roomId || '').trim();
      const msgId = makeId('msg');

      await db.batch(
        [
          { sql: 'DELETE FROM room_members WHERE room_id = ? AND username = ?', args: [roomId, username] },
          {
            sql: 'INSERT INTO messages (id, room_id, sender, text, timestamp, is_system) VALUES (?, ?, ?, ?, ?, 1)',
            args: [msgId, roomId, 'system', `${username} left the room.`, now]
          }
        ],
        'write'
      );
      return res.json({ ok: true, state: await getSnapshot(now) });
    }

    if (action === 'delete_room') {
      const username = String(payload.username || '').trim();
      const roomId = String(payload.roomId || '').trim();
      const roomRes = await db.execute({ sql: 'SELECT owner FROM rooms WHERE id = ?', args: [roomId] });
      if (roomRes.rows.length === 0) throw new Error('Room not found.');

      const owner = String(roomRes.rows[0].owner);
      if (owner !== username && username !== ADMIN_USERNAME) {
        throw new Error('Only the room owner or ADMIN can delete this room.');
      }

      await db.batch(
        [
          { sql: 'DELETE FROM messages WHERE room_id = ?', args: [roomId] },
          { sql: 'DELETE FROM room_members WHERE room_id = ?', args: [roomId] },
          { sql: 'DELETE FROM room_banned WHERE room_id = ?', args: [roomId] },
          { sql: 'DELETE FROM rooms WHERE id = ?', args: [roomId] }
        ],
        'write'
      );
      return res.json({ ok: true, state: await getSnapshot(now) });
    }

    if (action === 'send_message') {
      const username = String(payload.username || '').trim();
      const roomId = String(payload.roomId || '').trim();
      const text = String(payload.text || '').trim();
      if (!username || !roomId || !text) throw new Error('Message text is required.');

      const bannedRes = await db.execute({
        sql: 'SELECT username FROM room_banned WHERE room_id = ? AND username = ?',
        args: [roomId, username]
      });
      if (bannedRes.rows.length > 0) throw new Error('You are banned from this room.');

      const msgId = makeId('msg');
      await db.execute({
        sql: 'INSERT INTO messages (id, room_id, sender, text, timestamp, is_system) VALUES (?, ?, ?, ?, ?, 0)',
        args: [msgId, roomId, username, text, now]
      });
      return res.json({ ok: true, state: await getSnapshot(now) });
    }

    if (action === 'moderate') {
      const owner = String(payload.owner || '').trim();
      const roomId = String(payload.roomId || '').trim();
      const target = String(payload.target || '').trim();
      const modType = String(payload.modType || '').trim();

      const roomRes = await db.execute({ sql: 'SELECT owner FROM rooms WHERE id = ?', args: [roomId] });
      if (roomRes.rows.length === 0) throw new Error('Room not found.');
      const roomOwner = String(roomRes.rows[0].owner);

      if (roomOwner !== owner && owner !== ADMIN_USERNAME) {
        throw new Error('Only the room owner can moderate members.');
      }
      if (!target || target === roomOwner) throw new Error('Cannot moderate this user.');

      const msgId = makeId('msg');
      if (modType === 'kick') {
        await db.batch(
          [
            { sql: 'DELETE FROM room_members WHERE room_id = ? AND username = ?', args: [roomId, target] },
            {
              sql: 'INSERT INTO messages (id, room_id, sender, text, timestamp, is_system) VALUES (?, ?, ?, ?, ?, 1)',
              args: [msgId, roomId, 'system', `${target} was kicked from the room.`, now]
            }
          ],
          'write'
        );
      } else if (modType === 'ban') {
        await db.batch(
          [
            { sql: 'DELETE FROM room_members WHERE room_id = ? AND username = ?', args: [roomId, target] },
            { sql: 'INSERT OR IGNORE INTO room_banned (room_id, username) VALUES (?, ?)', args: [roomId, target] },
            {
              sql: 'INSERT INTO messages (id, room_id, sender, text, timestamp, is_system) VALUES (?, ?, ?, ?, ?, 1)',
              args: [msgId, roomId, 'system', `${target} was banned from the room.`, now]
            }
          ],
          'write'
        );
      } else if (modType === 'unban') {
        await db.execute({ sql: 'DELETE FROM room_banned WHERE room_id = ? AND username = ?', args: [roomId, target] });
      } else {
        throw new Error('Invalid moderation action.');
      }

      return res.json({ ok: true, state: await getSnapshot(now) });
    }

    if (action === 'update_bg') {
      const username = String(payload.username || '').trim();
      const bgStyle = String(payload.bgStyle || 'background: #f8fafc;');
      await db.execute({ sql: 'UPDATE users SET bg_style = ? WHERE username = ?', args: [bgStyle, username] });
      return res.json({ ok: true, state: await getSnapshot(now) });
    }

    if (action === 'delete_account') {
      const targetUsername = String(payload.targetUsername || '').trim();
      const requester = String(payload.requester || '').trim();
      if (!targetUsername || targetUsername === ADMIN_USERNAME) {
        throw new Error('Cannot delete ADMIN account.');
      }
      if (requester !== targetUsername && requester !== ADMIN_USERNAME) {
        throw new Error('Unauthorized account deletion.');
      }

      const ownedRes = await db.execute({ sql: 'SELECT id FROM rooms WHERE owner = ?', args: [targetUsername] });
      const ownedIds = ownedRes.rows.map(r => String(r.id));

      const stmts = [
        { sql: 'DELETE FROM room_members WHERE username = ?', args: [targetUsername] },
        { sql: 'DELETE FROM room_banned WHERE username = ?', args: [targetUsername] },
        { sql: 'DELETE FROM users WHERE username = ?', args: [targetUsername] }
      ];
      for (const rid of ownedIds) {
        stmts.push({ sql: 'DELETE FROM messages WHERE room_id = ?', args: [rid] });
        stmts.push({ sql: 'DELETE FROM room_members WHERE room_id = ?', args: [rid] });
        stmts.push({ sql: 'DELETE FROM room_banned WHERE room_id = ?', args: [rid] });
        stmts.push({ sql: 'DELETE FROM rooms WHERE id = ?', args: [rid] });
      }

      await db.batch(stmts, 'write');
      return res.json({ ok: true, state: await getSnapshot(now) });
    }

    throw new Error('Unknown action: ' + action);
  } catch (err) {
    res.status(400).json({ ok: false, error: err && err.message ? err.message : String(err) });
  }
});

initSchema()
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`ChatAndroid Turso server listening on port ${PORT}`);
    });
  })
  .catch(err => {
    console.error('Failed to initialize Turso schema:', err);
    process.exit(1);
  });
