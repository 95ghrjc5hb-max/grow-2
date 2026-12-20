import crypto from "node:crypto";
import { supabase } from "../config/supabase.js";
import { createClient } from "@supabase/supabase-js";
import {
  invalidateBotConfigCache,
  invalidateIntegrationCache,
  cacheGetJson,
  cacheSetJson,
} from "./cacheService.js";

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const ALLOWED_PLATFORMS = new Set(["messenger", "facebook", "instagram", "whatsapp", "shopify"]);
const ALLOWED_ASSIGNABLE_ROLES = new Set(["admin", "member", "agent", "viewer"]);

class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.status = 404;
  }
}

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

class ForbiddenError extends Error {
  constructor(message) {
    super(message);
    this.status = 403;
  }
}

function assertNoError(error, context) {
  if (error) {
    console.error(`[SETTINGS SERVICE ERROR] ${context}:`, error.message);
    const err = new Error(context);
    err.status = 500;
    throw err;
  }
}

function assertSafeId(id, label = "workspaceId") {
  const clean = String(id || "").trim();
  if (!SAFE_ID_REGEX.test(clean)) {
    throw new ValidationError(`Invalid ${label}.`);
  }
  return clean;
}

// Strict SSRF protection for Slack / Discord webhook URLs
function validateWebhookUrl(channel, rawUrl) {
  if (!rawUrl || !String(rawUrl).trim()) return "";

  const urlStr = String(rawUrl).trim();
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new ValidationError(`Invalid ${channel} webhook URL.`);
  }

  if (parsed.protocol !== "https:") {
    throw new ValidationError(`${channel} webhook URL must use HTTPS.`);
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError(`${channel} webhook URL cannot contain credentials.`);
  }

  const host = parsed.hostname.toLowerCase();
  if (channel === "slack") {
    const validSlackHost = host === "hooks.slack.com" || host === "hooks.slack-gov.com";
    if (!validSlackHost || !parsed.pathname.startsWith("/services/")) {
      throw new ValidationError("Slack webhook URL must start with https://hooks.slack.com/services/");
    }
  } else if (channel === "discord") {
    const validDiscordHost =
      host === "discord.com" ||
      host === "discordapp.com" ||
      host === "canary.discord.com" ||
      host === "ptb.discord.com";
    if (!validDiscordHost || !parsed.pathname.startsWith("/api/webhooks/")) {
      throw new ValidationError("Discord webhook URL must start with https://discord.com/api/webhooks/");
    }
  } else {
    throw new ValidationError("Unsupported webhook channel.");
  }

  return parsed.toString();
}

const getUserSupabase = (userToken) => {
  if (!userToken) throw new ValidationError("Missing user token for database request.");

  const url = process.env.SUPABASE_URL || supabase.supabaseUrl;
  const key = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_KEY || supabase.supabaseKey;

  return createClient(url, key, {
    global: { headers: { Authorization: `Bearer ${userToken}` } },
    auth: { persistSession: false, autoRefreshToken: false }
  });
};

// Verify that actor is owner/admin before allowing team management mutations
async function assertCanManageTeam(workspaceId, actorUserId) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  if (!actorUserId) throw new ForbiddenError("Unauthorized.");

  const { data: member } = await supabase
    .from("organization_members")
    .select("role")
    .eq("org_id", safeOrgId)
    .eq("user_id", actorUserId)
    .maybeSingle();

  if (member?.role) {
    const role = String(member.role).toLowerCase();
    if (role !== "owner" && role !== "admin") {
      throw new ForbiddenError("Only workspace owners and admins can manage team members.");
    }
    return role;
  }

  // Legacy single-owner fallback ONLY if organization_members has zero rows for this org
  const { count } = await supabase
    .from("organization_members")
    .select("id", { count: "exact", head: true })
    .eq("org_id", safeOrgId);

  if (!count) {
    const { data: profile } = await supabase
      .from("profiles")
      .select("org_id, role")
      .eq("id", actorUserId)
      .maybeSingle();

    if (profile?.org_id === safeOrgId && String(profile.role || "").toLowerCase() === "owner") {
      return "owner";
    }
  }

  throw new ForbiddenError("Only workspace owners and admins can manage team members.");
}

// ---------------------------------------------------------------------------
// General Profile
// ---------------------------------------------------------------------------

async function getProfile(userId, userToken) {
  const userSupabase = getUserSupabase(userToken);
  let { data, error } = await userSupabase
    .from("profiles")
    .select("*")
    .eq("id", userId)
    .maybeSingle();

  assertNoError(error, "Failed to load profile");

  if (!data) {
    let fallbackEmail = "";
    let fallbackName = "New User";
    let fallbackAvatar = null;

    try {
      const { data: authUser } = await supabase.auth.admin.getUserById(userId);
      if (authUser?.user) {
        fallbackEmail = authUser.user.email || "";
        fallbackName =
          authUser.user.user_metadata?.full_name ||
          authUser.user.user_metadata?.name ||
          (authUser.user.email ? authUser.user.email.split("@")[0] : "New User");
        fallbackAvatar = authUser.user.user_metadata?.avatar_url || null;
      }
    } catch (adminErr) {
      console.warn("Supabase admin fallback failed:", adminErr.message);
    }

    const { data: createdProfile, error: createError } = await supabase
      .from("profiles")
      .upsert(
        {
          id: userId,
          full_name: fallbackName,
          email: fallbackEmail,
          avatar_url: fallbackAvatar,
          role: "owner"
        },
        { onConflict: "id" }
      )
      .select("*")
      .single();

    if (!createError && createdProfile) {
      data = createdProfile;
    }
  }

  return {
    id: userId,
    fullName: data?.full_name || "New User",
    email: data?.email || "",
    phone: data?.phone,
    role: data?.role || "owner",
    twoFactorEnabled: data?.two_factor_enabled || false
  };
}

async function updateProfile(userId, workspaceId, { fullName, email, phone }) {
  const patch = { id: userId };
  if (fullName !== undefined) patch.full_name = String(fullName).trim();
  if (email !== undefined) patch.email = String(email).trim();
  if (phone !== undefined) patch.phone = String(phone).trim();

  const { data, error } = await supabase
    .from("profiles")
    .upsert(patch, { onConflict: "id" })
    .select("*")
    .maybeSingle();

  assertNoError(error, "Failed to update profile");

  return {
    id: data?.id || userId,
    fullName: data?.full_name,
    email: data?.email,
    phone: data?.phone,
    role: data?.role || "owner",
    twoFactorEnabled: data?.two_factor_enabled || false
  };
}

async function changePassword(userId, currentPassword, newPassword) {
  if (typeof newPassword !== "string" || newPassword.length < 8) {
    throw new ValidationError("New password must be at least 8 characters long.");
  }

  const { data: profile, error: profileError } = await supabase
    .from("profiles")
    .select("email")
    .eq("id", userId)
    .maybeSingle();

  assertNoError(profileError, "Failed to load profile for password change");

  let userEmail = profile?.email;
  if (!userEmail) {
    const { data: authUser } = await supabase.auth.admin.getUserById(userId);
    userEmail = authUser?.user?.email;
  }

  if (!userEmail) {
    throw new ValidationError("Email not found for this profile. Please update your email first.");
  }

  // Ephemeral client so signInWithPassword never mutates the global admin supabase instance
  const url = process.env.SUPABASE_URL || supabase.supabaseUrl;
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_KEY;
  const ephemeralClient = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  const { error: verifyError } = await ephemeralClient.auth.signInWithPassword({
    email: userEmail,
    password: currentPassword
  });

  if (verifyError) throw new ValidationError("Current password is incorrect.");

  const { error: updateError } = await supabase.auth.admin.updateUserById(userId, {
    password: newPassword
  });

  assertNoError(updateError, "Failed to update password");
}

async function setTwoFactorEnabled(userId, workspaceId, enabled) {
  const { error } = await supabase
    .from("profiles")
    .upsert({ id: userId, two_factor_enabled: Boolean(enabled) }, { onConflict: "id" });

  assertNoError(error, "Failed to update two-factor setting");
}

async function listSessions(userId, userToken) {
  const userSupabase = getUserSupabase(userToken);
  const { data, error } = await userSupabase
    .from("user_sessions")
    .select("id, browser, os, device_type, location, last_active_at, is_current")
    .eq("user_id", userId)
    .order("last_active_at", { ascending: false });

  assertNoError(error, "Failed to load sessions");
  return (data ?? []).map((s) => ({
    id: s.id,
    browser: s.browser,
    os: s.os,
    deviceType: s.device_type,
    location: s.location,
    lastActiveAt: s.last_active_at,
    isCurrent: s.is_current
  }));
}

async function revokeSession(userId, sessionId) {
  const { data, error } = await supabase
    .from("user_sessions")
    .delete()
    .eq("id", sessionId)
    .eq("user_id", userId)
    .select("id")
    .maybeSingle();

  assertNoError(error, "Failed to revoke session");
  if (!data) throw new NotFoundError("Session not found");
}

async function deleteAccount(userId, passedOrgId) {
  let targetOrgId = passedOrgId;

  if (!targetOrgId) {
    const { data: member } = await supabase
      .from("organization_members")
      .select("org_id")
      .eq("user_id", userId)
      .maybeSingle();
    if (member?.org_id) targetOrgId = member.org_id;
  }

  // Fail-closed ownership verification before wiping any organization data
  if (targetOrgId) {
    const safeOrgId = assertSafeId(targetOrgId, "orgId");
    const { data: orgMembers, error: memErr } = await supabase
      .from("organization_members")
      .select("user_id, role")
      .eq("org_id", safeOrgId);

    assertNoError(memErr, "Failed to verify organization membership");

    const members = orgMembers || [];
    const callerMember = members.find((m) => m.user_id === userId);

    let isOwner = false;
    if (callerMember) {
      isOwner = String(callerMember.role || "").toLowerCase() === "owner";
    } else if (members.length === 0) {
      // Legacy fallback ONLY when org has zero rows in organization_members
      const { data: callerProfile } = await supabase
        .from("profiles")
        .select("org_id, role")
        .eq("id", userId)
        .maybeSingle();

      isOwner =
        callerProfile?.org_id === safeOrgId &&
        String(callerProfile?.role || "").toLowerCase() === "owner";
    }

    if (isOwner) {
      await supabase.from("webhook_logs").delete().eq("workspace_id", safeOrgId);

      const { data: convs } = await supabase
        .from("conversations")
        .select("id")
        .eq("org_id", safeOrgId);

      if (convs && convs.length > 0) {
        const convIds = convs.map((c) => c.id);
        await supabase.from("messages").delete().in("conversation_id", convIds);
      }
      await supabase.from("conversations").delete().eq("org_id", safeOrgId);

      await supabase.from("orders").delete().eq("org_id", safeOrgId);
      await supabase.from("products").delete().eq("org_id", safeOrgId);
      await supabase.from("integrations").delete().eq("org_id", safeOrgId);
      await supabase.from("bot_configs").delete().eq("org_id", safeOrgId);
      await supabase.from("escalation_rules").delete().eq("org_id", safeOrgId);
      await supabase.from("api_keys").delete().eq("org_id", safeOrgId);
      await supabase.from("notification_settings").delete().eq("org_id", safeOrgId);
      await supabase.from("invoices").delete().eq("org_id", safeOrgId);
      await supabase.from("billing_accounts").delete().eq("org_id", safeOrgId);
      await supabase.from("organization_members").delete().eq("org_id", safeOrgId);
      await supabase.from("organizations").delete().eq("id", safeOrgId);
    } else if (callerMember) {
      // Non-owner team member: remove only their own membership, keep organization intact
      await supabase
        .from("organization_members")
        .delete()
        .eq("org_id", safeOrgId)
        .eq("user_id", userId);
    }
  }

  await supabase.from("user_sessions").delete().eq("user_id", userId);
  await supabase.from("profiles").delete().eq("id", userId);

  if (supabase.auth?.admin) {
    try {
      await supabase.auth.admin.deleteUser(userId);
    } catch (authErr) {
      console.warn("[AUTH ADMIN DELETE ERROR]:", authErr.message);
    }
  }

  return { success: true };
}

// ---------------------------------------------------------------------------
// Store & Workspace
// ---------------------------------------------------------------------------

async function getWorkspace(workspaceId) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  const { data, error } = await supabase
    .from("organizations")
    .select("*")
    .eq("id", safeOrgId)
    .maybeSingle();

  assertNoError(error, "Failed to load workspace");

  return {
    id: data?.id || safeOrgId,
    name: data?.name || "My Workspace",
    timezone: data?.timezone || "UTC",
    currency: data?.currency || "BDT",
    supportEmail: data?.support_email || ""
  };
}

async function updateWorkspace(workspaceId, { name, timezone, currency, supportEmail }) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  const patch = { id: safeOrgId };
  if (name !== undefined) patch.name = String(name).trim();
  if (timezone !== undefined) patch.timezone = String(timezone).trim();
  if (currency !== undefined) patch.currency = String(currency).trim();
  if (supportEmail !== undefined) patch.support_email = String(supportEmail).trim();

  const { data, error } = await supabase
    .from("organizations")
    .upsert(patch, { onConflict: "id" })
    .select("*")
    .maybeSingle();

  assertNoError(error, "Failed to update workspace");
  return {
    id: data?.id || safeOrgId,
    name: data?.name,
    timezone: data?.timezone,
    currency: data?.currency,
    supportEmail: data?.support_email
  };
}

async function getStoreConnection(workspaceId) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  const { data, error } = await supabase
    .from("integrations")
    .select("page_id, status, is_connected, credentials")
    .eq("platform", "shopify")
    .eq("org_id", safeOrgId)
    .maybeSingle();

  if (error || !data || data.status === "disconnected" || data.is_connected === false) return null;

  const domain =
    data.page_id ||
    data.credentials?.shop_domain ||
    data.credentials?.shop ||
    "Shopify Store";

  return {
    status: "connected",
    provider: "Shopify",
    domain,
    planName: "Active"
  };
}

// ---------------------------------------------------------------------------
// AI Agent Guardrails
// ---------------------------------------------------------------------------

async function getAIAgentConfig(workspaceId) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  const { data, error } = await supabase
    .from("bot_configs")
    .select("*")
    .eq("org_id", safeOrgId)
    .maybeSingle();

  assertNoError(error, "Failed to load AI config");

  const result = {
    model: data?.model_name || "llama-3.1-8b-instant",
    persona: data?.persona || "Grow AI Assistant",
    systemPrompt: data?.system_prompt || "",
    restrictedTopics: data?.restricted_topics || [],
    confidenceThreshold: data?.confidence_threshold ?? 0.8
  };

  if (data && Object.prototype.hasOwnProperty.call(data, "order_capture_fields")) {
    result.orderCaptureFields = data.order_capture_fields ?? [];
    result.order_capture_fields = data.order_capture_fields ?? [];
  }

  return result;
}

async function updateAIAgentConfig(workspaceId, payload = {}) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");

  const confidence =
    payload.confidenceThreshold !== undefined
      ? Math.min(1, Math.max(0, Number(payload.confidenceThreshold)))
      : 0.8;

  const updateRow = {
    org_id: safeOrgId,
    model_name: payload.model,
    system_prompt: payload.systemPrompt,
    persona: payload.persona,
    restricted_topics: Array.isArray(payload.restrictedTopics) ? payload.restrictedTopics : [],
    confidence_threshold: Number.isNaN(confidence) ? 0.8 : confidence
  };

  const incomingCaptureFields = payload.orderCaptureFields ?? payload.order_capture_fields;
  if (incomingCaptureFields !== undefined) {
    updateRow.order_capture_fields = incomingCaptureFields;
  }

  const { data: existingBot } = await supabase
    .from("bot_configs")
    .select("id")
    .eq("org_id", safeOrgId)
    .maybeSingle();

  const { error } = existingBot?.id
    ? await supabase.from("bot_configs").update(updateRow).eq("id", existingBot.id)
    : await supabase.from("bot_configs").insert(updateRow);

  assertNoError(error, "Failed to update AI agent config");
  await invalidateBotConfigCache(safeOrgId);

  const response = {

    model: updateRow.model_name,
    persona: updateRow.persona,
    systemPrompt: updateRow.system_prompt,
    restrictedTopics: updateRow.restricted_topics,
    confidenceThreshold: updateRow.confidence_threshold
  };

  if (incomingCaptureFields !== undefined) {
    response.orderCaptureFields = incomingCaptureFields;
    response.order_capture_fields = incomingCaptureFields;
  }

  return response;
}

async function getAvailableModels() {
  return [
    { id: "llama-3.1-8b-instant", label: "Llama 3.1 8B (Fast)" },
    { id: "llama-3.1-70b-versatile", label: "Llama 3.1 70B (Smart)" }
  ];
}

// ---------------------------------------------------------------------------
// Team & Escalations
// ---------------------------------------------------------------------------

async function listTeamMembers(workspaceId) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  const { data, error } = await supabase
    .from("organization_members")
    .select("id, email, full_name, role, status")
    .eq("org_id", safeOrgId);

  assertNoError(error, "Failed to load team members");
  return (data ?? []).map((m) => ({
    id: m.id,
    email: m.email || "",
    fullName: m.full_name || "",
    role: m.role || "member",
    status: m.status || "active"
  }));
}

async function inviteTeamMember(workspaceId, actorUserId, { email, role }) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  await assertCanManageTeam(safeOrgId, actorUserId);

  const cleanEmail = String(email || "").trim().toLowerCase();
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new ValidationError("Valid email address is required.");
  }

  const normalizedRole = String(role || "member").trim().toLowerCase();
  if (!ALLOWED_ASSIGNABLE_ROLES.has(normalizedRole)) {
    throw new ValidationError("Invalid role. Allowed roles: admin, member, agent, viewer.");
  }

  const { data, error } = await supabase
    .from("organization_members")
    .insert({
      org_id: safeOrgId,
      email: cleanEmail,
      role: normalizedRole,
      full_name: "Pending Member",
      status: "pending"
    })
    .select("id, email, full_name, role, status")
    .single();

  assertNoError(error, "Failed to invite team member");
  return {
    id: data?.id,
    email: data?.email,
    fullName: data?.full_name,
    role: data?.role,
    status: data?.status
  };
}

async function updateTeamMember(workspaceId, actorUserId, memberId, { role }) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  await assertCanManageTeam(safeOrgId, actorUserId);

  const normalizedRole = String(role || "").trim().toLowerCase();
  if (!ALLOWED_ASSIGNABLE_ROLES.has(normalizedRole)) {
    throw new ValidationError("Invalid role. Allowed roles: admin, member, agent, viewer.");
  }

  const { data: target } = await supabase
    .from("organization_members")
    .select("id, role, user_id")
    .eq("id", memberId)
    .eq("org_id", safeOrgId)
    .maybeSingle();

  if (!target) throw new NotFoundError("Team member not found.");
  if (String(target.role || "").toLowerCase() === "owner") {
    throw new ForbiddenError("Workspace owner role cannot be modified.");
  }

  const { data, error } = await supabase
    .from("organization_members")
    .update({ role: normalizedRole })
    .eq("id", memberId)
    .eq("org_id", safeOrgId)
    .select("id, email, full_name, role, status")
    .maybeSingle();

  assertNoError(error, "Failed to update team member");
  return {
    id: data?.id,
    email: data?.email,
    fullName: data?.full_name,
    role: data?.role,
    status: data?.status
  };
}

async function removeTeamMember(workspaceId, actorUserId, memberId) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  await assertCanManageTeam(safeOrgId, actorUserId);

  const { data: target } = await supabase
    .from("organization_members")
    .select("id, role, user_id")
    .eq("id", memberId)
    .eq("org_id", safeOrgId)
    .maybeSingle();

  if (!target) throw new NotFoundError("Team member not found.");
  if (String(target.role || "").toLowerCase() === "owner") {
    throw new ForbiddenError("Workspace owner cannot be removed.");
  }
  if (target.user_id && target.user_id === actorUserId) {
    throw new ValidationError("You cannot remove yourself from the workspace.");
  }

  const { error } = await supabase
    .from("organization_members")
    .delete()
    .eq("id", memberId)
    .eq("org_id", safeOrgId);

  assertNoError(error, "Failed to remove team member");
}

async function getEscalationRules(workspaceId) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  const { data, error } = await supabase
    .from("escalation_rules")
    .select("*")
    .eq("workspace_id", safeOrgId)
    .maybeSingle();

  assertNoError(error, "Failed to load escalation rules");

  return {
    workingHours: data?.working_hours || {
      start: "09:00",
      end: "17:00",
      days: ["Mon", "Tue", "Wed", "Thu", "Fri"]
    },
    handoverOnLowConfidence: data?.handover_on_low_confidence ?? true,
    handoverOnNegativeSentiment: data?.handover_on_negative_sentiment ?? true,
    handoverOnRefundRequest: data?.handover_on_refund_request ?? true,
    maxRepliesBeforeHandover: data?.max_replies_before_handover ?? 5
  };
}

async function updateEscalationRules(workspaceId, payload = {}) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  const row = {
    org_id: safeOrgId,
    workspace_id: safeOrgId,
    working_hours: payload.working_hours ?? payload.workingHours,
    handover_on_low_confidence:
      payload.handover_on_low_confidence ?? payload.handoverOnLowConfidence,
    handover_on_negative_sentiment:
      payload.handover_on_negative_sentiment ?? payload.handoverOnNegativeSentiment,
    handover_on_refund_request:
      payload.handover_on_refund_request ?? payload.handoverOnRefundRequest,
    max_replies_before_handover:
      payload.max_replies_before_handover ?? payload.maxRepliesBeforeHandover
  };

  const { data: existingRule } = await supabase
    .from("escalation_rules")
    .select("id")
    .or(`org_id.eq.${safeOrgId},workspace_id.eq.${safeOrgId}`)
    .maybeSingle();

  const { error } = existingRule?.id
    ? await supabase.from("escalation_rules").update(row).eq("id", existingRule.id)
    : await supabase.from("escalation_rules").insert(row);

  assertNoError(error, "Failed to update escalation rules");
  return payload;
}

// ---------------------------------------------------------------------------
// Integrations & Channels (Never loads access_token into RAM)
// ---------------------------------------------------------------------------

async function listIntegrations(workspaceId) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  const { data, error } = await supabase
    .from("integrations")
    .select("platform, page_id, status, is_connected, credentials")
    .eq("org_id", safeOrgId);

  if (error || !data) return [];

  return data.map((i) => ({
    provider: i.platform,
    status: i.status === "connected" && i.is_connected !== false ? "connected" : "disconnected",
    connectedAccount:
      i.credentials?.displayPhoneNumber ||
      i.credentials?.shop_domain ||
      i.page_id ||
      "Connected Account"
  }));
}

async function connectIntegration(workspaceId, provider) {
  return { authUrl: null };
}

async function disconnectIntegration(workspaceId, provider) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  const cleanProvider = String(provider || "").trim().toLowerCase();
  if (!ALLOWED_PLATFORMS.has(cleanProvider)) {
    throw new ValidationError("Invalid integration provider.");
  }

   const { data: existing, error: fetchErr } = await supabase
    .from("integrations")
    .select("id, page_id, credentials")
    .eq("platform", cleanProvider)
    .eq("org_id", safeOrgId)
    .maybeSingle();


  assertNoError(fetchErr, "Failed to locate integration");

  if (existing) {
    const cleaned = existing.credentials ? { ...existing.credentials } : {};
    delete cleaned.apiKey;
    delete cleaned.access_token;
    delete cleaned.accessToken;

    const { error } = await supabase
      .from("integrations")
      .update({
        status: "disconnected",
        is_connected: false,
        access_token: null,
        credentials: cleaned,
        updated_at: new Date()
      })
      .eq("id", existing.id);

     assertNoError(error, "Failed to disconnect integration");
    await invalidateIntegrationCache(safeOrgId, existing.id, cleanProvider, [
      existing.page_id,
      existing.credentials?.phoneNumberId,
      existing.credentials?.phone_number_id,
      existing.credentials?.ig_user_id,
      existing.credentials?.shop_domain,
    ]);
  }

  return null;

}

// ---------------------------------------------------------------------------
// Notifications (SSRF-Protected Slack & Discord Webhooks)
// ---------------------------------------------------------------------------

async function resolveTenantOrgId(workspaceId) {
  if (!workspaceId) return null;
  const safeId = assertSafeId(workspaceId, "workspaceId");

  const { data: member } = await supabase
    .from("organization_members")
    .select("org_id")
    .or(`org_id.eq.${safeId},user_id.eq.${safeId}`)
    .limit(1)
    .maybeSingle();

  return member?.org_id || safeId;
}

function normalizeNotificationChannel(raw = {}) {
  const orderUpdateEnabled = Boolean(
    raw?.notifyOnOrderUpdate ?? raw?.notifyOnOrderStatus ?? false
  );
  return {
    webhookUrl: raw?.webhookUrl || "",
    notifyOnHandover: Boolean(raw?.notifyOnHandover),
    notifyOnOrderUpdate: orderUpdateEnabled,
    notifyOnOrderStatus: orderUpdateEnabled
  };
}

async function getNotificationSettings(workspaceId) {
  const targetId = await resolveTenantOrgId(workspaceId);
  if (!targetId) return null;

  const { data, error } = await supabase
    .from("notification_settings")
    .select("slack, discord")
    .or(`org_id.eq.${targetId},workspace_id.eq.${targetId}`)
    .maybeSingle();

  assertNoError(error, "Failed to load notification settings");

  return {
    slack: normalizeNotificationChannel(data?.slack),
    discord: normalizeNotificationChannel(data?.discord)
  };
}

async function updateNotificationSettings(workspaceId, payload = {}) {
  const targetId = await resolveTenantOrgId(workspaceId);
  if (!targetId) throw new ValidationError("Tenant Organization ID could not be resolved.");

  const slackOrderUpdate = Boolean(
    payload.slack?.notifyOnOrderUpdate ?? payload.slack?.notifyOnOrderStatus ?? false
  );
  const discordOrderUpdate = Boolean(
    payload.discord?.notifyOnOrderUpdate ?? payload.discord?.notifyOnOrderStatus ?? false
  );

  const cleanSlack = {
    webhookUrl: validateWebhookUrl("slack", payload.slack?.webhookUrl),
    notifyOnHandover: Boolean(payload.slack?.notifyOnHandover),
    notifyOnOrderUpdate: slackOrderUpdate,
    notifyOnOrderStatus: slackOrderUpdate
  };

  const cleanDiscord = {
    webhookUrl: validateWebhookUrl("discord", payload.discord?.webhookUrl),
    notifyOnHandover: Boolean(payload.discord?.notifyOnHandover),
    notifyOnOrderUpdate: discordOrderUpdate,
    notifyOnOrderStatus: discordOrderUpdate
  };

  const { data: existing, error: checkError } = await supabase
    .from("notification_settings")
    .select("id")
    .or(`org_id.eq.${targetId},workspace_id.eq.${targetId}`)
    .maybeSingle();

  assertNoError(checkError, "Failed to check existing notification settings");

  let result;
  if (existing?.id) {
    result = await supabase
      .from("notification_settings")
      .update({
        org_id: targetId,
        workspace_id: targetId,
        slack: cleanSlack,
        discord: cleanDiscord
      })
      .eq("id", existing.id)
      .select("slack, discord")
      .maybeSingle();
  } else {
    result = await supabase
      .from("notification_settings")
      .insert({
        org_id: targetId,
        workspace_id: targetId,
        slack: cleanSlack,
        discord: cleanDiscord
      })
      .select("slack, discord")
      .single();
  }

  assertNoError(result.error, "Failed to update notification settings");
  return {
    slack: result.data?.slack || cleanSlack,
    discord: result.data?.discord || cleanDiscord
  };
}

async function sendTestWebhook(workspaceId, channel) {
  const settingsRow = await getNotificationSettings(workspaceId);
  const rawUrl = settingsRow?.[channel]?.webhookUrl;
  if (!rawUrl) throw new ValidationError(`No ${channel} webhook URL configured.`);

  // Re-validate immediately before fetch (prevents SSRF even from legacy DB rows)
  const safeUrl = validateWebhookUrl(channel, rawUrl);

  const body =
    channel === "slack"
      ? { text: "✅ Test alert from Grow — your Slack webhook is working." }
      : { content: "✅ Test alert from Grow — your Discord webhook is working." };

  const response = await fetch(safeUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(8000)
  });

  if (!response.ok) {
    throw new ValidationError(`Webhook responded with status ${response.status}.`);
  }
}
async function sendOrderStatusNotification(workspaceId, { order, previousStatus, newStatus } = {}) {
  try {
    const settingsRow = await getNotificationSettings(workspaceId);
    if (!settingsRow) return;

    const orderRef =
      order?.order_id || order?.order_number || (order?.id ? `#${String(order.id).slice(0, 8)}` : "Unknown");
    const customerName = order?.customer_name || order?.customer || order?.customerName || "Customer";
    const customerPhone = order?.customer_phone || order?.customerPhone || "";
    const statusLine =
      previousStatus && previousStatus !== newStatus
        ? `${previousStatus} → ${newStatus}`
        : `${newStatus || order?.status || "Updated"}`;

    const details = [
      `Order: ${orderRef}`,
      `Customer: ${customerName}${customerPhone ? ` (${customerPhone})` : ""}`,
      `Status: ${statusLine}`
    ].join("\n");

    const tasks = [];

    for (const channel of ["slack", "discord"]) {
      const cfg = settingsRow[channel];
      const enabled = Boolean(cfg?.notifyOnOrderUpdate ?? cfg?.notifyOnOrderStatus);
      if (!enabled || !cfg?.webhookUrl) continue;

      let safeUrl;
      try {
        safeUrl = validateWebhookUrl(channel, cfg.webhookUrl);
      } catch (urlErr) {
        console.warn(`[ORDER NOTIFY SKIP] Invalid ${channel} URL:`, urlErr.message);
        continue;
      }

      const body =
        channel === "slack"
          ? { text: `📦 *Order Status Updated*\n${details}` }
          : { content: `📦 **Order Status Updated**\n${details}` };

      tasks.push(
        fetch(safeUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(8000)
        }).then((res) => {
          if (!res.ok) {
            console.warn(`[ORDER NOTIFY WARN] ${channel} responded with status ${res.status}`);
          }
        })
      );
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  } catch (err) {
    console.error("[ORDER NOTIFY ERROR]:", err.message);
  }
}
// ---------------------------------------------------------------------------
// API Keys & Webhook Logs
// ---------------------------------------------------------------------------

function generateApiKey() {
  const secret = `sk_live_${crypto.randomBytes(24).toString("hex")}`;
  const hash = crypto.createHash("sha256").update(secret).digest("hex");
  return { secret, hash, prefix: secret.slice(0, 11), lastFour: secret.slice(-4) };
}

async function listApiKeys(workspaceId) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  const { data, error } = await supabase
    .from("api_keys")
    .select("id, label, key_prefix, key_last_four, created_at, last_used_at")
    .or(`org_id.eq.${safeOrgId},workspace_id.eq.${safeOrgId}`)
    .order("created_at", { ascending: false });

  assertNoError(error, "Failed to load API keys");
  return (data ?? []).map((k) => ({
    id: k.id,
    label: k.label,
    prefix: k.key_prefix,
    lastFour: k.key_last_four,
    createdAt: k.created_at,
    lastUsedAt: k.last_used_at
  }));
}

async function createApiKey(workspaceId, label) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  if (!label || !String(label).trim()) throw new ValidationError("label is required");

  const { secret, hash, prefix, lastFour } = generateApiKey();

  const { data, error } = await supabase
    .from("api_keys")
    .insert({
      org_id: safeOrgId,
      workspace_id: safeOrgId,
      label: String(label).trim().slice(0, 80),
      key_hash: hash,
      key_prefix: prefix,
      key_last_four: lastFour
    })
    .select("id, label, created_at")
    .single();

  assertNoError(error, "Failed to create API key");
  return { id: data.id, label: data.label, createdAt: data.created_at, secret, prefix, lastFour };
}

async function revokeApiKey(workspaceId, keyId) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  const { error } = await supabase
    .from("api_keys")
    .delete()
    .eq("id", keyId)
    .or(`org_id.eq.${safeOrgId},workspace_id.eq.${safeOrgId}`)
    .select("id")
    .maybeSingle();

  assertNoError(error, "Failed to revoke API key");
}

async function getWebhookLogs(workspaceId, { limit = 20, cursor } = {}) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  let query = supabase
    .from("webhook_logs")
    .select("id, event, endpoint, success, status_code, created_at")
    .eq("workspace_id", safeOrgId)
    .order("created_at", { ascending: false })
    .limit(Math.min(Math.max(Number(limit) || 20, 1), 100));

  if (cursor) query = query.lt("created_at", cursor);

  const { data, error } = await query;
  assertNoError(error, "Failed to load webhook logs");

  return (data ?? []).map((l) => ({
    id: l.id,
    event: l.event,
    endpoint: l.endpoint,
    success: l.success,
    statusCode: l.status_code,
    createdAt: l.created_at
  }));
}

// ---------------------------------------------------------------------------
// Billing & Usage
// ---------------------------------------------------------------------------

async function getBillingUsage(workspaceId) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");

  let { data: billing } = await supabase
    .from("billing_accounts")
    .select("*")
    .or(`org_id.eq.${safeOrgId},workspace_id.eq.${safeOrgId}`)
    .maybeSingle();

  if (!billing) {
    const { data: newBilling, error: insertError } = await supabase
      .from("billing_accounts")
      .insert({
        org_id: safeOrgId,
        workspace_id: safeOrgId,
        meta_plan: "Grow Free",
        meta_status: "active",
        meta_customers_limit: 10,
        meta_customers_used: 0,
        shopify_plan: "Grow Free",
        shopify_status: "active",
        shopify_messages_limit: 100,
        shopify_messages_used: 0
      })
      .select()
      .single();

    if (!insertError) {
      billing = newBilling;
    }
  }

  const statsCacheKey = `cache:billing_stats:${safeOrgId}`;
  let chatStats = await cacheGetJson(statsCacheKey);
  if (!chatStats) {
    const [{ count: activeChats }, { count: usedChats }] = await Promise.all([
      supabase
        .from("conversations")
        .select("id", { count: "exact", head: true })
        .eq("org_id", safeOrgId)
        .eq("status", "open"),
      supabase
        .from("conversations")
        .select("id", { count: "exact", head: true })
        .eq("org_id", safeOrgId)
    ]);
    chatStats = { activeChats: activeChats || 0, chatsThisMonth: usedChats || 0 };
    await cacheSetJson(statsCacheKey, chatStats, 60);
  }

  return {
    org_id: safeOrgId,
    meta_plan: billing?.meta_plan || "Grow Free",

    meta_status: billing?.meta_status || "active",
    meta_customers_limit: billing?.meta_customers_limit ?? 10,
    meta_customers_used: billing?.meta_customers_used ?? 0,
    meta_renews_at: billing?.meta_renews_at || null,
    has_meta_subscription: Boolean(
      billing?.meta_subscription_id && String(billing.meta_subscription_id).trim()
    ),
    billing_cycle_start: billing?.billing_cycle_start || null,

    shopify_plan: billing?.shopify_plan || "Grow Free",
    shopify_status: billing?.shopify_status || "active",
    shopify_messages_limit: billing?.shopify_messages_limit ?? 100,
    shopify_messages_used: billing?.shopify_messages_used ?? 0,
    shopify_renews_at: billing?.shopify_renews_at || null,
    has_shopify_subscription: Boolean(
      billing?.shopify_charge_id && String(billing.shopify_charge_id).trim()
    ),
    shopify_cycle_start: billing?.shopify_cycle_start || null,

      activeChats: chatStats.activeChats || 0,
    chatsThisMonth: chatStats.chatsThisMonth || 0
  };


}

async function getInvoices(workspaceId) {
  const safeOrgId = assertSafeId(workspaceId, "workspaceId");
  const { data, error } = await supabase
    .from("invoices")
    .select("id, date, amount_label, pdf_url")
    .or(`org_id.eq.${safeOrgId},workspace_id.eq.${safeOrgId}`)
    .order("date", { ascending: false });

  assertNoError(error, "Failed to load invoices");
  return (data || []).map((i) => ({
    id: i.id,
    date: i.date,
    amountLabel: i.amount_label || "$0",
    pdfUrl: i.pdf_url
  }));
}

export {
  deleteAccount,
  NotFoundError,
  ValidationError,
  ForbiddenError,
  getProfile,
  updateProfile,
  changePassword,
  setTwoFactorEnabled,
  listSessions,
  revokeSession,
  getWorkspace,
  updateWorkspace,
  getStoreConnection,
  getAIAgentConfig,
  updateAIAgentConfig,
  getAvailableModels,
  listTeamMembers,
  inviteTeamMember,
  updateTeamMember,
  removeTeamMember,
  getEscalationRules,
  updateEscalationRules,
  listIntegrations,
  connectIntegration,
  disconnectIntegration,
  getNotificationSettings,
  updateNotificationSettings,
  sendTestWebhook,
  sendOrderStatusNotification,
  listApiKeys,
  createApiKey,
  revokeApiKey,
  getWebhookLogs,
  getBillingUsage,
  getInvoices
};