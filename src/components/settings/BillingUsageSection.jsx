import React, { useEffect, useState } from "react";
import {
    CreditCard,
    Zap,
    MessageSquare,
    Calendar,
    FileText,
    ExternalLink,
    X,
    Check,
    ShoppingBag,
    AlertTriangle,
    CheckCircle2
} from "lucide-react";
import { settings } from "../../api/GrowClient";
import { SectionCard, Badge, Button, SectionSkeleton } from "./ui/SettingsPrimitives";

const isFreePlanName = (plan) => !plan || String(plan).trim().toLowerCase().includes("free");

const getMetaPriceLabel = (plan) => {
    if (isFreePlanName(plan)) return "$0/mo";
    const normalized = String(plan).toLowerCase();
    if (normalized.includes("premium")) return "$59/mo";
    if (normalized.includes("unlimited")) return "$100/mo";
    return "$29/mo";
};

const getShopifyPriceLabel = (plan) => {
    if (isFreePlanName(plan)) return "$0/mo";
    const normalized = String(plan).toLowerCase();
    if (normalized.includes("premium")) return "$30/mo";
    if (normalized.includes("unlimited")) return "$60/mo";
    return "$15/mo";
};

const formatBillingDate = (isoDate) => {
    if (!isoDate) return null;
    const parsed = new Date(isoDate);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric"
    });
};

const formatStatusLabel = (status) => {
    const s = String(status || "active").trim().toLowerCase();
    if (s === "past_due" || s === "unpaid" || s === "frozen") return "Past Due";
    if (s === "expired") return "Expired";
    if (s === "canceled" || s === "cancelled") return "Canceled";
    if (s === "trialing" || s === "on_trial") return "Trial";
    return "Active";
};

const getStatusTone = (status) => {
    const s = String(status || "active").trim().toLowerCase();
    if (s === "active" || s === "trialing" || s === "on_trial") return "success";
    if (["past_due", "unpaid", "frozen", "expired", "canceled", "cancelled"].includes(s)) {
        return "critical";
    }
    return "neutral";
};

export default function BillingUsageSection() {
    const [metaUsage, setMetaUsage] = useState({
        planName: "Grow Free",
        status: "active",
        renewsAt: null,
        hasSubscription: false,
        priceLabel: "$0/mo",
        customerLimit: 10,
        customersUsed: 0
    });

    const [shopifyUsage, setShopifyUsage] = useState({
        planName: "Grow Free",
        status: "active",
        renewsAt: null,
        hasSubscription: false,
        priceLabel: "$0/mo",
        messageLimit: 100,
        messagesUsed: 0
    });

    const [orgId, setOrgId] = useState(null);
    const [stats, setStats] = useState({ activeChats: 0, chatsThisMonth: 0 });
    const [invoices, setInvoices] = useState([]);
    const [loading, setLoading] = useState(true);


    const [activeModal, setActiveModal] = useState(null);
    const [updatingPlan, setUpdatingPlan] = useState(null);
    const [modalError, setModalError] = useState(null);
    const [openingPortal, setOpeningPortal] = useState(false);
    const [feedbackBanner, setFeedbackBanner] = useState(null);

    const openPlanModal = (provider) => {
        setModalError(null);
        setUpdatingPlan(null);
        setActiveModal(provider);
    };

    const closePlanModal = () => {
        setModalError(null);
        setUpdatingPlan(null);
        setActiveModal(null);
    };

    const fetchBillingData = async () => {
        try {
            const [usageResult, invoicesResult] = await Promise.allSettled([
                settings.getBillingUsage(),
                settings.getInvoices()
            ]);

                       if (usageResult.status === "fulfilled" && usageResult.value?.data) {
                const billingInfo = usageResult.value.data.data || usageResult.value.data;
                if (billingInfo.org_id) {
                    setOrgId(billingInfo.org_id);
                }
                const metaPlan = billingInfo.meta_plan || billingInfo.metaPlan || "Grow Free";

                const shopifyPlan = billingInfo.shopify_plan || billingInfo.shopifyPlan || "Grow Free";

                setMetaUsage({
                    planName: metaPlan,
                    status: billingInfo.meta_status || billingInfo.metaStatus || "active",
                    renewsAt: isFreePlanName(metaPlan)
                        ? null
                        : billingInfo.meta_renews_at || billingInfo.renewsAt || null,
                    hasSubscription: Boolean(billingInfo.has_meta_subscription),
                    priceLabel: billingInfo.meta_price_label || getMetaPriceLabel(metaPlan),
                    customerLimit: Number(
                        billingInfo.meta_customers_limit ?? billingInfo.metaCustomerLimit ?? 10
                    ),
                    customersUsed: Number(
                        billingInfo.meta_customers_used ?? billingInfo.metaCustomersUsed ?? 0
                    )
                });

                setShopifyUsage({
                    planName: shopifyPlan,
                    status: billingInfo.shopify_status || billingInfo.shopifyStatus || "active",
                    renewsAt: isFreePlanName(shopifyPlan)
                        ? null
                        : billingInfo.shopify_renews_at || billingInfo.renewsAt || null,
                    hasSubscription: Boolean(billingInfo.has_shopify_subscription),
                    priceLabel: billingInfo.shopify_price_label || getShopifyPriceLabel(shopifyPlan),
                    messageLimit: Number(
                        billingInfo.shopify_messages_limit ?? billingInfo.shopifyMessageLimit ?? 100
                    ),
                    messagesUsed: Number(
                        billingInfo.shopify_messages_used ?? billingInfo.shopifyMessagesUsed ?? 0
                    )
                });

                setStats({
                    activeChats: Number(billingInfo.activeChats || billingInfo.active_chats || 0),
                    chatsThisMonth: Number(
                        billingInfo.chatsThisMonth || billingInfo.chats_this_month || 0
                    )
                });
            } else if (usageResult.status === "rejected") {
                console.error("Failed to load billing usage:", usageResult.reason);
            }

            if (
                invoicesResult.status === "fulfilled" &&
                Array.isArray(invoicesResult.value?.data)
            ) {
                setInvoices(invoicesResult.value.data);
            } else if (invoicesResult.status === "rejected") {
                console.warn("Failed to load invoices:", invoicesResult.reason);
            }
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        const params = new URLSearchParams(window.location.search || "");
        const billingResult = params.get("billing");
        if (billingResult === "success") {
            setFeedbackBanner({
                type: "success",
                message: "Subscription confirmed! Your updated plan and quota are now active."
            });
        } else if (billingResult === "failed" || billingResult === "error") {
            setFeedbackBanner({
                type: "error",
                message: "Subscription checkout could not be completed. Please try again."
            });
        }

        if (billingResult) {
            params.delete("billing");
            if (!params.get("tab")) params.set("tab", "billing");
            const nextQuery = params.toString();
            const cleanUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ""}`;
            window.history.replaceState({}, "", cleanUrl);
        }

           fetchBillingData();
    }, []);

    useEffect(() => {
        if (!orgId) return;

        const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
        const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY;
        if (!supabaseUrl || !supabaseKey) return;

        let mounted = true;
        let realtimeClient = null;
        let liveChannel = null;
        let refreshTimer = null;

        import("@supabase/supabase-js").then(({ createClient }) => {
            if (!mounted) return;
            realtimeClient = createClient(supabaseUrl, supabaseKey, {
                auth: { persistSession: false, autoRefreshToken: false }
            });
            liveChannel = realtimeClient
                .channel(`live-billing-updates-${orgId}`)
                .on(
                    "postgres_changes",
                    {
                        event: "UPDATE",
                        schema: "public",
                        table: "billing_accounts",
                        filter: `org_id=eq.${orgId}`
                    },
                    () => {
                        if (refreshTimer) clearTimeout(refreshTimer);
                        refreshTimer = setTimeout(() => fetchBillingData(), 1500);
                    }
                )
                .subscribe();
        });

        return () => {
            mounted = false;
            if (refreshTimer) clearTimeout(refreshTimer);
            if (realtimeClient && liveChannel) {
                realtimeClient.removeChannel(liveChannel);
            } else if (liveChannel) {
                liveChannel.unsubscribe();
            }
        };
    }, [orgId]);


    const handleOpenCustomerPortal = async (intent = "portal") => {
        setOpeningPortal(true);
        try {
            const res = await settings.openMetaCustomerPortal({ intent });
            const portalUrl = res?.url || res?.data?.url || res?.portalUrl;
            if (portalUrl) {
                const popup = window.open(portalUrl, "_blank", "noopener,noreferrer");
                if (!popup) {
                    window.location.href = portalUrl;
                }
            } else {
                setFeedbackBanner({
                    type: "error",
                    message: "Unable to open the billing portal right now. Please try again shortly."
                });
            }
        } catch (error) {
            console.error("Customer portal error:", error);
            setFeedbackBanner({
                type: "error",
                message: error?.message || "Failed to open billing portal."
            });
        } finally {
            setOpeningPortal(false);
        }
    };

    const handleUpgradePlan = async (selectedPlan, price) => {
        setModalError(null);
        setUpdatingPlan(selectedPlan);
        try {
            if (activeModal === "shopify") {
                const res = await settings.updateShopifyPlan({
                    provider: "shopify",
                    planName: selectedPlan,
                    price
                });
                const confirmationUrl = res?.data?.confirmationUrl || res?.confirmationUrl;

                if (confirmationUrl) {
                    window.location.href = confirmationUrl;
                } else {
                    setModalError(
                        "Shopify Billing initialization failed. Make sure your Shopify store is connected."
                    );
                    setUpdatingPlan(null);
                }
            } else {
                const res = await settings.updateMetaPlan({
                    provider: "lemonsqueezy",
                    planName: selectedPlan,
                    price
                });
                const checkoutUrl = res?.data?.url || res?.url;

                if (checkoutUrl) {
                    window.location.href = checkoutUrl;
                } else {
                    setModalError("Lemon Squeezy checkout link is unavailable right now.");
                    setUpdatingPlan(null);
                }
            }
        } catch (error) {
            console.error("Billing upgrade error:", error);
            setModalError(error?.message || "Payment gateway error. Please try again.");
            setUpdatingPlan(null);
        }
    };

    if (loading) return <SectionSkeleton blocks={4} />;

    // Meta derived states
    const metaStatusLower = String(metaUsage.status || "active").toLowerCase();
    const isMetaFree = isFreePlanName(metaUsage.planName);
    const isMetaPastDue = metaStatusLower === "past_due" || metaStatusLower === "unpaid";
    const isMetaInactive = ["expired", "canceled", "cancelled"].includes(metaStatusLower);
    const metaUsagePct =
        metaUsage.customerLimit > 0
            ? Math.min(Math.round((metaUsage.customersUsed / metaUsage.customerLimit) * 100), 100)
            : 0;
    const isMetaLimitReached = metaUsagePct >= 100;
    const metaRenewDateStr = formatBillingDate(metaUsage.renewsAt);

    // Shopify derived states
    const shopifyStatusLower = String(shopifyUsage.status || "active").toLowerCase();
    const isShopifyFree = isFreePlanName(shopifyUsage.planName);
    const isShopifyPastDue = shopifyStatusLower === "past_due" || shopifyStatusLower === "frozen";
    const isShopifyInactive = ["expired", "canceled", "cancelled"].includes(shopifyStatusLower);
    const shopifyUsagePct =
        shopifyUsage.messageLimit > 0
            ? Math.min(Math.round((shopifyUsage.messagesUsed / shopifyUsage.messageLimit) * 100), 100)
            : 0;
    const isShopifyLimitReached = shopifyUsagePct >= 100;
    const shopifyRenewDateStr = formatBillingDate(shopifyUsage.renewsAt);

    // Active modal derived states
    const currentPlanName = activeModal === "meta" ? metaUsage.planName : shopifyUsage.planName;
    const currentLimitReached = activeModal === "meta" ? isMetaLimitReached : isShopifyLimitReached;
    const currentNeedsRenew =
        activeModal === "meta"
            ? isMetaInactive || isMetaPastDue
            : isShopifyInactive || isShopifyPastDue;

    return (
        <div className="space-y-8 max-w-4xl">
            {/* Checkout / Action Feedback Banner */}
            {feedbackBanner && (
                <div
                    className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${
                        feedbackBanner.type === "success"
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                            : "border-red-500/30 bg-red-500/10 text-red-200"
                    }`}
                >
                    <div className="flex items-start gap-2.5">
                        {feedbackBanner.type === "success" ? (
                            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                        ) : (
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                        )}
                        <span>{feedbackBanner.message}</span>
                    </div>
                    <button
                        type="button"
                        onClick={() => setFeedbackBanner(null)}
                        className="text-slate-400 hover:text-white"
                        aria-label="Dismiss message"
                    >
                        <X className="h-4 w-4" />
                    </button>
                </div>
            )}

            {/* 1. META SUITE SECTION */}
            <div className="space-y-4">
                <div className="flex items-center gap-2 px-1">
                    <MessageSquare className="w-5 h-5 text-blue-400" />
                    <h2 className="text-base font-semibold text-slate-200">
                        Meta Suite (Messenger, Instagram, WhatsApp)
                    </h2>
                </div>

                {isMetaPastDue && (
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
                        <div className="flex items-start gap-2.5">
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                            <span>
                                Payment failed for your Meta subscription. Automated AI replies are paused until you update your payment method.
                            </span>
                        </div>
                        {metaUsage.hasSubscription && (
                            <Button
                                variant="secondary"
                                size="sm"
                                disabled={openingPortal}
                                onClick={() => handleOpenCustomerPortal("update_payment")}
                            >
                                {openingPortal ? "Opening..." : "Update Card"}
                            </Button>
                        )}
                    </div>
                )}

                {isMetaInactive && (
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
                        <div className="flex items-start gap-2.5">
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                            <span>
                                Your Meta subscription has ended and automated AI replies are paused. Renew any plan to resume immediately.
                            </span>
                        </div>
                        <Button variant="secondary" size="sm" onClick={() => openPlanModal("meta")}>
                            Renew Plan
                        </Button>
                    </div>
                )}

                <SectionCard title="Meta Plan" icon={CreditCard}>
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                        <div>
                            <div className="flex items-center gap-3 mb-1">
                                <h3 className="text-lg font-semibold text-slate-200">
                                    {metaUsage.planName}
                                </h3>
                                <Badge tone={getStatusTone(metaUsage.status)}>
                                    {formatStatusLabel(metaUsage.status)}
                                </Badge>
                            </div>
                            <p className="text-sm text-slate-400">
                                {isMetaFree
                                    ? "One-time Free Trial (10 customers) — $0"
                                    : isMetaPastDue
                                        ? `Payment past due — ${metaUsage.priceLabel}`
                                        : isMetaInactive
                                            ? `Subscription ended — Renew to reactivate (${metaUsage.priceLabel})`
                                            : metaRenewDateStr
                                                ? `Renews ${metaRenewDateStr} • ${metaUsage.priceLabel}`
                                                : `Active • ${metaUsage.priceLabel}`}
                            </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                            {metaUsage.hasSubscription && (
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    disabled={openingPortal}
                                    onClick={() =>
                                        handleOpenCustomerPortal(isMetaPastDue ? "update_payment" : "portal")
                                    }
                                >
                                    <span className="flex items-center">
                                        {openingPortal
                                            ? "Opening..."
                                            : isMetaPastDue
                                                ? "Update Payment"
                                                : "Billing Portal"}
                                        <ExternalLink size={14} className="ml-2 text-slate-400" />
                                    </span>
                                </Button>
                            )}
                            <Button variant="secondary" size="sm" onClick={() => openPlanModal("meta")}>
                                <span className="flex items-center">
                                    {isMetaInactive || isMetaLimitReached ? "Renew / Upgrade" : "Manage plan"}
                                </span>
                            </Button>
                        </div>
                    </div>
                </SectionCard>

                <SectionCard
                    title="AI Customer Usage"
                    icon={Zap}
                    description={
                        isMetaFree
                            ? "One-time trial allocation across Meta channels"
                            : "Meta Channels Unique Customers (resets monthly)"
                    }
                >
                    <div className="mt-2">
                        <div className="flex items-center justify-between text-sm font-medium text-slate-300 mb-2">
                            <span>
                                {metaUsage.customersUsed.toLocaleString()} /{" "}
                                {metaUsage.customerLimit.toLocaleString()} Customers
                            </span>
                            <span>{metaUsagePct}%</span>
                        </div>
                        <div className="w-full bg-slate-800 rounded-full h-2.5 overflow-hidden">
                            <div
                                className={`h-2.5 rounded-full transition-all duration-500 ${
                                    metaUsagePct >= 100
                                        ? "bg-red-500"
                                        : metaUsagePct >= 80
                                            ? "bg-amber-500"
                                            : "bg-blue-500"
                                }`}
                                style={{ width: `${metaUsagePct}%` }}
                            />
                        </div>
                        {isMetaLimitReached && !isMetaInactive && !isMetaPastDue && (
                            <p className="text-xs text-red-400 mt-2 font-medium">
                                {isMetaFree
                                    ? "Your one-time free trial (10 customers) is complete. Choose a paid plan to resume automated AI replies."
                                    : "Monthly customer limit reached! Renew or upgrade anytime to reset your quota immediately."}
                            </p>
                        )}
                    </div>
                </SectionCard>
            </div>

            {/* 2. SHOPIFY STOREFRONT SECTION */}
            <div className="space-y-4">
                <div className="flex items-center gap-2 px-1">
                    <ShoppingBag className="w-5 h-5 text-teal-400" />
                    <h2 className="text-base font-semibold text-slate-200">
                        Shopify Storefront AI Widget
                    </h2>
                </div>

                {isShopifyPastDue && (
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
                        <div className="flex items-start gap-2.5">
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                            <span>
                                Your Shopify app subscription is frozen due to a billing issue. Resolve billing in Shopify Admin or re-subscribe to resume Storefront AI.
                            </span>
                        </div>
                        <Button variant="secondary" size="sm" onClick={() => openPlanModal("shopify")}>
                            Manage Plan
                        </Button>
                    </div>
                )}

                {isShopifyInactive && (
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
                        <div className="flex items-start gap-2.5">
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                            <span>
                                Your Shopify subscription has ended and Storefront AI replies are paused. Renew any plan to reactivate immediately.
                            </span>
                        </div>
                        <Button variant="secondary" size="sm" onClick={() => openPlanModal("shopify")}>
                            Renew Plan
                        </Button>
                    </div>
                )}

                <SectionCard title="Shopify Plan" icon={CreditCard}>
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                        <div>
                            <div className="flex items-center gap-3 mb-1">
                                <h3 className="text-lg font-semibold text-slate-200">
                                    {shopifyUsage.planName}
                                </h3>
                                <Badge tone={getStatusTone(shopifyUsage.status)}>
                                    {formatStatusLabel(shopifyUsage.status)}
                                </Badge>
                            </div>
                            <p className="text-sm text-slate-400">
                                {isShopifyFree
                                    ? "One-time Free Trial (100 messages) — $0"
                                    : isShopifyPastDue
                                        ? `Billing frozen — ${shopifyUsage.priceLabel}`
                                        : isShopifyInactive
                                            ? `Subscription ended — Renew to reactivate (${shopifyUsage.priceLabel})`
                                            : shopifyRenewDateStr
                                                ? `Renews ${shopifyRenewDateStr} • ${shopifyUsage.priceLabel}`
                                                : `Active • ${shopifyUsage.priceLabel}`}
                            </p>
                        </div>

                        <Button variant="secondary" size="sm" onClick={() => openPlanModal("shopify")}>
                            <span className="flex items-center">
                                {isShopifyInactive || isShopifyLimitReached ? "Renew / Upgrade" : "Manage plan"}
                                <ExternalLink size={14} className="ml-2 text-slate-400" />
                            </span>
                        </Button>
                    </div>
                </SectionCard>

                <SectionCard
                    title="AI Message Usage"
                    icon={Zap}
                    description={
                        isShopifyFree
                            ? "One-time trial allocation for Storefront AI widget"
                            : "Shopify Storefront AI Messages (resets every 30 days)"
                    }
                >
                    <div className="mt-2">
                        <div className="flex items-center justify-between text-sm font-medium text-slate-300 mb-2">
                            <span>
                                {shopifyUsage.messagesUsed.toLocaleString()} /{" "}
                                {shopifyUsage.messageLimit.toLocaleString()} Messages
                            </span>
                            <span>{shopifyUsagePct}%</span>
                        </div>
                        <div className="w-full bg-slate-800 rounded-full h-2.5 overflow-hidden">
                            <div
                                className={`h-2.5 rounded-full transition-all duration-500 ${
                                    shopifyUsagePct >= 100
                                        ? "bg-red-500"
                                        : shopifyUsagePct >= 80
                                            ? "bg-amber-500"
                                            : "bg-teal-500"
                                }`}
                                style={{ width: `${shopifyUsagePct}%` }}
                            />
                        </div>
                        {isShopifyLimitReached && !isShopifyInactive && !isShopifyPastDue && (
                            <p className="text-xs text-red-400 mt-2 font-medium">
                                {isShopifyFree
                                    ? "Your one-time free trial (100 messages) is complete. Choose a paid plan to resume Storefront AI."
                                    : "Monthly message limit reached! Renew or upgrade anytime to reset your quota immediately."}
                            </p>
                        )}
                    </div>
                </SectionCard>
            </div>

            {/* Chat Statistics Section */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                <SectionCard title="ACTIVE CHATS" icon={MessageSquare}>
                    <p className="text-3xl font-bold text-slate-200 mt-2">{stats.activeChats}</p>
                </SectionCard>
                <SectionCard title="CHATS THIS MONTH" icon={Calendar}>
                    <p className="text-3xl font-bold text-slate-200 mt-2">{stats.chatsThisMonth}</p>
                </SectionCard>
            </div>

            {/* Invoices History Section */}
            <SectionCard title="Invoices" icon={FileText}>
                {invoices.length === 0 ? (
                    <div className="py-8 text-center bg-slate-900/50 rounded-lg border border-slate-800 border-dashed">
                        <FileText className="w-8 h-8 text-slate-600 mx-auto mb-3" />
                        <p className="text-sm text-slate-400">
                            {metaUsage.hasSubscription
                                ? "View and download all Lemon Squeezy invoices from your Billing Portal."
                                : "No invoices yet"}
                        </p>
                        {metaUsage.hasSubscription && (
                            <div className="mt-3">
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    disabled={openingPortal}
                                    onClick={() => handleOpenCustomerPortal("portal")}
                                >
                                    Open Billing Portal
                                </Button>
                            </div>
                        )}
                    </div>
                ) : (
                    <div className="divide-y divide-slate-800">
                        {invoices.map((invoice) => (
                            <div
                                key={invoice.id}
                                className="py-3 flex justify-between items-center text-sm gap-4"
                            >
                                <span className="text-slate-300">
                                    {formatBillingDate(invoice.date) || invoice.date}
                                </span>
                                <div className="flex items-center gap-4">
                                    <span className="font-medium text-slate-200">
                                        {invoice.amountLabel ||
                                            (invoice.amount != null ? `$${invoice.amount}` : "$0")}
                                    </span>
                                    {invoice.pdfUrl && (
                                        <a
                                            href={invoice.pdfUrl}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="text-xs text-teal-400 hover:text-teal-300 inline-flex items-center gap-1"
                                        >
                                            PDF <ExternalLink size={12} />
                                        </a>
                                    )}
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </SectionCard>

            {/* DYNAMIC PRICING MODAL */}
            {activeModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
                    <div className="bg-slate-900 border border-slate-800 rounded-xl w-full max-w-3xl overflow-hidden shadow-2xl relative animate-in fade-in zoom-in-95 duration-200">
                        <button
                            type="button"
                            onClick={closePlanModal}
                            className="absolute top-4 right-4 text-slate-400 hover:text-white transition-colors"
                            aria-label="Close modal"
                        >
                            <X size={20} />
                        </button>

                        <div className="p-6 border-b border-slate-800 text-center">
                            <h2 className="text-2xl font-bold text-white">
                                {currentNeedsRenew || currentLimitReached ? "Renew or Upgrade" : "Upgrade"}{" "}
                                {activeModal === "meta" ? "Meta Suite" : "Shopify Storefront Widget"}
                            </h2>
                            <p className="text-slate-400 mt-1 text-sm">
                                {activeModal === "meta"
                                    ? "Billed via Lemon Squeezy • Mid-month renewals automatically cancel your previous subscription"
                                    : "Billed natively via Shopify • Changes apply immediately with a fresh 30-day cycle"}
                            </p>
                        </div>

                        {modalError && (
                            <div className="mx-6 mt-5 flex items-start gap-2.5 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
                                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                                <span>{modalError}</span>
                            </div>
                        )}

                        <div className="p-6 grid grid-cols-1 md:grid-cols-3 gap-4">
                            {/* Package 1: Pro */}
                            <div className="border border-slate-700 bg-slate-800/50 rounded-lg p-5 flex flex-col hover:border-teal-500/50 transition-colors">
                                <h3 className="text-lg font-semibold text-white">Grow Pro</h3>
                                <div className="text-3xl font-bold text-white my-2">
                                    {activeModal === "meta" ? "$29" : "$15"}
                                    <span className="text-sm font-normal text-slate-400">/mo</span>
                                </div>
                                <p className="text-sm text-slate-400 mb-4 border-b border-slate-700 pb-4">
                                    Best for small businesses.
                                </p>
                                <ul className="text-sm text-slate-300 space-y-2 mb-6 flex-1">
                                    <li className="flex items-center">
                                        <Check size={16} className="text-teal-500 mr-2 shrink-0" />
                                        {activeModal === "meta"
                                            ? "500 Customers / mo"
                                            : "2,000 Messages / mo"}
                                    </li>
                                </ul>

                                {currentPlanName === "Grow Pro" &&
                                !currentLimitReached &&
                                !currentNeedsRenew ? (
                                    <Button
                                        className="w-full opacity-50 cursor-not-allowed"
                                        disabled={true}
                                    >
                                        Current Plan
                                    </Button>
                                ) : (
                                    <Button
                                        className="w-full"
                                        disabled={updatingPlan !== null}
                                        onClick={() =>
                                            handleUpgradePlan(
                                                "Grow Pro",
                                                activeModal === "meta" ? 29 : 15
                                            )
                                        }
                                    >
                                        {updatingPlan === "Grow Pro"
                                            ? "Processing..."
                                            : currentPlanName === "Grow Pro" &&
                                                (currentLimitReached || currentNeedsRenew)
                                                ? "Renew Pro"
                                                : "Select Pro"}
                                    </Button>
                                )}
                            </div>

                            {/* Package 2: Premium */}
                            <div className="border-2 border-teal-500 bg-slate-800 rounded-lg p-5 flex flex-col relative shadow-[0_0_15px_rgba(20,184,166,0.15)]">
                                <div className="absolute top-0 right-0 bg-teal-500 text-white text-[10px] font-bold px-2 py-1 rounded-bl-lg rounded-tr-sm uppercase tracking-wider">
                                    Popular
                                </div>
                                <h3 className="text-lg font-semibold text-white">Grow Premium</h3>
                                <div className="text-3xl font-bold text-white my-2">
                                    {activeModal === "meta" ? "$59" : "$30"}
                                    <span className="text-sm font-normal text-slate-400">/mo</span>
                                </div>
                                <p className="text-sm text-slate-400 mb-4 border-b border-slate-700 pb-4">
                                    For growing stores.
                                </p>
                                <ul className="text-sm text-slate-300 space-y-2 mb-6 flex-1">
                                    <li className="flex items-center">
                                        <Check size={16} className="text-teal-500 mr-2 shrink-0" />
                                        {activeModal === "meta"
                                            ? "1,200 Customers / mo"
                                            : "5,000 Messages / mo"}
                                    </li>
                                </ul>

                                {currentPlanName === "Grow Premium" &&
                                !currentLimitReached &&
                                !currentNeedsRenew ? (
                                    <Button
                                        className="w-full bg-teal-900 text-teal-200 opacity-60 cursor-not-allowed border-none"
                                        disabled={true}
                                    >
                                        Current Plan
                                    </Button>
                                ) : (
                                    <Button
                                        className="w-full bg-teal-600 hover:bg-teal-500 text-white"
                                        disabled={updatingPlan !== null}
                                        onClick={() =>
                                            handleUpgradePlan(
                                                "Grow Premium",
                                                activeModal === "meta" ? 59 : 30
                                            )
                                        }
                                    >
                                        {updatingPlan === "Grow Premium"
                                            ? "Processing..."
                                            : currentPlanName === "Grow Premium" &&
                                                (currentLimitReached || currentNeedsRenew)
                                                ? "Renew Premium"
                                                : "Select Premium"}
                                    </Button>
                                )}
                            </div>

                            {/* Package 3: Unlimited */}
                            <div className="border border-slate-700 bg-slate-800/50 rounded-lg p-5 flex flex-col hover:border-teal-500/50 transition-colors">
                                <h3 className="text-lg font-semibold text-white">Grow Unlimited</h3>
                                <div className="text-3xl font-bold text-white my-2">
                                    {activeModal === "meta" ? "$100" : "$60"}
                                    <span className="text-sm font-normal text-slate-400">/mo</span>
                                </div>
                                <p className="text-sm text-slate-400 mb-4 border-b border-slate-700 pb-4">
                                    Max power and scale.
                                </p>
                                <ul className="text-sm text-slate-300 space-y-2 mb-6 flex-1">
                                    <li className="flex items-center">
                                        <Check size={16} className="text-teal-500 mr-2 shrink-0" />
                                        {activeModal === "meta"
                                            ? "3,000 Customers / mo"
                                            : "10,000 Messages / mo"}
                                    </li>
                                </ul>

                                {currentPlanName === "Grow Unlimited" &&
                                !currentLimitReached &&
                                !currentNeedsRenew ? (
                                    <Button
                                        className="w-full opacity-50 cursor-not-allowed"
                                        disabled={true}
                                    >
                                        Current Plan
                                    </Button>
                                ) : (
                                    <Button
                                        className="w-full"
                                        disabled={updatingPlan !== null}
                                        onClick={() =>
                                            handleUpgradePlan(
                                                "Grow Unlimited",
                                                activeModal === "meta" ? 100 : 60
                                            )
                                        }
                                    >
                                        {updatingPlan === "Grow Unlimited"
                                            ? "Processing..."
                                            : currentPlanName === "Grow Unlimited" &&
                                                (currentLimitReached || currentNeedsRenew)
                                                ? "Renew Unlimited"
                                                : "Select Unlimited"}
                                    </Button>
                                )}
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
