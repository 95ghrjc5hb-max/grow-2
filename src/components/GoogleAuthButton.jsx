import React, { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import GoogleIcon from "@/components/GoogleIcon";
import { supabase } from "@/supabaseClient";
import { toast } from "@/components/ui/use-toast";

const GSI_SCRIPT_SRC = "https://accounts.google.com/gsi/client";

async function generateNonce() {
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const rawNonce = btoa(String.fromCharCode(...randomBytes));
  const encoded = new TextEncoder().encode(rawNonce);
  const hashBuffer = await crypto.subtle.digest("SHA-256", encoded);
  const hashedNonce = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return { rawNonce, hashedNonce };
}

function loadGoogleScript() {
  return new Promise((resolve, reject) => {
    if (window.google?.accounts?.id) {
      resolve();
      return;
    }

    const existing = document.querySelector(`script[src="${GSI_SCRIPT_SRC}"]`);
    if (existing) {
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener(
        "error",
        () => reject(new Error("Failed to load Google Sign-In script")),
        { once: true }
      );
      return;
    }

    const script = document.createElement("script");
    script.src = GSI_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Failed to load Google Sign-In script"));
    document.head.appendChild(script);
  });
}

export default function GoogleAuthButton({
  onSuccess,
  text = "continue_with",
  context = "signin",
  label = "Continue with Google",
  className = "h-12",
}) {
  const wrapperRef = useRef(null);
  const gsiContainerRef = useRef(null);
  const nonceRef = useRef(null);
  const onSuccessRef = useRef(onSuccess);
  const [loading, setLoading] = useState(false);
  const [configError, setConfigError] = useState("");

  useEffect(() => {
    onSuccessRef.current = onSuccess;
  }, [onSuccess]);

  useEffect(() => {
    const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID;
    if (!clientId) {
      setConfigError("Google Sign-In is not configured (missing VITE_GOOGLE_CLIENT_ID).");
      return;
    }

    let mounted = true;

    const initGoogleButton = async () => {
      try {
        await loadGoogleScript();
        if (!mounted || !gsiContainerRef.current || !window.google?.accounts?.id) return;

        const { rawNonce, hashedNonce } = await generateNonce();
        if (!mounted) return;
        nonceRef.current = rawNonce;

        window.google.accounts.id.initialize({
          client_id: clientId,
          nonce: hashedNonce,
          ux_mode: "popup",
          context,
          callback: async (response) => {
            if (!response?.credential) return;
            setLoading(true);
            try {
              const { data, error } = await supabase.auth.signInWithIdToken({
                provider: "google",
                token: response.credential,
                nonce: nonceRef.current,
              });

              if (error) throw error;

              toast({
                title: "Welcome Back",
                description: "Authenticated with Google successfully.",
              });

              onSuccessRef.current?.(data);
            } catch (err) {
              console.error("[GOOGLE ID TOKEN LOGIN ERROR]:", err);
              toast({
                title: "Google Login Failed",
                description: err?.message || "Could not authenticate with Google.",
                variant: "destructive",
              });
            } finally {
              if (mounted) setLoading(false);
            }
          },
        });

        const containerWidth = wrapperRef.current?.offsetWidth || 360;
        const buttonWidth = Math.min(Math.max(Math.round(containerWidth), 240), 400);

        gsiContainerRef.current.innerHTML = "";
        window.google.accounts.id.renderButton(gsiContainerRef.current, {
          type: "standard",
          theme: "filled_black",
          size: "large",
          text,
          shape: "rectangular",
          width: buttonWidth,
        });
      } catch (err) {
        console.error("[GOOGLE SCRIPT ERROR]:", err);
        if (mounted) {
          setConfigError("Could not load Google Sign-In. Please refresh the page.");
        }
      }
    };

    initGoogleButton();

    return () => {
      mounted = false;
    };
  }, [text, context]);

  if (configError) {
    return (
      <div className="w-full h-11 rounded-md border border-slate-800 bg-slate-900/40 flex items-center justify-center text-xs text-slate-400 px-3 text-center">
        {configError}
      </div>
    );
  }

  return (
    <div
      ref={wrapperRef}
      className="group relative w-full overflow-hidden rounded-md cursor-pointer"
    >
      {/* Exact match to your dark Grow Core theme */}
      <Button
        variant="outline"
        type="button"
        tabIndex={-1}
        disabled={loading}
        className={`w-full ${className} bg-slate-900/40 border-slate-800 group-hover:bg-slate-800 text-slate-200 text-sm font-medium pointer-events-none transition-colors`}
      >
        {loading ? (
          <>
            <Loader2 className="w-4 h-4 mr-2 animate-spin text-teal-400" />
            Signing in with Google...
          </>
        ) : (
          <>
            <GoogleIcon className="w-5 h-5 mr-2" />
            {label}
          </>
        )}
      </Button>

      {/* Invisible official Google click layer covering 100% of button */}
      {!loading && (
        <div
          ref={gsiContainerRef}
          aria-label={label}
          className="absolute inset-0 flex items-center justify-center opacity-[0.01] scale-125"
        />
      )}
    </div>
  );
}