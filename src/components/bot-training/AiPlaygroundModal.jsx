import React, { useState, useRef, useEffect } from 'react';
import {
  X,
  Send,
  RotateCcw,
  Sparkles,
  ShoppingCart,
  Wrench,
  UserCheck,
  Image as ImageIcon,
  AlertTriangle,
  CheckCircle2,
  Loader2,
} from 'lucide-react';
import { Button } from '../ui/button';
import { playground } from '../../api/GrowClient';

const QUICK_PROMPTS = [
  'Hello!',
  'Show me your available products',
  'I want to place an order',
  'What is my order status?',
];

const INITIAL_SANDBOX_STATE = {
  stage: 'IDLE',
  mode: 'create_new',
  items: [],
  subtotal: 0,
  delivery_fee: 0,
  grand_total: 0,
  customer_name: null,
  phone_number: null,
  delivery_address: null,
  custom_details: {},
};

const STAGE_STYLES = {
  IDLE: 'bg-slate-800 text-slate-300 border-slate-700',
  DISCOVERY: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  COLLECTING: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  AWAITING_CONFIRMATION: 'bg-teal-500/15 text-teal-300 border-teal-500/30',
};

export default function AiPlaygroundModal({ isOpen, onClose, currencySymbol = '$' }) {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [showImageInput, setShowImageInput] = useState(false);
  const [imageUrl, setImageUrl] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  // Sandbox agent state held strictly in browser memory (zero DB writes)
  const [agentState, setAgentState] = useState(INITIAL_SANDBOX_STATE);
  const [sandboxOrders, setSandboxOrders] = useState([]);
  const [toolTrace, setToolTrace] = useState([]);
  const [simulateVip, setSimulateVip] = useState(false);
  const [currency, setCurrency] = useState(currencySymbol || '$');
  const [dailyQuota, setDailyQuota] = useState({ limit: 50, remaining: null });

  const bottomRef = useRef(null);

  useEffect(() => {
    setCurrency(currencySymbol || '$');
  }, [currencySymbol]);

  useEffect(() => {
    if (bottomRef.current) {
      bottomRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, isSending]);

  if (!isOpen) return null;

  const handleReset = () => {
    setMessages([]);
    setInput('');
    setImageUrl('');
    setShowImageInput(false);
    setErrorMsg('');
    setAgentState(INITIAL_SANDBOX_STATE);
    setSandboxOrders([]);
    setToolTrace([]);
  };

  const sendMessage = async (overrideText = null) => {
    const textToSend = (overrideText !== null ? overrideText : input).trim();
    const imgToSend = overrideText !== null ? '' : imageUrl.trim();

    if ((!textToSend && !imgToSend) || isSending) return;

    setErrorMsg('');
    setIsSending(true);

    const userMsg = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: textToSend || '[Image sent]',
      imageUrl: imgToSend || null,
    };

    const historyForApi = messages.slice(-10).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    setMessages((prev) => [...prev, userMsg]);
    if (overrideText === null) {
      setInput('');
      setImageUrl('');
      setShowImageInput(false);
    }

    try {
      const res = await playground.chat({
        message: textToSend,
        imageUrl: imgToSend || null,
        conversationHistory: historyForApi,
        draftOrder: agentState,
        sandboxOrders,
        simulateVip,
      });

      if (!res?.success) {
        throw new Error(res?.error || 'Simulation failed');
      }

if (res.currency) setCurrency(res.currency);
      if (typeof res.dailyRemaining === 'number') {
        setDailyQuota({
          limit: res.dailyLimit || 50,
          remaining: res.dailyRemaining,
        });
      }
      if (res.updatedState && typeof res.updatedState === 'object') {
        setAgentState(res.updatedState);
      }
      setToolTrace(Array.isArray(res.toolTrace) ? res.toolTrace : []);

      // Track simulated sandbox orders locally so Pending Order Modify & Status work in-session
      if (res.committedOrder) {
        const committed = res.committedOrder;
        setSandboxOrders((prev) => {
          const orderRecord = {
            order_id: committed.order_id,
            status: 'pending',
            customer_name: committed.customer_name,
            customer_phone: committed.customer_phone,
            address: committed.address,
            products: committed.products,
            items: committed.items || [],
            quantity: committed.quantity || 0,
            delivery_charge: committed.delivery_fee || 0,
            total_amount: committed.grand_total || 0,
            custom_details: committed.custom_details || {},
            created_at: new Date().toISOString(),
          };
          if (committed.action === 'updated') {
            return prev.map((o) => (o.order_id === committed.order_id ? { ...o, ...orderRecord } : o));
          }
          return [...prev, orderRecord];
        });
      }

      const botMsg = {
        id: `b-${Date.now()}`,
        role: 'assistant',
        content: res.reply || 'No reply generated.',
        imagesToSend: Array.isArray(res.imagesToSend) ? res.imagesToSend : [],
        toolTrace: Array.isArray(res.toolTrace) ? res.toolTrace : [],
        committedOrder: res.committedOrder || null,
        handover: Boolean(res.handover),
        handoverReason: res.handoverReason || null,
      };

      setMessages((prev) => [...prev, botMsg]);
 } catch (err) {
      setMessages((prev) => prev.filter((m) => m.id !== userMsg.id));
      if (err?.status === 429) {
        setDailyQuota((prev) => ({ limit: prev.limit || 50, remaining: 0 }));
      }
      setErrorMsg(err?.message || 'Failed to reach AI Playground endpoint.');
    } finally {
      setIsSending(false);
    }
  };

  const currentStage = String(agentState?.stage || 'IDLE').toUpperCase();
  const stageBadgeClass = STAGE_STYLES[currentStage] || STAGE_STYLES.IDLE;
  const cartItems = Array.isArray(agentState?.items) ? agentState.items : [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-3 sm:p-4">
      <div className="relative flex flex-col w-full max-w-5xl h-[88vh] rounded-xl border border-slate-700 bg-slate-900 shadow-2xl text-slate-100 overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5 bg-slate-950/70">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-teal-500/15 border border-teal-500/30 text-teal-400">
              <Sparkles className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base font-semibold text-white">AI Test Playground</h2>
              <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                  Sandbox • No Real Orders •{' '}
                  {dailyQuota.remaining === null
                    ? `${dailyQuota.limit}/day limit`
                    : `${dailyQuota.remaining}/${dailyQuota.limit} left today`}
                </span>
              </div>
              <p className="text-[11px] text-slate-400 truncate">
                Test live products, Bot Config rules, VIP 1-Tap Checkout, and inspect tool calls safely.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleReset}
              disabled={isSending}
              className="h-8 gap-1.5 border-slate-700 bg-slate-900 text-xs text-slate-300 hover:bg-slate-800"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset
            </Button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* 2-Column Body */}
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] flex-1 min-h-0">
          {/* LEFT: Sandbox Chat */}
          <div className="flex flex-col min-h-0 border-b lg:border-b-0 lg:border-r border-slate-800">
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {messages.length === 0 ? (
                <div className="flex flex-col items-center justify-center h-full text-center px-4 py-8">
                  <div className="h-12 w-12 rounded-2xl bg-teal-500/10 border border-teal-500/20 flex items-center justify-center text-teal-400 mb-3">
                    <Sparkles className="h-6 w-6" />
                  </div>
                  <h3 className="text-sm font-semibold text-slate-200">
                    Start testing your AI Sales Agent
                  </h3>
                  <p className="text-xs text-slate-400 max-w-md mt-1">
                    Messages here use your live inventory &amp; Bot Config, but never charge your quota or create real orders.
                  </p>
                  <div className="flex flex-wrap justify-center gap-2 mt-4">
                    {QUICK_PROMPTS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        onClick={() => sendMessage(prompt)}
                        className="rounded-full border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs text-slate-300 hover:border-teal-500/50 hover:text-teal-300 transition-colors"
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                messages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
                  >
                    <div
                      className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-xs sm:text-sm whitespace-pre-wrap leading-relaxed ${
                        msg.role === 'user'
                          ? 'bg-teal-600 text-white rounded-br-sm'
                          : 'bg-slate-800 text-slate-100 border border-slate-700/80 rounded-bl-sm'
                      }`}
                    >
                      {msg.imageUrl && (
                        <img
                          src={msg.imageUrl}
                          alt="Customer attachment"
                          className="mb-2 max-h-40 rounded-lg object-cover border border-white/10"
                        />
                      )}
                      {msg.content}

                      {/* Bot Product Images */}
                      {Array.isArray(msg.imagesToSend) && msg.imagesToSend.length > 0 && (
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 mt-2.5">
                          {msg.imagesToSend.map((url, idx) => (
                            <img
                              key={`${msg.id}-img-${idx}`}
                              src={url}
                              alt={`Product ${idx + 1}`}
                              className="h-24 w-full rounded-lg object-cover border border-slate-700"
                            />
                          ))}
                        </div>
                      )}

                      {/* Simulated Order Committed Banner */}
                      {msg.committedOrder && (
                        <div className="mt-2.5 flex items-start gap-2 rounded-lg bg-emerald-500/15 border border-emerald-500/30 px-2.5 py-2 text-[11px] text-emerald-200">
                          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400 mt-0.5" />
                          <div>
                            <div className="font-semibold">
                              Sandbox Order {msg.committedOrder.action === 'updated' ? 'Updated' : 'Simulated'}: #{msg.committedOrder.order_id}
                            </div>
                            <div className="text-emerald-300/80">
                              Total: {msg.committedOrder.currency || currency}
                              {msg.committedOrder.grand_total} (Not saved to live Orders)
                            </div>
                          </div>
                        </div>
                      )}

                      {/* Handover Banner */}
                      {msg.handover && (
                        <div className="mt-2.5 flex items-center gap-1.5 rounded-lg bg-amber-500/15 border border-amber-500/30 px-2.5 py-1.5 text-[11px] text-amber-200">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                          <span>
                            Human handover triggered{msg.handoverReason ? `: ${msg.handoverReason}` : ''} (no Slack/Discord alert sent)
                          </span>
                        </div>
                      )}
                    </div>

                    {/* Mini Inline Tool Pills */}
                    {msg.role === 'assistant' && Array.isArray(msg.toolTrace) && msg.toolTrace.length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-1 px-1">
                        {msg.toolTrace.map((t, idx) => (
                          <span
                            key={`${msg.id}-t-${idx}`}
                            className={`rounded px-1.5 py-0.5 font-mono text-[10px] border ${
                              t.ok
                                ? 'bg-slate-800/90 text-teal-300 border-slate-700'
                                : 'bg-red-500/10 text-red-300 border-red-500/30'
                            }`}
                          >
                            {t.tool}({t.ok ? 'ok' : 'err'})
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}

              {isSending && (
                <div className="flex items-center gap-2 text-xs text-slate-400 px-1">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-teal-400" />
                  <span>Agent is thinking &amp; running tools...</span>
                </div>
              )}

              {errorMsg && (
                <div className="rounded-lg bg-red-500/10 border border-red-500/30 px-3 py-2 text-xs text-red-300">
                  {errorMsg}
                </div>
              )}
              <div ref={bottomRef} />
            </div>

            {/* Composer */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                sendMessage();
              }}
              className="border-t border-slate-800 p-3 bg-slate-950/60 space-y-2"
            >
              {showImageInput && (
                <div className="flex items-center gap-2">
                  <input
                    type="url"
                    value={imageUrl}
                    onChange={(e) => setImageUrl(e.target.value)}
                    placeholder="Paste public image URL (https://...) to test Vision product match"
                    className="flex-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-teal-500"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setImageUrl('');
                      setShowImageInput(false);
                    }}
                    className="text-slate-400 hover:text-white p-1"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowImageInput((prev) => !prev)}
                  title="Attach product image URL for Vision testing"
                  className={`rounded-lg border p-2 transition-colors ${
                    showImageInput || imageUrl
                      ? 'border-teal-500/50 bg-teal-500/15 text-teal-300'
                      : 'border-slate-700 bg-slate-800 text-slate-400 hover:text-white'
                  }`}
                >
                  <ImageIcon className="h-4 w-4" />
                </button>
           <input
                  type="text"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder={
                    dailyQuota.remaining === 0
                      ? 'Daily Playground limit reached (50/50). Try again tomorrow.'
                      : 'Type a customer message in any language (Bangla, English, Banglish)...'
                  }
                  disabled={isSending || dailyQuota.remaining === 0}
                  className="flex-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-teal-500 disabled:opacity-60"
                />
                <Button
                  type="submit"
                  disabled={isSending || dailyQuota.remaining === 0 || (!input.trim() && !imageUrl.trim())}
                  className="bg-teal-500 hover:bg-teal-600 text-slate-950 font-medium gap-1.5 px-4"
                >
                  <Send className="h-4 w-4" />
                  Send
                </Button>
              </div>
            </form>
          </div>

          {/* RIGHT: Live Agent Inspector (Stage, VIP Toggle, Cart, Tool Trace) */}
          <div className="hidden lg:flex flex-col min-h-0 overflow-y-auto p-4 space-y-4 bg-slate-950/40">
            {/* Simulate Returning VIP Toggle */}
            <div className="rounded-lg border border-slate-800 bg-slate-900/90 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <UserCheck className="h-3.5 w-3.5 text-teal-400" />
                  Simulate VIP Customer
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={simulateVip}
                  onClick={() => setSimulateVip((v) => !v)}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors ${
                    simulateVip ? 'bg-teal-500' : 'bg-slate-700'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform mt-0.5 ${
                      simulateVip ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
              <p className="text-[11px] text-slate-400 leading-snug">
                {simulateVip
                  ? 'Active: Saved VIP details (01700000000, Banani, Dhaka) will auto-fill for 1-Tap Checkout.'
                  : 'Off: Behaves like a brand-new first-time shopper.'}
              </p>
            </div>

            {/* State Machine Stage */}
            <div className="rounded-lg border border-slate-800 bg-slate-900/90 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Agent Stage
                </span>
                <span className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${stageBadgeClass}`}>
                  {currentStage}
                </span>
              </div>
              {agentState?.mode === 'update_pending' && (
                <div className="text-[11px] text-amber-300">
                  Modifying pending order: {agentState.target_order_id}
                </div>
              )}
            </div>

            {/* Live Sandbox Cart */}
            <div className="rounded-lg border border-slate-800 bg-slate-900/90 p-3 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                <ShoppingCart className="h-3.5 w-3.5 text-teal-400" />
                Live Cart ({cartItems.length})
              </div>

              {cartItems.length === 0 ? (
                <p className="text-[11px] text-slate-500">Cart is empty.</p>
              ) : (
                <div className="space-y-1.5 text-xs">
                  {cartItems.map((it, idx) => (
                    <div
                      key={`${it.product_id || it.product_title}-${idx}`}
                      className="flex items-center justify-between gap-2 text-slate-300"
                    >
                      <span className="truncate">
                        {it.quantity}x {it.product_title}
                      </span>
                      <span className="font-mono text-slate-200 shrink-0">
                        {currency}
                        {it.line_total ?? (it.unit_price || 0) * (it.quantity || 1)}
                      </span>
                    </div>
                  ))}
                  <div className="border-t border-slate-800 pt-1.5 mt-1.5 space-y-0.5 text-[11px]">
                    <div className="flex justify-between text-slate-400">
                      <span>Delivery</span>
                      <span className="font-mono">
                        {currency}
                        {agentState?.delivery_fee || 0}
                      </span>
                    </div>
                    <div className="flex justify-between font-semibold text-teal-300">
                      <span>Grand Total</span>
                      <span className="font-mono">
                        {currency}
                        {agentState?.grand_total || 0}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {(agentState?.customer_name || agentState?.phone_number || agentState?.delivery_address) && (
                <div className="border-t border-slate-800 pt-2 mt-2 space-y-0.5 text-[11px] text-slate-400">
                  {agentState.customer_name && <div>Name: {agentState.customer_name}</div>}
                  {agentState.phone_number && <div>Phone: {agentState.phone_number}</div>}
                  {agentState.delivery_address && <div>Addr: {agentState.delivery_address}</div>}
                </div>
              )}
            </div>

            {/* Last Turn Tool Trace */}
            <div className="rounded-lg border border-slate-800 bg-slate-900/90 p-3 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                <Wrench className="h-3.5 w-3.5 text-teal-400" />
                Last Turn Tool Trace
              </div>

              {toolTrace.length === 0 ? (
                <p className="text-[11px] text-slate-500">
                  0 tools called (Zero-tool fast reply or waiting for first message).
                </p>
              ) : (
                <div className="space-y-1.5">
                  {toolTrace.map((t, idx) => (
                    <div
                      key={`trace-${idx}`}
                      className="flex items-center justify-between rounded border border-slate-800 bg-slate-950/70 px-2.5 py-1.5 text-[11px] font-mono"
                    >
                      <span className="text-slate-200 truncate">{t.tool}</span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] ${
                          t.ok
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-red-500/15 text-red-300'
                        }`}
                      >
                        {t.ok ? 'OK' : 'ERR'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Sandbox Orders in Session */}
            {sandboxOrders.length > 0 && (
              <div className="rounded-lg border border-slate-800 bg-slate-900/90 p-3 space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Session Sandbox Orders ({sandboxOrders.length})
                </div>
                {sandboxOrders.map((o) => (
                  <div
                    key={o.order_id}
                    className="rounded border border-slate-800 bg-slate-950/70 px-2.5 py-1.5 text-[11px]"
                  >
                    <div className="flex justify-between font-mono text-teal-300">
                      <span>{o.order_id}</span>
                      <span>
                        {currency}
                        {o.total_amount}
                      </span>
                    </div>
                    <div className="text-slate-400 truncate mt-0.5">{o.products}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}