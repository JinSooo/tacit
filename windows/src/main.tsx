import React from "react";
import ReactDOM from "react-dom/client";
import { initializeAppearance } from "./appearance";
import { trackInputMode } from "./ui/motion";
import { applyReadingSize } from "./ui/readingSize";

async function main() {
  trackInputMode();
  initializeAppearance();
  const panel = new URLSearchParams(location.search).has("panel");
  if (!panel) applyReadingSize();
  const Page = panel ? (await import("./panel/PanelApp")).default : (await import("./App")).default;
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <Page />
    </React.StrictMode>,
  );
}

void main();
