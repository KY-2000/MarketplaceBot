import { createHash } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const hour = 60 * 60 * 1000;
const interval = 3 * hour;
const malaysiaOffset = 8 * hour;
const messengerHosts = new Set([
  'facebook.com', 'www.facebook.com', 'm.facebook.com', 'messenger.com', 'www.messenger.com'
]);

function windowStart(at) {
  return Math.floor((at + malaysiaOffset) / interval) * interval - malaysiaOffset;
}

function localStamp(at) {
  return new Date(at + malaysiaOffset).toISOString().slice(0, 16).replace('T', ' ');
}

function reference({ messageUrl, threadUrl }) {
  // The browser provides the exact link when Messenger exposes one.
  const url = new URL(messageUrl ?? threadUrl);
  if (url.protocol !== 'https:' || !messengerHosts.has(url.hostname) ||
      url.username || url.password || url.port || url.href.length > 2500) {
    throw new Error('需要有效的 Messenger 链接。');
  }
  return `${messageUrl ? '消息' : '会话'}：${url.href}`;
}

export function sendOpenWa({ sessionId, token, operatorPhone, request = fetch }) {
  if (!sessionId || !token || !/^\+?[1-9]\d{5,14}$/.test(operatorPhone ?? '')) {
    throw new Error('请配置 OpenWA session ID、API key 和负责人号码。');
  }
  const operator = `${operatorPhone.replace(/^\+/, '')}@c.us`;
  return async (text, deliveryId) => {
    const key = createHash('sha256').update(`${sessionId}:${deliveryId}`).digest('hex');
    const response = await request(
      `http://127.0.0.1:2785/api/sessions/${encodeURIComponent(sessionId)}/messages/send-text`,
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: { 'X-API-Key': token, 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify({ chatId: operator, text, linkPreview: false })
      }
    );
    if (!response.ok) throw new Error(`OpenWA HTTP ${response.status}`);
  };
}

function reportParts(start, end, events) {
  const heading = `Marketplace｜${localStamp(start)}–${localStamp(end).slice(11)} MYT\n自动回复 ${events.length} 条`;
  const parts = [heading];
  for (const [index, event] of events.entries()) {
    const title = event.title ? `｜${event.title}` : '';
    const line = `\n${index + 1}. ${localStamp(event.at).slice(11)}${title} ${event.reference}`;
    const last = parts.length - 1;
    if (parts[last].length + line.length > 4000) parts.push(heading + '（续）' + line);
    else parts[last] += line;
  }
  return parts;
}

export function createNotifications({ database, send, now = Date.now() }) {
  if (!database || typeof send !== 'function') throw new TypeError('需要通知数据库和 OpenWA 发送函数。');
  if (database !== ':memory:') closeSync(openSync(database, 'a', 0o600));
  const db = new DatabaseSync(database);
  db.exec(`
    CREATE TABLE IF NOT EXISTS auto_replies (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, reference TEXT NOT NULL, title TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS auto_replies_by_time ON auto_replies(at);
    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, text TEXT NOT NULL,
      attempted_at INTEGER, sent_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS report_cursor (
      id INTEGER PRIMARY KEY CHECK (id = 1), starts_at INTEGER NOT NULL
    ) STRICT;
  `);
  db.prepare('INSERT OR IGNORE INTO report_cursor VALUES (1, ?)').run(windowStart(now));
  const getCursor = db.prepare('SELECT starts_at FROM report_cursor WHERE id = 1');
  const advanceCursor = db.prepare('UPDATE report_cursor SET starts_at = ? WHERE id = 1');
  const insertReply = db.prepare('INSERT OR IGNORE INTO auto_replies VALUES (?, ?, ?, ?)');
  const findReplies = db.prepare('SELECT at, reference, title FROM auto_replies WHERE at >= ? AND at < ? ORDER BY at, id');
  const enqueue = db.prepare('INSERT OR IGNORE INTO notifications (id, at, text) VALUES (?, ?, ?)');
  const pending = db.prepare('SELECT id, attempted_at, text FROM notifications WHERE sent_at IS NULL ORDER BY at, rowid');
  const markAttempted = db.prepare('UPDATE notifications SET attempted_at = COALESCE(attempted_at, ?) WHERE id = ?');
  const markDelivered = db.prepare('UPDATE notifications SET sent_at = ? WHERE id = ?');
  let queue = Promise.resolve();

  function createReports(at) {
    db.exec('BEGIN IMMEDIATE');
    try {
      let start = getCursor.get().starts_at;
      while (start + interval <= at) {
        const end = start + interval;
        const parts = reportParts(start, end, findReplies.all(start, end));
        for (const [index, text] of parts.entries()) {
          enqueue.run(`marketplace:report:${start}:${index}`, end, text);
        }
        start = end;
      }
      advanceCursor.run(start);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function deliver() {
    const job = queue.then(async () => {
      let failure;
      for (const item of pending.all()) {
        const attemptAt = Date.now();
        try {
          // OpenWA keeps idempotency keys for 24 hours. Leave older uncertain sends for review.
          if (item.attempted_at !== null && attemptAt - item.attempted_at >= 23 * hour) {
            throw new Error(`OpenWA 通知超过安全重试期限：${item.id}`);
          }
          markAttempted.run(attemptAt, item.id);
          await send(item.text, item.id);
          markDelivered.run(Date.now(), item.id);
        } catch (error) {
          failure ??= error;
        }
      }
      if (failure) throw failure;
    });
    queue = job.catch(() => {});
    return job;
  }

  function flush(at = Date.now()) {
    createReports(at);
    return deliver();
  }

  return {
    async notifyManual(event) {
      validateEvent(event);
      const text = [`Marketplace｜需要人工回复`, `${localStamp(event.at)} MYT`,
        event.listingTitle?.slice(0, 200),
        event.text?.slice(0, 1000), reference(event)].filter(Boolean).join('\n');
      enqueue.run(`marketplace:manual:${event.id}`, event.at, text);
      await deliver();
    },
    // Call immediately after Messenger confirms the outgoing message.
    recordSent(event) {
      validateEvent(event);
      insertReply.run(event.id, event.at, reference(event), event.listingTitle?.slice(0, 200) ?? null);
    },
    flush,
    start(onError = console.error) {
      const tick = () => Promise.resolve().then(() => flush()).catch(onError);
      const timer = setInterval(tick, 30_000);
      void tick();
      return () => clearInterval(timer);
    },
    close() {
      db.close();
    }
  };
}

function validateEvent({ id, at }) {
  if (typeof id !== 'string' || !id.trim() || !Number.isSafeInteger(at) || !Number.isFinite(new Date(at).getTime())) {
    throw new TypeError('需要稳定的 Messenger 消息 ID 和毫秒时间戳。');
  }
}
