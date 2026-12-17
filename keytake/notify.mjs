import { readFileSync } from 'node:fs';
import { createNotifications, sendOpenWa } from './notifications.mjs';

const {
  OPENWA_SESSION_ID: sessionId, OPENWA_API_KEY: token, OPENWA_OPERATOR_PHONE: operatorPhone,
  MARKETPLACE_NOTIFICATIONS_DB: database
} = process.env;
const service = createNotifications({ database, send: sendOpenWa({ sessionId, token, operatorPhone }) });
try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  switch (process.argv[2]) {
    case 'record': service.recordSent(event); break;
    case 'manual': await service.notifyManual(event); break;
    case 'flush': await service.flush(); break;
    default: throw new Error('Unknown Marketplace notification action');
  }
} finally {
  service.close();
}
