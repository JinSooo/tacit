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
| `/en/`, `/zh/` | `en/index.html`, `zh/index.html` | Product homepages. The main action follows the platform. On narrow screens a sample search comes first unless an Android download is available. Windows links to its section on the download page. |
| `/en/download/`, `/zh/download/` | `en/download/index.html`, `zh/download/index.html` | Mac and Android installers and setup guides. The Windows installer and self-hosted Docker service appear under Other versions. |
| `/en/docs/`, `/zh/docs/` | `en/docs/index.html`, `zh/docs/index.html` | Grouped documentation indexes with client-side keyword search. |
| `/en/docs/<slug>/`, `/zh/docs/<slug>/` | `en/docs/<slug>/index.html`, `zh/docs/<slug>/index.html` | One page per guide in the `DOCS` list in `site/build.ts`. The same list drives navigation and search. |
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
- Drag the recording around the ring or choose a timestamp on the waveform. The source, time, quote, keyword and search action belong to the same record. Hover or focus to read at your own pace. “All 5 quotes” keeps the full list still. The ring uses WebGL 2. Reduced motion stops the camera and advances the playhead directly. Without WebGL or while the context is lost, the light and dark WebP images in `src/assets/` use the same drag targets and a small position marker.
- The guides start with Mac, Windows, Android and pairing. Keep the heading order and levels aligned between languages. The build pairs translated sections by outline and retains each public anchor. Update navigation and search when adding guides.
- Explicit language and appearance choices persist locally. Start in light mode. Reflections meet on the ring as the paper changes tone, and another click reverses the transition. Text stays upright. Check reading contrast during both directions. Use 4px spacing increments and tabular numerals for times.
- Headlines and quotations use the system sans-serif stack. Keep both languages readable with fallback fonts. The clock on the waveform and the selected quote must agree at every breakpoint.
- The site and share cards use the same headline. Keep the GitHub description bilingual, Chinese first.

  从录音、AI 对话和聊天里找回原话。在本机加密保存，通过 MCP 让 AI 查阅上下文。 | Search your recordings, AI sessions and chats on one encrypted timeline. Give AI assistants context over MCP.

## Refresh the artwork

1. Prepare the Mac build dependencies in an isolated copy of the release tag. On a Retina desktop with screen recording permission and room for a 1200×820 window, run `scripts/export-product-screenshots.sh --out <temporary-directory>`. Use only the fictional records in `schema/fixtures/docs-demo/day.json`. Check the manifest, dimensions, transcript and labels before copying PNGs into `site/src/assets/product/`.
2. Seed the same map conversation with `android/scripts/seed-docs-demo.sh <emulator-serial> en` or `zh` on an unpaired Android emulator. Capture the home screen, map transcript and harbor conversation in both themes. Never run the fixture on a personal phone.
3. Run `bun scripts/docs-demo-seed.ts --check` to verify the guides’ bilingual search results and quotations.
4. Keep the homepage assets in `site/src/assets/film/`. Each language has one 1080p MP4, a JPG poster and light and dark screenshots for Mac, Windows and Android. Load the fictional records from `site/film-day.json` in isolation. Expand the 15:23:50 phone interview on Mac and open the conversation on Windows and Android. Check the Windows shot at 21 seconds, the three devices at 34 seconds and the three platform names on the end card. Switch desktops and themes and zoom each image.
5. If you change the ring geometry or shader, render both fallback images at 1600×1600 with `prepareReel` in `src/scripts/reel.js`. Use the fixed camera `(0, .03)`, position `-1`, exposure `1` for day or `0` for night, flow `-.25` and pulse `0`. Leave the current position to the interactive marker. Verify all five timestamps with WebGL disabled.
6. Run `bun scripts/render-readme-images.ts` for the wordmark, 1200×630 share cards and README images. The desktop README shows the Mac window. Narrow screens show an excerpt from the same capture. Check both languages and themes before rebuilding the site.

## Copy

- Use short sentences in both languages. Say what Tacit does and how it works. Use sentence case in English. Keep the action close to its result.
- Follow the English UI terms in [section 1 of the UI specification](../docs/ui.md), including Task, Summarize, Project progress, AI tools, Timeline, Activity, and Based on. Keep internal implementation terms out of interface copy.
- State the supported platforms accurately. Tacit supports Apple silicon Macs running macOS 14 or later, Windows 10 version 1809 or later or Windows 11 (x64), and arm64 Android phones running Android 9 or later. iOS and Intel Macs are currently unsupported.
- Run `bun site/build.ts` after the platform’s update script. Both languages use `site/src/latest.json` for all three downloads. The Docker image follows the Mac release tag. Editing local build versions has no effect on public downloads.

## Verification

- Run `bun site/build.ts`. Verify that the locales have matching routes, unique IDs, and no unexpanded includes. All three download links must match `latest.json`, and all internal links and anchors must resolve.
- Run `bun test site/ scripts/release-version.test.ts`.
- Run `PORT=4312 bun site/build.ts --serve` and check `/`, `/en`, `/en/`, `/zh`, `/zh/`, `/en/download`, `/zh/download/`, `/en/docs/`, `/zh/docs/troubleshooting/`, and `/latest.json`. Reload to confirm that the preview rebuilds.
- Switch themes at the top of the homepage and halfway through a long guide. Press twice in quick succession. Check that the picture keeps its proportions and the article stays in place. Check light and dark mode at widths of 1440, 1024, and 390 px. Look for horizontal scrolling, clipping, and overlap. At 390 px, check that the header and documentation navigation can collapse and expand.
- At 1440×900 and 1920×1080, check that the brand and headline align and download actions match the device. At 320 and 390 px, select all five excerpts. Look for clipped lines, missing timestamps and movement in the sections below.
- Hover to hold a quote. Drag across the ring, tap the waveform and try the arrow keys, Home and End. Check that focus holds the selected record and that every search shortcut uses its highlighted word. The 15:24:01 and 15:24:07 lines explain why names matter. The other three cover the model choice. Expand all five and move focus outside. They should stay still. With reduced motion, select records manually. With scripts disabled, check the quotes, downloads and film.
- Follow the film link from the README. The player and poster should fit the viewport without autoplay. Start the film from the demo link and again from its cover. Seek to a new time, then switch languages. The new page should keep `#film`.
- Use “Try ‘names’” at the top to find two matches in `#find`. Enter opens the 15:23:50 quote with the 15:24:01 question and the 15:24:07 answer below it. Go back and choose “captions” for three hits. Use the arrow keys and Enter to open an original and verify the word stays highlighted. Enter during composition should only confirm text. “Following up” links to the 15:24:07 reply. Go back and check the query is intact. “Panel” opens the 17:02 note on the timeline. Test an empty result and then clear the query. Switch between the four tabs by keyboard and check the citation in Ask. Search uses only the fictional records embedded in the page.
- At 1024 px, open Troubleshooting and search for “installation blocked”. The result must extend over the article without clipping. Follow the result, then switch language and check that the same section opens.
- Use the keyboard to reach every interactive element and check that focus is visible. Decorative graphics use `aria-hidden="true"`. All content should be readable immediately with `prefers-reduced-motion: reduce`.
