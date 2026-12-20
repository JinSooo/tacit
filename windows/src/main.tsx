import React from "react";
import ReactDOM from "react-dom/client";
import { initializeAppearance } from "./appearance";

async function main() {
  const panel = new URLSearchParams(location.search).has("panel");
  if (!panel) (await import("./ui/readingSize")).applyReadingSize();
  const Page = panel ? (await import("./panel/PanelApp")).default : (await import("./App")).default;
  initializeAppearance();
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <Page />
    </React.StrictMode>,
  );
}

void main();
