document.documentElement.classList.add("has-js");
(() => {
  const read = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
  const translated = JSON.parse(document.documentElement.dataset?.translatedIds || "{}");
  function translatedHash() {
    try {
      const id = decodeURIComponent(location.hash.slice(1));
      if (Object.hasOwn(translated, id)) return "#" + encodeURIComponent(translated[id]);
    } catch { /* Keep malformed fragments intact. */ }
    return location.hash;
  }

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
      location.replace(match[1] + wanted + match[3] + location.search + translatedHash());
      return;
    }
  }

  // The header may be clickable while the rest of a guide is still downloading.
  function updateLink(link) {
    link.search = location.search;
    link.hash = translatedHash();
  }
  window.addEventListener("click", event => {
    const link = event.target.closest("[data-lang-switch]");
    if (!link) return;
    updateLink(link);
    const lang = link.dataset.langSwitch;
    if (lang === "zh" || lang === "en") {
      try { localStorage.setItem("tacit-lang", lang); } catch {}
    }
  });
  const updateLanguageLinks = () => document.querySelectorAll("[data-lang-switch]").forEach(updateLink);
  window.addEventListener("DOMContentLoaded", updateLanguageLinks);
  window.addEventListener("hashchange", updateLanguageLinks);

  // Paper is the default. Keep an explicit choice across pages and OS changes.
  const theme = read("tacit-theme") === "dark" ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", theme);

  const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
  let os = "other";
  if (/android/i.test(ua) || /android/i.test(p)) os = "android";
  else if (/iphone|ipad|ipod/i.test(ua) || (/mac/i.test(p) && navigator.maxTouchPoints > 1)) os = "ios";
  else if (/win/i.test(p) || /windows/i.test(ua)) os = "windows";
  else if (/mac/i.test(p) || /macintosh|mac os/i.test(ua)) os = "mac";
  document.documentElement.setAttribute("data-platform", os);
})();
