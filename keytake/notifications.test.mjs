import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createNotifications, sendOpenWa } from './notifications.mjs';

const at = value => Date.parse(`2026-12-17T${value}:00+08:00`);
const threadUrl = 'https://www.facebook.com/messages/t/123';
const messageUrl = id => `${threadUrl}?message_id=${id}`;
const event = (id, time) => ({ id, at: at(time), threadUrl, messageUrl: messageUrl(id) });

test('sends a handoff once, preferring the specific message link', async () => {
  const deliveries = [];
  const service = createNotifications({ database: ':memory:', now: at('09:00'),
    send: async (text, key) => deliveries.push({ text, key }) });
  try {
    const incoming = { ...event('incoming', '09:01'), text: 'Can deliver to KL?' };
    await service.notifyManual(incoming);
    await service.notifyManual(incoming);
    assert.equal(deliveries.length, 1);
    assert.ok(deliveries[0].text.includes(messageUrl('incoming')));
    assert.match(deliveries[0].text, /Can deliver to KL\?/);
  } finally {
    service.close();
  }
});

test('reports each closed Malaysia time window and each confirmed reply once after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'marketplace-notifications-'));
  const deliveries = [];
  const options = { database: join(directory, 'notifications.sqlite'), now: at('09:00'),
    send: async text => deliveries.push(text) };
  let service = createNotifications(options);
  try {
    service.recordSent(event('one', '09:01'));
    service.recordSent(event('one', '09:01'));
    service.recordSent({ ...event('two', '11:59'), messageUrl: undefined });
    service.recordSent(event('three', '12:00'));
    await service.flush(at('11:59'));
    assert.deepEqual(deliveries, []);
    service.close();
    service = createNotifications({ ...options, now: at('12:01') });
    await service.flush(at('12:01'));
    await service.flush(at('12:02'));
    assert.equal(deliveries.length, 1);
    assert.match(deliveries[0], /09:00–12:00.*自动回复 2 条/s);
    assert.ok(deliveries[0].includes(messageUrl('one')));
    assert.ok(deliveries[0].includes(`11:59 会话：${threadUrl}`));
    assert.ok(!deliveries[0].includes(messageUrl('three')));
    await service.flush(at('18:00'));
    assert.match(deliveries[1], /12:00–15:00.*自动回复 1 条/s);
    assert.ok(deliveries[1].includes(messageUrl('three')));
    assert.match(deliveries[2], /15:00–18:00.*自动回复 0 条/s);
  } finally {
    service.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('retries an OpenWA failure using the same delivery key', async () => {
  const keys = [];
  const service = createNotifications({ database: ':memory:', now: at('09:00'),
    send: async (_text, key) => {
      keys.push(key);
      if (keys.length === 1) throw new Error('OpenWA unavailable');
    } });
  try {
    await assert.rejects(service.notifyManual(event('retry', '09:01')), /OpenWA unavailable/);
    await service.flush(at('09:02'));
    assert.deepEqual(keys, ['marketplace:manual:retry', 'marketplace:manual:retry']);
  } finally {
    service.close();
  }
});

test('OpenWA sends only to the configured operator, without link previews', async () => {
  const calls = [];
  const send = sendOpenWa({ sessionId: 'session', token: 'test-secret', operatorPhone: '+12025550123',
    request: async (url, options) => {
      calls.push({ url, ...options });
      return { ok: true };
    } });
  await send('A link', 'marketplace:manual:1');
  assert.equal(calls[0].url, 'http://127.0.0.1:2785/api/sessions/session/messages/send-text');
  assert.deepEqual(JSON.parse(calls[0].body), {
    chatId: '12025550123@c.us', text: 'A link', linkPreview: false
  });
  assert.equal(calls[0].headers['X-API-Key'], 'test-secret');
  assert.match(calls[0].headers['Idempotency-Key'], /^[a-f0-9]{64}$/);
});
