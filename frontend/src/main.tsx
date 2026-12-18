import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

// Inside the Tauri desktop shell the title bar overlays the page; index.css makes room for it.
if ("__TAURI_INTERNALS__" in window) document.documentElement.dataset.tauri = "";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
