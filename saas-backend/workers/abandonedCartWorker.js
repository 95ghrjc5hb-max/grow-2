import { Worker } from 'bullmq';
import { supabase } from '../config/supabase.js';
import { redisWorkerConnection } from '../config/queue.js';
import { enqueueOutboundMessage } from '../services/queueService.js';
import { generateAbandonedCartMessage } from '../services/aiAgentService.js';

const META_SAFE_WINDOW_MS = 23 * 60 * 60 * 1000; // 23h safety margin inside Meta's 24h window

export const abandonedCartWorker = new Worker(
  'abandoned-cart-followups',
  async (job) => {
    const { orgId, conversationId, platform, integrationId, senderId, scheduledAt } = job.data || {};
    if (!orgId || !conversationId || !platform || !integrationId || !senderId) {
      return { status: 'skipped', reason: 'missing_params' };
    }

    // 1. Check store bot config (must be active + abandoned cart enabled)
    const { data: botConfig } = await supabase
      .from('bot_configs')
      .select('is_active, bot_language, currency_symbol, abandoned_cart_enabled')
      .eq('org_id', orgId)
      .limit(1)
      .maybeSingle();

    if (!botConfig || botConfig.is_active === false || botConfig.abandoned_cart_enabled !== true) {
      return { status: 'skipped', reason: 'disabled_in_config' };
    }

    // 2. Load live conversation state
    const { data: conv } = await supabase
      .from('conversations')
      .select('id, ai_active, draft_order, last_customer_message_at, abandoned_followup_sent_at, updated_at')
      .eq('id', conversationId)
      .eq('org_id', orgId)
      .maybeSingle();

    if (!conv) {
      return { status: 'skipped', reason: 'conversation_not_found' };
    }

    // 3. Respect human takeover & single-reminder anti-spam guard
    if (conv.ai_active === false) {
      return { status: 'skipped', reason: 'human_takeover_active' };
    }
    if (conv.abandoned_followup_sent_at) {
      return { status: 'skipped', reason: 'already_followed_up' };
    }

    // 4. Verify customer hasn't sent a newer message since this job was scheduled
    const lastCustTime = conv.last_customer_message_at
      ? new Date(conv.last_customer_message_at).getTime()
      : null;
    const scheduledTime = scheduledAt ? new Date(scheduledAt).getTime() : null;

    if (lastCustTime && scheduledTime && lastCustTime > scheduledTime + 5000) {
      return { status: 'skipped', reason: 'customer_replied_later' };
    }

    // 5. Strict Meta 24-hour messaging window check
    const windowAnchorMs = lastCustTime || (conv.updated_at ? new Date(conv.updated_at).getTime() : 0);
    if (!windowAnchorMs || Date.now() - windowAnchorMs > META_SAFE_WINDOW_MS) {
      return { status: 'skipped', reason: 'meta_24h_window_expired' };
    }

    // 6. Verify cart is still abandoned (non-empty items in COLLECTING or AWAITING_CONFIRMATION)
    const draft =
      conv.draft_order && typeof conv.draft_order === 'object' && !Array.isArray(conv.draft_order)
        ? conv.draft_order
        : {};
    const items = Array.isArray(draft.items) ? draft.items.filter((it) => it?.product_title) : [];
    const stage = String(draft.stage || '').toUpperCase();

    if (items.length === 0 || (stage !== 'COLLECTING' && stage !== 'AWAITING_CONFIRMATION')) {
      return { status: 'skipped', reason: 'cart_empty_or_completed' };
    }

    // 7. Fetch last 3 messages to mirror the customer's exact language & tone
    const { data: recentMsgs } = await supabase
      .from('messages')
      .select('sender, content')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: false })
      .limit(4);

    const recentHistory = (recentMsgs || []).reverse();
    const currency = botConfig.currency_symbol || '$';

    const reminderText = await generateAbandonedCartMessage({
      items,
      stage,
      subtotal: Number(draft.subtotal || 0) || 0,
      deliveryFee: Number(draft.delivery_fee || 0) || 0,
      grandTotal: Number(draft.grand_total || 0) || 0,
      currency,
      recentHistory,
      botLanguage: botConfig.bot_language || 'auto',
    });

    if (!reminderText || !reminderText.trim()) {
      return { status: 'skipped', reason: 'empty_reminder' };
    }

    const nowIso = new Date().toISOString();

    // Mark follow-up sent FIRST (prevents duplicate sends on retry)
    await supabase
      .from('conversations')
      .update({
        abandoned_followup_sent_at: nowIso,
        last_message: reminderText,
        updated_at: nowIso,
      })
      .eq('id', conversationId)
      .eq('org_id', orgId);

    const { data: savedMsg } = await supabase
      .from('messages')
      .insert({
        conversation_id: conversationId,
        org_id: orgId,
        sender: 'bot',
        content: reminderText,
        status: 'queued',
        created_at: nowIso,
      })
      .select('id')
      .single();

    const payload =
      platform === 'whatsapp'
        ? { type: 'text', text: { body: reminderText } }
        : { text: reminderText };

    await enqueueOutboundMessage({
      platform,
      orgId,
      integrationId,
      recipientId: senderId,
      messagePayload: payload,
      messageId: savedMsg?.id || null,
      conversationId,
      senderType: 'bot',
      isHandoverMessage: false,
      priority: 3,
    });

    console.log(
      `[ABANDONED CART SENT] Org:${orgId} Conv:${conversationId} Platform:${platform} Items:${items.length}`
    );
    return { status: 'sent', conversationId };
  },
  {
    connection: redisWorkerConnection,
    concurrency: 5,
  }
);

abandonedCartWorker.on('failed', (job, err) => {
  console.error(`[ABANDONED CART WORKER FAILED] Job ${job?.id}: ${err.message}`);
});

abandonedCartWorker.on('error', (err) => {
  console.error(`[ABANDONED CART WORKER ERROR] ${err.message}`);
});

async function gracefulShutdown(signal) {
  console.log(`[ABANDONED CART WORKER] Received ${signal}, closing...`);
  try {
    await abandonedCartWorker.close();
  } catch (e) {}
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

export default abandonedCartWorker;