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
| `/` | `index.html` | JavaScript reads the saved `tacit-lang` preference in `localStorage` or uses the browser language. Languages starting with `zh` go to `/zh/`, and all others go to `/en/`. The redirect keeps the query and fragment. With JavaScript disabled, a meta refresh goes to `/en/`. Configure a redirect at the hosting layer if you need to retain the query and fragment without JavaScript. |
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
| 1 | `hero` | Product introduction, device-matched download, and a real Mac Timeline screenshot |
| 2 | `how` | Three ways to start with Mac, Android, or a shared timeline |
| 3 | `day` | Expanded original words, plus smaller images for search, projects, and all records for a day |
| 4 | `ai` | Optional AI queries and a terminal example |
| 5 | `privacy` | Where records live and what is sent when you use sync or a cloud model |
| 6 | `download` | Device-matched download and three common questions |

## Visual direction

The site uses the app’s warm paper surfaces, serif headings, and copper-green links.

- Use `--paper`, a subtle alternating `--band`, and thin rules to divide sections. Align sections to the same content edges and let their height follow the content. Reserve the copper-green `--accent` for links, the current location, activity bars, and occasional emphasis.
- The terminal in the `ai` section uses `.band-night`, the same warm charcoal as the icon. The rest of the section and the documentation code blocks stay on the paper background.
- Use serif type for narrative headings, the Day overview, Task titles, and document titles (`.display`, `.heading`, and `.title`). Use sans serif for body copy, buttons, and interface lists. Set commands, paths, and code in monospace.
- Use real screenshots with fictional records from `site/src/assets/product/`. The hero switches language and theme with the page. Captures of expanded records, search, projects, and all records for a day follow the theme too. The phone captures in the `how` section are light only. The AI section renders its terminal as text so it follows language and theme; its project, task, open question, and quoted lines come from the same fictional day as the screenshots (`schema/fixtures/docs-demo/day.json`), and `site/build.test.ts` checks them.
- Follow the reader's language and theme. Every page under `/en/` and `/zh/` opens in the reader's language: an explicit language switch (saved as `tacit-lang`) wins, otherwise the browser language decides the same way as `/`. The redirect goes to the same path in the other language, keeps the query and fragment, and skips crawlers so each language is still indexed. Pages follow the system light or dark theme. The theme button overrides it only until the system theme changes, and the browser bar color follows the chosen theme. `site/platform.test.ts` covers these rules.
- Use the 24 × 24 monochrome symbols from `assets/sources.svg` with a 1.6 px stroke and `currentColor`. The header uses `lang` for language and `sun` / `moon` for theme.
- Use whitespace or a thin `--line` for separation. Avoid shadows, glows, background gradients, frosted glass, and nested cards.
- Fade in elements marked `data-reveal` as they enter the viewport. Show their final state immediately under `prefers-reduced-motion: reduce`.
- Use the six type sizes in `base.css` and at most four in one section. Avoid italics, all caps, and letter spacing. Wrap times and numbers in `.num` for tabular digits.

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
