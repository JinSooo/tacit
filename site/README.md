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

## Home and guides

- The homepage and the repository README follow the same fictional team choosing a model for live captions. The film, wave, search results and agent’s recommendation use the model comparison, interview and note in `site/film-day.json`. The guides and in-app exercises still use the offline map example in `schema/fixtures/docs-demo/day.json`.
- The wave starts narrow on the left and opens into two peaks on the right. Ripples and highlights move left to right. Each pass reveals a random selection of excerpts in time order, with the source and timestamp intact. Hover over a strand to read a record while the wave keeps moving. Clicking, tapping or pressing Enter selects a record and lets the next one appear automatically. With reduced motion, records change only on request. The download page and share cards use a still from the same drawing.
- The guides start with Mac, Android and pairing. Keep the heading order and levels aligned between languages. The build pairs translated sections by outline and retains each public anchor. Update navigation and search when adding guides.
- Readers’ language choices override browser preferences. Pages start in light mode and remember the selected theme. Follow the app’s paper, ink, patina, serif headings and brush mark. Use 4px spacing, 18px symbols with a 1.5px stroke in 24px boxes, and tabular numerals.
- The website and share cards use the same headline. Suggested bilingual GitHub description below.

  在时间线上回看 AI 对话、聊天与录音，支持 MCP 查询。 | Revisit conversations and recordings on a daily timeline. Connect an assistant over MCP.

## Refresh the artwork

1. Prepare the Mac build dependencies in an isolated copy of the release tag. On a Retina desktop with screen recording permission and room for a 1200×820 window, run `scripts/export-product-screenshots.sh --out <temporary-directory>`. Use only the fictional records in `schema/fixtures/docs-demo/day.json`. Check the manifest, dimensions, transcript and labels before copying PNGs into `site/src/assets/product/`.
2. Seed the same map conversation with `android/scripts/seed-docs-demo.sh <emulator-serial> en` or `zh` on an unpaired Android emulator. Capture the home screen, map transcript and harbor conversation in both themes. Never run the fixture on a personal phone.
3. Run `bun scripts/docs-demo-seed.ts --check` to verify the guides’ bilingual search results and quotations.
4. Keep the homepage assets in `site/src/assets/film/`. Each language has one 1080p MP4, a JPG poster and light and dark screenshots of both apps. To refresh those screenshots, load the fictional records from `site/film-day.json` in an isolated copy and open the 15:23 phone interview on each device.
5. Run `bun scripts/render-readme-images.ts` to render the wordmark and 1200×630 share cards from the site and crop the desktop and phone README views from the native Mac window. Review each crop after layout changes and rebuild the site.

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
- Resize from 1440×900 to 1920×1080. Check that the brand and headline stay aligned and that both downloads remain visible. At 390px select each test and interview excerpt and check that the full quote fits without moving the film.
- Watch two passes without touching the wave. The five excerpts should appear once each. Within a pass the highlights, timestamps and captions should advance to the right. At 390px, move across the whole wave and check that longer quotes never start to the left of earlier ones. At 1440px, hover for seven seconds. The wave should move under the same quote. Click a point and leave the pointer still. The next record should appear automatically. Repeat with a tap at 390px and with Tab and Enter in both languages. The wave has no playback controls. With reduced motion the wave stays still and records remain selectable.
- Follow the film link from the README. The player and poster should fit the viewport without autoplay. Start the video from the homepage link and from its poster, seek, and switch languages. The new page should keep `#film`.
- Follow each model link to check the matching highlights in the 09:36 test and 15:23 interview. Switch between Search, Ask, Timeline and Projects. The selected tab should have an underline with no vertical edge. Follow the source link in Ask and check that it highlights the reply at 15:29.
- At 1024 px, open Troubleshooting and search for “installation blocked”. The result must extend over the article without clipping. Follow the result, then switch language and check that the same section opens.
- Use the keyboard to reach every interactive element and check that focus is visible. Decorative graphics use `aria-hidden="true"`. All content should be readable immediately with `prefers-reduced-motion: reduce`.
