// saas-backend/config/queue.js
import { Queue } from 'bullmq';
import IORedis from 'ioredis';

const isProduction = process.env.NODE_ENV === 'production';
const rawRedisUrl = process.env.REDIS_URL;

// 1. Production Guard
if (isProduction && !rawRedisUrl) {
  console.error('[FATAL CONFIG ERROR] REDIS_URL is missing in production environment!');
  process.exit(1);
}

const redisUrl = rawRedisUrl || 'redis://127.0.0.1:6379';

if (isProduction && (redisUrl.includes('127.0.0.1') || redisUrl.includes('localhost'))) {
  console.error('[FATAL CONFIG ERROR] REDIS_URL points to localhost in production!');
  process.exit(1);
}

if (!isProduction && !rawRedisUrl) {
  console.warn('[REDIS] REDIS_URL not set, falling back to redis://127.0.0.1:6379 for local dev');
}

const isTls = redisUrl.startsWith('rediss://');

/**
 * Shard Configuration (1 now on starter infra -> flip env to 16 or 32 at 400-1000 msg/sec)
 */
export const QUEUE_SHARD_COUNT = Math.min(
  Math.max(Number.parseInt(process.env.QUEUE_SHARD_COUNT || '1', 10) || 1, 1),
  32
);

/**
 * Fast, deterministic FNV-1a 32-bit hash for consistent org_id -> shard mapping
 */
export function getOrgShardIndex(orgId) {
  if (QUEUE_SHARD_COUNT <= 1 || !orgId) return 0;
  const str = String(orgId);
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % QUEUE_SHARD_COUNT;
}

export function getInboundQueueName(shardIndex = 0) {
  return QUEUE_SHARD_COUNT === 1 ? 'inbound-events' : `inbound-events-s${shardIndex}`;
}

export function getOutboundQueueName(shardIndex = 0) {
  return QUEUE_SHARD_COUNT === 1 ? 'outbound-messages' : `outbound-messages-s${shardIndex}`;
}

export function getShardQueuePrefix(shardIndex = 0) {
  // Keeps default 'bull' prefix when single-shard for zero-downtime migration;
  // automatically adds Redis Cluster hash tags {grow_sN} when sharded.
  if (QUEUE_SHARD_COUNT === 1) {
    return process.env.BULLMQ_PREFIX || 'bull';
  }
  return `{grow_s${shardIndex}}`;
}

/**
 * Shared Redis Connection Factory
 */
export function createRedisConnection(name) {
  const conn = new IORedis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    connectionName: name,
    ...(isTls ? { tls: { rejectUnauthorized: false } } : {}),
    retryStrategy(times) {
      const delay = Math.min(times * 500, 5000);
      if (times % 10 === 0) {
        console.warn(`[REDIS RETRY] ${name} attempting reconnect (attempt #${times})...`);
      }
      return delay;
    },
  });

  conn.on('connect', () => {
    console.log(`[REDIS CONNECTED] ${name} connected (${isTls ? 'TLS/rediss' : 'TCP/redis'}).`);
  });

  conn.on('error', (err) => {
    console.error(`[REDIS ERROR] ${name}:`, err.message);
  });

  return conn;
}

// Queue (Producer) connection
export const redisConnection = createRedisConnection('grow2-queue');

// Worker (Consumer) blocking connection
export const redisWorkerConnection = createRedisConnection('grow2-worker');

const INBOUND_DEFAULT_JOB_OPTS = {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 2000,
    jitter: 0.2,
  },
  removeOnComplete: { count: 1000, age: 3600 },
  removeOnFail: { count: 2000, age: 86400 },
};

const OUTBOUND_DEFAULT_JOB_OPTS = {
  attempts: 4,
  backoff: {
    type: 'exponential',
    delay: 1500,
    jitter: 0.2,
  },
  removeOnComplete: { count: 1000, age: 3600 },
  removeOnFail: { count: 2000, age: 86400 },
};

/**
 * Shard-Ready Inbound & Outbound Queues
 */
export const inboundQueues = Array.from({ length: QUEUE_SHARD_COUNT }, (_, shardIndex) =>
  new Queue(getInboundQueueName(shardIndex), {
    connection: redisConnection,
    prefix: getShardQueuePrefix(shardIndex),
    defaultJobOptions: INBOUND_DEFAULT_JOB_OPTS,
  })
);

export const outboundQueues = Array.from({ length: QUEUE_SHARD_COUNT }, (_, shardIndex) =>
  new Queue(getOutboundQueueName(shardIndex), {
    connection: redisConnection,
    prefix: getShardQueuePrefix(shardIndex),
    defaultJobOptions: OUTBOUND_DEFAULT_JOB_OPTS,
  })
);

// Backward-compatible shard-0 aliases
export const inboundQueue = inboundQueues[0];
export const outboundQueue = outboundQueues[0];

export function getInboundQueueForOrg(orgId) {
  return inboundQueues[getOrgShardIndex(orgId)];
}

export function getOutboundQueueForOrg(orgId) {
  return outboundQueues[getOrgShardIndex(orgId)];
}

/**
 * Dead Letter Queues (DLQ) — stores permanently failed jobs after max attempts for replay/audit
 */
export const inboundDlq = new Queue('inbound-dlq', {
  connection: redisConnection,
  prefix: QUEUE_SHARD_COUNT === 1 ? (process.env.BULLMQ_PREFIX || 'bull') : '{grow_dlq}',
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: { count: 5000, age: 7 * 86400 },
    removeOnFail: { count: 5000, age: 7 * 86400 },
  },
});

export const outboundDlq = new Queue('outbound-dlq', {
  connection: redisConnection,
  prefix: QUEUE_SHARD_COUNT === 1 ? (process.env.BULLMQ_PREFIX || 'bull') : '{grow_dlq}',
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: { count: 5000, age: 7 * 86400 },
    removeOnFail: { count: 5000, age: 7 * 86400 },
  },
});

export async function pushToDeadLetterQueue(queueType, job, err) {
  try {
    const dlq = queueType === 'outbound' ? outboundDlq : inboundDlq;
    await dlq.add(
      `dlq-${queueType}`,
      {
        originalQueue: job?.queueName || queueType,
        originalJobId: job?.id || null,
        orgId: job?.data?.orgId || null,
        platform: job?.data?.platform || null,
        attemptsMade: job?.attemptsMade || 0,
        failedReason: err?.message || job?.failedReason || 'Unknown error',
        failedAt: new Date().toISOString(),
        payload: job?.data || null,
      },
      {
        jobId: job?.id ? `dlq-${String(job.id).slice(0, 140)}-${Date.now()}` : undefined,
      }
    );
  } catch (dlqErr) {
    console.error(`[DLQ WRITE ERROR] (${queueType}):`, dlqErr.message);
  }
}

/**
 * Abandoned Cart Auto Follow-up Queue
 */
export const abandonedCartQueue = new Queue('abandoned-cart-followups', {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: { count: 500 },
    removeOnFail: { count: 1000 },
  },
});

/**
 * Billing Sync Queue
 */
export const billingSyncQueue = new Queue('billing-sync', {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 10000 },
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 200 },
  },
});

/**
 * Observability helper for /health & auto-scale triggers
 */
export async function getQueueHealthSummary() {
  const sumCounts = async (queues) => {
    const totals = { waiting: 0, active: 0, delayed: 0, failed: 0 };
    const results = await Promise.all(
      queues.map((q) => q.getJobCounts('waiting', 'active', 'delayed', 'failed'))
    );
    for (const c of results) {
      totals.waiting += c.waiting || 0;
      totals.active += c.active || 0;
      totals.delayed += c.delayed || 0;
      totals.failed += c.failed || 0;
    }
    return totals;
  };

  const [inbound, outbound, dlqIn, dlqOut] = await Promise.all([
    sumCounts(inboundQueues),
    sumCounts(outboundQueues),
    inboundDlq.getJobCounts('waiting'),
    outboundDlq.getJobCounts('waiting'),
  ]);

  return {
    shardCount: QUEUE_SHARD_COUNT,
    inbound,
    outbound,
    dlq: {
      inbound: dlqIn.waiting || 0,
      outbound: dlqOut.waiting || 0,
    },
  };
}

/**
 * Graceful Shutdown Helper
 */
export async function closeRedisConnections() {
  const allQueues = [
    ...inboundQueues,
    ...outboundQueues,
    inboundDlq,
    outboundDlq,
    abandonedCartQueue,
    billingSyncQueue,
  ];
  await Promise.allSettled(allQueues.map((q) => q.close()));
  await Promise.allSettled([redisConnection.quit(), redisWorkerConnection.quit()]);
}
