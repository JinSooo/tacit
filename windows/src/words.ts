import type { Lang } from "./i18n";

export function words(lang: Lang) {
  const zh = lang === "zh";
  const text = (chinese: string, english: string) => zh ? chinese : english;
  const number = (n: number) => n.toLocaleString(zh ? "zh-CN" : undefined);
  return {
    timeline: text("时间线", "Timeline"),
    pairingExpired: text("这台电脑的配对已失效", "This computer’s pairing is no longer valid"),
    openBackend: text("前往后台服务", "Open Background service"),
    search: text("搜索", "Search"),
    searchPlaceholder: text("搜索活动和原始记录", "Search activities and original records"),
    clearSearch: text("清除搜索", "Clear search"),
    searching: text("正在搜索…", "Searching…"),
    noResults: text("没有找到匹配的活动或记录。", "No matching activities or records."),
    rangeEnd: (end: string) => text(`至 ${end}`, `to ${end}`),
    searchScreenText: text("截图识字", "Screen text"),
    searchSecretsHidden: text("已隐去密钥", "Secrets hidden"),
    privateRecordHelp: text("不用于问答和整理，AI 工具也无法读取", "Excluded from Ask and summaries. AI tools can’t read this record."),
    searchPrivateRecord: text("私密", "Private"),
    loadMore: text("加载更多", "Load more"),
    openTimeline: text("转到时间线", "Go to timeline"),
    projects: text("项目", "Projects"),
    earlier: text("更早", "Earlier"),
    settings: text("设置", "Settings"),
    navigation: text("导航", "Navigation"),
    hubUnavailable: text("连不上后台服务", "Can’t reach the background service"),
    unconfirmedProjectStatus: text("项目还没确认", "Unconfirmed project"),
    unconfirmedProject: (name: string) => text(`${name}，还没确认`, `${name}, unconfirmed`),
    hideSidebar: text("隐藏侧栏", "Hide sidebar"),
    showSidebar: text("显示侧栏", "Show sidebar"),
    settingsCategories: text("设置分类", "Settings categories"),
    returnToPage: (page: string) => text(`返回${page}`, `Back to ${page}`),
    connectionInterrupted: text("连接中断", "Connection interrupted"),
    removeExplanation: text(
      "原始记录不会删除。这个目录以后不再自动识别为项目，AI 工具也查不到它的进展。",
      "Original records are kept. This folder will no longer be recognized as a project, and AI tools won’t see its progress.",
    ),
    pause: text("暂停记录", "Pause recording"),
    resume: text("继续记录", "Resume recording"),
    pauseSaveFailed: text("记录状态未保存", "Recording status not saved"),
    retryPauseSave: text("重试保存", "Retry saving"),
    paused: text("已暂停", "Paused"),
    pausedUntil: (time: string) => text(`直到 ${time}`, `Until ${time}`),
    allSourcesOff: text("所有数据源都已关闭", "All sources are off"),
    deleteRecent: text("删除最近的记录…", "Delete recent records…"),
    seeAgentReads: text("查看 AI 读过什么", "See what AI has read"),
    agentReadsToday: (n: number) => text(`AI 今天查了 ${number(n)} 次`, `${number(n)} ${n === 1 ? "AI read" : "AI reads"} today`),
    retry: text("重试", "Retry"),
    gotIt: text("知道了", "Got it"),
    recording: text("正在记录", "Recording"),
    notRecording: text("未在记录", "Not recording"),
    couldNotFinish: text("操作未完成，请稍后重试。", "Couldn’t finish. Try again later."),
    serviceUnavailable: text("后台服务暂时无法完成操作，请重试。", "The background service couldn't complete the request. Try again."),
    cancel: text("取消", "Cancel"),
    back: text("返回", "Back"),
    confirm: text("确认", "Confirm"),
    save: text("保存", "Save"),
    today: text("今天", "Today"),
    previousDay: text("前一天", "Previous day"),
    nextDay: text("后一天", "Next day"),
    previousMonth: text("上个月", "Previous month"),
    nextMonth: text("下个月", "Next month"),
    calendar: text("跳到日期", "Jump to date"),
    simple: text("简约", "Simple"),
    detailed: text("详细", "Detailed"),
    activityCount: (n: number) => text(`${number(n)} 段`, `${number(n)} ${n === 1 ? "activity" : "activities"}`),
    recordCount: (n: number) => text(`${number(n)} 条`, `${number(n)} ${n === 1 ? "record" : "records"}`),
    activeTime: (duration: string) => text(`活跃 ${duration}`, `Active ${duration}`),
    firstStart: (time: string) => text(`始于 ${time}`, `Started at ${time}`),
    omitted: text("未入时间线", "Not on timeline"),
    lanes: {
      screen: text("屏幕", "Screen"),
      browser: text("浏览器", "Browser"),
      agent: text("AI 工具", "AI tools"),
      terminal: text("终端", "Terminal"),
      voice: text("对话", "Conversation"),
      other: text("其他", "Other"),
    },
    device: text("设备", "Device"),
    filterHistory: text("筛选", "Filter"),
    historySource: text("来源", "Source"),
    allSources: text("全部来源", "All sources"),
    clearHistoryFilter: (label: string) => text(`清除筛选：${label}`, `Clear filter: ${label}`),
    allDevices: text("全部设备", "All devices"),
    allHours: text("全天", "All day"),
    timeRange: text("时段", "Time range"),
    noMatchingRecords: text("没有符合筛选条件的记录", "No records match the filters"),
    lanePlot: text("详细时间轴", "Detailed timeline chart"),
    lanePlotKeys: text("+ / − 缩放，左右方向键平移，Home 复位", "+ / − to zoom, arrow keys to pan, Home to reset"),
    zoomToSelection: text("放大到选区", "Zoom to selection"),
    showWholeDay: text("看整天", "Show whole day"),
    readRecord: text("在阅读栏打开", "Open in reading column"),
    returnToDetails: text("回到详情栏", "Return to details pane"),
    closeDetails: text("隐藏详情", "Hide details"),
    deleteRecord: text("删除这条原始记录？", "Delete this original record?"),
    deleteCorrection: text("删除修正", "Delete correction"),
    deleteCorrectionExplanation: text("这条修正会永久删除，原文会保留。", "This permanently deletes the selected correction. The original remains."),
    correctRecord: text("修正", "Correct"),
    correctThisRecord: text("修正这条记录", "Correct this record"),
    recordCorrectionExplanation: text("原文会保留，以后显示和整理都用你改的版本。", "The original is saved. Your version will be shown and used in future summaries."),
    correctingRecord: text("正在修正…", "Correcting…"),
    recordCorrectionFailed: text("没能保存修正，请重试。", "Couldn’t save the correction. Try again."),
    recordCorrectionForbidden: text("这台设备没有修正记录的权限。", "This device doesn’t have permission to correct records."),
    recordCorrectionTooLong: text("正文最多 20 万字。", "Text is limited to 200,000 characters."),
    correctedText: text("修正后的正文", "Corrected text"),
    showOriginal: text("查看原文", "Show original"),
    hideOriginal: text("收起原文", "Hide original"),
    reloadRecord: text("重新读取", "Reload record"),
    more: text("更多", "More"),
    context: text("记录时的情况", "Context at the time"),
    app: text("应用", "App"),
    window: text("窗口", "Window"),
    address: text("网址", "Website"),
    allRecords: text("这一天的全部记录", "All records for this day"),
    empty: text("这一天还没有记录", "No records for this day"),
    noTimeline: text("这一天还没有整理好的活动", "No summarized activities for this day"),
    recordNotFound: text("记录不存在", "Record not found"),
    recordUnavailable: text("原始记录已不可用", "Original records are unavailable"),
    noSummary: text("这一天的活动", "Activities for this day"),
    loadTimeline: text("正在打开时间线…", "Loading timeline…"),
    expandOriginalRecords: text("展开原始记录", "Expand original records"),
    collapseOriginalRecords: text("收起原始记录", "Collapse original records"),
    readingRecords: text("正在读取原始记录", "Loading original records…"),
    summaryFailed: text("上次整理未完成", "Last summary didn’t finish"),
    cutoff: (time: string, drafts: boolean) => drafts
      ? text(`已整理到 ${time}`, `Summarized up to ${time}`)
      : text(`内容截至 ${time}`, `Up to ${time}`),
    unprocessed: (time: string, count: number) => text(
      `${time} 之后的 ${number(count)} 条记录还没整理`,
      `${number(count)} unsummarized ${count === 1 ? "record" : "records"} after ${time}`,
    ),
    summarizing: text("正在整理…", "Summarizing…"),
    raw: text("原文", "Original"),
    expandAll: text("展开全部", "Show all"),
    collapse: text("收起", "Collapse"),
    copy: text("复制", "Copy"),
    copied: text("已复制", "Copied"),
    selectQuote: text("选一句原话", "Select a quote"),
    quoteVersion: text("选择原话版本", "Quote version"),
    exactText: text("原话", "Exact text"),
    copyQuote: text("复制原话与出处", "Copy quote with source"),
    quoteSource: text("来源", "Source"),
    quoteTime: text("记录时间", "Recorded at"),
    quoteVersionSource: text("版本来源", "Version source"),
    quoteVersionTime: text("版本时间", "Version time"),
    quoteUnavailable: text("无法核对这句原话，请重新打开记录。", "Couldn’t verify the quote. Reopen the record."),
    readHistoryUnavailable: text("现在查不到 AI 读过没有。", "Can't check AI reads right now."),
    noRecordReads: text("还没有 AI 读过这条记录。", "No AI tool has read this record yet."),
    readSearchResult: text("出现在搜索结果", "Appeared in search results"),
    readOriginalRequest: text("请求了原文", "Requested the original text"),
    earlierReads: text("更早的读取", "Earlier reads"),
    backgroundRecords: (count: number) => text(
      `另有 ${number(count)} 条屏幕和网页记录`,
      `${number(count)} more screen and browser ${count === 1 ? "record" : "records"}`,
    ),
    taskHistory: text("这件事的经过", "Task history"),
    conversation: text("一场对话", "Conversation"),
    correct: text("这段不对", "This activity is wrong"),
    delete: text("删除", "Delete"),
    deleteActivity: text("删除这段的原始记录？", "Delete this activity’s original records?"),
    excludeSummaryExplanation: text(
      "这段的原文和读取权限会保留。原文以后不再参与整理，引用它们的摘要会撤下，包括其他段共用原文的摘要。",
      "Original records and access permissions are kept. Tacit will stop using these records for summaries and remove summaries that used them, including summaries of other activities that share the records.",
    ),
    deleteCount: (count: number) => text(
      `将永久删除 ${number(count)} 条原始记录。`,
      `This permanently deletes ${number(count)} original ${count === 1 ? "record" : "records"}.`,
    ),
    unavailable: text("后台服务未启动", "Background service isn’t running"),
    unavailableRefresh: text("后台服务暂时不可用，恢复后会自动刷新。", "The background service is unavailable right now. This page refreshes when it’s back."),
    logs: text("打开日志文件夹", "Open log folder"),
    merge: text("合并", "Merge"),
    rename: text("改名", "Rename"),
  };
}

export const settingsWords = (lang: Lang) => {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  return {
    l,
    title: l("设置", "Settings"),
    sources: l("数据源", "Sources"),
    background: l("后台服务", "Background service"),
    connectRemote: l("连接远端后台", "Connect to a remote service"),
    failed: l("操作未完成，请稍后重试。", "Couldn’t finish. Try again later."),
    unavailable: l("后台服务暂时不可用。", "The background service is unavailable."),
    cancel: l("取消", "Cancel"),
    close: l("关闭", "Close"),
    save: l("保存", "Save"),
    undo: l("撤销", "Undo"),
    copy: l("复制", "Copy"),
    copied: l("已复制", "Copied"),
    delete: l("删除", "Delete"),
    working: l("处理中…", "Working…"),
    loading: l("正在加载…", "Loading…"),
    language: l("语言", "Language"),
    systemLanguage: l("跟随系统", "Follow system"),
    autoStart: l("开机自启", "Start at sign-in"),
    checkUpdate: l("检查更新", "Check for updates"),
    updateTo: (version: string) => l(`更新到 ${version}`, `Update to ${version}`),
    updating: l("正在更新…", "Updating…"),
    updateFailed: l("没能更新，稍后再试", "Couldn’t update. Try again later."),
    currentUpdate: l("已是最新", "Up to date"),
    pause: l("暂停记录", "Pause recording"),
    pauseHour: l("暂停 1 小时", "Pause for 1 hour"),
    pauseTomorrow: l("暂停到明天", "Pause until tomorrow"),
    pausedUntil: (time: string) => l(`已暂停到 ${time}`, `Paused until ${time}`),
    passwordsAndKeys: l("密码和密钥", "Passwords and keys"),
    redactionRule: l("保存前换成 [已脱敏]，原文不写进磁盘", "Replaced with [redacted] before saving"),
    privateContent: l("标为私密的内容", "Private content"),
    deletedRecords: l("删除的记录", "Deleted records"),
    deletionRule: l("在线的设备马上清掉，离线的下次连上时清掉", "Removed from online devices now and offline devices when they reconnect"),
    run: l("运行", "Run"),
    lastRun: l("上次运行", "Last run"),
    addAndEnableSource: l("添加并开启", "Add and enable"),
    supportedTools: l("可读取的工具", "Supported tools"),
    screenFirst: l("要先打开“屏幕文字”", "Turn on Screen activity first"),
    wechatLastRead: l("上次读取", "Last read"),
    // The Mac's words: “<chat>”新增 N 条.
    wechatReadMessages: (n: number, chat?: string | null) => chat
      ? l(`“${chat}”新增 ${n} 条`, `${n.toLocaleString("en-US")} new ${n === 1 ? "message" : "messages"} in “${chat}”`)
      : l(`新增 ${n} 条`, `${n.toLocaleString("en-US")} new ${n === 1 ? "message" : "messages"}`),
    wechatErrors: {
      recognizer_unavailable: l("系统没有可用的文字识别语言。", "No text-recognition language is installed."),
      input_bounds_unavailable: l("无法确认微信输入框的位置，已跳过这次读取。", "Skipped this read because the message input area could not be located."),
      read_failed: l("暂时读不到微信窗口。", "The WeChat window couldn’t be read."),
      queue_unavailable: l("微信消息暂时无法送入待发送队列。", "WeChat messages couldn’t be queued for sending."),
      worker_unavailable: l("微信对话采集未能启动。", "WeChat conversation capture couldn’t start."),
    },
    screenTextNote: l("无法直接读取窗口文字时，在本机从截图中识别文字。关闭识字不影响截图保存。", "Recognizes text on this device when it can’t be read directly. Turning this off doesn’t affect screenshot storage."),
    englishOnly: l("只识别英文", "English only"),
    noChineseRecognition: l("没有中文识字", "No Chinese recognition"),
    noRecognizer: l("没有识字语言", "No recognition language"),
    addChinese: l("要识别中文，请在系统语言设置里添加简体中文。", "To recognize Chinese, add Simplified Chinese in the system language settings."),
    addRecognizer: l("系统里没有可用的识字语言。请在系统语言设置里添加一种。", "No text-recognition language is installed. Add one in the system language settings."),
    openLanguageSettings: l("打开语言设置", "Open language settings"),
    latestSummary: l("最近整理", "Last summary"),
    noSummary: l("还没整理过", "No summaries yet"),
    viewReason: l("查看原因", "View reason"),
    runLog: l("运行记录", "Run log"),
    openLogs: l("打开日志文件夹", "Open logs folder"),
    more: l("加载更早", "Load earlier"),
  };
};

function requestErrorWords(lang: Lang) {
  const text = (zh: string, en: string) => lang === "zh" ? zh : en;
  return {
    missing: text("内容不存在", "Content not found"),
    feature: text("这个版本的后台服务暂不支持此功能。", "This feature is unavailable in this version of the background service."),
    denied: text("访问权限不足或身份已失效，请检查连接设置。", "Access was denied or has expired. Check your connection settings."),
    busy: text("操作正在进行，请稍后再试。", "An operation is in progress. Try again shortly."),
    writePaused: text("正在切换后台，新的写入暂缓。", "Saving is paused while the background service switches."),
    large: text("响应过大，请缩小查询范围", "Response too large. Narrow the search."),
    server: text("后台服务出错了，请稍后重试。", "The background service encountered an error. Try again shortly."),
    unreachable: text("连不上后台服务", "Can't reach background service"),
    timeout: text("后台服务没有响应", "The background service didn't respond"),
    offline: text("网络已断开，恢复连接后请重试。", "The network is disconnected. Reconnect and try again."),
    unreadable: text("后台服务返回的内容读不懂，请重试。如果还是不行，请复制诊断信息发给我们。",
      "The background service returned an unreadable reply. Try again. If it still fails, copy the diagnostics and send them to us."),
    deviceUnreadable: text("连不上后台服务：设备连接信息读不出来", "Can't read the device connection details"),
    deviceUnavailable: text("连不上后台服务：设备连接不可用", "Device connection unavailable"),
    localRequired: text("需要连接这台电脑的后台", "Connect to this computer's background service"),
    invalidBinding: text("后台连接配置无法读取", "Can't read the connection settings"),
    remoteUnavailable: text("远端后台连接不可用", "Remote background service unavailable"),
    directRequired: text("需要直连远端后台才能读取这些内容", "Connect directly to the remote background service to read this content"),
    missingToken: text("后台服务可能还没启动，请重启 Tacit。", "The background service may not have started. Restart Tacit."),
  };
}

/** Translate known bridge errors and HTTP statuses without displaying raw transport or backend details. */
export function requestErrorMessage(error: unknown, lang: Lang, fallback = words(lang).couldNotFinish): string {
  const t = requestErrorWords(lang);
  const request = error instanceof Error && "status" in error && typeof error.status === "number" ? error : undefined;
  const reason = request && "reason" in request ? request.reason : error instanceof Error ? error.message : error;
  switch (reason) {
    case "background_unavailable": case "unreachable": return t.unreachable;
    case "timed_out": return t.timeout;
    case "offline": return t.offline;
    case "bad_response": return t.unreadable;
    case "device_link_unreadable": return t.deviceUnreadable;
    case "device_link": return t.deviceUnavailable;
    case "needs_local_hub": return t.localRequired;
    case "invalid_binding": return t.invalidBinding;
    case "remote_unavailable": return t.remoteUnavailable;
    case "needs_direct_hub": return t.directRequired;
    case "missing_token": return t.missingToken;
    case "device_revoked": return words(lang).pairingExpired;
    case "permission_denied": return t.denied;
    case "payload_too_large": return t.large;
    case "switch_write_paused": return t.writePaused;
    case "unsupported_remote_route": return t.feature;
  }
  if (!request) return fallback;
  const { status } = request;
  switch (status) {
    case 401: case 403: return t.denied;
    case 404: {
      const code = "serviceCode" in request ? request.serviceCode : undefined;
      return code === "not_found" || code === "内容不存在" || code === "项目不存在" || code === "记录不存在" ? t.missing : t.feature;
    }
    case 409: return "serviceCode" in request && request.serviceCode === "switch_write_paused" ? t.writePaused : t.busy;
    case 413: return lang === "zh" && "serviceCode" in request && request.serviceCode === "响应体超过限制" ? request.serviceCode : t.large;
    default: return typeof status === "number" && status >= 500 && status <= 599 ? t.server : fallback;
  }
}
