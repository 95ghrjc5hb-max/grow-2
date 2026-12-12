import React, { useState, useEffect } from "react";
import { supabase } from "@/supabaseClient";
import { Grow } from "@/api/GrowClient";
import { Plus, Settings2, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/use-toast";
import AiConfigBanner from '../components/bot-training/AiConfigBanner';
// Sub-components Import
import ProductTable from "../components/bot-training/ProductTable";
import ProductModal from "../components/bot-training/ProductModal";
import BotConfigModal from "../components/bot-training/BotConfigModal";
import AiPlaygroundModal from "../components/bot-training/AiPlaygroundModal";

export default function BotTraining() {
  const [products, setProducts] = useState([]);
  const [botConfig, setBotConfig] = useState(null);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [showConfigModal, setShowConfigModal] = useState(false);
  const [showPlayground, setShowPlayground] = useState(false);
  const [editingProduct, setEditingProduct] = useState(null);
  const [search, setSearch] = useState("");
  const [userOrgId, setUserOrgId] = useState(null);
  const { toast } = useToast();

  const [form, setForm] = useState({
    name: "",
    price: "",
    description: "",
    stock_status: "in_stock",
    image_url: "",
  });

const [configForm, setConfigForm] = useState({
    support_contact: '',
    system_prompt: '',
    bot_language: 'auto',
    order_capture_fields: [],
    delivery_rules: [],
    currency_symbol: '$',
    vip_memory_enabled: true,
    abandoned_cart_enabled: false,
    abandoned_cart_delay_minutes: 120,
  });
  // 1. Define fetchData OUTSIDE so the whole file can use it
  const fetchData = async () => {
    try {
      setLoading(true);

      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        setProducts([]);
        setLoading(false);
        return;
      }

      // Fetch Organization ID - ALWAYS prioritize active org from profiles first!
      let currentOrgId = null;
      
      const { data: profile } = await supabase
        .from("profiles")
        .select("org_id")
        .eq("id", user.id)
        .single();
        
      if (profile && profile.org_id) {
          currentOrgId = profile.org_id; // Primary source of truth
      } else {
          // Fallback if profile doesn't have an active org
          const { data: memberData } = await supabase
            .from("organization_members")
            .select("org_id")
            .eq("user_id", user.id);
          currentOrgId = memberData && memberData.length > 0 ? memberData[0].org_id : null;
      }
      
      setUserOrgId(currentOrgId);

   // BULLETPROOF FETCH LOGIC: Fetch by org_id OR user_id (excludes heavy embedding vector)
      let query = supabase
        .from("products")
        .select("id, org_id, user_id, name, price, description, stock_status, image_url, shopify_product_id");
      if (currentOrgId) {
        query = query.or(`org_id.eq.${currentOrgId},user_id.eq.${user.id}`);
      } else {
        query = query.eq("user_id", user.id);
      }

      const { data: supaProds, error: prodError } = await query;

      if (prodError) {
        console.error("Supabase Fetch Error:", prodError);
      } else {
        console.log("Successfully fetched products:", supaProds);
      }

      setProducts(supaProds || []);

      // Fetch Bot Config scoped to active tenant org_id
      let configQuery = supabase.from("bot_configs").select("*");
      if (currentOrgId) {
        configQuery = configQuery.eq("org_id", currentOrgId);
      }
      const { data: configs } = await configQuery.limit(1);
      if (configs && configs.length > 0) {
        setBotConfig(configs[0]);
        setConfigForm({
          support_contact: configs[0].support_contact || '',
          system_prompt: configs[0].system_prompt || '',
          bot_language: configs[0].bot_language || 'auto',
          order_capture_fields: configs[0].order_capture_fields || [],
          delivery_rules: configs[0].delivery_rules || [],
          currency_symbol: configs[0].currency_symbol || '$',
          vip_memory_enabled: configs[0].vip_memory_enabled !== false,
          abandoned_cart_enabled: Boolean(configs[0].abandoned_cart_enabled),
          abandoned_cart_delay_minutes: Number(configs[0].abandoned_cart_delay_minutes) || 120,
        });
      }

    } catch (error) {
      console.error("BotTraining fetch error:", error);
    } finally {
      setLoading(false);
    }
  };

  // 2. Call fetchData when the page loads
  useEffect(() => {
    fetchData();
  }, []);
const resetForm = () => {
    setForm({
      name: "",
      price: "",
      description: "",
      stock_status: "in_stock",
      image_url: "",
    });
    setEditingProduct(null);
  };
const handleSaveProduct = async () => {
    if (!form.name || !form.price) {
      toast({ title: "Name and Price are required", variant: "destructive" });
      return;
    }

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        toast({ title: "Please login first", variant: "destructive" });
        return;
      }

      // 1. Resolve canonical org_id from profiles (fallback to organization_members)
      let activeOrgId = userOrgId;
      if (!activeOrgId) {
        const { data: profile } = await supabase
          .from('profiles')
          .select('org_id')
          .eq('id', user.id)
          .single();

        if (profile?.org_id) {
          activeOrgId = profile.org_id;
        } else {
          const { data: memberData } = await supabase
            .from('organization_members')
            .select('org_id')
            .eq('user_id', user.id);

          if (memberData && memberData.length > 0) {
            activeOrgId = memberData[0].org_id;
          }
        }
        setUserOrgId(activeOrgId);
      }

      if (!activeOrgId) {
        toast({ title: "Tenant organization not found", variant: "destructive" });
        return;
      }

      const payload = {
        name: form.name.trim(),
        price: parseFloat(form.price) || 0,
        description: form.description || '',
        stock_status: form.stock_status || 'in_stock',
        image_url: form.image_url || '',
        org_id: activeOrgId,
        user_id: user.id
      };

// 1. Get current user's Auth Token dynamically
    const { data: { session } } = await supabase.auth.getSession();
    const token = session?.access_token;

    if (editingProduct) {
      // 2. Edit request with Auth Token
      const response = await fetch(`/api/v1/products/${editingProduct.id}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify(payload)
      });

      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Failed to update product');

      setProducts((prev) => prev.map((p) => (p.id === editingProduct.id ? result.data : p)));
      toast({ title: "Product updated & Re-embedded successfully!" });
    } else {
      // 3. Create request with Auth Token
      const response = await fetch('/api/v1/products', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify(payload)
      });
      
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Failed to create product via backend');

      if (result.data) {
        setProducts((prev) => [...prev, result.data]);
      }
      toast({ title: "Product added & Auto-Embedding triggered!" });
    }

      setShowModal(false);
      resetForm();
      fetchData(); // Refresh list to keep UI synchronized
    } catch (error) {
      console.error("Error saving product:", error);
      toast({
        title: "Failed to save product",
        description: error.message || "Database error",
        variant: "destructive"
      });
    }
  };

    const handleDelete = async (id) => {
    try {
      // Direct Supabase call with product id
      const { error } = await supabase
        .from("products")
        .delete()
        .eq("id", id);

      if (error) throw error;

      // Update state to immediately reflect in UI
      setProducts((prev) => prev.filter((p) => p.id !== id));

      toast({
        title: "Product Deleted",
        description: "The item has been removed successfully.",
      });
    } catch (err) {
      console.error("Delete Error:", err);
      toast({
        title: "Failed to delete",
        description: err.message || "Could not delete product.",
        variant: "destructive",
      });
    }
  };


  const handleEdit = (product) => {
    setEditingProduct(product);
    setForm({
      name: product.name,
      price: String(product.price),
      description: product.description || "",
      stock_status: product.stock_status || "in_stock",
      image_url: product.image_url || "",
    });
    setShowModal(true);
  };

const handleSaveConfig = async (formData) => {
    try {
     const payload = {
        support_contact: formData.support_contact,
        system_prompt: formData.system_prompt,
        bot_language: formData.bot_language || 'auto',
        order_capture_fields: formData.order_capture_fields || [],
        delivery_rules: formData.delivery_rules || [],
        currency_symbol: formData.currency_symbol || configForm.currency_symbol || botConfig?.currency_symbol || '$',
        vip_memory_enabled: formData.vip_memory_enabled !== false,
        abandoned_cart_enabled: Boolean(formData.abandoned_cart_enabled),
        abandoned_cart_delay_minutes: Number(formData.abandoned_cart_delay_minutes) || 120,
        org_id: userOrgId,
      };
  
      if (botConfig && botConfig.id) {
        // UPDATE Existing Config
        const { data, error } = await supabase
          .from("bot_configs")
          .update(payload)
          .eq("id", botConfig.id)
          .select();

        if (error) throw error;
        if (data && data.length > 0) setBotConfig(data[0]);
      } else {
        // INSERT New Config
        const { data, error } = await supabase
          .from("bot_configs")
          .insert([payload])
          .select();

        if (error) throw error;
        if (data && data.length > 0) setBotConfig(data[0]);
      }

      setConfigForm((prev) => ({ ...prev, ...payload }));
      toast({ title: "Bot configuration saved successfully!" });
      setShowConfigModal(false);
    } catch (error) {
      console.error("Save config error:", error);
      toast({
        title: "Failed to save configuration",
        description: error.message || "Database error",
        variant: "destructive",
      });
      throw error;
    }
  };

  const handleLanguageChange = async (newLanguage) => {
    try {
      setConfigForm((prev) => ({ ...prev, bot_language: newLanguage }));

      if (botConfig && botConfig.id) {
        const { data, error } = await supabase
          .from("bot_configs")
          .update({ bot_language: newLanguage })
          .eq("id", botConfig.id)
          .select();

        if (error) throw error;
        if (data && data.length > 0) setBotConfig(data[0]);
      } else {
        const { data, error } = await supabase
          .from("bot_configs")
          .insert([{ org_id: userOrgId, bot_language: newLanguage }])
          .select();

        if (error) throw error;
        if (data && data.length > 0) setBotConfig(data[0]);
      }

      toast({ title: "Bot reply language updated!" });
    } catch (error) {
      console.error("Language update error:", error);
      toast({
        title: "Failed to update language",
        description: error.message || "Database error",
        variant: "destructive",
      });
    }
  };

  return (
    <div className="p-6 space-y-6">
      {/* Top Header */}
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-bold text-white">Bot Training & Inventory</h1>
          <p className="text-sm text-slate-400 mt-1">
            Manage products and configure your AI bot
          </p>
        </div>
                <div className="flex gap-3">
          <Button
            onClick={() => setShowPlayground(true)}
            variant="outline"
            className="gap-2 border-teal-500/30 bg-teal-500/10 text-teal-300 hover:bg-teal-500/20"
          >
            <Sparkles className="w-4 h-4" /> Test Playground
          </Button>

          <Button 
            onClick={() => setShowConfigModal(true)} 
            variant="outline" 
            className="gap-2 border-white/10 text-white hover:bg-white/5"
          >
            <Settings2 className="w-4 h-4" /> Bot Config
          </Button>
          
          <Button
            onClick={() => {
              // Clear input fields to prepare for adding a new product
              setForm({
                name: "",
                price: "",
                description: "",
                stock_status: "in_stock",
                image_url: "",
              });
              setEditingProduct(null); 
              setShowModal(true);
            }}
            className="gap-2 bg-teal-500 hover:bg-teal-600 text-slate-950 font-medium"
          >
            <Plus className="w-4 h-4" /> Add New Product
          </Button>
        </div>
      </div>

{/* AI Config Banner Component */}
    <AiConfigBanner
      language={configForm.bot_language || 'auto'}
      onLanguageChange={handleLanguageChange}
      onConfigure={() => setShowConfigModal(true)}
    />

        {/* Product Table Component */}
        <ProductTable
          products={products}
          search={search}
          setSearch={setSearch}
          onEdit={handleEdit}
          onDelete={handleDelete}
        />

        {/* Product Add/Edit Modal Component */}
        <ProductModal
          open={showModal}
          onOpenChange={setShowModal}
          editingProduct={editingProduct}
          form={form}
          setForm={setForm}
          onSave={handleSaveProduct}
        />

    {/* Bot Config Modal Component (FIXED PROPS) */}
        <BotConfigModal
          isOpen={showConfigModal}
          onClose={() => setShowConfigModal(false)}
          configForm={configForm}
          onSave={handleSaveConfig}
        />

        {/* In-Dashboard AI Test Playground (Sandbox Mode) */}
        <AiPlaygroundModal
          isOpen={showPlayground}
          onClose={() => setShowPlayground(false)}
          currencySymbol={configForm.currency_symbol || '$'}
        />
    </div>
  );
}
