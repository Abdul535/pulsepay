import pino from 'pino';
import { config } from './config';

// Structured JSON logs (one JSON object per line) so they can be shipped/queried later.
export const logger = pino({
  base: { service: config.serviceName },
  level: process.env.LOG_LEVEL ?? 'info',
  timestamp: pino.stdTimeFunctions.isoTime,
});
