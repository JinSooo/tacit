import { View, type JSX } from "nsh";
import { RequestError } from "../api";
import { formatDateTime } from "../dates";
import type { Lang } from "../i18n";
import { present, subpage } from "../session";
import { Label, Modal, Setting, Tool, type Glyph } from "../ui/Controls";
import { settingsWords } from "../words";
import type { Subpage } from "./pages";

export function Link(p: {
  to: Subpage;
  title: string;
  icon?: Glyph;
  value?: string;
  detail?: string;
  disabled?: boolean;
  attention?: boolean;
  id?: string;
  leading?: JSX.Element;
  trailing?: JSX.Element;
}) {
  return (
    <Setting
      trailing={p.trailing}
      id={p.id ?? "settings-" + p.to.page + (p.to.id ? "-" + p.to.id : "")}
      title={p.title}
      icon={p.icon}
      leading={p.leading}
      detail={p.detail}
      danger={p.attention}
      disabled={p.disabled}
      onPress={() => subpage(p.to)}
    >
      {p.value ? (
        <View style={{ maxWidth: "48%" }}>
          <Label size={13} tone="muted" lines={2}>
            {p.value}
          </Label>
        </View>
      ) : null}
    </Setting>
  );
}
export function Help(p: { title: string; body: string }) {
  return (
    <Tool
      label={p.title}
      compact
      size={14}
      icon="info"
      onPress={() =>
        present(() => (
          <Modal title={p.title}>
            <Label>{p.body}</Label>
          </Modal>
        ))
      }
    />
  );
}
export function unreadable(error: unknown, sentence: string, lang: Lang) {
  const { l } = settingsWords(lang);
  const reason = !(error instanceof RequestError)
    ? undefined
    : error.reason === "timed_out"
      ? l("后台服务没有响应，可能正忙", "the background service didn't respond and may be busy")
      : error.reason === "background_unavailable"
        ? l("连不上后台服务", "can't reach the background service")
        : error.reason === "device_link" || error.reason === "device_link_unreadable"
          ? l(
              "这台电脑和后台之间的加密连接还没建好",
              "this computer's secure link to the background service isn't ready",
            )
          : error.reason === "bad_response"
            ? l("后台返回的内容读不出来，可能版本不一致", "the background service sent a reply this version can't read")
            : error.status >= 500
              ? l("后台服务出错了", "the background service ran into an error")
              : undefined;
  const base = sentence.replace(/[。.]$/, "");
  return reason ? l(`${base}：${reason}。`, `${base}: ${reason}.`) : sentence;
}

export const dateTime = (value: string | null | undefined, lang: Lang) => formatDateTime(value, lang);
