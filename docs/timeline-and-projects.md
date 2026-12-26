English | [简体中文](zh/timeline-and-projects.md)

# Timeline & projects

[Open an activity](#find-the-original-words-in-an-activity) to check a summary, [search](#search) for a phrase, or visit the [project page](#project-page) to follow a decision over time.

## Simple and Detailed views

On Mac and Windows, the timeline opens in **Simple**. To see **Detailed**, click **All records for this day** at the bottom of the timeline or in the **…** menu at the top right; click the back arrow at the top left to return.

### Simple view

Simple view shows the day’s activities, most recent first.

- Click the date at the top to open a month calendar. Days with records have a dot underneath. Once a day is over and Tacit has written its **Day overview**, it appears below the date. It covers up to four main topics across work, chats, and conversations in two to four sentences.
- **Activity rows** show start and end times, a title, up to two lines of text and up to three source icons. When a day spans multiple projects, the project name appears inline. Waiting for a reply doesn’t move an activity higher in the list. Click a group of minor items to see its individual entries.
- **AI conversations** show the latest progress in one row when segments of the same thread are no more than 30 minutes apart. Click the row to read each segment in order.
- **After midnight**, you can still read a continuous conversation on the day it started. Click **From yesterday** on the next day to open it there. Daily totals stay the same.
- **Expand in place**: Click any activity to expand its original records inline. Primary records (AI sessions, chats, recordings, manual notes) appear first, and on Mac, Windows, and Android a chat reads as one conversation; screen, screen text, and browser records fold into a single expandable row at the bottom.
- **Add a note** by pressing `⌘N` on Mac or `Ctrl+N` on Windows. Click the time and type `0930`, `9:30` or `09:30`. Use the up and down arrows to adjust hours or minutes. Choose **Add end time** for an activity that lasted a while.
- **Drafts vs. polished activities**: New records appear as draft activities immediately with a **hollow dot** and no model call, showing the most informative quote from the segment. Once an activity has been quiet for 30 minutes, Tacit can polish its title and summary in place on the next eligible pass and replaces the hollow dot with a solid dot.
- **Filter by device**: When a day includes several devices, use the computer and phone icon in the desktop timeline controls or next to Search on Android. In Detailed on Mac and Windows, a filter icon lets you choose among multiple sources. Use the icon to change a filter or × next to the name to clear it. The default is **All devices**. Choosing one device keeps only the activities that device took part in, and the Day overview and activity bar follow the filter. An activity with records from several devices stays under each of them. Older cached activities without device information still appear.

#### Find the original words in an activity

Click the activity to read the records behind it. When a recording or AI session has more to show, use **Read the whole conversation** or **Read the whole session**.

![A Timeline activity expanded to show a recording with speaker names](../site/src/assets/product/mac-timeline-expanded-en-light.png)

*The original words appear just below the activity.*

### Detailed view

Detailed view shows the full day’s records. Choose **All records for this day** in the toolbar’s **…** menu or at the bottom of Simple view. Use the top-left back button to return.

- **Summary stats**: Activity count, active duration (calculated as the union of recorded intervals), and earliest start time.
- **Source swimlanes**: An interactive timeline grouped by source with zoom, pan, and filtering by source, device, and time range.
- **Activity list and detail pane**: Click any group or record to read the full text on the right, copy it, correct it, or delete it. Records excluded from the Simple view cap or noise rules appear here marked **Not on timeline**.

![Full-day record list with source lanes above it and a selected conversation on the right](../site/src/assets/product/mac-day-records-en-light.png)

*The full-day view shows the selected record beside the list.*

## How activities are grouped and updated

In the current Mac development build, past days with records can show a basic timeline even when you haven't set up a summary model. Hollow dots mark activities grouped from your records using built-in rules. If a model later summarizes them successfully, the summaries replace those entries in place. A paired phone's shared timeline shows the entries it has received through sync.

- **Parallel work stays separate**: If you talk on a call while typing in two AI coding tools, each activity keeps its own overlapping time span instead of breaking one session into repeated slices. Unreplied incoming chat messages will not split an active session.
- **Continuous spans**: A pause or interruption shorter than 10 minutes stays part of the same activity. AI sessions and chats made of short bursts with long pauses start a new activity on the hour after at least 50 minutes; steady work stays in one. Segments up to 30 minutes apart also merge when there is enough recorded activity in between. Work you resume later becomes a separate activity, so the real sequence of your day stays visible.
- **Update cadence**:
  - Tacit normally checks for work every 15 minutes. The check itself uses no tokens. See [When does Tacit use AI?](ai-tools-and-models.md#when-does-tacit-use-ai) for what triggers a model request.
  - About once an hour, Tacit updates tasks, project overviews, and daily timelines that have changed. On-demand updates can run earlier. Model limits can delay processing.
  - Opening today’s Timeline can queue an update if there are new drafts and more than 30 minutes have passed since the last summary. A paired phone with View permission can request it too.
  - After the day ends, Tacit writes the Day overview and wraps up the Simple timeline, keeping it within 30 activities and merging adjacent segments of the same task.

### Organize now

To summarize today's drafts without waiting for each activity to go quiet for 30 minutes, open today's Timeline on a Mac or Windows computer with admin access and click **Organize now** in the toolbar. While filtering, the button reads **Organize all drafts** because it covers all of today’s drafts across devices. If there are no drafts, the command stays in **…**. On a paired Android phone with View permission, open today on the home screen and tap **Organize now** next to **N segments not organized yet**. When you select a device, Android also shows the draft count for the whole day and **Organize all drafts**.

Tacit accepts one request per device every five minutes. Model cooldowns and the daily usage limit still apply. The first time Tacit confirms the summary model works, it automatically requests one pass if today already has drafts and the library has never been summarized before.

## Projects and tasks

The left sidebar lists **Timeline**, **Search**, and your **Projects** (toggle the sidebar with `⌃⌘S`). Projects without activity for a week fold into **Earlier** at the bottom and move back up automatically when new activity arrives.

### Project page

Each project page answers "where does this project stand right now?":

1. **One-sentence overview**: A brief summary of the project's current state.
2. **In progress**: The active tasks (and tasks paused within the last 3 days) in the same order AI tools receive when calling the `project` tool. Each task shows its title, a one-sentence summary, and up to two open questions.
3. **Recent progress**: Activities belonging to this project grouped by day in the same reading style as the Simple timeline, with a button to load earlier days.

![A project page with an open question in In progress and a dated list under Recent progress](../site/src/assets/product/mac-project-en-light.png)

*The project page shows open questions and recent activities.*

### Task history and corrections

Click any task under **In progress**—or click **Task history** inside an expanded Timeline activity (works even for tasks without a project)—to read how that task progressed across days in chronological order.

On Mac or Windows, right-click a task under **In progress** and choose **Done** or **Abandon**. Click **Undo** on the same row to put it back in progress.

At the bottom of a task view, open **What AI remembers** to review extracted points and fix mistakes:

- **This is wrong**: Rewrite the text. Tacit saves your wording as a user correction while keeping the original supporting records.
- **Doesn't belong here**: Detach the underlying activity from this task so it won't be re-assigned here; the next summary pass re-classifies it automatically.

For a decision that replaced an earlier one in the same project, open **Previous decision**. You can read what was agreed at each point, when it was said, and the available public evidence. A reason appears when the original words explain the change.

On Mac or Windows, open **Decisions and evidence** from an original record. When that record uniquely supports the current decision or the one immediately before it, Tacit takes you to the decision. **Later records** shows the three most recent available sources first. Expand the list for more. For example, a receipt for one shipment only confirms that shipment.

### Project recognition, archiving, and removal

- **Work vs. personal**: A repository directory only nominates a candidate project. The model decides whether a task actually belongs to that project or is personal life (learning and notes inside a repo count toward that project; unrelated reading stays personal and does not appear in project progress).
- **Auto-archiving**: Tasks are not automatically marked complete. A task with no new activity for 7 active usage days archives automatically.
- On Mac or Windows, right-click a project in the sidebar or open the project page's **…** menu. Choose **Rename…** to change its name. Choose **Move into another project…** to move its tasks and records into a project you select. After you confirm, the original project disappears from the list. The move is permanent.
- **Removing a project**: Right-click a project in the sidebar or open the `…` menu on the project page and choose **Remove project**. Original records are never deleted; tasks are unbound, the directory stops being auto-detected as a project, and AI tools no longer return it in project progress.

## Mac keyboard shortcuts

| Where | Keys | Action |
| --- | --- | --- |
| Timeline | `⌘N` | Add a note |
| Timeline | `↑` / `↓` | Select the previous or next activity |
| Timeline | Return or Space, `Esc` | Expand or collapse the selection |
| Search field | `⌘↩` | Ask the question in the field |
| Main window | `⌃⌘S` | Toggle the sidebar |

## Search

Open **Search** in the sidebar to find past activities, tasks, projects, and raw records (including screen text and browser pages):

- Keywords separated by spaces must all match; characters inside a single term match as a phrase.
- On Mac and Windows, if a search for a few keywords finishes with no matches, choose a word under **Search only for** to try it on its own. For example, after searching for “garden canopy fabric”, choose **fabric**. Your date, source and project filters stay in place. Open a match to read the surrounding conversation.
- Results are grouped by day, with matching activities first. Matching records appear under the activity they belong to.
- If the desktop app could only search local records, it says so even when it found matches. Once connected, choose **Search again when connected** to start from the first page with the same keywords, dates and sources.
- If you remember when something happened, filter by date and source below the search box. Leave the search box empty to browse the original records. The source menu lists sources you can read for those dates. For example, choose a single Thursday and its recording source to find a conversation even if you have forgotten the wording.
- Press `⌘F` on Mac or `Ctrl+F` on Windows to search from anywhere, use `↑` and `↓` to choose a result, and press Return to open it. An empty search box lists your recent searches, which are cleared when you quit Tacit.
- Open a matching record to read the original in context. For a specific device, use the device filter on that day's Timeline.

![Search results for “photo” with the date filter set to December 2](../site/src/assets/product/mac-search-en-light.png)

*The highlighted word shows what matched.*

On Android, [search conversations saved on this phone](android-and-sync.md#6-find-a-line-you-remember) from the home screen.

In a public record, choose **Select a quote**, select the version and highlight the sentence you need. **Copy quote with source** copies the words, source, time, record ID and version ID after the background service verifies access. An AI tool connected to the same service can use the IDs to check the quote.

As an administrator, open **AI read history** in the record details to see when a tool received the record in search results or requested its original text. The history covers the audit entries still available on the current background service.

### Ask about your records on Mac and Windows

To ask something like “What did we decide about the booklet cover?”, type the question in **Search** and click **Ask** below the search field, or press `⌘↩` on Mac or `Ctrl+Enter` on Windows. On Windows, clear the project filter before asking. When the search finds nothing, pressing Return asks too. For a keyword search, keep using the search box as usual.

Tacit looks for answers in records such as AI sessions, WeChat chats, conversations, and notes. It can use app and page titles and times to place activities, and it keeps screen and web text out of answers. Private records and records excluded from summaries stay out of answers too. Click a numbered citation to open the supporting record. If Tacit finds no answer it can support, it shows **No related records found** and lists what it searched when available.

Use **Ask a follow-up** below the answer to keep going. Tacit uses up to three previous exchanges for context and clears the conversation when you leave Search. **Ask** uses the same model as conversation summaries and follows the same cooldown and daily usage limit. Records sent to the model are logged under **What AI has read**.

## Menu bar panel, system tray, and desktop widgets

- **Mac menu bar left-click**: Opens a compact panel. At the top are capture status with quick pause and a note of how many times AI tools searched your records today (click it to open **What AI has read**), then **Now** (the latest activity on today's timeline, worded as in the main window), the last hour's activity bar, your five most recent activities, any pending confirmations, and a button to open the main window. The pause menu ends with **Delete recent records…**.
- **Mac menu bar right-click**: Opens the full menu, including microphone selection and quitting Tacit.
- **Windows notification area icon**: Left-click the Tacit icon to [open the tray panel](windows.md#open-the-tray-panel). Right-click to open the menu. Closing the main window leaves Tacit running in the background.
- **Desktop widgets (Mac)**: Right-click the macOS desktop, choose **Edit Widgets**, and search for **Tacit**. Both medium and large widgets display the date, today's activity bar, and recent activities, with a Day overview when available. Clicking a widget opens today's Timeline. Widgets read a same-day snapshot that excludes Private records and resets at midnight.
