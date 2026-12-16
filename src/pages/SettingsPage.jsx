import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import SettingsSidebar, { SETTINGS_TABS } from "../components/settings/SettingsSidebar.jsx";
import GeneralProfileSection from "../components/settings/GeneralProfileSection.jsx";
import StoreWorkspacesSection from "../components/settings/StoreWorkspacesSection.jsx";
import AIAgentGuardrailsSection from "../components/settings/AIAgentGuardrailsSection.jsx";
import TeamEscalationsSection from "../components/settings/TeamEscalationsSection.jsx";
import IntegrationsChannelsSection from "../components/settings/IntegrationsChannelsSection.jsx";
import NotificationsSection from "../components/settings/NotificationsSection.jsx";
import ApiWebhooksSection from "../components/settings/ApiWebhooksSection.jsx";
import BillingUsageSection from "../components/settings/BillingUsageSection.jsx";

const SECTION_COMPONENTS = {
  profile: GeneralProfileSection,
  workspace: StoreWorkspacesSection,
  "ai-agent": AIAgentGuardrailsSection,
  team: TeamEscalationsSection,
  integrations: IntegrationsChannelsSection,
  notifications: NotificationsSection,
  "api-webhooks": ApiWebhooksSection,
  billing: BillingUsageSection,
};

function resolveInitialTab(location) {
  const params = new URLSearchParams(location.search || "");
  const queryTab = params.get("tab");
  if (queryTab && SECTION_COMPONENTS[queryTab]) return queryTab;
  if (params.has("billing")) return "billing";
  if (location.state?.activeTab && SECTION_COMPONENTS[location.state.activeTab]) {
    return location.state.activeTab;
  }
  return SETTINGS_TABS[0].id;
}

export default function SettingsPage() {
  const location = useLocation();
  const [activeTab, setActiveTab] = useState(() => resolveInitialTab(location));

  useEffect(() => {
    const params = new URLSearchParams(location.search || "");
    const queryTab = params.get("tab");
    if (queryTab && SECTION_COMPONENTS[queryTab]) {
      setActiveTab(queryTab);
    } else if (params.has("billing")) {
      setActiveTab("billing");
    } else if (location.state?.activeTab && SECTION_COMPONENTS[location.state.activeTab]) {
      setActiveTab(location.state.activeTab);
    }
  }, [location.search, location.state]);

  const ActiveSection = SECTION_COMPONENTS[activeTab] ?? GeneralProfileSection;
  const activeTabMeta = SETTINGS_TABS.find((t) => t.id === activeTab);

  return (
    <div className="min-h-screen bg-slate-950">
      <header className="border-b border-slate-800 px-6 py-5">
        <h1 className="text-xl font-semibold text-slate-100">Settings</h1>
        <p className="mt-1 text-sm text-slate-500">
          Manage your profile, workspace, AI agent, and integrations.
        </p>
      </header>

      <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-6 md:flex-row md:px-6">
        <SettingsSidebar activeTab={activeTab} onTabChange={setActiveTab} />

        <main className="min-w-0 flex-1">
          <h2 className="mb-4 text-sm font-semibold uppercase tracking-wide text-slate-500 md:hidden">
            {activeTabMeta?.label}
          </h2>
          {/* key forces a clean remount (and fresh fetch) on every tab switch */}
          <ActiveSection key={activeTab} />
        </main>
      </div>
    </div>
  );
}
