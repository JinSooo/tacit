English | [简体中文](README.zh-CN.md)

# Tacit website

Bun builds the bilingual static site using its built-in APIs, including `Bun.markdown.html`. The build has no external dependencies.

```sh
bun site/build.ts           # Build into site/dist
bun site/build.ts --serve   # Preview at http://127.0.0.1:4300 (override with PORT). HTML requests trigger a rebuild.
bun test site/              # Run build, routing, and documentation link tests
```

## Routes

The build writes to `site/dist/`. Every page inlines shared styles, scripts, and source icons. Pages share the root `assets/` directory. The update files stay at the root. The apps check `latest.json`, Sparkle installs Mac updates using `appcast.xml` generated from `site/src/appcast.json`, and Windows uses `windows-update.json`.

| Route | Output | Description |
| --- | --- | --- |
| `/` | `index.html` | Root entry with a Chinese-first bilingual title, description, and Chinese share card (`og-cover.png`). JavaScript reads the saved `tacit-lang` preference in `localStorage` or uses the browser language. Languages starting with `zh` go to `/zh/`, and all others go to `/en/`. The redirect keeps the query and fragment. With JavaScript disabled, a meta refresh goes to `/en/`. Configure a redirect at the hosting layer if you need to retain the query and fragment without JavaScript. |
| any missing path | `404.html` | Shown for any address that doesn’t exist, with status 404. It picks Chinese or English from the path prefix, then the saved choice and the browser language, and links back to the home, docs and download pages using root-absolute paths. The preview server serves it the same way. |
| `/en/`, `/zh/` | `en/index.html`, `zh/index.html` | Product homepages. The hero and closing section link directly to the Mac or Android installer on those devices. Other devices go to the download page. |
| `/en/download/`, `/zh/download/` | `en/download/index.html`, `zh/download/index.html` | Mac and Android installers and setup guides. The existing Windows installer and self-hosted Docker service appear under Other versions. |
| `/en/docs/`, `/zh/docs/` | `en/docs/index.html`, `zh/docs/index.html` | Grouped documentation indexes with client-side keyword search. |
| `/en/docs/<slug>/`, `/zh/docs/<slug>/` | `en/docs/<slug>/index.html`, `zh/docs/<slug>/index.html` | Guides built from Markdown in `docs/` covering getting started, Windows, product guides, product FAQ, troubleshooting, server deployment, installation, and plugins. |
| `/en/docs/<slug>.md`, `/zh/docs/<slug>.md` | `en/docs/<slug>.md`, `zh/docs/<slug>.md` | Clean Markdown version of each guide with preambles stripped and relative links resolved to absolute URLs for AI assistants and direct copying. |
| `/en/docs/search-index.json`, `/zh/docs/search-index.json` | `en/docs/search-index.json`, `zh/docs/search-index.json` | Static search index generated at build time for zero-dependency docs search. |
| `/llms.txt`, `/llms-full.txt` | `llms.txt`, `llms-full.txt` | Root `llms.txt` index (English default) and single-file full documentation bundle for LLMs and AI agents. |
| `/en/llms.txt`, `/en/llms-full.txt`, `/zh/llms.txt`, `/zh/llms-full.txt` | `en/llms*.txt`, `zh/llms*.txt` | Locale-specific `llms.txt` indexes and full documentation bundles for English and Chinese. |
| `/robots.txt` | `robots.txt` | Crawler rules allowing indexing and pointing to `llms.txt`. |
| `/latest.json` | `latest.json` | A copy of `site/src/latest.json` for the Mac, Windows, and Android apps' daily update checks. |
| `/windows-update.json` | `windows-update.json` | A copy of `site/src/windows-update.json` for signed Windows in-app updates. |

Each locale under `site/src/en/` and `site/src/zh/` has a homepage shell (`index.html`), sections (`sections/*.html`), and a download page (`download.html`). The build expands `<!-- include: path -->` directives. Paths are relative to the file containing the directive.

The build reads English guides from `docs/<slug>.md` and Chinese translations from `docs/zh/<slug>.md`. It can also read older checkouts that put Chinese guides at the root of `docs/` and English guides in the `en/` subdirectory. The pages load no external CDN resources or analytics scripts.

## Deployment

The live site at [tacit.jinso.top](https://tacit.jinso.top/) directs visitors to `/en/` (the default) or `/zh/`. Run `bun site/build.ts` and upload the entire `site/dist/` directory to a static host such as Cloudflare Pages, GitHub Pages, or your own Nginx server.

For manual deployment with `wrangler pages deploy`, copy `site/dist/` into a temporary directory outside the repository first. This keeps Wrangler from generating configuration files at the repository root.

## Homepage sections

| Order | ID | Content |
| --- | --- | --- |
| 1 | `hero` | The Tacit icon and name, a one-line title, a short description, device-matched download, and a drawn December 2 page that writes its overview on load, opens one recording to its original words, and lets every activity open |
| 2 | `ai` | An AI tool terminal that checks project progress and finds original words over MCP, with an expandable source |
| 3 | `sources` | What Tacit records: AI sessions, WeChat and recordings in full ink, the screen and web in a lighter tone |
| 4 | `find` | A clickable mini Mac window: search types “photo” on its own, and the sidebar switches to the Timeline and two project pages |
| 5 | `devices` | Mac only, Android only, or one timeline on both, next to a drawn Android home screen |
| 6 | `privacy` | Where records live, plus three common questions |
| 7 | `download` | The axis ends in the ensō, with a device-matched download |

## Visual direction

The site looks like the app: paper, ink, serif headings, and copper green only where it matters. Homepage styles live in `styles/home.css` and interactions in `scripts/home.js`.

- One thin axis runs down the page below the hero, like the app’s Timeline. Each section puts its name to the left of the axis and a dot on it. When the reader arrives, the dot fills with ink and sends out one ring, once. The axis ends in the ensō, drawn in one stroke.
- Draw the product in HTML instead of using screenshots. The hero’s day page, the mini Mac window, and the Android home screen copy the real interface, stay sharp, follow language and theme, and respond to clicks. Their content comes from the fictional day in `schema/fixtures/docs-demo/day.json`, and `site/build.test.ts` checks the project, task, open question, and quoted lines in the AI section. Update them when the app’s interface changes.
- In the sources section, conversations are set in full ink and the screen and web in a lighter tone, because the screen only marks time. The lighter tone keeps at least 3:1 contrast against the paper.
- The terminal in the `ai` section is the only dark surface, in warm charcoal. Everything else stays on paper.
- Use serif type for the hero title, section titles, the Day overview, and the closing title (New York or Georgia in English). Use sans serif for body copy, buttons, and the lists inside the drawn interface. Set commands and code in monospace.
- The download buttons in the hero and closing use `--accent`. The header Download button is outlined so it doesn’t compete with the hero.
- Every logo on the page is the app icon’s brush stroke from `assets/enso.svg`, without the icon’s paper tile, in the ink colour of the current theme. `scripts/export-icons.sh` generates it from the same drawing as the app icon, and the build adds it to the symbol sheet as `assets/sources.svg#enso`. Only the favicon and touch icon keep the tile.
- On the homepage the header leaves out the icon and name while the hero name is visible. Once the hero name scrolls under the header, the ensō writes itself in the top-left corner and the name fades in. The hero ensō writes itself on load, and the closing one when it comes into view.
- Follow the reader's language and theme. Every page under `/en/` and `/zh/` opens in the reader's language: an explicit language switch (saved as `tacit-lang`) wins, otherwise the browser language decides the same way as `/`. The redirect goes to the same path in the other language, keeps the query and fragment, and skips crawlers so each language is still indexed. Pages follow the system light or dark theme. The theme button overrides it only until the system theme changes, and the browser bar color follows the chosen theme. `site/platform.test.ts` covers these rules.
- Use the 24 × 24 monochrome symbols from `assets/sources.svg` with a 1.6 px stroke and `currentColor`. The header uses `lang` for language and `sun` / `moon` for theme.
- Keep the page flat. Separate sections with whitespace instead of alternating backgrounds, and avoid glows, background gradients, and frosted glass. Only the three drawn windows carry a soft shadow, like real windows.
- Motion explains a change. The day page writing itself, the dots taking ink, the search typing, the terminal lines arriving, and the ensō stroke each play once when they enter the viewport. The ensō opens clockwise from the gap in the ring, the way the brush moves. Under `prefers-reduced-motion: reduce` or without JavaScript, the final state shows immediately.
- The share cards `assets/og-cover.png` and `assets/og-cover-en.png` (also the GitHub social preview) and the README images come from the built homepage: `bun scripts/render-readme-images.ts` builds the site and renders `assets/readme/card.html` in headless Chrome. Render again after changing the hero or the drawn interface.
- Use at most four type sizes per homepage section. Avoid italics and all caps. Chinese text keeps default spacing, and large English headings are tightened slightly. Wrap times and numbers in `.num` for tabular digits.

## Copy

- Use short sentences in both languages. Say what Tacit does and how it works. Use sentence case in English and give Latin serif fonts priority in narrative headings and the Day overview.
- Follow the English UI terms in [section 1 of the UI specification](../docs/ui.md), including Task, Summarize, Project progress, AI tools, Timeline, Activity, and Based on. Keep internal implementation terms out of interface copy.
- State the supported platforms accurately. Current development focuses on Apple silicon Macs with macOS 14 or later and arm64 Android phones with Android 9 or later. The existing Windows 10 or 11 (x64) version remains available. iOS and Intel Macs are currently unsupported.
- The build fills and validates version and download placeholders on the homepages and download pages. It reads Mac and Windows from `site/src/latest.json`, Android from `android/app/build.gradle.kts`, and the Docker service from `package.json`. Update the relevant version source at release time and run `bun site/build.ts`.

## Verification

- Run `bun site/build.ts`. Verify that the locales have matching routes, unique IDs, and no unexpanded includes. The Mac download links must match `latest.json`, and all internal links and anchors must resolve.
- Run `bun test site/ scripts/release-version.test.ts`.
- Run `PORT=4312 bun site/build.ts --serve` and check `/`, `/en`, `/en/`, `/zh`, `/zh/`, `/en/download`, `/zh/download/`, `/en/docs/`, `/zh/docs/troubleshooting/`, and `/latest.json`. Reload to confirm that the preview rebuilds.
- Check light and dark mode at widths of 1440, 1024, and 390 px. Look for horizontal scrolling, clipping, and overlap. At 390 px, check that the header and documentation navigation can collapse and expand.
- Use the keyboard to reach every interactive element and check that focus is visible. Decorative graphics use `aria-hidden="true"`. All content should be readable immediately with `prefers-reduced-motion: reduce`.
