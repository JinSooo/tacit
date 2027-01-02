import { ActivityBand } from "../../../packages/tacit-ui/components/ActivityBand";
import { cleanup, computed, effect, keymap, Scroll, signal, Text, token, View } from "nsh";
import { api } from "../api";
import { palette as c } from "../appearance";
import { invoke, listen, onMac } from "../bridge";
import { CaptureFooter } from "../CaptureFooter";
import { pairingExpired } from "../captureStatus";
import { dayTitle, formatDayHeader, localDay, toDayKey } from "../dates";
import { formatTime } from "../i18n";
import { readLocalTimeline } from "../localTimeline";
import { confirmCutWithdrawal } from "../segment-delete/withdrawal";
import { failed, lang, offline, ready, remote, status, t } from "../session";
import { unionRanges } from "../timeRanges";
import { overviewText } from "../timeline/week";
import { Button, headingWeight, Hint, Label, Row, Space, Tool } from "../ui/Controls";
import { words } from "../words";
import { activeDuration, activitySpans, hour, latestActivity, recentActivity } from "./model";
import { mergePanelReads, routeKey, started, type Snapshot } from "./reads";
import type { WindowTarget } from "./target";
import { panelWords } from "./words";

const readable = computed(() => {
  const snapshot = status(),
    backend = snapshot?.remote;
  return (
    ready() &&
    !snapshot?.initialHistoryChoice &&
    !backend?.frozen &&
    !backend?.binding_error &&
    !backend?.switching &&
    !(backend?.mode === "remote" && backend.role === "collect")
  );
});

function panelReads() {
  const data = signal(started());
  const version = signal(0);
  const route = computed(() => routeKey(status()));
  cleanup(
    listen<{ ticket?: string } | null>("panel-cache-invalidated", (event) => {
      void confirmCutWithdrawal(event?.ticket, () => {
        data.set(started());
        version.update((n) => n + 1);
      }).catch(() => {});
    }),
  );
  effect(() => {
    const key = route(),
      language = lang(),
      connected = remote(),
      disconnected = offline(),
      epoch = version();
    data.set(started());
    if (!readable()) return;
    const controller = new AbortController();
    const stale = () => controller.signal.aborted || route() !== key || version() !== epoch;
    let kept = started(),
      timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      const now = Date.now(),
        day = toDayKey(new Date(now));
      const cache = await invoke<{ epoch: number; data: Snapshot | null } | null>("panel_cached_reads", {
        route: key,
      }).catch(() => null);
      if (stale()) return;
      if (cache?.data && (!kept.day || cache.data.now > kept.now)) {
        kept = {
          ...cache.data,
          now,
          day,
          ...(cache.data.day !== day && { timeline: undefined, currentError: undefined, reads: 0 }),
        };
        data.set(kept);
      }
      const [current, hourRows, recent, reads, pending] = await Promise.allSettled([
        readLocalTimeline(day, {
          readDay: api.day,
          readTimeZone: api.hubTimeZone,
          now,
          remote: connected,
          offline: disconnected,
          signal: controller.signal,
        }),
        api.panelRecords(new Date(now - 6 * hour).toISOString()).then((r) => r.records),
        api.panelRecords().then((r) => r.records),
        api.serviceStatus().then((r) => r.agent_reads_today),
        api.pending().then((r) => r.length),
      ]);
      if (stale()) return;
      const next = mergePanelReads(kept, day, now, { current, hour: hourRows, recent, reads, pending }, language);
      const accepted =
        !cache ||
        (await invoke<boolean>("panel_store_reads", { route: key, epoch: cache.epoch, data: next }).catch(() => false));
      if (stale()) return;
      if (accepted) {
        kept = next;
        data.set(next);
      }
      timer = setTimeout(poll, 30_000);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  });
  return data;
}

export function PanelApp() {
  const data = panelReads(),
    l = computed(() => panelWords(lang()));
  const open = (target: WindowTarget) => {
    void invoke("panel_open_target", { target }).catch(() => {});
  };
  const timeline = () => open({ page: "timeline" });
  const today = computed(() => data().day ?? toDayKey(new Date(data().now)));
  const current = computed(() => latestActivity(today(), data().timeline, lang()));
  const currentTime = computed(() => {
    const [from, to] = current()?.times ?? [];
    return to ? l().period(from, to) : from;
  });
  const recent = computed(() =>
    recentActivity(data().recent ?? [], current(), lang()).map((row) => {
      if (row.date === today()) return row;
      const date = dayTitle(localDay(row.date), lang(), today());
      return { ...row, detail: row.detail ? date + " · " + row.detail : date };
    }),
  );
  // The OS can use either a 12 or 24 hour clock in the same UI language.
  const timeWidth = computed(() => (recent().some((row) => row.time.length > 5) ? 76 : 38));
  const overview = computed(() =>
    overviewText(data().timeline?.overview, data().timeline?.overviewLines ?? [], lang()),
  );
  const spans = computed(() =>
    unionRanges(activitySpans(data().hour ?? [], data().now), [data().now - hour, data().now]),
  );
  const duration = computed(() => {
    const seconds = Math.floor(activeDuration(spans(), data().now) / 1000);
    const time =
      seconds >= 3600
        ? "1 " + l().hours
        : seconds >= 60
          ? Math.floor(seconds / 60) + " " + l().minutes
          : seconds + " " + l().seconds;
    return t("活跃 " + time, time + " active");
  });
  const unavailable = computed(() => {
    const hub = status()?.hub;
    return hub?.state === "failed" ? hub.message : words(lang()).connectionInterrupted;
  });
  const empty = () => data().timeline !== undefined && !current() && !data().timeline?.failed && !data().currentError;
  cleanup(keymap.bind({ escape: () => void invoke("panel_dismiss"), "mod+o": timeline }));
  let lastHeight = 0;
  function fit(height: number) {
    height = Math.ceil(height);
    if (height > 0 && lastHeight !== height) {
      lastHeight = height;
      void invoke("panel_fit", { height }).catch(() => {
        lastHeight = 0;
      });
    }
  }
  return (
    <Scroll style={{ flex: 1 }}>
      <View
        testID="tray-panel"
        onLayout={(e) => fit(e.bounds.size.height)}
        style={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom: 8, gap: 16 }}
      >
        <CaptureFooter panel open={open} reads={data().reads} />
        {pairingExpired(status()?.remote) ? (
          <Button id="panel-repair" label={words(lang()).pairingExpired} onPress={() => open({ page: "backend" })} />
        ) : status()?.initialHistoryChoice ? null : failed() || !readable() ? (
          <View style={{ gap: 6 }}>
            <Hint danger>{l().currentError}</Hint>
            <Hint danger>{l().recentError}</Hint>
            <Hint>{unavailable()}</Hint>
          </View>
        ) : (
          <View style={{ gap: 16 }}>
            <View
              role="button"
              focusable
              testID="panel-current"
              onPress={timeline}
              style={{ gap: 12, padding: 8, margin: -8, borderRadius: 8 }}
              focusVisibleStyle={{ outlineWidth: 2, outlineColor: c().accent }}
              hoverStyle={{ backgroundColor: c().wash }}
            >
              {overview() ? (
                <View style={{ gap: 8 }}>
                  <Label size={17} bold>
                    {formatDayHeader(new Date(data().now), lang())}
                  </Label>
                  <Text style={{ fontSize: 15, lineHeight: 24, color: c().body, numberOfLines: 3 }}>{overview()}</Text>
                </View>
              ) : null}
              {data().currentError ? (
                <View>
                  <Hint danger>{current() ? l().currentStale : l().currentError}</Hint>
                  <Hint>{data().currentError}</Hint>
                </View>
              ) : null}
              {data().timeline?.failed ? <Hint danger>{l().failed}</Hint> : null}
              {current() ? (
                <View style={{ gap: 4 }}>
                  <Text
                    style={{
                      fontFamily: token("font-serif"),
                      fontSize: 17,
                      fontWeight: headingWeight(),
                      lineHeight: 28,
                      color: c().ink,
                      numberOfLines: 2,
                    }}
                  >
                    {current()?.title}
                  </Text>
                  {current()?.description ? (
                    <Label tone="body" size={13} lines={3}>
                      {current()?.description}
                    </Label>
                  ) : null}
                  <Label size={12} tone="muted">
                    {currentTime()}
                  </Label>
                </View>
              ) : empty() ? (
                <Hint>{l().noCurrent}</Hint>
              ) : data().timeline === undefined && !data().currentError ? (
                <Hint id="panel-loading">{t("正在读取…", "Loading…")}</Hint>
              ) : null}
            </View>
            {spans().length ? (
              <View style={{ gap: 5 }}>
                <Row>
                  <Label size={12} bold tone="muted">
                    {l().hour}
                  </Label>
                  <Space />
                  <Hint>{duration()}</Hint>
                </Row>
                <Row>
                  <ActivityBand
                    periods={{ from: data().now - hour, to: data().now, strong: spans() }}
                    description={l().hour + " · " + duration()}
                    accent={c().accent}
                    line={c().line}
                    height={18}
                  />
                </Row>
              </View>
            ) : null}
            {data().recentError ? (
              <Hint danger>
                {data().recentAt && recent().length
                  ? l().recentStale(formatTime(new Date(data().recentAt!).toISOString(), lang()))
                  : l().recentError}
              </Hint>
            ) : null}
            {data().recent?.length === 0 && !empty() && !data().recentError ? <Hint>{l().empty}</Hint> : null}
            {recent().length ? (
              <View style={{ marginHorizontal: -8, marginVertical: -5 }}>
                <Each of={recent()} key={(record) => record.id}>
                  {(record, i) => (
                    <View
                      role="button"
                      focusable
                      onPress={() => open({ page: "record", id: record().id, date: record().date })}
                      testID={"recent-" + i()}
                      style={{
                        flexDirection: "row",
                        paddingHorizontal: 8,
                        paddingVertical: 5,
                        gap: 4,
                        alignItems: "flex-start",
                        borderRadius: 8,
                      }}
                      focusVisibleStyle={{ outlineWidth: 2, outlineColor: c().accent }}
                      hoverStyle={{ backgroundColor: c().wash }}
                    >
                      {recent().length > 1 ? (
                        <View
                          style={{
                            position: "absolute",
                            left: timeWidth() + 16,
                            width: 1,
                            top: i() === 0 ? 19 : 0,
                            bottom: i() === recent().length - 1 ? undefined : 0,
                            height: i() === recent().length - 1 ? 15 : undefined,
                            backgroundColor: c().line,
                          }}
                        />
                      ) : null}
                      <Text
                        style={{
                          width: timeWidth(),
                          fontSize: 12,
                          fontWeight: i() === 0 ? 600 : 400,
                          lineHeight: 19,
                          color: i() === 0 ? c().accent : c().muted,
                          fontVariant: ["tabular-nums"],
                          numberOfLines: 1,
                        }}
                      >
                        {record().time}
                      </Text>
                      <View style={{ width: 8, height: 20, alignItems: "center", justifyContent: "center" }}>
                        {i() === 0 ? (
                          <View
                            style={{ width: 7, height: 7, borderRadius: 4, borderWidth: 1.5, borderColor: c().accent }}
                          />
                        ) : (
                          <View
                            style={{
                              width: 4,
                              height: 4,
                              borderRadius: 2,
                              backgroundColor: c().accent,
                              opacity: 0.85 - i() * 0.13,
                            }}
                          />
                        )}
                      </View>
                      <View style={{ flex: 1, gap: 1 }}>
                        <Text
                          style={{ fontSize: 13, lineHeight: 19, fontWeight: headingWeight(), color: c().ink, numberOfLines: 1 }}
                        >
                          {record().title}
                        </Text>
                        {record().detail ? (
                          <Label tone="muted" size={12} lines={1}>
                            {record().detail}
                          </Label>
                        ) : null}
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            ) : null}
          </View>
        )}
        <Row gap={4} style={{ marginHorizontal: -8, marginTop: -4 }}>
          {data().pending && readable() && !failed() ? (
            <Button
              id="panel-pending"
              icon="tray"
              size={14}
              label={l().confirm + " " + data().pending}
              onPress={() => open({ page: "pending" })}
              kind="quiet"
            />
          ) : null}
          <Space />
          <Tool
            icon="gear-six"
            size={16}
            id="panel-settings"
            label={words(lang()).settings}
            onPress={() => open({ page: "settings" })}
          />
          <Tool
            icon="app-window"
            size={16}
            label={l().open}
            id="panel-open"
            onPress={timeline}
            tip={t("打开 Tacit", "Open Tacit") + (onMac() ? " (⌘O)" : " (Ctrl+O)")}
          />
        </Row>
      </View>
    </Scroll>
  );
}
