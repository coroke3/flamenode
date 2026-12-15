import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/current/globals.css";
import "./styles/current/mobile-hardening.css";
import "./styles/fonts.css";
import "./styles/video-card.css";
import "./styles/dashboard.css";
import "./styles/settings.css";
import "./styles/xid-settings.css";
import "./styles/onboarding.css";
import "./styles/entry.css";
import "./styles/xid-requests.css";
import "@flamenode/ui/styles/video-members.css";
import "./styles/forms-a.css";
import "./styles/shared-social.css";
import "./styles/cost-guard-banner.css";
import "./styles/video-form.css";
import "./styles/status-panel.css";
import "./styles/entry-unslotted.css";
import "./styles/video-edit-permission-overview.css";
import "./styles/empty-state.css";
import { App } from "./App.js";

const rootElement = document.getElementById("root");
if (rootElement) {
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}
