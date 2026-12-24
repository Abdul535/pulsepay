import Fastify, { FastifyBaseLogger } from 'fastify';
import { config } from '../config';
import { logger } from '../logger';
import { registerMockReceiver } from './handler';
import { registry } from '../metrics';

// Separate container running the same handler as the API's /mock-webhook route, so a webhook
// storm (1M deliveries for a 500k batch) never competes with dashboard/API traffic for CPU.
const app = Fastify({ loggerInstance: logger.child({ component: 'mock-receiver' }) as unknown as FastifyBaseLogger, disableRequestLogging: true });
registerMockReceiver(app);
app.get('/healthz', async () => 'ok');
app.get('/metrics', async (_req, reply) => reply.type(registry.contentType).send(await registry.metrics()));
app.listen({ host: '0.0.0.0', port: config.port }).catch((err) => {
  logger.fatal({ err }, 'mock receiver failed');
  process.exit(1);
});
