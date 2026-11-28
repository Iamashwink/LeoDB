import { bootstrap } from './bootstrap.js';

const instance = await bootstrap();
console.log(`LeoDB listening at ${instance.baseUrl}`);

async function shutdown() {
  await instance.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
