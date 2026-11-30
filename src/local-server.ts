import { buildApp } from './portal-app.js';
import { config, migrate } from './core.js';
import { closeDueDays } from './engine.js';
import { processQueue } from './notify.js';

await migrate();
const app = await buildApp();
await app.listen({ port: config.port, host: '0.0.0.0' });

// In-process workers are enough for the pilot. Move to a separate process when there are several API instances.
const every = (ms: number, fn: () => Promise<unknown>) => setInterval(() => fn().catch((e) => app.log.error(e)), ms);
every(3_000, () => processQueue());
every(5 * 60_000, () => closeDueDays());
