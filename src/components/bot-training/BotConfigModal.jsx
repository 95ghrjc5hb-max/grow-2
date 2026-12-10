import React, { useState, useEffect } from 'react';
import { X, Plus, Check, Trash2, Pencil } from 'lucide-react';
import { Button } from '../ui/button';
import { LANGUAGES } from '../../constants/languages';

const CORE_FIELD_IDS = new Set([
  'customer_name',
  'phone_number',
  'delivery_address',
  'product_quantity',
]);

const MAX_EXTRA_FIELDS = 20;

const PRESET_FIELDS = [
  { id: 'customer_name', label: 'Customer Name' },
  { id: 'phone_number', label: 'Phone Number' },
  { id: 'delivery_address', label: 'Delivery Address' },
  { id: 'product_quantity', label: 'Product Quantity' },
  { id: 'size_color', label: 'Size / Color Variant' },
  { id: 'email_address', label: 'Email Address' },
  { id: 'payment_method', label: 'Payment Method' },
  { id: 'city_postal', label: 'City & Postal Code' },
  { id: 'delivery_note', label: 'Delivery Note / Instructions' },
];

// Deterministic & international-safe key generator (removing & re-adding same name restores old data)
function generateFieldId(label) {
  const trimmed = String(label || '').trim();
  const asciiSlug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (asciiSlug) return asciiSlug.slice(0, 48);

  // Deterministic FNV-1a hash for non-ASCII names (Bangla, Arabic, etc.)
  let hash = 2166136261;
  const normalized = trimmed.toLowerCase();
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `custom_${(hash >>> 0).toString(36)}`;
}

function normalizeField(field) {
  const id = field?.id ? String(field.id) : generateFieldId(field?.label);
  return {
    id,
    label: String(field?.label || id).trim(),
    required: typeof field?.required === 'boolean' ? field.required : true,
    ...(field?.isCustom ? { isCustom: true } : {}),
  };
}

export default function BotConfigModal({ isOpen, onClose, configForm, onSave }) {
const [form, setForm] = useState({
    support_contact: '',
    system_prompt: '',
    bot_language: 'auto',
    vip_memory_enabled: true,
    abandoned_cart_enabled: false,
    abandoned_cart_delay_minutes: 120,
  });

  const [selectedFields, setSelectedFields] = useState([]);
  const [customFieldName, setCustomFieldName] = useState('');
  const [isAddingCustom, setIsAddingCustom] = useState(false);
  const [fieldError, setFieldError] = useState('');

  // Rename-safe inline label editing for custom fields (keeps id unchanged)
  const [editingFieldId, setEditingFieldId] = useState(null);
  const [editingFieldLabel, setEditingFieldLabel] = useState('');

  // Delivery rules state
  const [deliveryRules, setDeliveryRules] = useState([]);
  const [zoneInput, setZoneInput] = useState('');
  const [feeInput, setFeeInput] = useState('');
  const [paymentTypeInput, setPaymentTypeInput] = useState('Cash on Delivery');
  const [isAddingDelivery, setIsAddingDelivery] = useState(false);
  const [deliveryError, setDeliveryError] = useState('');

  // Async save state (prevents double-submit and keeps modal open if save fails)
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState('');

  // Load existing configuration and fields from database when modal opens
  useEffect(() => {
   if (isOpen && configForm) {
      setForm({
        support_contact: configForm.support_contact || '',
        system_prompt: configForm.system_prompt || '',
        bot_language: configForm.bot_language || 'auto',
        vip_memory_enabled: configForm.vip_memory_enabled !== false,
        abandoned_cart_enabled: Boolean(configForm.abandoned_cart_enabled),
        abandoned_cart_delay_minutes: Number(configForm.abandoned_cart_delay_minutes) || 120,
      });

      if (Array.isArray(configForm.order_capture_fields) && configForm.order_capture_fields.length > 0) {
        setSelectedFields(configForm.order_capture_fields.map(normalizeField));
      } else {
        setSelectedFields([
          { id: 'customer_name', label: 'Customer Name', required: true },
          { id: 'phone_number', label: 'Phone Number', required: true },
          { id: 'delivery_address', label: 'Delivery Address', required: true },
          { id: 'product_quantity', label: 'Product Quantity', required: true },
        ]);
      }

      if (Array.isArray(configForm.delivery_rules)) {
        setDeliveryRules(configForm.delivery_rules);
      } else {
        setDeliveryRules([]);
      }

      setCustomFieldName('');
      setIsAddingCustom(false);
      setFieldError('');
      setEditingFieldId(null);
      setEditingFieldLabel('');
      setDeliveryError('');
      setSaveError('');
      setIsSaving(false);
    }
  }, [isOpen, configForm]);

  if (!isOpen) return null;

  const extraFieldCount = selectedFields.filter((f) => !CORE_FIELD_IDS.has(f.id)).length;

  // Toggle preset fields
  const togglePresetField = (preset) => {
    setFieldError('');
    const exists = selectedFields.some((f) => f.id === preset.id);
    if (exists) {
      setSelectedFields(selectedFields.filter((f) => f.id !== preset.id));
    } else {
      if (!CORE_FIELD_IDS.has(preset.id) && extraFieldCount >= MAX_EXTRA_FIELDS) {
        setFieldError(`Maximum ${MAX_EXTRA_FIELDS} extra/custom fields allowed to keep AI checkout accurate.`);
        return;
      }
      setSelectedFields([...selectedFields, { ...preset, required: true }]);
    }
  };

  // Toggle Required / Optional for any active field
  const toggleFieldRequired = (fieldId) => {
    setSelectedFields((prev) =>
      prev.map((f) => (f.id === fieldId ? { ...f, required: !f.required } : f))
    );
  };

  // Add custom field dynamically (+ Add your own way)
  const handleAddCustomField = () => {
    const trimmed = customFieldName.trim();
    if (!trimmed) return;
    setFieldError('');

    const baseId = generateFieldId(trimmed);

    // If user typed an existing preset name, activate that preset cleanly
    const matchingPreset = PRESET_FIELDS.find(
      (p) => p.id === baseId || p.label.toLowerCase() === trimmed.toLowerCase()
    );

    // Prefix custom field IDs with "cf_" so they can never collide with core/system keys
    const targetId = matchingPreset
      ? matchingPreset.id
      : baseId.startsWith('cf_')
        ? baseId
        : `cf_${baseId}`;

    // Prevent duplicates by id or label
    if (
      selectedFields.some(
        (f) =>
          f.id === targetId ||
          f.id === baseId ||
          f.label.toLowerCase() === trimmed.toLowerCase()
      )
    ) {
      setFieldError(`"${trimmed}" is already added.`);
      return;
    }

    if (!matchingPreset || !CORE_FIELD_IDS.has(matchingPreset.id)) {
      if (extraFieldCount >= MAX_EXTRA_FIELDS) {
        setFieldError(`Maximum ${MAX_EXTRA_FIELDS} extra/custom fields allowed to keep AI checkout accurate.`);
        return;
      }
    }

    const newField = matchingPreset
      ? { ...matchingPreset, required: true }
      : {
          id: targetId,
          label: trimmed,
          isCustom: true,
          required: true,
        };

    setSelectedFields([...selectedFields, newField]);
    setCustomFieldName('');
    setIsAddingCustom(false);
  };
  // Remove a field from active list (hides column in Order Management; DB data stays safe)
  const handleRemoveField = (fieldId) => {
    setFieldError('');
    if (editingFieldId === fieldId) {
      setEditingFieldId(null);
      setEditingFieldLabel('');
    }
    setSelectedFields(selectedFields.filter((f) => f.id !== fieldId));
  };

  // Rename-safe label update (keeps field.id intact so historical order data never breaks)
  const handleStartRename = (field) => {
    setFieldError('');
    setEditingFieldId(field.id);
    setEditingFieldLabel(field.label);
  };

  const handleSaveRename = (fieldId) => {
    const trimmed = editingFieldLabel.trim();
    if (!trimmed) {
      setEditingFieldId(null);
      return;
    }

    const duplicateLabel = selectedFields.some(
      (f) => f.id !== fieldId && f.label.toLowerCase() === trimmed.toLowerCase()
    );
    if (duplicateLabel) {
      setFieldError(`Another field already uses the name "${trimmed}".`);
      setEditingFieldId(null);
      return;
    }

    setFieldError('');
    setSelectedFields((prev) =>
      prev.map((f) => (f.id === fieldId ? { ...f, label: trimmed } : f))
    );
    setEditingFieldId(null);
    setEditingFieldLabel('');
  };

  // Add delivery rule with duplicate zone & negative fee protection
  const handleAddDeliveryRule = () => {
    const zone = zoneInput.trim();
    if (!zone || feeInput === '') return;

    const parsedFee = parseFloat(feeInput);
    if (Number.isNaN(parsedFee) || parsedFee < 0) {
      setDeliveryError('Delivery fee must be 0 or greater.');
      return;
    }

    const isDuplicate = deliveryRules.some(
      (r) => String(r.zone || '').trim().toLowerCase() === zone.toLowerCase()
    );
    if (isDuplicate) {
      setDeliveryError(`Shipping zone "${zone}" already exists.`);
      return;
    }

    setDeliveryError('');
    setDeliveryRules([
      ...deliveryRules,
      {
        id: Date.now().toString(),
        zone,
        fee: parsedFee,
        payment_type: paymentTypeInput,
      },
    ]);
    setZoneInput('');
    setFeeInput('');
    setIsAddingDelivery(false);
  };

  const handleRemoveDeliveryRule = (ruleId) => {
    setDeliveryError('');
    setDeliveryRules(deliveryRules.filter((r) => r.id !== ruleId));
  };

  // Handle final submission to parent component
  const handleSubmit = async (e) => {
    e.preventDefault();
    if (isSaving) return;

    setSaveError('');
    setIsSaving(true);
    try {
     await onSave({
        support_contact: form.support_contact,
        system_prompt: form.system_prompt,
        bot_language: form.bot_language || 'auto',
        currency_symbol: configForm?.currency_symbol || '$',
        order_capture_fields: selectedFields.map(normalizeField),
        delivery_rules: deliveryRules,
        vip_memory_enabled: Boolean(form.vip_memory_enabled),
        abandoned_cart_enabled: Boolean(form.abandoned_cart_enabled),
        abandoned_cart_delay_minutes: Number(form.abandoned_cart_delay_minutes) || 120,
      });
      onClose();
    } catch (err) {
      setSaveError(err?.message || 'Failed to save configuration. Your changes are still here—please try again.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
      <div className="relative w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-xl border border-slate-700 bg-slate-900 p-6 shadow-2xl text-slate-100">
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-slate-800 pb-4 mb-4">
          <div className="flex items-center gap-2">
            <span className="text-teal-400"></span>
            <h2 className="text-lg font-semibold">AI Bot Configuration</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-50"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Human Support / Escalation Contact */}
          <div>
            <label className="text-xs text-slate-300 font-medium">
              Human Support &amp; Escalation Contact
            </label>
            <input
              type="text"
              placeholder="e.g. Email, phone number, helpdesk link, or social handle..."
              value={form.support_contact}
              onChange={(e) => setForm({ ...form, support_contact: e.target.value })}
              className="w-full mt-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-teal-500"
            />
            <p className="text-[11px] text-slate-400 mt-1">
              When the AI cannot answer an unknown query after 1-2 attempts, it will provide this contact directly to the customer.
            </p>
          </div>

          {/* System Prompt */}
          <div>
            <label className="text-xs text-slate-400">System Prompt</label>
            <textarea
              rows={3}
              value={form.system_prompt}
              onChange={(e) => setForm({ ...form, system_prompt: e.target.value })}
              placeholder="Use this product inventory dataset as the primary ground-truth..."
              className="w-full mt-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-white focus:outline-none focus:border-teal-500"
            />
          </div>

          {/* Bot Reply Language */}
          <div>
            <label className="text-xs text-slate-300 font-medium">Bot Reply Language</label>
            <select
              value={form.bot_language}
              onChange={(e) => setForm({ ...form, bot_language: e.target.value })}
              className="w-full mt-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-white focus:outline-none focus:border-teal-500"
            >
              {LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.code === 'auto' ? lang.name : `${lang.name} (${lang.native})`}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-slate-400 mt-1">
              Select the language your bot will use to reply to customers, or Auto to match each customer&apos;s language.
            </p>
          </div>

          {/* AI Order Capture Fields */}
          <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-4 space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-sm font-medium text-slate-200">AI Order Capture Fields</h3>
                <p className="text-xs text-slate-400">
                  Select fields &amp; set Required / Optional. Extra fields automatically sync as columns in Order Management.
                </p>
              </div>
              <span className="shrink-0 text-[11px] text-slate-400 bg-slate-900 border border-slate-800 rounded-md px-2 py-0.5">
                Extra: {extraFieldCount}/{MAX_EXTRA_FIELDS}
              </span>
            </div>

            {/* Chips Container */}
            <div className="flex flex-wrap gap-2 pt-1">
              {/* Preset Chips */}
              {PRESET_FIELDS.map((field) => {
                const isSelected = selectedFields.some((f) => f.id === field.id);
                return (
                  <button
                    type="button"
                    key={field.id}
                    onClick={() => togglePresetField(field)}
                    className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-all ${
                      isSelected
                        ? 'bg-teal-500/20 text-teal-300 border border-teal-500/40'
                        : 'bg-slate-800/80 text-slate-400 border border-slate-700 hover:border-slate-600'
                    }`}
                  >
                    {isSelected && <Check className="h-3.5 w-3.5" />}
                    {field.label}
                  </button>
                );
              })}

              {/* Custom Added Chips */}
              {selectedFields
                .filter((f) => !PRESET_FIELDS.some((p) => p.id === f.id))
                .map((customField) => (
                  <div
                    key={customField.id}
                    className="flex items-center gap-1.5 rounded-full bg-teal-500/20 border border-teal-500/40 px-3 py-1.5 text-xs font-medium text-teal-300"
                  >
                    <Check className="h-3.5 w-3.5" />
                    <span>{customField.label}</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveField(customField.id)}
                      className="ml-1 hover:text-red-400"
                      title="Hide field (existing order data stays in DB)"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ))}

              {/* + Add Your Own Way Input / Button */}
              {isAddingCustom ? (
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    autoFocus
                    placeholder="Field name (e.g. Color, Note)"
                    value={customFieldName}
                    onChange={(e) => setCustomFieldName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddCustomField();
                      }
                    }}
                    className="rounded-full border border-teal-500 bg-slate-800 px-3 py-1 text-xs text-white focus:outline-none"
                  />
                  <Button
                    type="button"
                    size="sm"
                    onClick={handleAddCustomField}
                    className="h-6 rounded-full px-2.5 text-xs bg-teal-600 hover:bg-teal-500"
                  >
                    Add
                  </Button>
                  <button
                    type="button"
                    onClick={() => {
                      setIsAddingCustom(false);
                      setCustomFieldName('');
                      setFieldError('');
                    }}
                    className="text-slate-400 hover:text-white text-xs"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setFieldError('');
                    setIsAddingCustom(true);
                  }}
                  className="flex items-center gap-1 rounded-full border border-dashed border-slate-600 bg-slate-800/40 px-3 py-1.5 text-xs text-slate-300 hover:border-teal-400 hover:text-teal-300"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add your own way
                </button>
              )}
            </div>

            {fieldError && (
              <p className="text-xs text-amber-400">{fieldError}</p>
            )}

            {/* Active Fields: Required / Optional Toggle + Rename-Safe Control */}
            {selectedFields.length > 0 && (
              <div className="space-y-1.5 pt-2 border-t border-slate-800/80">
                <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
                  Field Rules (Click to toggle Required / Optional)
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {selectedFields.map((field) => {
                    const isCustom = !PRESET_FIELDS.some((p) => p.id === field.id);
                    const isEditing = editingFieldId === field.id;
                    return (
                      <div
                        key={field.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/90 px-3 py-1.5 text-xs"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          {isEditing ? (
                            <input
                              type="text"
                              autoFocus
                              value={editingFieldLabel}
                              onChange={(e) => setEditingFieldLabel(e.target.value)}
                              onBlur={() => handleSaveRename(field.id)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  handleSaveRename(field.id);
                                } else if (e.key === 'Escape') {
                                  setEditingFieldId(null);
                                }
                              }}
                              className="w-full rounded border border-teal-500 bg-slate-800 px-1.5 py-0.5 text-xs text-white focus:outline-none"
                            />
                          ) : (
                            <>
                              <span className="truncate text-slate-200 font-medium" title={field.label}>
                                {field.label}
                              </span>
                              {isCustom && (
                                <button
                                  type="button"
                                  onClick={() => handleStartRename(field)}
                                  className="text-slate-500 hover:text-teal-300 shrink-0"
                                  title="Rename label (keeps saved order data)"
                                >
                                  <Pencil className="h-3 w-3" />
                                </button>
                              )}
                            </>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => toggleFieldRequired(field.id)}
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold transition-colors ${
                              field.required
                                ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40 hover:bg-amber-500/30'
                                : 'bg-slate-800 text-slate-400 border border-slate-700 hover:text-slate-200'
                            }`}
                          >
                            {field.required ? 'Required' : 'Optional'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemoveField(field.id)}
                            className="text-slate-500 hover:text-red-400"
                            title="Hide field"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Live AI Schema Preview */}
            <div className="mt-3 rounded-md bg-slate-900 p-3 border border-slate-800/80 text-xs font-mono space-y-1">
              <div className="text-teal-400 font-semibold mb-1 flex items-center gap-1">
                 AI CHECKOUT SCHEMA PREVIEW:
              </div>
              {selectedFields.map((f) => (
                <div key={f.id} className="text-slate-300">
                  <span className="text-teal-300">{f.label}</span>: &lt;collected from customer&gt;{' '}
                  <span className={f.required ? 'text-amber-400' : 'text-slate-500'}>
                    [{f.required ? 'required' : 'optional'}]
                  </span>
                </div>
              ))}
              <div className="text-amber-400 font-medium">Total Price: &lt;auto calculated&gt;</div>
            </div>
          </div>

          {/* Dynamic Delivery Rules */}
          <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-4 space-y-3 mt-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-medium text-slate-200">Custom Delivery &amp; Shipping Rules</h3>
                <p className="text-xs text-slate-400">
                  Add shipping zones, fees, and payment rules for your store:
                </p>
              </div>
              {!isAddingDelivery && (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    setDeliveryError('');
                    setIsAddingDelivery(true);
                  }}
                  className="h-7 text-xs bg-teal-600 hover:bg-teal-500"
                >
                  + Add Rule
                </Button>
              )}
            </div>

            {/* Active Rules List */}
            <div className="space-y-2">
              {deliveryRules.map((rule) => (
                <div
                  key={rule.id}
                  className="flex items-center justify-between bg-slate-900 border border-slate-800 px-3 py-2 rounded-lg text-xs"
                >
                  <div>
                    <span className="font-semibold text-teal-300">{rule.zone}</span>
                    <span className="text-slate-400 ml-2">({rule.payment_type})</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-mono font-bold text-amber-300">{rule.fee}</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveDeliveryRule(rule.id)}
                      className="text-slate-500 hover:text-red-400"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {deliveryError && (
              <p className="text-xs text-amber-400">{deliveryError}</p>
            )}

            {/* Input Form */}
            {isAddingDelivery && (
              <div className="grid grid-cols-[1fr_90px_1fr_auto] gap-2 bg-slate-900 p-2.5 rounded-lg border border-teal-500/30 items-center">
                <input
                  type="text"
                  placeholder="Zone Name"
                  value={zoneInput}
                  onChange={(e) => {
                    setZoneInput(e.target.value);
                    setDeliveryError('');
                  }}
                  className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-teal-500 w-full"
                />
                <input
                  type="number"
                  min="0"
                  step="any"
                  placeholder="Fee"
                  value={feeInput}
                  onChange={(e) => {
                    setFeeInput(e.target.value);
                    setDeliveryError('');
                  }}
                  className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-teal-500 w-full"
                />
                <select
                  value={paymentTypeInput}
                  onChange={(e) => setPaymentTypeInput(e.target.value)}
                  className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-teal-500 w-full"
                >
                  <option value="Cash on Delivery">Cash on Delivery</option>
                  <option value="Advance Delivery Fee">Advance Delivery Fee</option>
                  <option value="Full Advance Payment">Full Advance Payment</option>
                </select>
                <div className="flex gap-1 items-center">
                  <Button
                    type="button"
                    size="sm"
                    onClick={handleAddDeliveryRule}
                    className="h-7 px-3 text-xs bg-teal-600 hover:bg-teal-500 text-white font-medium"
                  >
                    Add
                  </Button>
                  <button
                    type="button"
                    onClick={() => {
                      setIsAddingDelivery(false);
                      setDeliveryError('');
                    }}
                    className="text-slate-400 hover:text-white px-1"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Smart Sales Automations (VIP 1-Tap Checkout + Abandoned Cart Follow-up) */}
          <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-4 space-y-3 mt-4">
            <div>
              <h3 className="text-sm font-medium text-slate-200">Smart Sales Automations</h3>
              <p className="text-xs text-slate-400">
                Boost conversion automatically for returning shoppers and unfinished carts.
              </p>
            </div>

            {/* VIP 1-Tap Checkout Toggle */}
            <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-900 px-3 py-2.5">
              <div>
                <div className="text-xs font-semibold text-slate-100">
                  VIP 1-Tap Checkout (Returning Customer Memory)
                </div>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Auto-loads returning customers&apos; saved name, phone &amp; address so they can confirm in 1 reply.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={form.vip_memory_enabled}
                onClick={() => setForm({ ...form, vip_memory_enabled: !form.vip_memory_enabled })}
                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors ${
                  form.vip_memory_enabled ? 'bg-teal-500' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform mt-0.5 ${
                    form.vip_memory_enabled ? 'translate-x-4' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>

            {/* Abandoned Cart Auto Follow-up Toggle + Delay */}
            <div className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2.5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-semibold text-slate-100">
                    Abandoned Cart Auto Follow-up
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    Sends 1 polite reminder inside Meta&apos;s 24h window if a customer leaves items in cart. Auto-cancels on reply or order.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={form.abandoned_cart_enabled}
                  onClick={() =>
                    setForm({ ...form, abandoned_cart_enabled: !form.abandoned_cart_enabled })
                  }
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors ${
                    form.abandoned_cart_enabled ? 'bg-teal-500' : 'bg-slate-700'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform mt-0.5 ${
                      form.abandoned_cart_enabled ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>

              {form.abandoned_cart_enabled && (
                <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800">
                  <label className="text-[11px] text-slate-300 font-medium">
                    Send reminder after inactivity:
                  </label>
                  <select
                    value={form.abandoned_cart_delay_minutes}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        abandoned_cart_delay_minutes: Number(e.target.value) || 120,
                      })
                    }
                    className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-white focus:outline-none focus:border-teal-500"
                  >
                    <option value={30}>30 minutes</option>
                    <option value={60}>1 hour</option>
                    <option value={120}>2 hours (Recommended)</option>
                    <option value={240}>4 hours</option>
                    <option value={360}>6 hours</option>
                    <option value={720}>12 hours</option>
                  </select>
                </div>
              )}
            </div>
          </div>

          {/* Save Error (keeps modal open if save fails) */}
          {saveError && (
            <p className="text-xs text-red-400 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">
              {saveError}
            </p>
          )}

          {/* Modal Actions */}
          <div className="flex justify-end gap-3 pt-3 border-t border-slate-800">
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={isSaving}
              className="border-slate-700 text-slate-300 hover:bg-slate-800"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={isSaving}
              className="bg-teal-600 hover:bg-teal-500 text-white font-medium disabled:opacity-60"
            >
              {isSaving ? 'Saving...' : 'Save Configuration'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}