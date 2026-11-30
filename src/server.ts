import { config } from './core.js';
import { buildApp } from './portal-app.js';

const app = await buildApp();
await app.listen({ port: config.port, host: '0.0.0.0' });
