import { BookOpenIcon, EyeSlashIcon, LockKeyIcon, WaveformIcon } from "@phosphor-icons/react";
import { api } from "../api";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { LinkRow, Row, Section } from "./controls";
import { useSettings } from "./pages";

export function Privacy() {
  const { lang, ready, generation, open, deleteRecent } = useSettings();
  const { l } = settingsWords(lang);
  const days = useResource(`audio-retention:${generation}`, api.audioRetention, 0, ready).data;
  return <>
    <Section title={l("记录范围", "Recording scope")}>
      <LinkRow icon={<EyeSlashIcon size={19} />} title={l("排除应用与网站", "Exclude apps and websites")} value={l("仅屏幕和网页", "Screen and web only")} open={() => open({ page: "screenSources" })} />
      <LinkRow icon={<WaveformIcon size={19} />} title={l("原始音频保留", "Keep original audio")} open={() => open({ page: "audioRetention" })}
        value={days === undefined ? undefined : days === 0 ? l("不自动清除", "Never clear automatically") : l(`${days} 天`, days === 1 ? "1 day" : `${days} days`)} />
    </Section>
    <Section title={l("访问与保护", "Access and protection")}>
      <LinkRow icon={<BookOpenIcon size={19} />} title={l("AI 读过什么", "What AI has read")} open={() => open({ page: "audit" })} />
      <LinkRow icon={<LockKeyIcon size={19} />} title={l("密码和私密内容", "Passwords and private content")} detail={l("已连接的 AI 工具读不到私密记录", "Connected AI tools can’t read private records")}
        open={() => open({ page: "privacyRules" })} />
    </Section>
    {deleteRecent && <Section>
      <div className="row link-row"><button type="button" className="row-link attention" onClick={deleteRecent}>{l("删除最近的记录…", "Delete recent records…")}</button></div>
    </Section>}
  </>;
}

export function PrivacyRules() {
  const t = settingsWords(useSettings().lang);
  const rule = (title: string, text: string) => <Row title={title} detail={text} />;
  return <Section footer={t.l("已连接的 AI 工具读不到私密记录。你仍能在管理设备上搜索和查看原文。",
    "Connected AI tools can’t read private records. You can still search and view the originals on an admin device.")}>
    {rule(t.passwordsAndKeys, t.redactionRule)}
    {rule(t.privateContent, t.l("不用于问一问、AI 整理或项目进展", "Excluded from Ask, AI summaries and project progress"))}
    {rule(t.deletedRecords, t.deletionRule)}
  </Section>;
}
