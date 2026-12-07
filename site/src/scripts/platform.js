document.documentElement.classList.add("has-js");
(() => {
  const read = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
  const forget = (...keys) => { try { for (const key of keys) localStorage.removeItem(key); } catch {} };

  // Language: an explicit switch wins; otherwise follow the browser. Pages exist under /en/ and /zh/ with the
  // same path, so a shared link opens in the reader's language. Crawlers stay put so each language is indexed.
  const ua = navigator.userAgent || "";
  const crawler = navigator.webdriver || /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|lighthouse/i.test(ua);
  if (!crawler) {
    const saved = read("tacit-lang");
    const langs = (navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language]).filter(Boolean);
    const wanted = saved === "zh" || saved === "en" ? saved
      : String(langs[0] || "").toLowerCase().startsWith("zh") ? "zh" : "en";
    const match = location.pathname.match(/^(.*?\/)(en|zh)(\/.*)$/);
    if (match && match[2] !== wanted) {
      location.replace(match[1] + wanted + match[3] + location.search + location.hash);
      return;
    }
  }

  // Theme: follow the system. A manual choice holds only while the system stays on the theme it was made against;
  // once the system switches, the page follows it again.
  const theme = read("tacit-theme");
  const madeAgainst = read("tacit-theme-system");
  const system = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  if ((theme === "light" || theme === "dark") && madeAgainst === system && theme !== system) {
    document.documentElement.setAttribute("data-theme", theme);
  } else if (theme !== null) {
    forget("tacit-theme", "tacit-theme-system");
  }

  const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
  let os = "other";
  if (/android/i.test(ua) || /android/i.test(p)) os = "android";
  else if (/iphone|ipad|ipod/i.test(ua) || (/mac/i.test(p) && navigator.maxTouchPoints > 1)) os = "ios";
  else if (/win/i.test(p) || /windows/i.test(ua)) os = "windows";
  else if (/mac/i.test(p) || /macintosh|mac os/i.test(ua)) os = "mac";
  document.documentElement.setAttribute("data-platform", os);
})();
