import React, { useState, useEffect, useMemo } from "react";
import {
  Search,
  Check,
  Pencil,
  X,
  Truck,
  Save,
  Trash2,
  AlertTriangle,
  RefreshCw,
  Package,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/use-toast";
import ChannelIcon from "@/components/shared/ChannelIcon";
import axios from "axios";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_URL;

const CORE_FIELD_IDS = new Set([
  "customer_name",
  "phone_number",
  "delivery_address",
  "product_quantity",
]);

const PAGE_SIZE = 25;

// Clean thumbnail with graceful fallback if image URL fails to load
function ProductThumb({ src, alt }) {
  const [failed, setFailed] = useState(false);

  if (!src || failed) {
    return (
      <div className="w-9 h-9 rounded-lg bg-white/5 border border-white/10 flex items-center justify-center shrink-0">
        <Package className="w-4 h-4 text-slate-500" />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt || "Product"}
      onError={() => setFailed(true)}
      className="w-9 h-9 rounded-lg object-cover border border-white/10 shrink-0 bg-slate-800"
    />
  );
}

// Safely extract flat custom_details object from any order record
function getCustomDetailsObj(order) {
  const raw = order?.custom_details;
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw;
  }
  return {};
}

function formatMoney(amount, currencySymbol) {
  const num = Number(amount || 0);
  const formatted = Number.isFinite(num) ? num.toLocaleString() : "0";
  return `${currencySymbol || "$"}${formatted}`;
}

function formatOrderDate(dateStr) {
  if (!dateStr) return "";
  try {
    return new Date(dateStr).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export default function OrderManagement() {
  const [orders, setOrders] = useState([]);
  const [captureFields, setCaptureFields] = useState([]);
  const [currencySymbol, setCurrencySymbol] = useState("$");
  const [canDelete, setCanDelete] = useState(false);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [search, setSearch] = useState("");
  const [currentPage, setCurrentPage] = useState(1);

  const [editOrder, setEditOrder] = useState(null);
  const [editForm, setEditForm] = useState({});
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const { toast } = useToast();

  // Build Auth + Active Workspace headers (matches GrowClient.js behavior)
  const getAuthConfig = () => {
    let token =
      localStorage.getItem("token") || localStorage.getItem("grow_access_token") || "";

    if (!token || token === "undefined" || token === "null") {
      token = "";
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.includes("-auth-token")) {
          try {
            const sessionData = JSON.parse(localStorage.getItem(key));
            token =
              sessionData?.access_token ||
              sessionData?.currentSession?.access_token ||
              "";
            if (token) break;
          } catch {
            console.error("Failed to parse Supabase session data");
          }
        }
      }
    }

    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;

    const workspaceId = localStorage.getItem("grow_active_workspace_id");
    if (workspaceId) headers["X-Workspace-Id"] = workspaceId;

    return { headers };
  };

  const loadOrders = async ({ silent = false } = {}) => {
    try {
      if (silent) setRefreshing(true);
      else setLoading(true);

      const response = await axios.get(`${API_BASE_URL}/orders`, getAuthConfig());

      let fetchedData = [];
      if (Array.isArray(response.data)) {
        fetchedData = response.data;
      } else if (Array.isArray(response.data?.data)) {
        fetchedData = response.data.data;
      } else if (Array.isArray(response.data?.orders)) {
        fetchedData = response.data.orders;
      }

      const meta = response.data?.meta || {};
      setOrders(fetchedData);
      setCaptureFields(Array.isArray(meta.order_capture_fields) ? meta.order_capture_fields : []);
      setCurrencySymbol(meta.currency_symbol || "$");
      setCanDelete(Boolean(meta.can_delete));
    } catch (error) {
      console.error("Order load error from server:", error);
      if (!silent) setOrders([]);
      toast({
        title: "Failed to load orders",
        description: error.response?.data?.error || "Could not connect to server.",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadOrders();
  }, []);

  // 1-to-1 Mirror: Every non-core active field from Bot Config becomes a dynamic column
  const extraColumns = useMemo(() => {
    const seen = new Set();
    return (captureFields || []).filter((f) => {
      if (!f || !f.id || CORE_FIELD_IDS.has(f.id) || seen.has(f.id)) return false;
      seen.add(f.id);
      return true;
    });
  }, [captureFields]);

  // Search strictly by Order ID, Customer Name, or Phone Number
  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return orders || [];
    const normalizedIdQuery = query.replace(/^#/, "");

    return (orders || []).filter((o) => {
      const nameMatch = String(o.customer_name || "").toLowerCase().includes(query);
      const phoneMatch = String(o.customer_phone || "").toLowerCase().includes(query);
      const orderIdStr = String(o.order_id || "").toLowerCase();
      const orderIdMatch =
        orderIdStr.includes(query) ||
        (normalizedIdQuery && orderIdStr.includes(normalizedIdQuery));
      return nameMatch || phoneMatch || orderIdMatch;
    });
  }, [orders, search]);

  // Reset to page 1 whenever search changes
  useEffect(() => {
    setCurrentPage(1);
  }, [search]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedOrders = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filtered.slice(start, start + PAGE_SIZE);
  }, [filtered, safePage]);

  const handleConfirm = async (order) => {
    try {
      const res = await axios.patch(
        `${API_BASE_URL}/orders/${order.id}`,
        { status: "confirmed" },
        getAuthConfig()
      );
      const updated = res.data?.data;
      setOrders((prev) =>
        prev.map((o) => (o.id === order.id ? { ...o, ...(updated || { status: "confirmed" }) } : o))
      );
      toast({ title: `Order ${order.order_id || ""} confirmed` });
    } catch (e) {
      toast({
        title: "Failed to confirm order",
        description: e.response?.data?.error || "Server error",
        variant: "destructive",
      });
    }
  };

  const handleCancel = async (order) => {
    try {
      const res = await axios.patch(
        `${API_BASE_URL}/orders/${order.id}`,
        { status: "cancelled" },
        getAuthConfig()
      );
      const updated = res.data?.data;
      setOrders((prev) =>
        prev.map((o) => (o.id === order.id ? { ...o, ...(updated || { status: "cancelled" }) } : o))
      );
      toast({ title: `Order ${order.order_id || ""} cancelled` });
    } catch (e) {
      toast({
        title: "Failed to cancel order",
        description: e.response?.data?.error || "Server error",
        variant: "destructive",
      });
    }
  };

  const handleEditOpen = (order) => {
    const existingCustom = getCustomDetailsObj(order);
    const customValues = {};
    extraColumns.forEach((col) => {
      const val = existingCustom[col.id];
      customValues[col.id] = val !== undefined && val !== null ? String(val) : "";
    });

    setEditOrder(order);
    setEditForm({
      customer_name: order.customer_name || "",
      customer_phone: order.customer_phone || "",
      address: order.address || "",
      products: order.products || "",
      quantity: String(order.quantity ?? 1),
      delivery_charge: String(order.delivery_charge ?? 0),
      total_amount: String(order.total_amount ?? 0),
      status: order.status || "pending",
      custom_details: customValues,
    });
  };

  const handleEditSave = async () => {
    if (!editOrder || isSavingEdit) return;

    const parsedQty = parseInt(editForm.quantity, 10);
    if (!Number.isFinite(parsedQty) || parsedQty < 1) {
      toast({ title: "Quantity must be 1 or greater", variant: "destructive" });
      return;
    }

    const parsedDelivery = parseFloat(editForm.delivery_charge);
    if (!Number.isFinite(parsedDelivery) || parsedDelivery < 0) {
      toast({ title: "Delivery charge must be 0 or greater", variant: "destructive" });
      return;
    }

    const parsedTotal = parseFloat(editForm.total_amount);
    if (!Number.isFinite(parsedTotal) || parsedTotal < 0) {
      toast({ title: "Total amount must be 0 or greater", variant: "destructive" });
      return;
    }

    try {
      setIsSavingEdit(true);
      const payload = {
        customer_name: editForm.customer_name,
        customer_phone: editForm.customer_phone,
        address: editForm.address,
        products: editForm.products,
        quantity: parsedQty,
        delivery_charge: parsedDelivery,
        total_amount: parsedTotal,
        status: editForm.status || "pending",
        custom_details: editForm.custom_details || {},
      };

      const res = await axios.put(
        `${API_BASE_URL}/orders/${editOrder.id}`,
        payload,
        getAuthConfig()
      );
      const updatedOrder = res.data?.data;

      setOrders((prev) =>
        prev.map((o) => (o.id === editOrder.id ? { ...o, ...(updatedOrder || payload) } : o))
      );
      setEditOrder(null);
      toast({ title: `Order ${editOrder.order_id || ""} updated` });
    } catch (e) {
      toast({
        title: "Failed to update order",
        description: e.response?.data?.error || "Server error",
        variant: "destructive",
      });
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleteTarget || isDeleting) return;

    try {
      setIsDeleting(true);
      await axios.delete(`${API_BASE_URL}/orders/${deleteTarget.id}`, getAuthConfig());
      setOrders((prev) => prev.filter((o) => o.id !== deleteTarget.id));
      toast({ title: `Order ${deleteTarget.order_id || ""} permanently deleted` });
      setDeleteTarget(null);
    } catch (e) {
      toast({
        title: "Failed to delete order",
        description: e.response?.data?.error || "You may not have permission to delete orders.",
        variant: "destructive",
      });
    } finally {
      setIsDeleting(false);
    }
  };

  const statusBadge = (status) => {
    const map = {
      pending: "bg-amber-500/10 text-amber-400 border border-amber-500/20",
      confirmed: "bg-green-500/10 text-green-400 border border-green-500/20",
      shipped: "bg-blue-500/10 text-blue-400 border border-blue-500/20",
      delivered: "bg-teal-500/10 text-teal-300 border border-teal-500/20",
      cancelled: "bg-red-500/10 text-red-400 border border-red-500/20",
    };
    return (
      <span
        className={`text-xs px-2.5 py-1 rounded-full capitalize whitespace-nowrap ${
          map[status] || map.pending
        }`}
      >
        {status || "pending"}
      </span>
    );
  };

  const totalColCount = 10 + extraColumns.length;

  if (loading) {
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="w-8 h-8 border-4 border-teal-500/20 border-t-teal-500 rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div className="p-8">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 mb-8">
        <div>
          <h1 className="text-2xl font-bold text-white">Order Management</h1>
          <p className="text-slate-500 mt-1">
            Live orders synced with your Bot Configuration fields
          </p>
        </div>
        <div className="flex items-center gap-3 text-sm text-slate-400">
          <span className="px-3 py-1.5 rounded-lg bg-white/5 border border-white/10">
            {orders.length} total orders
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => loadOrders({ silent: true })}
            disabled={refreshing}
            className="border-white/10 bg-white/5 text-slate-300 hover:bg-white/10 hover:text-white gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>
      </div>

      {/* Search Bar (Name, Phone, Order ID) */}
      <div className="relative mb-5 max-w-md">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500" />
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search by Order ID, customer name, or phone..."
          className="pl-10 bg-white/5 border-white/10 text-white placeholder:text-slate-500"
        />
      </div>

      {/* Dynamic Mirror Orders Table */}
      <div className="rounded-xl border border-white/10 overflow-hidden bg-slate-950/30">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="bg-white/[0.02] border-b border-white/10 text-left">
                <th className="p-4 text-xs font-medium text-slate-400 uppercase tracking-wider whitespace-nowrap">
                  Order ID
                </th>
                <th className="p-4 text-xs font-medium text-slate-400 uppercase tracking-wider whitespace-nowrap">
                  Customer
                </th>
                <th className="p-4 text-xs font-medium text-slate-400 uppercase tracking-wider whitespace-nowrap">
                  Phone
                </th>
                <th className="p-4 text-xs font-medium text-slate-400 uppercase tracking-wider whitespace-nowrap">
                  Address
                </th>
                <th className="p-4 text-xs font-medium text-slate-400 uppercase tracking-wider whitespace-nowrap">
                  Product
                </th>
                <th className="p-4 text-xs font-medium text-slate-400 uppercase tracking-wider whitespace-nowrap text-center">
                  Qty
                </th>
                <th className="p-4 text-xs font-medium text-slate-400 uppercase tracking-wider whitespace-nowrap">
                  Delivery Charge
                </th>
                <th className="p-4 text-xs font-medium text-slate-400 uppercase tracking-wider whitespace-nowrap">
                  Total
                </th>

                {/* Dynamic 1-to-1 Custom Columns from Bot Config */}
                {extraColumns.map((col) => (
                  <th
                    key={col.id}
                    className="p-4 text-xs font-medium text-teal-400/90 uppercase tracking-wider whitespace-nowrap"
                  >
                    {col.label}
                  </th>
                ))}

                <th className="p-4 text-xs font-medium text-slate-400 uppercase tracking-wider whitespace-nowrap">
                  Status
                </th>
                <th className="p-4 text-xs font-medium text-slate-400 uppercase tracking-wider whitespace-nowrap text-right">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {paginatedOrders.length === 0 ? (
                <tr>
                  <td colSpan={totalColCount} className="text-center py-12 text-sm text-slate-500">
                    <Truck className="w-10 h-10 mx-auto mb-3 text-slate-700" />
                    {search ? "No matching orders found." : "No orders found yet."}
                  </td>
                </tr>
              ) : (
                paginatedOrders.map((order) => {
                  const customDetails = getCustomDetailsObj(order);
                  const orderDate = formatOrderDate(order.created_at);

                  return (
                    <tr
                      key={order.id}
                      className="border-b border-white/5 hover:bg-white/[0.02] transition-colors"
                    >
                      {/* ORDER ID + subtle date */}
                      <td className="p-4 whitespace-nowrap">
                        <div className="text-sm font-mono font-semibold text-teal-400">
                          {order.order_id || "N/A"}
                        </div>
                        {orderDate && (
                          <div className="text-[11px] text-slate-500 mt-0.5">{orderDate}</div>
                        )}
                      </td>

                      {/* CUSTOMER + channel icon */}
                      <td className="p-4 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          {order.channel && <ChannelIcon channel={order.channel} />}
                          <span className="text-sm text-white font-medium">
                            {order.customer_name || "—"}
                          </span>
                        </div>
                      </td>

                      {/* PHONE */}
                      <td className="p-4 text-sm text-slate-300 whitespace-nowrap">
                        {order.customer_phone || "—"}
                      </td>

                      {/* ADDRESS */}
                      <td
                        className="p-4 text-sm text-slate-400 max-w-[200px] truncate"
                        title={order.address || ""}
                      >
                        {order.address || "—"}
                      </td>

                      {/* PRODUCT + THUMBNAIL */}
                      <td className="p-4">
                        <div className="flex items-center gap-2.5 min-w-[160px] max-w-[240px]">
                          <ProductThumb src={order.product_image} alt={order.products} />
                          <span
                            className="text-sm text-slate-200 truncate"
                            title={order.products || ""}
                          >
                            {order.products || "—"}
                          </span>
                        </div>
                      </td>

                      {/* QTY */}
                      <td className="p-4 text-sm font-mono text-slate-200 text-center whitespace-nowrap">
                        {order.quantity ?? 1}
                      </td>

                      {/* DELIVERY CHARGE */}
                      <td className="p-4 text-sm text-slate-300 whitespace-nowrap">
                        {formatMoney(order.delivery_charge, currencySymbol)}
                      </td>

                      {/* TOTAL */}
                      <td className="p-4 text-sm font-semibold text-teal-400 whitespace-nowrap">
                        {formatMoney(order.total_amount, currencySymbol)}
                      </td>

                      {/* DYNAMIC CUSTOM FIELDS */}
                      {extraColumns.map((col) => {
                        const rawVal = customDetails[col.id];
                        const displayVal =
                          rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== ""
                            ? typeof rawVal === "object"
                              ? JSON.stringify(rawVal)
                              : String(rawVal)
                            : "—";
                        return (
                          <td
                            key={col.id}
                            className="p-4 text-sm text-slate-300 max-w-[180px] truncate"
                            title={displayVal !== "—" ? displayVal : ""}
                          >
                            {displayVal}
                          </td>
                        );
                      })}

                      {/* STATUS */}
                      <td className="p-4 whitespace-nowrap">{statusBadge(order.status)}</td>

                      {/* ACTIONS */}
                      <td className="p-4 whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1">
                          {order.status === "pending" && (
                            <button
                              type="button"
                              onClick={() => handleConfirm(order)}
                              title="Confirm Order"
                              className="p-2 rounded-lg hover:bg-green-500/10 text-slate-400 hover:text-green-400 transition-colors"
                            >
                              <Check className="w-4 h-4" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleEditOpen(order)}
                            title="Edit Order"
                            className="p-2 rounded-lg hover:bg-white/5 text-slate-400 hover:text-white transition-colors"
                          >
                            <Pencil className="w-4 h-4" />
                          </button>
                          {order.status !== "cancelled" && (
                            <button
                              type="button"
                              onClick={() => handleCancel(order)}
                              title="Cancel Order"
                              className="p-2 rounded-lg hover:bg-amber-500/10 text-slate-400 hover:text-amber-400 transition-colors"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          )}
                          {canDelete && (
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(order)}
                              title="Permanently Delete Order"
                              className="p-2 rounded-lg hover:bg-red-500/10 text-slate-500 hover:text-red-400 transition-colors"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        {filtered.length > PAGE_SIZE && (
          <div className="flex items-center justify-between px-4 py-3 border-t border-white/10 bg-white/[0.01] text-xs text-slate-400">
            <span>
              Showing {(safePage - 1) * PAGE_SIZE + 1}–
              {Math.min(safePage * PAGE_SIZE, filtered.length)} of {filtered.length} orders
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={safePage <= 1}
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                className="h-7 px-2 border-white/10 bg-white/5 text-slate-300 hover:bg-white/10 disabled:opacity-40"
              >
                <ChevronLeft className="w-4 h-4" />
              </Button>
              <span className="text-slate-300">
                Page {safePage} / {totalPages}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={safePage >= totalPages}
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                className="h-7 px-2 border-white/10 bg-white/5 text-slate-300 hover:bg-white/10 disabled:opacity-40"
              >
                <ChevronRight className="w-4 h-4" />
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Edit Order Modal (Core + Dynamic Custom Fields) */}
      <Dialog open={!!editOrder} onOpenChange={(v) => !v && !isSavingEdit && setEditOrder(null)}>
        <DialogContent className="bg-slate-900 border-white/10 text-white max-w-lg max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-white">
              Edit Order — {editOrder?.order_id || "N/A"}
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-4 pt-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-slate-400 mb-1.5 block">Customer Name</label>
                <Input
                  value={editForm.customer_name || ""}
                  onChange={(e) => setEditForm({ ...editForm, customer_name: e.target.value })}
                  className="bg-white/5 border-white/10 text-white"
                />
              </div>
              <div>
                <label className="text-xs text-slate-400 mb-1.5 block">Phone Number</label>
                <Input
                  value={editForm.customer_phone || ""}
                  onChange={(e) => setEditForm({ ...editForm, customer_phone: e.target.value })}
                  className="bg-white/5 border-white/10 text-white"
                />
              </div>
            </div>

            <div>
              <label className="text-xs text-slate-400 mb-1.5 block">Delivery Address</label>
              <Input
                value={editForm.address || ""}
                onChange={(e) => setEditForm({ ...editForm, address: e.target.value })}
                className="bg-white/5 border-white/10 text-white"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="text-xs text-slate-400 mb-1.5 block">Product</label>
                <Input
                  value={editForm.products || ""}
                  onChange={(e) => setEditForm({ ...editForm, products: e.target.value })}
                  className="bg-white/5 border-white/10 text-white"
                />
              </div>
              <div>
                <label className="text-xs text-slate-400 mb-1.5 block">Quantity</label>
                <Input
                  type="number"
                  min="1"
                  value={editForm.quantity ?? "1"}
                  onChange={(e) => setEditForm({ ...editForm, quantity: e.target.value })}
                  className="bg-white/5 border-white/10 text-white"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="text-xs text-slate-400 mb-1.5 block">
                  Delivery Charge ({currencySymbol})
                </label>
                <Input
                  type="number"
                  min="0"
                  step="any"
                  value={editForm.delivery_charge ?? "0"}
                  onChange={(e) => setEditForm({ ...editForm, delivery_charge: e.target.value })}
                  className="bg-white/5 border-white/10 text-white"
                />
              </div>
              <div>
                <label className="text-xs text-slate-400 mb-1.5 block">
                  Total ({currencySymbol})
                </label>
                <Input
                  type="number"
                  min="0"
                  step="any"
                  value={editForm.total_amount ?? "0"}
                  onChange={(e) => setEditForm({ ...editForm, total_amount: e.target.value })}
                  className="bg-white/5 border-white/10 text-white"
                />
              </div>
              <div>
                <label className="text-xs text-slate-400 mb-1.5 block">Status</label>
                <select
                  value={editForm.status || "pending"}
                  onChange={(e) => setEditForm({ ...editForm, status: e.target.value })}
                  className="w-full h-10 rounded-md border border-white/10 bg-slate-800 px-3 text-sm text-white focus:outline-none focus:border-teal-500"
                >
                  <option value="pending">Pending</option>
                  <option value="confirmed">Confirmed</option>
                  <option value="shipped">Shipped</option>
                  <option value="delivered">Delivered</option>
                  <option value="cancelled">Cancelled</option>
                </select>
              </div>
            </div>

            {/* Dynamic Custom Fields Section */}
            {extraColumns.length > 0 && (
              <div className="pt-3 border-t border-white/10 space-y-3">
                <div className="text-xs font-semibold uppercase tracking-wider text-teal-400">
                  Custom Checkout Fields
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {extraColumns.map((col) => (
                    <div key={col.id}>
                      <label className="text-xs text-slate-400 mb-1.5 block">{col.label}</label>
                      <Input
                        value={editForm.custom_details?.[col.id] || ""}
                        onChange={(e) =>
                          setEditForm((prev) => ({
                            ...prev,
                            custom_details: {
                              ...(prev.custom_details || {}),
                              [col.id]: e.target.value,
                            },
                          }))
                        }
                        placeholder={`Enter ${col.label}...`}
                        className="bg-white/5 border-white/10 text-white placeholder:text-slate-500"
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}

            <Button
              type="button"
              onClick={handleEditSave}
              disabled={isSavingEdit}
              className="w-full bg-teal-500 hover:bg-teal-600 text-slate-950 font-semibold mt-2 disabled:opacity-60"
            >
              <Save className="w-4 h-4 mr-2" />
              {isSavingEdit ? "Saving..." : "Save Changes"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Hard Delete Confirmation Modal (Owner / Admin Only) */}
      <Dialog
        open={!!deleteTarget}
        onOpenChange={(v) => !v && !isDeleting && setDeleteTarget(null)}
      >
        <DialogContent className="bg-slate-900 border-red-500/30 text-white max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-red-400">
              <AlertTriangle className="w-5 h-5" />
              Delete Order Permanently?
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4 pt-2">
            <p className="text-sm text-slate-300">
              Are you sure you want to permanently delete order{" "}
              <span className="font-mono font-semibold text-white">
                {deleteTarget?.order_id || "N/A"}
              </span>{" "}
              for <span className="font-semibold text-white">{deleteTarget?.customer_name || "this customer"}</span>?
              This action cannot be undone.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                disabled={isDeleting}
                onClick={() => setDeleteTarget(null)}
                className="border-slate-700 text-slate-300 hover:bg-slate-800"
              >
                Cancel
              </Button>
              <Button
                type="button"
                disabled={isDeleting}
                onClick={handleDeleteConfirm}
                className="bg-red-600 hover:bg-red-500 text-white font-medium disabled:opacity-60"
              >
                {isDeleting ? "Deleting..." : "Delete Permanently"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}