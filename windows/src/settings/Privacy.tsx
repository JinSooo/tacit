import { api } from "../api";
import { canForget, generation, lang, target, ready, t } from "../session";
import { Group, Setting } from "../ui/Controls";
import { read } from "../useResource";
import { settingsWords } from "../words";
import { Link } from "./controls";
import { SavedVoicesSetting } from "../record/FamiliarVoices";

export function Privacy() {
  const days = read(api.audioRetention, { enabled: ready, key: () => String(generation()) });
  function length() {
    const n = days.value();
    return n === undefined
      ? undefined
      : n === 0
        ? t("不自动清除", "Never clear automatically")
        : t(n + " 天", n === 1 ? "1 day" : n + " days");
  }
  return (
    <>
      <Group rows title={t("记录范围", "Recording scope")}>
        <Link
          icon="eye-slash"
          title={t("排除应用与网站", "Exclude apps and websites")}
          value={t("仅屏幕和网页", "Screen and web only")}
          to={{ page: "screenSources" }}
        />
        <Link
          icon="waveform"
          title={t("原始音频保留", "Keep original audio")}
          value={length()}
          to={{ page: "audioRetention" }}
        />
        <SavedVoicesSetting icon />
      </Group>
      <Group rows separated title={t("访问与保护", "Access and protection")}>
        <Link icon="list-bullets" title={t("AI 读过什么", "What AI has read")} to={{ page: "audit" }} />
        <Link
          icon="lock"
          title={t("密码和私密内容", "Passwords and private content")}
          detail={t("已连接的 AI 工具读不到私密记录", "Connected AI tools can’t read private records")}
          to={{ page: "privacyRules" }}
        />
      </Group>
      {canForget() ? (
        <Group rows>
          <Setting
            id="privacy-delete-recent"
            danger
            action
            title={t("删除最近的记录…", "Delete recent records…")}
            onPress={() => target({ page: "recentDeletion", generation: generation() })}
          />
        </Group>
      ) : null}
    </>
  );
}

export function PrivacyRules() {
  const w = settingsWords(lang());
  return (
    <Group
      rows
      hint={t(
        "已连接的 AI 工具读不到私密记录。你仍能在管理设备上搜索和查看原文。",
        "Connected AI tools can’t read private records. You can still search and view the originals on an admin device.",
      )}
    >
      <Setting title={w.passwordsAndKeys} detail={w.redactionRule} />
      <Setting
        title={w.privateContent}
        detail={t("不用于问一问、AI 整理或项目进展", "Excluded from Ask, AI summaries and project progress")}
      />
      <Setting title={w.deletedRecords} detail={w.deletionRule} />
    </Group>
  );
}
