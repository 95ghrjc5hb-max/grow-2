// saas-backend/worker.js
import 'dotenv/config';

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
let statusFlushTimer = null;
let isShuttingDown = false;

function extractWorkerInstances(mod, arrayKey, singleKey) {
  if (Array.isArray(mod?.[arrayKey])) return mod[arrayKey];
  const single = mod?.[singleKey] || mod?.default;
  return single ? [single] : [];
}

async function shutdown(reason, exitCode = 0) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`🛑 [WORKER PROCESS] Shutting down (${reason}) — draining active jobs...`);

  if (statusFlushTimer) {
    clearInterval(statusFlushTimer);
    statusFlushTimer = null;
  }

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

process.on('uncaughtException', (err) => {
  console.error('🔴 [WORKER UNCAUGHT EXCEPTION]:', err);
  shutdown('uncaughtException', 1);
});

process.on('unhandledRejection', (reason) => {
  console.error('🔴 [WORKER UNHANDLED REJECTION]:', reason);
  shutdown('unhandledRejection', 1);
});

async function bootstrap() {
  const [queueMod, cacheMod, outboundMod, inboundMod, abandonedMod, billingSyncMod] =
    await Promise.all([
      import('./config/queue.js'),
      import('./services/cacheService.js'),
      import('./workers/outboundWorker.js'),
      import('./workers/inboundWorker.js'),
      import('./workers/abandonedCartWorker.js'),
      import('./workers/billingSyncWorker.js'),
    ]);

  closeRedisConnectionsFn = queueMod.closeRedisConnections || null;

  activeWorkers = [
    ...extractWorkerInstances(outboundMod, 'outboundWorkers', 'outboundWorker'),
    ...extractWorkerInstances(inboundMod, 'inboundWorkers', 'inboundWorker'),
    ...extractWorkerInstances(abandonedMod, 'abandonedCartWorkers', 'abandonedCartWorker'),
    ...extractWorkerInstances(billingSyncMod, 'billingSyncWorkers', 'billingSyncWorker'),
  ].filter((w) => w && typeof w.close === 'function');

  if (typeof billingSyncMod.scheduleBillingSyncJob === 'function') {
    await billingSyncMod.scheduleBillingSyncJob();
  }

  // Background WhatsApp delivery/read status batch flusher (keeps webhook HTTP 100% DB-free)
  if (typeof cacheMod.flushWhatsAppStatusBatch === 'function') {
    let flushing = false;
    statusFlushTimer = setInterval(async () => {
      if (flushing || isShuttingDown) return;
      flushing = true;
      try {
        await cacheMod.flushWhatsAppStatusBatch(50);
      } catch (err) {
        console.warn('[WA STATUS FLUSHER WARN]:', err.message);
      } finally {
        flushing = false;
      }
    }, 2000);
    statusFlushTimer.unref();
  }

  const queueNames = activeWorkers.map((w) => w.name).filter(Boolean);
  console.log(
    `⚙️  [WORKER PROCESS] Dedicated BullMQ Worker service started (shards=${queueMod.QUEUE_SHARD_COUNT})`
  );
  console.log(`📡 [WORKER PROCESS] Active queues (${queueNames.length}): ${queueNames.join(', ')}`);
}

bootstrap().catch((err) => {
  console.error('🔴 [WORKER BOOTSTRAP FAILED]:', err);
  process.exit(1);
});
