import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, readFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { supabase } from '../config/supabase.js';
import { enqueueOutboundMessage } from '../services/queueService.js';
import { checkAndIncrementMetaUsage } from '../services/usageService.js';
import {
  setConversationAiActiveCache,
  invalidateBotConfigCache,
} from '../services/cacheService.js';


const execFileAsync = promisify(execFile);

// Convert any browser voice recording (Safari m4a, Chrome webm, Firefox ogg) to clean MP3
async function convertAudioToMp3(inputBuffer, inputExt = 'webm') {
  if (!ffmpegPath) {
    throw new Error('ffmpeg binary not available');
  }
  const tempId = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const inputPath = path.join(os.tmpdir(), `grow-in-${tempId}.${inputExt}`);
  const outputPath = path.join(os.tmpdir(), `grow-out-${tempId}.mp3`);

  try {
    await writeFile(inputPath, inputBuffer);
    await execFileAsync(
      ffmpegPath,
      [
        '-y',
        '-i', inputPath,
        '-vn',
        '-acodec', 'libmp3lame',
        '-ar', '44100',
        '-ac', '1',
        '-b:a', '64k',
        '-f', 'mp3',
        outputPath,
      ],
      { timeout: 15000 }
    );
    return await readFile(outputPath);
  } finally {
    await Promise.allSettled([unlink(inputPath), unlink(outputPath)]);
  }
}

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

     // Fetch latest 50 conversations strictly by organization (prevents unbounded payload at scale)
    const { data: conversations, error } = await supabase
      .from('conversations')
      .select(`
        *,
        messages (*)
      `)
      .eq('org_id', orgId)
      .order('updated_at', { ascending: false })
      .limit(50)
      .order('created_at', { ascending: true, referencedTable: 'messages' });


    if (error) throw error;

    const sortedConversations = (conversations || []).map((conv) => ({
      ...conv,
      messages: Array.isArray(conv.messages)
        ? [...conv.messages].sort((a, b) => {
            const ta = a?.created_at ? Date.parse(a.created_at) : 0;
            const tb = b?.created_at ? Date.parse(b.created_at) : 0;
            if (ta !== tb) return ta - tb;
            return String(a?.id || '').localeCompare(String(b?.id || ''));
          })
        : [],
    }));

    const { data: botConfig } = await supabase
      .from('bot_configs')
      .select('is_active')
      .eq('org_id', orgId)
      .limit(1)
      .maybeSingle();

    const storeAiActive = !(botConfig && botConfig.is_active === false);

     return res.status(200).json({
      success: true,
      org_id: orgId,
      data: sortedConversations,
      conversations: sortedConversations,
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

    // 3B. Validate, Transcode to Clean MP3, & Upload Voice Audio (WhatsApp + Meta + Safari Safe)
    if (audioBase64) {
      const cleanMime = String(audioMimeType || 'audio/ogg').split(';')[0].trim().toLowerCase();
      const allowedInputExts = {
        'audio/ogg': 'ogg',
        'audio/opus': 'ogg',
        'audio/mp4': 'm4a',
        'audio/aac': 'aac',
        'audio/x-m4a': 'm4a',
        'audio/mpeg': 'mp3',
        'audio/mp3': 'mp3',
        'audio/webm': 'webm',
        'video/webm': 'webm',
        'audio/wav': 'wav',
      };

      const inputExt = allowedInputExts[cleanMime];
      if (!inputExt) {
        return res.status(400).json({
          success: false,
          error: `Invalid audio format (${cleanMime}). Allowed: OGG, MP4/M4A, MP3, WEBM, WAV.`,
        });
      }

      const base64Clean = String(audioBase64).replace(/^data:[^,]+,/, '');
      const rawBuffer = Buffer.from(base64Clean, 'base64');

      if (rawBuffer.byteLength < 100) {
        return res.status(400).json({
          success: false,
          error: 'Voice recording is empty or too short.',
        });
      }

      if (rawBuffer.byteLength > 10 * 1024 * 1024) {
        return res.status(400).json({
          success: false,
          error: 'Voice message exceeds the maximum 10MB file size limit.',
        });
      }

      let finalBuffer;
      try {
        finalBuffer = await convertAudioToMp3(rawBuffer, inputExt);
      } catch (convErr) {
        console.error('[AUDIO TRANSCODE ERROR]:', convErr.message);
        return res.status(500).json({
          success: false,
          error: 'Failed to process voice recording.',
        });
      }

      if (!finalBuffer || finalBuffer.byteLength < 100) {
        return res.status(400).json({
          success: false,
          error: 'Processed voice recording is empty.',
        });
      }

      const filePath = `${orgId}/outbound/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.mp3`;

      const { error: uploadErr } = await supabase.storage
        .from('chat-media')
        .upload(filePath, finalBuffer, { contentType: 'audio/mpeg', upsert: false });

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

    await setConversationAiActiveCache(orgId, id, ai_active);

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
      let { error: updateErr } = await supabase
        .from('bot_configs')
        .update({ is_active, updated_at: new Date().toISOString() })
        .eq('org_id', orgId);

      if (updateErr && updateErr.message?.includes('updated_at')) {
        ({ error: updateErr } = await supabase
          .from('bot_configs')
          .update({ is_active })
          .eq('org_id', orgId));
      }

      if (updateErr) throw updateErr;
    } else {
      let { error: insertErr } = await supabase
        .from('bot_configs')
        .insert({
          org_id: orgId,
          is_active,
          updated_at: new Date().toISOString()
        });

      if (insertErr && insertErr.message?.includes('updated_at')) {
        ({ error: insertErr } = await supabase
          .from('bot_configs')
          .insert({ org_id: orgId, is_active }));
      }

        if (insertErr) throw insertErr;
    }

    await invalidateBotConfigCache(orgId);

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