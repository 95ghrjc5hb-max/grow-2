import * as settingsService from "../services/settingsService.js";
import { createShopifyBillingSubscription } from "./shopifyController.js";

/**
 * settingsController
 * ------------------
 * Strictly relies on authMiddleware's verified req.user and req.orgId.
 */

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch((err) => {
    const status = err?.status || 500;
    if (status >= 500) {
      console.error("[SETTINGS CONTROLLER ERROR]:", err?.message || err);
      return res.status(500).json({ success: false, error: "Internal server error." });
    }
    return res.status(status).json({ success: false, error: err.message });
  });

const getUserId = (req) => req.user?.id || req.user?.userId || req.user?.sub || null;

const requireUserId = (req, res) => {
  const userId = getUserId(req);
  if (!userId) {
    res.status(401).json({ success: false, error: "Unauthorized." });
    return null;
  }
  return userId;
};

// Strictly trust verified tenant orgId from authMiddleware — never fall back to userId
const requireWorkspaceId = (req, res) => {
  const orgId = req.orgId || req.workspaceId || req.user?.org_id || null;
  if (!orgId) {
    res.status(403).json({ success: false, error: "No active tenant organization found." });
    return null;
  }
  return orgId;
};

// ---- General profile ----

export const getProfile = asyncHandler(async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const token = req.headers.authorization?.split(" ")[1];
  const data = await settingsService.getProfile(userId, token);
  res.json({ success: true, data });
});

export const updateProfile = asyncHandler(async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const { fullName, email, phone } = req.body || {};
  const data = await settingsService.updateProfile(userId, req.orgId || null, {
    fullName,
    email,
    phone
  });
  res.json({ success: true, data });
});

export const changePassword = asyncHandler(async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) {
    return res
      .status(400)
      .json({ success: false, error: "currentPassword and newPassword are required" });
  }
  await settingsService.changePassword(userId, currentPassword, newPassword);
  res.json({ success: true, data: null });
});

export const setTwoFactor = asyncHandler(async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const enabled = Boolean(req.body?.enabled);
  await settingsService.setTwoFactorEnabled(userId, req.orgId || null, enabled);
  res.json({ success: true, data: { enabled } });
});

export const listSessions = asyncHandler(async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const token = req.headers.authorization?.split(" ")[1];
  const data = await settingsService.listSessions(userId, token);
  res.json({ success: true, data });
});

export const revokeSession = asyncHandler(async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  await settingsService.revokeSession(userId, req.params.sessionId);
  res.json({ success: true, data: null });
});

export const deleteAccount = asyncHandler(async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const orgId = req.orgId || req.user?.org_id || null;

  await settingsService.deleteAccount(userId, orgId);

  res.json({
    success: true,
    message: "Your account and associated data have been permanently deleted."
  });
});

// ---- Store & workspace ----

export const getWorkspace = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.getWorkspace(workspaceId);
  res.json({ success: true, data });
});

export const updateWorkspace = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const { name, timezone, currency, supportEmail } = req.body || {};
  const data = await settingsService.updateWorkspace(workspaceId, {
    name,
    timezone,
    currency,
    supportEmail
  });
  res.json({ success: true, data });
});

export const getStoreConnection = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.getStoreConnection(workspaceId);
  res.json({ success: true, data });
});

// ---- AI agent guardrails ----

export const getAIAgentConfig = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.getAIAgentConfig(workspaceId);
  res.json({ success: true, data });
});

export const updateAIAgentConfig = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.updateAIAgentConfig(workspaceId, req.body || {});
  res.json({ success: true, data });
});

export const getAvailableModels = asyncHandler(async (req, res) => {
  const data = await settingsService.getAvailableModels();
  res.json({ success: true, data });
});

// ---- Team & escalations ----

export const listTeamMembers = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.listTeamMembers(workspaceId);
  res.json({ success: true, data });
});

export const inviteTeamMember = asyncHandler(async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const { email, role } = req.body || {};
  if (!email) return res.status(400).json({ success: false, error: "email is required" });
  const data = await settingsService.inviteTeamMember(workspaceId, userId, { email, role });
  res.status(201).json({ success: true, data });
});

export const updateTeamMember = asyncHandler(async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.updateTeamMember(
    workspaceId,
    userId,
    req.params.memberId,
    { role: req.body?.role }
  );
  res.json({ success: true, data });
});

export const removeTeamMember = asyncHandler(async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  await settingsService.removeTeamMember(workspaceId, userId, req.params.memberId);
  res.json({ success: true, data: null });
});

export const getEscalationRules = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.getEscalationRules(workspaceId);
  res.json({ success: true, data });
});

export const updateEscalationRules = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.updateEscalationRules(workspaceId, req.body || {});
  res.json({ success: true, data });
});

// ---- Integrations & channels ----

export const listIntegrations = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.listIntegrations(workspaceId);
  res.json({ success: true, data });
});

export const connectIntegration = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.connectIntegration(workspaceId, req.params.provider);
  res.json({ success: true, data });
});

export const disconnectIntegration = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  await settingsService.disconnectIntegration(workspaceId, req.params.provider);
  res.json({ success: true, data: null });
});

// ---- Notifications ----

export const getNotificationSettings = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.getNotificationSettings(workspaceId);
  res.json({ success: true, data });
});

export const updateNotificationSettings = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.updateNotificationSettings(workspaceId, req.body || {});
  res.json({ success: true, data });
});

export const testWebhook = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const { channel } = req.body || {};
  if (!["slack", "discord"].includes(channel)) {
    return res.status(400).json({ success: false, error: "channel must be 'slack' or 'discord'" });
  }
  await settingsService.sendTestWebhook(workspaceId, channel);
  res.json({ success: true, data: null });
});

// ---- API keys & webhooks ----

export const listApiKeys = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.listApiKeys(workspaceId);
  res.json({ success: true, data });
});

export const createApiKey = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.createApiKey(workspaceId, req.body?.label);
  res.status(201).json({ success: true, data });
});

export const revokeApiKey = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  await settingsService.revokeApiKey(workspaceId, req.params.keyId);
  res.json({ success: true, data: null });
});

export const getWebhookLogs = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.getWebhookLogs(workspaceId, req.query);
  res.json({ success: true, data });
});

// ---- Billing & Usage ----

export const getBillingUsage = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;

  const data = await settingsService.getBillingUsage(workspaceId);
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.json({ success: true, data });
});

export const getInvoices = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;
  const data = await settingsService.getInvoices(workspaceId);
  res.json({ success: true, data });
});

export const updatePlan = asyncHandler(async (req, res) => {
  const workspaceId = requireWorkspaceId(req, res);
  if (!workspaceId) return;

  const { provider, planName, plan } = req.body || {};
  if (!planName && !plan) {
    return res.status(400).json({ success: false, error: "Plan name is required" });
  }

  // Delegate Shopify billing to single authoritative handler in shopifyController.js
  if (provider === "shopify") {
    return createShopifyBillingSubscription(req, res);
  }

  return res.status(400).json({
    success: false,
    error: "Unsupported provider. For Meta Lemon Squeezy billing, use the lemon-squeezy endpoint."
  });
});