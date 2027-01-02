import { Canvas, signal, View } from "nsh";
import { api } from "../api";
import { colorsFor, type Appearance } from "../../../packages/tacit-ui/theme/colors";
import { appearance, appearances, palette as c, preference, saveAppearance } from "../appearance";
import { formatReadingDate, toDayKey } from "../dates";
import { formatTime } from "../i18n";
import { noteDiagnosticButton } from "../report/diagnostic";
import { lang, local, remote, setLanguage, t } from "../session";
import type { LanguagePreference, UpdateCheck } from "../settingsTypes";
import { Button, Choose, Failure, Group, Hint, Label, Row, Setting, Toggle } from "../ui/Controls";
import { action, read } from "../useResource";
import { settingsWords } from "../words";
import { backupErrorText } from "./backupError";
import { Help, Link } from "./controls";

export function General(p: { update?: boolean }) {
  return (
    <>
      <Group rows>
        {remote() ? (
          <Link icon="arrow-clockwise" title={t("备份与取回", "Backup and recovery")}
            to={{ page: "backup" }} value={t("连接主电脑", "Linked computer")} />
        ) : <BackupLink />}
        <Link icon="tray" title={t("清理本机空间", "Free up space on this computer")} to={{ page: "spaceCleanup" }} />
      </Group>
      <Group rows>
        <Startup />
        <DisplayLanguage />
        <Look />
      </Group>
      <Group rows>
        <SoftwareUpdate update={p.update} />
      </Group>
    </>
  );
}

function BackupLink() {
  const backup = read(api.incrementalBackupStatus, { interval: 30000 });
  function status() {
    const state = backup.value(),
      last = state?.last && new Date(state.last.created_at);
    if (state === undefined || state?.error) return;
    if (!state) return t("未开启", "Off");
    return last
      ? toDayKey(last) === toDayKey()
        ? formatTime(last.toISOString(), lang())
        : formatReadingDate(last, lang())
      : t("已开启", "On");
  }
  return (
    <Link
      icon="arrow-clockwise"
      title={t("自动备份", "Automatic backup")}
      to={{ page: "backup" }}
      value={status()}
      detail={backup.value()?.error ? backupErrorText(backup.value()?.error, lang(), backup.value()?.drive ? "drive" : undefined) : undefined}
      attention={!!backup.value()?.error}
    />
  );
}

function Startup() {
  const w = settingsWords(lang()),
    saved = read(api.autostart, { interval: 5000 }),
    job = action();
  function set(enabled: boolean) {
    void job.run(async () => {
      try {
        await api.setAutostart(enabled);
      } finally {
        saved.reload();
      }
    });
  }
  return (
    <>
      <Setting
        title={w.autoStart}
        icon="app-window"
        help={
          <Help
            title={w.autoStart}
            body={t("关闭后，本次记录会继续。", "Recording continues for this session if you turn this off.")}
          />
        }
      >
        <Toggle
          id="autostart"
          label={w.autoStart}
          value={!!saved.value()}
          disabled={job.busy() || saved.value() === undefined || local()?.loginInstalled === false}
          change={set}
        />
      </Setting>
      {local()?.loginMixed ? <Hint>{t("部分启动项已关闭，请重新设置。", "Some login items are disabled. Set this again to update them.")}</Hint> : null}
      {local()?.loginInstalled === false ? <Hint>{t("安装后即可设置开机自启。", "Install Tacit to start it at login.")}</Hint> : null}
      <Failure
        error={saved.error()}
        retry={saved.reload}
        fallback={t("读不到开机自启的设置。", "Couldn’t read whether Tacit starts at sign-in.")}
      />
      <Failure error={job.error()} />
    </>
  );
}
function DisplayLanguage() {
  const w = settingsWords(lang()),
    job = action();
  return (
    <>
      <Setting
        icon="globe"
        title={w.language}
        help={
          <Help
            title={w.language}
            body={t("切换后，新生成的整理结果也会使用所选语言。", "New summaries also use the selected language.")}
          />
        }
      >
        <Choose
          inline
          id="language"
          label={t("显示语言", "Display language")}
          value={local()?.language ?? "auto"}
          disabled={job.busy() || !local()}
          items={[
            { value: "auto", title: w.systemLanguage },
            { value: "zh", title: "中文" },
            { value: "en", title: "English" },
          ]}
          change={(value) => void job.run(() => setLanguage(value as LanguagePreference))}
        />
      </Setting>
      <Failure error={job.error()} />
    </>
  );
}
const activityTicks = [3, 5, 6, 4, 2, 0, 0, 2, 4, 3, 0, 0, 0, 3, 5, 4, 6, 3, 4, 2, 0, 0, 2, 5, 4, 2];

function MiniTimeline(p: { option: Appearance }) {
  return (
    <Canvas
      style={{ width: 68, height: 44 }}
      draw={(cx) => {
        // Both halves of System show the same miniature, cropped at the center.
        for (const night of [false, true]) {
          if (p.option !== "system" && night !== (p.option === "dark")) continue;
          const color = colorsFor(night, preference("tacit.accent"));
          cx.save();
          if (p.option === "system") {
            cx.beginPath();
            cx.rect(night ? 34 : 0, 0, 34, 44);
            cx.clip();
          }
          cx.fillStyle = color.bg;
          cx.fillRect(0, 0, 68, 44);
          cx.fillStyle = color.body;
          cx.fillRect(8, 8, 20, 3);
          cx.fillStyle = color.accent;
          activityTicks.forEach((h, i) => {
            if (h) cx.fillRect(8 + i * 2, 17 - h / 2, 1, h);
          });
          for (const [y, width] of [
            [23, 40],
            [31, 31],
          ] as const) {
            cx.fillStyle = color.faint;
            cx.fillRect(8, y, 8, 1.5);
            cx.fillStyle = color.muted;
            cx.fillRect(20, y, width, 2);
            cx.fillStyle = color.border;
            cx.fillRect(20, y + 3.5, width - 8, 1.5);
          }
          cx.restore();
        }
      }}
    />
  );
}
function Look() {
  const names = { system: t("跟随系统", "Follow system"), light: t("浅色", "Light"), dark: t("深色", "Dark") };
  return (
    <Setting icon="sun-horizon" title={t("外观", "Appearance")} top>
      <Row gap={14}>
        {appearances.map((option) => {
          const active = () => appearance() === option;
          return (
            <View
              testID={"appearance-" + option}
              role="radio"
              focusable
              accessibilityLabel={names[option]}
              accessibilityState={{ checked: active() }}
              onPress={() => saveAppearance(option)}
              style={{ gap: 3, alignItems: "center", borderRadius: 11 }}
              focusVisibleStyle={{ outlineColor: c().accent, outlineWidth: 2, outlineOffset: 2 }}
            >
              <View
                style={{
                  padding: 1,
                  borderWidth: 2,
                  borderRadius: 12,
                  borderColor: active() ? c().accent : "transparent",
                }}
                hoverStyle={{ borderColor: active() ? c().accent : c().border }}
              >
                <View style={{ overflow: "hidden", borderRadius: 7, borderWidth: 1, borderColor: c().border }}>
                  <MiniTimeline option={option} />
                </View>
              </View>
              <Label size={12} tone={active() ? "ink" : "muted"} bold={active()}>
                {names[option]}
              </Label>
            </View>
          );
        })}
      </Row>
    </Setting>
  );
}

function SoftwareUpdate(p: { update?: boolean }) {
  const w = settingsWords(lang()),
    checked = signal<UpdateCheck>(),
    job = action(),
    install = action();
  const configured = () => local()?.updaterConfigured !== false && checked()?.status !== "not_configured";
  const noticed = read(api.settingsUpdateNotice, {
    interval: 30000,
    enabled: () => configured() && !checked() && !job.busy(),
  });
  const version = () =>
    checked()?.status === "available" ? checked()?.version : !checked() ? noticed.value()?.version : undefined;
  function check() {
    if (job.busy()) return;
    noteDiagnosticButton("update.check");
    void job.run(() => api.checkUpdate().catch(() => ({ status: "unreachable" as const })), checked.set);
  }
  if (p.update) check();
  return (
    <>
      <Setting
        icon="arrow-up-right"
        title={t("软件更新", "Software update")}
        detail={
          configured() && local()?.version
            ? t("当前版本 " + local()!.version, "Current version " + local()!.version)
            : t("开发版", "Development build")
        }
      >
        {checked()?.status === "current" ? (
          <Hint>{w.currentUpdate}</Hint>
        ) : checked()?.status === "unreachable" ? (
          <Hint>{t("暂时连不上", "Couldn’t connect")}</Hint>
        ) : null}
        {version() ? (
          <Button
            id="install-software"
            label={install.busy() ? w.updating : w.updateTo(version()!)}
            disabled={install.busy()}
            onPress={() => void install.run(api.installUpdate)}
          />
        ) : job.busy() ? (
          <Hint>{t("正在检查…", "Checking…")}</Hint>
        ) : configured() && checked()?.status !== "current" ? (
          <Button id="check-update" label={w.checkUpdate} onPress={check} />
        ) : null}
      </Setting>
      <Failure error={job.error() || install.error()} fallback={w.updateFailed} />
    </>
  );
}
