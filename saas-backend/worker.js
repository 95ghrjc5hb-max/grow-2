import 'dotenv/config';

// 1. Validate exact env vars used by config/supabase.js & config/queue.js BEFORE dynamic imports
const isProduction = process.env.NODE_ENV === 'production';

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
  console.error('🔴 [WORKER FATAL] SUPABASE_URL or SUPABASE_SECRET_KEY is missing.');
  process.exit(1);
}
if (isProduction) {
  const rawRedisUrl = process.env.REDIS_URL;
  if (!rawRedisUrl || rawRedisUrl.includes('127.0.0.1') || rawRedisUrl.includes('localhost')) {
    console.error('🔴 [WORKER FATAL] Valid non-localhost REDIS_URL is required in production.');
    process.exit(1);
  }
}

let activeWorkers = [];
let closeRedisConnectionsFn = null;
let isShuttingDown = false;

async function shutdown(reason, exitCode = 0) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`🛑 [WORKER PROCESS] Shutting down (${reason}) — draining active jobs...`);

  // Hard safety exit if a stuck job/socket hangs beyond 25s
  const forceExitTimer = setTimeout(() => {
    console.error('⚠️  [WORKER PROCESS] Graceful shutdown timeout (25s) reached, forcing exit.');
    process.exit(exitCode || 1);
  }, 25000);
  forceExitTimer.unref();

  try {
    if (activeWorkers.length > 0) {
      await Promise.allSettled(activeWorkers.map((w) => w.close()));
    }
    if (typeof closeRedisConnectionsFn === 'function') {
      await closeRedisConnectionsFn();
    }
    console.log('✅ [WORKER PROCESS] Workers and Redis connections closed cleanly.');
  } catch (err) {
    console.error('🔴 [WORKER PROCESS] Shutdown error:', err?.message || err);
    exitCode = 1;
  } finally {
    clearTimeout(forceExitTimer);
    process.exit(exitCode);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));

// Exit with code 1 on fatal errors so Railway restarts a fresh, uncorrupted container
process.on('uncaughtException', (err) => {
  console.error('🔴 [WORKER UNCAUGHT EXCEPTION]:', err);
  shutdown('uncaughtException', 1);
});

process.on('unhandledRejection', (reason) => {
  console.error('🔴 [WORKER UNHANDLED REJECTION]:', reason);
  shutdown('unhandledRejection', 1);
});

async function bootstrap() {
  // 2. Dynamic imports ensure env checks pass before BullMQ/Supabase initialize
   const [queueMod, outboundMod, inboundMod, abandonedMod, billingSyncMod] = await Promise.all([
    import('./config/queue.js'),
    import('./workers/outboundWorker.js'),
    import('./workers/inboundWorker.js'),
    import('./workers/abandonedCartWorker.js'),
    import('./workers/billingSyncWorker.js'),
  ]);

  closeRedisConnectionsFn = queueMod.closeRedisConnections || null;

  activeWorkers = [
    outboundMod.outboundWorker || outboundMod.default,
    inboundMod.inboundWorker || inboundMod.default,
    abandonedMod.abandonedCartWorker || abandonedMod.default,
    billingSyncMod.billingSyncWorker || billingSyncMod.default,
  ].filter((w) => w && typeof w.close === 'function');

  if (typeof billingSyncMod.scheduleBillingSyncJob === 'function') {
    await billingSyncMod.scheduleBillingSyncJob();
  }


  // Read exact queue names dynamically from BullMQ Worker instances (never hardcoded)
  const queueNames = activeWorkers.map((w) => w.name).filter(Boolean);

  console.log('⚙️  [WORKER PROCESS] Dedicated BullMQ Worker service started');
  console.log(
    `📡 [WORKER PROCESS] Active queues (${queueNames.length}): ${queueNames.join(', ') || 'none detected'}`
  );
}

bootstrap().catch((err) => {
  console.error('🔴 [WORKER BOOTSTRAP FAILED]:', err);
  process.exit(1);
});