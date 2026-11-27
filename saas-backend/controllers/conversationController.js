import crypto from 'node:crypto';
import { supabase } from '../config/supabase.js';
import { enqueueOutboundMessage } from '../services/queueService.js';
import { checkAndIncrementMetaUsage } from '../services/usageService.js';

export const getConversations = async (req, res) => {
  try {
    const orgId = req.orgId || req.user?.org_id;

    if (!orgId) {
      return res.status(200).json({
        success: true,
        data: [],
        conversations: [],
        message: 'No active organization found'
      });
    }

    // Fetch conversations and messages strictly by organization
    const { data: conversations, error } = await supabase
      .from('conversations')
      .select(`
        *,
        messages (*)
      `)
      .eq('org_id', orgId)
      .order('updated_at', { ascending: false });

    if (error) throw error;

    const { data: botConfig } = await supabase
      .from('bot_configs')
      .select('is_active')
      .eq('org_id', orgId)
      .limit(1)
      .maybeSingle();

    const storeAiActive = !(botConfig && botConfig.is_active === false);

    return res.status(200).json({
      success: true,
      data: conversations || [],
      conversations: conversations || [],
      store_ai_active: storeAiActive
    });
  } catch (error) {
    console.error('[UNIFIED INBOX FETCH ERROR]:', error.message);
    return res.status(500).json({
      success: false,
      error: 'Failed to fetch conversations.'
    });
  }
};

// 2. Send Manual Outbound Message (Text / Image / Voice Audio) via BullMQ Queue
export const sendManualMessage = async (req, res) => {
  try {
    const orgId = req.orgId || req.user?.org_id;
    if (!orgId) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Organization ID missing.' });
    }

    const {
      customerPhone,
      messageText = '',
      platform,
      conversationId,
      imageBase64 = null,
      imageMimeType = null,
      audioBase64 = null,
      audioMimeType = null,
    } = req.body;

    const cleanText = typeof messageText === 'string' ? messageText.trim() : '';

    if (!customerPhone || (!cleanText && !imageBase64 && !audioBase64)) {
      return res.status(400).json({
        success: false,
        error: 'Missing recipient or message content (text, image, or voice required).',
      });
    }

    if (imageBase64 && audioBase64) {
      return res.status(400).json({
        success: false,
        error: 'Cannot send image and voice in the same message.',
      });
    }

    if (cleanText.length > 1024) {
      return res.status(400).json({
        success: false,
        error: 'Message/caption cannot exceed 1024 characters.',
      });
    }

    const normalizedPlatform = (platform === 'page' ? 'messenger' : platform || '').toLowerCase();
    if (!['whatsapp', 'messenger', 'instagram'].includes(normalizedPlatform)) {
      return res.status(400).json({
        success: false,
        error: `Unsupported platform: ${platform}`,
      });
    }

    // 0. Verify conversation ownership before uploading media or inserting messages (IDOR protection)
    if (conversationId) {
      const { data: ownedConv } = await supabase
        .from('conversations')
        .select('id')
        .eq('id', conversationId)
        .eq('org_id', orgId)
        .maybeSingle();

      if (!ownedConv) {
        return res.status(404).json({
          success: false,
          error: 'Conversation not found.',
        });
      }
    }

    // 1. Fetch active integration for this org & platform
    const { data: integration } = await supabase
      .from('integrations')
      .select('id, platform, status, is_connected')
      .eq('org_id', orgId)
      .eq('platform', normalizedPlatform)
      .limit(1)
      .maybeSingle();

    if (!integration || integration.is_connected === false || integration.status === 'disconnected') {
      return res.status(404).json({
        success: false,
        error: `No active ${normalizedPlatform} integration found.`,
      });
    }

    // 2. Check 24-Hour Customer Service Window before uploading or saving
    if (conversationId) {
      const { data: lastCustomerMsg } = await supabase
        .from('messages')
        .select('created_at')
        .eq('conversation_id', conversationId)
        .eq('org_id', orgId)
        .eq('sender', 'customer')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (lastCustomerMsg?.created_at) {
        const hoursSinceLastCustomerMsg =
          (Date.now() - new Date(lastCustomerMsg.created_at).getTime()) / (1000 * 60 * 60);
        if (hoursSinceLastCustomerMsg > 24) {
          return res.status(400).json({
            success: false,
            error: '24h window expired: Customer last messaged over 24 hours ago.',
          });
        }
      }
    }

    let uploadedImageUrl = null;
    let uploadedAudioUrl = null;

    // 3A. Validate & Upload Image (JPG, PNG, WEBP, Max 5MB)
    if (imageBase64) {
      const allowedMimes = {
        'image/jpeg': 'jpg',
        'image/jpg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
      };

      const normalizedMime = String(imageMimeType || '').toLowerCase().trim();
      if (!allowedMimes[normalizedMime]) {
        return res.status(400).json({
          success: false,
          error: 'Invalid file type. Only JPG, PNG, and WEBP images are allowed.',
        });
      }

      const base64Clean = String(imageBase64).replace(/^data:image\/\w+;base64,/, '');
      const buffer = Buffer.from(base64Clean, 'base64');

      const isJpeg = buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
      const isPng =
        buffer.length > 4 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47;
      const isWebp =
        buffer.length > 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP';

      if (!isJpeg && !isPng && !isWebp) {
        return res.status(400).json({
          success: false,
          error: 'Security block: File binary signature is not a valid JPG, PNG, or WEBP image.',
        });
      }

      if (buffer.byteLength > 5 * 1024 * 1024) {
        return res.status(400).json({
          success: false,
          error: 'Image exceeds the maximum 5MB file size limit.',
        });
      }

      const ext = isPng ? 'png' : isWebp ? 'webp' : 'jpg';
      const contentType = isPng ? 'image/png' : isWebp ? 'image/webp' : 'image/jpeg';
      const filePath = `${orgId}/outbound/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;

      const { error: uploadErr } = await supabase.storage
        .from('chat-media')
        .upload(filePath, buffer, { contentType, upsert: false });

      if (uploadErr) {
        console.error('[SUPABASE IMAGE UPLOAD ERROR]:', uploadErr.message);
        return res.status(500).json({
          success: false,
          error: 'Image upload failed.',
        });
      }

      const { data: publicData } = supabase.storage.from('chat-media').getPublicUrl(filePath);
      uploadedImageUrl = publicData?.publicUrl || null;

      if (!uploadedImageUrl) {
        return res.status(500).json({
          success: false,
          error: 'Could not generate public URL for uploaded image.',
        });
      }
    }

    // 3B. Validate & Upload Voice Audio (OGG, MP4/M4A, MP3/MPEG, WEBM, Max 10MB)
    if (audioBase64) {
      const cleanMime = String(audioMimeType || 'audio/ogg').split(';')[0].trim().toLowerCase();
      const allowedAudioMimes = {
        'audio/ogg': { ext: 'ogg', contentType: 'audio/ogg' },
        'audio/opus': { ext: 'ogg', contentType: 'audio/ogg' },
        'audio/mp4': { ext: 'm4a', contentType: 'audio/mp4' },
        'audio/aac': { ext: 'm4a', contentType: 'audio/mp4' },
        'audio/x-m4a': { ext: 'm4a', contentType: 'audio/mp4' },
        'audio/mpeg': { ext: 'mp3', contentType: 'audio/mpeg' },
        'audio/mp3': { ext: 'mp3', contentType: 'audio/mpeg' },
        'audio/webm': { ext: 'ogg', contentType: 'audio/ogg' },
        'video/webm': { ext: 'ogg', contentType: 'audio/ogg' },
      };

      const matchedAudio = allowedAudioMimes[cleanMime];
      if (!matchedAudio) {
        return res.status(400).json({
          success: false,
          error: `Invalid audio format (${cleanMime}). Allowed: OGG, MP4/M4A, MP3, WEBM.`,
        });
      }

      const base64Clean = String(audioBase64).replace(/^data:[^;]+(?:;codecs=[^;]+)?;base64,/, '');
      const buffer = Buffer.from(base64Clean, 'base64');

      if (buffer.byteLength < 100) {
        return res.status(400).json({
          success: false,
          error: 'Voice recording is empty or too short.',
        });
      }

      if (buffer.byteLength > 10 * 1024 * 1024) {
        return res.status(400).json({
          success: false,
          error: 'Voice message exceeds the maximum 10MB file size limit.',
        });
      }

      const filePath = `${orgId}/outbound/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${matchedAudio.ext}`;

      const { error: uploadErr } = await supabase.storage
        .from('chat-media')
        .upload(filePath, buffer, { contentType: matchedAudio.contentType, upsert: false });

      if (uploadErr) {
        console.error('[SUPABASE AUDIO UPLOAD ERROR]:', uploadErr.message);
        return res.status(500).json({
          success: false,
          error: 'Voice upload failed.',
        });
      }

      const { data: publicData } = supabase.storage.from('chat-media').getPublicUrl(filePath);
      uploadedAudioUrl = publicData?.publicUrl || null;

      if (!uploadedAudioUrl) {
        return res.status(500).json({
          success: false,
          error: 'Could not generate public URL for uploaded voice message.',
        });
      }
    }

    // 4. Count 1 message = 1 usage credit
    try {
      const usage = await checkAndIncrementMetaUsage(orgId, customerPhone);
      if (!usage.allowed) {
        return res.status(403).json({
          success: false,
          error: `Message limit reached (${usage.reason || 'quota exceeded'}). Please upgrade your plan.`,
        });
      }
    } catch (usageErr) {
      console.warn('[MANUAL SEND USAGE WARN]:', usageErr.message);
    }

    // 5. Insert ONE row into messages table using media_url & media_type
    const mediaUrl = uploadedAudioUrl || uploadedImageUrl || null;
    const mediaType = uploadedAudioUrl ? 'audio' : uploadedImageUrl ? 'image' : 'text';
    const displayContent =
      cleanText || (mediaType === 'audio' ? '[Voice message]' : mediaType === 'image' ? '[Image]' : '');

    let savedMessage = null;

    if (conversationId) {
      const { data: insertedMsg, error: dbError } = await supabase
        .from('messages')
        .insert({
          conversation_id: conversationId,
          org_id: orgId,
          sender: 'agent',
          content: displayContent,
          image_url: uploadedImageUrl,
          media_url: mediaUrl,
          media_type: mediaType,
          status: 'queued',
          created_at: new Date().toISOString(),
        })
        .select()
        .single();

      if (dbError) throw dbError;
      savedMessage = insertedMsg;

      const sidebarLastMessage =
        mediaType === 'audio'
          ? '🎤 Voice message'
          : mediaType === 'image' && cleanText
            ? `📷 ${cleanText}`
            : mediaType === 'image'
              ? '📷 [Image]'
              : cleanText;

      await supabase
        .from('conversations')
        .update({
          last_message: sidebarLastMessage,
          updated_at: new Date().toISOString(),
        })
        .eq('id', conversationId)
        .eq('org_id', orgId);
    }

    // 6. Enqueue via BullMQ outboundWorker with senderType: 'human'
    if (uploadedAudioUrl) {
      const audioPayload =
        normalizedPlatform === 'whatsapp'
          ? {
              type: 'audio',
              audio: { link: uploadedAudioUrl },
            }
          : {
              attachment: {
                type: 'audio',
                payload: { url: uploadedAudioUrl, is_reusable: true },
              },
            };

      await enqueueOutboundMessage({
        platform: normalizedPlatform,
        orgId,
        integrationId: integration.id,
        recipientId: customerPhone,
        messagePayload: audioPayload,
        messageId: savedMessage?.id || null,
        conversationId: conversationId || null,
        senderType: 'human',
        priority: 1,
      });
    } else if (uploadedImageUrl) {
      const imagePayload =
        normalizedPlatform === 'whatsapp'
          ? {
              type: 'image',
              image: {
                link: uploadedImageUrl,
                ...(cleanText ? { caption: cleanText } : {}),
              },
            }
          : {
              attachment: {
                type: 'image',
                payload: { url: uploadedImageUrl, is_reusable: true },
              },
            };

      await enqueueOutboundMessage({
        platform: normalizedPlatform,
        orgId,
        integrationId: integration.id,
        recipientId: customerPhone,
        messagePayload: imagePayload,
        messageId: savedMessage?.id || null,
        conversationId: conversationId || null,
        senderType: 'human',
        priority: 1,
      });

      if (cleanText && (normalizedPlatform === 'messenger' || normalizedPlatform === 'instagram')) {
        await enqueueOutboundMessage({
          platform: normalizedPlatform,
          orgId,
          integrationId: integration.id,
          recipientId: customerPhone,
          messagePayload: { text: cleanText },
          messageId: null,
          conversationId: conversationId || null,
          senderType: 'human',
          priority: 2,
          delay: 400,
        });
      }
    } else {
      const textPayload =
        normalizedPlatform === 'whatsapp'
          ? { type: 'text', text: { body: cleanText } }
          : { text: cleanText };

      await enqueueOutboundMessage({
        platform: normalizedPlatform,
        orgId,
        integrationId: integration.id,
        recipientId: customerPhone,
        messagePayload: textPayload,
        messageId: savedMessage?.id || null,
        conversationId: conversationId || null,
        senderType: 'human',
        priority: 1,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Message queued for delivery!',
      data: savedMessage,
    });
  } catch (error) {
    console.error('[MANUAL SEND ERROR]:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to send message.' });
  }
};

// 3. Toggle AI Active State
export const toggleAiState = async (req, res) => {
  try {
    const orgId = req.orgId || req.user?.org_id;
    if (!orgId) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Organization ID missing.' });
    }

    const { id } = req.params;
    const { ai_active } = req.body;

    if (typeof ai_active !== 'boolean') {
      return res.status(400).json({ success: false, error: 'ai_active boolean is required.' });
    }

    const { data, error } = await supabase
      .from('conversations')
      .update({ ai_active })
      .eq('id', id)
      .eq('org_id', orgId)
      .select();

    if (error) throw error;

    if (!data || data.length === 0) {
      return res.status(404).json({ success: false, error: 'Conversation not found.' });
    }

    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error('[TOGGLE AI ERROR]:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to update AI state.' });
  }
};

// 4. Get Overall Store AI Status (bot_configs.is_active)
export const getStorePauseStatus = async (req, res) => {
  try {
    const orgId = req.orgId || req.user?.org_id;
    if (!orgId) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Organization ID missing.' });
    }

    const { data: botConfig, error } = await supabase
      .from('bot_configs')
      .select('is_active')
      .eq('org_id', orgId)
      .limit(1)
      .maybeSingle();

    if (error) throw error;

    const isStoreActive = !(botConfig && botConfig.is_active === false);
    return res.status(200).json({
      success: true,
      is_active: isStoreActive,
      store_ai_active: isStoreActive
    });
  } catch (error) {
    console.error('[GET STORE PAUSE ERROR]:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch store AI status.' });
  }
};

// 5. Toggle Overall Store AI State (bot_configs.is_active)
export const toggleStorePause = async (req, res) => {
  try {
    const orgId = req.orgId || req.user?.org_id;
    if (!orgId) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Organization ID missing.' });
    }

    const { is_active } = req.body;
    if (typeof is_active !== 'boolean') {
      return res.status(400).json({ success: false, error: 'is_active boolean is required.' });
    }

    const { data: existing } = await supabase
      .from('bot_configs')
      .select('id')
      .eq('org_id', orgId)
      .limit(1)
      .maybeSingle();

    if (existing?.id) {
      const { error: updateErr } = await supabase
        .from('bot_configs')
        .update({ is_active, updated_at: new Date().toISOString() })
        .eq('org_id', orgId);

      if (updateErr) throw updateErr;
    } else {
      const { error: insertErr } = await supabase
        .from('bot_configs')
        .insert({
          org_id: orgId,
          is_active,
          updated_at: new Date().toISOString()
        });

      if (insertErr) throw insertErr;
    }

    return res.status(200).json({
      success: true,
      is_active,
      store_ai_active: is_active
    });
  } catch (error) {
    console.error('[TOGGLE STORE PAUSE ERROR]:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to update store AI state.' });
  }
};