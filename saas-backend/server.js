import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import { fileURLToPath } from 'url';
import path from 'path';
import { Resend } from 'resend';
import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

import productRoutes from './routes/productRoutes.js';
import dashboardRoutes from './routes/dashboardRoutes.js';
import orderRoutes from './routes/orderRoutes.js';
import integrationRoutes from './routes/integrationRoutes.js';
import webhookRoutes from './routes/webhookRoutes.js';
import settingsRoutes from './routes/settingsRoutes.js';
import authRoutes from './routes/authRoutes.js';
import conversationRoutes from './routes/conversationRoutes.js';
import stripeRoutes from './routes/stripeRoutes.js';
import lemonSqueezyRoutes from './routes/lemonSqueezyRoutes.js';
import shopifyRoutes from './routes/shopifyRoutes.js';
import whatsappTemplateRoutes from './routes/whatsappTemplateRoutes.js';
import playgroundRoutes from './routes/playgroundRoutes.js';

import { sendManualMessage } from './controllers/conversationController.js';
import { handleStripeWebhook } from './controllers/stripeController.js';
import { authenticateToken } from './middleware/authMiddleware.js';

// Workers are loaded conditionally below when RUN_WORKERS !== 'false'

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const IS_PROD = process.env.NODE_ENV === 'production';

app.set('trust proxy', 1);

if (!IS_PROD) {
  app.use((req, res, next) => {
    res.setHeader('ngrok-skip-browser-warning', 'true');
    next();
  });
}

const PORT = process.env.PORT || 5000;

// FIX 1: Kono fallback nai, JWT_SECRET na thakle server cholbe na
if (!process.env.JWT_SECRET) {
  throw new Error('FATAL SECURITY ERROR: JWT_SECRET environment variable is missing.');
}
const JWT_SECRET = process.env.JWT_SECRET;

const resend = new Resend(process.env.RESEND_API_KEY);

app.use('/api/widget', cors({ origin: '*', methods: ['GET'] }), express.static(path.join(__dirname, 'public/widget')));

const ALLOWED_ORIGINS = new Set(
  [
    'https://growcorebot.com',
    'https://www.growcorebot.com',
    process.env.FRONTEND_URL,
    ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()) : []),
    ...(!IS_PROD ? ['http://localhost:5173', 'http://localhost:3000', 'http://127.0.0.1:5173'] : [])
  ].filter(Boolean)
);

app.use(
  cors((req, callback) => {
    const cleanPath = (req.path || '').replace(/\/+$/, '');
    const isPublicStorefrontChat =
      cleanPath === '/api/shopify/chat' || cleanPath === '/api/v1/shopify/chat';

    if (isPublicStorefrontChat) {
      return callback(null, {
        origin: true,
        methods: ['POST', 'OPTIONS'],
        allowedHeaders: ['Content-Type']
      });
    }

    const origin = req.header('Origin');
    if (!origin || ALLOWED_ORIGINS.has(origin)) {
      return callback(null, {
        origin: true,
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-Workspace-Id', 'x-workspace-id']
      });
    }

    return callback(new Error('CORS policy violation: Origin not allowed.'));
  })
);

app.post('/api/v1/stripe/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' }
  })
);

app.use(
  express.json({
    limit: '15mb',
    verify: (req, res, buf) => {
      req.rawBody = buf;
    }
  })
);
app.use(express.urlencoded({ limit: '15mb', extended: true }));
app.use(morgan(IS_PROD ? 'combined' : 'dev'));

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3000,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    const cleanPath = (req.originalUrl || '').split('?')[0];
    return (
      cleanPath.includes('/webhook') ||
      cleanPath.includes('/shopify/callback') ||
      cleanPath.includes('/shopify/chat') ||
      cleanPath.includes('/lemon-squeezy') ||
      cleanPath === '/health'
    );
  },

  message: {
    success: false,
    error: 'High traffic threshold reached. Please try again shortly.'
  }
});

app.use('/api/', limiter);

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Too many authentication attempts. Please try again later.'
  }
});
app.use('/api/auth/', authLimiter);

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SECRET_KEY;

export const supabase = createClient(supabaseUrl, supabaseKey);

if (supabase) {
  console.log('🟢 [DATABASE] Dedicated SaaS Database engine (Supabase) connected successfully.');
} else {
  console.error('🔴 [DATABASE] Engine connection failure.');
}

app.use('/api/dashboard', dashboardRoutes);

app.post('/api/auth/signup', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ success: false, error: 'Email and password are required.' });
    }
    const normalizedEmail = email.trim().toLowerCase();
    if (password.length < 8) {
      return res.status(400).json({ success: false, error: 'Password must be at least 8 characters.' });
    }
    const userExists = await supabase
      .from('users')
      .select('id')
      .eq('email', normalizedEmail)
      .maybeSingle();
    if (userExists.data) {
      return res.status(400).json({ success: false, error: 'Unable to complete registration with provided credentials.' });
    }
    const otpCode = crypto.randomInt(100000, 999999).toString();
    const hashedPassword = await bcrypt.hash(password, 12);
    const { error: insertError } = await supabase
      .from('users')
      .insert([{ email: normalizedEmail, password: hashedPassword, otp: otpCode, isVerified: false }]);
    if (insertError) {
      console.error('Insert Error:', insertError.message);
      return res.status(500).json({ success: false, error: 'Failed to register user.' });
    }
    const emailHtmlContent = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; padding: 40px 15px;">
        <div style="max-width: 460px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; padding: 32px; border: 1px solid #e2e8f0; text-align: center;">
          <div style="display: inline-block; background-color: #059669; color: #ffffff; padding: 5px 16px; border-radius: 20px; font-weight: 600; font-size: 13px; margin-bottom: 20px;">GROW CORE</div>
          <h2 style="color: #0f172a; margin: 0 0 10px 0; font-size: 22px; font-weight: 700;">Initialize Access Key</h2>
          <p style="color: #64748b; font-size: 14px; line-height: 1.5; margin: 0 0 24px 0;">Use the one-time authentication code below to complete your setup.</p>
          <div style="background-color: #f1f5f9; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
            <span style="font-family: 'Courier New', Courier, monospace; font-size: 32px; font-weight: 700; letter-spacing: 6px; color: #0f766e;">${otpCode}</span>
          </div>
          <p style="color: #94a3b8; font-size: 12px; margin: 0 0 20px 0;">Do not share this verification code with anyone.</p>
        </div>
      </div>
    `;
    try {
      const { error: resendError } = await resend.emails.send({
        from: 'GROW Core <hello@growcorebot.com>',
        to: normalizedEmail,
        subject: `GROW Core verification code: ${otpCode}`,
        text: `Your GROW Core verification code is: ${otpCode}. Do not share this code with anyone.`,
        html: emailHtmlContent
      });
      if (resendError) console.error('⚠ Resend Email Error:', resendError);
    } catch (emailError) {
      console.error('⚠ Email dispatch failed:', emailError.message);
    }
    return res.status(201).json({ success: true, message: 'Verification code dispatched.' });
  } catch (error) {
    console.error('CRITICAL REGISTRATION ERROR:', error.message);
    return res.status(500).json({ success: false, error: 'Internal registration failure.' });
  }
});

app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body;
    if (!email || !otp) {
      return res.status(400).json({ success: false, error: 'Email and verification code are required.' });
    }
    const normalizedEmail = String(email).trim().toLowerCase();
    const sanitizedOtp = String(otp).trim();
    const { data: user, error: fetchError } = await supabase
      .from('users')
      .select('id, email, otp, isVerified')
      .eq('email', normalizedEmail)
      .maybeSingle();
    if (fetchError || !user || !user.otp) {
      return res.status(401).json({ success: false, error: 'Invalid or expired verification code.' });
    }
    if (user.isVerified) {
      return res.status(400).json({ success: false, error: 'Account is already verified.' });
    }
    const storedBuf = Buffer.from(String(user.otp), 'utf8');
    const providedBuf = Buffer.from(sanitizedOtp, 'utf8');
    if (storedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(storedBuf, providedBuf)) {
      return res.status(401).json({ success: false, error: 'Invalid or expired verification code.' });
    }
    const { error: updateError } = await supabase
      .from('users')
      .update({ otp: null, isVerified: true })
      .eq('email', normalizedEmail);
    if (updateError) throw updateError;
    const token = jwt.sign({ userId: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d', algorithm: 'HS256' });
    return res.status(200).json({
      success: true,
      message: 'Authentication protocol complete. Access granted.',
      token,
      data: { user: { id: user.id, email: user.email, isVerified: true } }
    });
  } catch (error) {
    console.error('CRITICAL VERIFICATION ENGINE FAILURE:', error.message);
    return res.status(500).json({ success: false, error: 'Internal verification error.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required.' });
    }
    const normalizedEmail = String(email).trim().toLowerCase();
    const { data: user, error: fetchError } = await supabase
      .from('users')
      .select('id, email, password, isVerified')
      .eq('email', normalizedEmail)
      .maybeSingle();
    if (fetchError || !user) {
      return res.status(401).json({ success: false, error: 'Invalid email or password.' });
    }
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ success: false, error: 'Invalid email or password.' });
    }
    if (!user.isVerified) {
      return res.status(403).json({ success: false, error: 'Please verify your email address before logging in.' });
    }
    const token = jwt.sign({ userId: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d', algorithm: 'HS256' });
    return res.status(200).json({ success: true, token });
  } catch (error) {
    console.error('CRITICAL LOGIN FAILURE:', error.message);
    return res.status(500).json({ success: false, error: 'Internal authentication failure.' });
  }
});

app.get('/api/v1/auth/me', authenticateToken, async (req, res) => {
  try {
    const { data: user, error } = await supabase
      .from('users')
      .select('id, email')
      .eq('email', req.user.email)
      .maybeSingle();
    if (error || !user) {
      return res.status(404).json({ success: false, error: 'User profile not found.' });
    }
    return res.status(200).json({
      status: 'success',
      data: { user: { id: user.id, full_name: user.email.split('@')[0], email: user.email, role: 'administrator' } }
    });
  } catch (error) {
    console.error('Profile fetch error:', error.message);
    return res.status(500).json({ success: false, error: 'Internal profile error.' });
  }
});

app.post('/api/message/send', authenticateToken, sendManualMessage);
app.use('/api/conversations', conversationRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/v1/whatsapp/templates', whatsappTemplateRoutes);
app.use('/api/v1/orders', orderRoutes);
app.use('/api/integrations', integrationRoutes);
app.use('/api/v1/webhooks', webhookRoutes);
app.use('/api/v1/products', productRoutes);
app.use('/api/shopify', shopifyRoutes);
app.use('/api/v1/shopify', shopifyRoutes);
app.use('/api/v1/billing/lemon-squeezy', lemonSqueezyRoutes);
app.use('/api/v1/billing', lemonSqueezyRoutes);
app.use('/api/billing', lemonSqueezyRoutes);
app.use('/api/v1/settings', settingsRoutes);
app.use('/api/v1/stripe', stripeRoutes);
app.use('/api/v1/playground', playgroundRoutes);
app.use('/api/playground', playgroundRoutes);

app.get('/', (req, res) => {
  const { shop, host } = req.query;
  if (shop) {
    let redirectUrl = '/api/shopify/auth?shop=' + encodeURIComponent(shop);
    if (host) redirectUrl += '&host=' + encodeURIComponent(host);
    return res.redirect(redirectUrl);
  }
  return res.status(200).json({ status: 'online', service: 'GrowCoreBot API', uptime: Math.floor(process.uptime()), timestamp: new Date().toISOString() });
});
app.get('/health', async (req, res) => {
  const secret = process.env.HEALTH_CHECK_SECRET;
  const provided =
    typeof req.headers['x-health-secret'] === 'string' ? req.headers['x-health-secret'] : '';
  const isAuthorized =
    Boolean(secret && provided) &&
    Buffer.byteLength(provided, 'utf8') === Buffer.byteLength(secret, 'utf8') &&
    crypto.timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(secret, 'utf8'));

  if (!isAuthorized) {
    return res.status(200).json({ status: 'ok' });
  }

  try {
    const [{ redisConnection, getQueueHealthSummary }, { getLlmRouterHealth }] = await Promise.all([
      import('./config/queue.js'),
      import('./services/llmRouter.js'),
    ]);
    const t0 = Date.now();
    await Promise.race([
      redisConnection.ping(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Redis ping timeout')), 2000)),
    ]);
    const redisLatencyMs = Date.now() - t0;
    const queues = await getQueueHealthSummary();

    return res.status(200).json({
      status: 'ok',
      service: 'GrowCoreBot API',
      uptimeSec: Math.floor(process.uptime()),
      redis: { status: 'ok', latencyMs: redisLatencyMs },
      queues,
      llm: getLlmRouterHealth(),
    });
  } catch (err) {
    return res.status(503).json({
      status: 'degraded',
      error: err.message,
    });
  }
});


app.get('/favicon.ico', (req, res) => res.status(204).end());
app.get('/robots.txt', (req, res) => res.status(200).send('User-agent: *\nDisallow: /'));
app.get('/sitemap.xml', (req, res) => res.status(204).end());

app.use((req, res) => {
  res.status(404).json({ success: false, error: 'API endpoint not found', path: req.originalUrl });
});

app.use((err, req, res, next) => {
  console.error('[GLOBAL ERROR]:', err.message);
  if (err.message && err.message.startsWith('CORS policy violation')) {
    return res.status(403).json({ success: false, error: err.message });
  }
  const status = err.status || 500;
  return res.status(status).json({ success: false, error: status === 500 ? 'Internal server error' : err.message });
});

let embeddedWorkers = [];
let embeddedStatusTimer = null;

function extractWorkerList(mod, arrayKey, singleKey) {
  if (Array.isArray(mod?.[arrayKey])) return mod[arrayKey];
  const single = mod?.[singleKey] || mod?.default;
  return single ? [single] : [];
}

const httpServer = app.listen(PORT, async () => {
  console.log(`🚀 [CORE] Dedicated Independent Server processing core live on port ${PORT}`);
  console.log(`🛡  [SECURITY] Strict CORS, Helmet & Rate Limiting Active`);

  if (process.env.RUN_WORKERS !== 'false') {
    try {
      const [queueMod, cacheMod, outboundMod, inboundMod, abandonedMod, billingSyncMod] =
        await Promise.all([
          import('./config/queue.js'),
          import('./services/cacheService.js'),
          import('./workers/outboundWorker.js'),
          import('./workers/inboundWorker.js'),
          import('./workers/abandonedCartWorker.js'),
          import('./workers/billingSyncWorker.js'),
        ]);

      embeddedWorkers = [
        ...extractWorkerList(outboundMod, 'outboundWorkers', 'outboundWorker'),
        ...extractWorkerList(inboundMod, 'inboundWorkers', 'inboundWorker'),
        ...extractWorkerList(abandonedMod, 'abandonedCartWorkers', 'abandonedCartWorker'),
        ...extractWorkerList(billingSyncMod, 'billingSyncWorkers', 'billingSyncWorker'),
      ].filter((w) => w && typeof w.close === 'function');

      if (typeof billingSyncMod.scheduleBillingSyncJob === 'function') {
        await billingSyncMod.scheduleBillingSyncJob();
      }

      if (typeof cacheMod.flushWhatsAppStatusBatch === 'function') {
        let flushing = false;
        embeddedStatusTimer = setInterval(async () => {
          if (flushing || isApiShuttingDown) return;
          flushing = true;
          try {
            await cacheMod.flushWhatsAppStatusBatch(50);
          } catch (err) {
            console.warn('[WA STATUS FLUSHER WARN]:', err.message);
          } finally {
            flushing = false;
          }
        }, 2000);
        embeddedStatusTimer.unref();
      }

      const queueNames = embeddedWorkers.map((w) => w.name).filter(Boolean);
      console.log(
        `⚙️  [WORKERS] Embedded BullMQ workers active (shards=${queueMod.QUEUE_SHARD_COUNT}): ${queueNames.join(', ')}`
      );
    } catch (err) {
      console.error('🔴 [WORKERS] Failed to start embedded workers:', err.message);
    }
  } else {
    console.log(
      '⚡ [CORE] API-only mode active (RUN_WORKERS=false) — BullMQ handled by dedicated Worker service'
    );
  }
});

let isApiShuttingDown = false;
async function shutdownApi(signal) {
  if (isApiShuttingDown) return;
  isApiShuttingDown = true;
  console.log(`🛑 [CORE] Received ${signal} — closing HTTP server...`);

  if (embeddedStatusTimer) {
    clearInterval(embeddedStatusTimer);
    embeddedStatusTimer = null;
  }

  const forceTimer = setTimeout(() => {
    console.error('⚠️  [CORE] Shutdown timeout reached, forcing exit.');
    process.exit(1);
  }, 20000);
  forceTimer.unref();

  const serverClosed = new Promise((resolve) => httpServer.close(() => resolve()));
  if (typeof httpServer.closeIdleConnections === 'function') {
    httpServer.closeIdleConnections();
  }
  await serverClosed;

  if (embeddedWorkers.length > 0) {
    await Promise.allSettled(embeddedWorkers.map((w) => w.close()));
  }

  try {
    const { closeRedisConnections } = await import('./config/queue.js');
    if (typeof closeRedisConnections === 'function') {
      await closeRedisConnections();
    }
  } catch (e) {}

  clearTimeout(forceTimer);
  process.exit(0);
}

process.on('SIGTERM', () => shutdownApi('SIGTERM'));
process.on('SIGINT', () => shutdownApi('SIGINT'));

