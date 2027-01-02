import { copyText } from "./clipboard";
import {
  cleanup,
  colorScheme,
  context,
  Image,
  Scroll,
  Text,
  token,
  View,
  signal,
  type JSX,
  type ScrollRef,
  type PressEvent,
  type ViewStyle,
} from "nsh";
import { Dialog, Input, Select, Switch, Tooltip, type SelectItem } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { icons, logos } from "#artwork";
import { api } from "../api";
import { palette as c } from "../appearance";
import { dismiss, lang, positions, rememberOffset, present, t } from "../session";
import { action } from "../useResource";
import { requestErrorMessage } from "../words";
import { columnWidth, pageEnd, pageInset, pageTop } from "./layout";
import { scaled } from "./readingSize";

export type Glyph = keyof typeof icons;
export const horizontal = { flexDirection: "row", alignItems: "center" } as const;
export function Tip(p: { label: string }) {
  return (
    <Tooltip
      placement="bottom"
      style={{ backgroundColor: c().ink, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 5 }}
    >
      <Text style={{ color: c().bg, fontSize: 12 }}>{p.label}</Text>
    </Tooltip>
  );
}
export function Icon(p: { name: Glyph; size?: number; color?: string }) {
  return (
    <Image
      src={icons[p.name]}
      fadeDuration={0}
      style={{ width: p.size ?? 18, height: p.size ?? 18, tintColor: p.color ?? c().ink }}
    />
  );
}
const serviceIds: Record<string, string> = {
  dashscope: "qwen",
  ark: "volcengine",
  bigmodel: "zhipu",
  siliconflow: "siliconcloud",
  qianfan: "baiducloud",
  "claude-code": "claudecode",
  "claude-cli": "claudecode",
  "claude-desktop": "claude",
  "codex-cli": "codex",
  "qwen-code": "qwen",
  "kimi-cli": "kimi",
  "deepseek-harness": "deepseek",
};
const mono = new Set([
  "anthropic",
  "kimi",
  "openrouter",
  "bigmodel",
  "ark",
  "siliconflow",
  "hunyuan",
  "qianfan",
  "stepfun",
  "kimi-cli",
  "qoder",
  "opencode",
  "copilot-cli",
  "cursor",
  "droid",
  "t3-code",
  "zed",
  "windows-terminal",
  "qq",
  "webex",
]);
export function ServiceIcon(p: { id: string; size?: number }) {
  const small = () => p.id === "tacit" && (p.size ?? 20) < 48;
  const file = () => serviceIds[p.id] ?? p.id;
  const src = () =>
    small() ? logos[(p.size ?? 20) <= 32 ? "tacit-compact" : "tacit-standard"] : logos[file()];
  const tint = () => {
    if (small()) return c().accent;
    if (mono.has(p.id)) return c().ink;
    if (file() === "qwen" && colorScheme() === "dark") return "#889DFF";
    return undefined;
  };
  return (
    <View>
      {src() ? (
        <Image
          testID={"service-icon-" + p.id}
          src={src()}
          fadeDuration={0}
          style={{
            width: p.size ?? 20,
            height: p.size ?? 20,
            tintColor: tint(),
          }}
        />
      ) : (
        <Icon name="globe" size={p.size} />
      )}
    </View>
  );
}

export type Click = () => void;
type Children = { children?: JSX.Element };
type Tone = "muted" | "accent" | "attention" | "dim" | "body" | "ink";
export function Label(
  p: Children & { tone?: Tone; size?: number; bold?: boolean; lines?: number; flex?: number; id?: string },
) {
  return (
    <Text
      testID={p.id}
      style={{
        fontSize: p.size ?? 13,
        color: c()[p.tone ?? "ink"],
        fontWeight: p.bold ? 600 : 400,
        lineHeight: (p.size ?? 13) + 7,
        numberOfLines: p.lines,
        flex: p.flex,
      }}
    >
      {p.children}
    </Text>
  );
}
export function Prose(
  p: Children & { id?: string; bold?: boolean; size?: number; serif?: boolean; tone?: Tone; lines?: number },
) {
  return (
    <Text
      testID={p.id}
      style={{
        fontSize: scaled(p.size ?? 15),
        fontFamily: p.serif && (p.size ?? 15) >= 18 ? token("font-serif") : undefined,
        lineHeight: scaled(Math.round((p.size ?? 15) * (p.serif ? 1.65 : p.bold || p.size === 17 ? 1.45 : 1.75))),
        fontWeight: p.bold ? 600 : p.serif ? 500 : 400,
        color: c()[p.tone ?? (p.bold ? "ink" : "body")],
        numberOfLines: p.lines,
      }}
    >
      {p.children}
    </Text>
  );
}
export function Hint(p: Children & { danger?: boolean; id?: string }) {
  return (
    <Label tone={p.danger ? "attention" : "muted"} size={12} id={p.id}>
      {p.children}
    </Label>
  );
}
export function Heading(p: Children & { id?: string }) {
  return (
    <Label size={22} bold id={p.id}>
      {p.children}
    </Label>
  );
}
export function Line() {
  return <View style={{ height: 1, backgroundColor: c().line }} />;
}
export function Row(p: Children & { gap?: number; wrap?: boolean; style?: ViewStyle }) {
  return (
    <View style={{ ...horizontal, gap: p.gap ?? 8, flexWrap: p.wrap ? "wrap" : "nowrap", ...p.style }}>
      {p.children}
    </View>
  );
}
export function Stack(p: Children & { gap?: number; flex?: number; id?: string }) {
  return (
    <View testID={p.id} style={{ gap: p.gap ?? 10, flex: p.flex }}>
      {p.children}
    </View>
  );
}
export function Space() {
  return <View style={{ flex: 1 }} />;
}

/** Mutually exclusive choices. Selection also has shape and weight, so
 * the chosen range stays clear in both themes and with the keyboard. */
export function Segmented<T extends string | number | boolean>(p: {
  options: readonly { value: T; label: string; id?: string }[];
  value: T | undefined;
  change: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <View
      style={{
        ...horizontal,
        flexWrap: "wrap",
        alignSelf: "flex-start",
        maxWidth: "100%",
        padding: 3,
        gap: 2,
        backgroundColor: c().wash,
        borderRadius: 10,
        opacity: p.disabled ? 0.55 : 1,
      }}
    >
      <Each of={p.options} key={(item) => String(item.value)}>
        {(item) => {
          const selected = () => p.value === item().value;
          return (
            <View
              role="button"
              focusable={!p.disabled}
              testID={item().id}
              accessibilityLabel={item().label}
              accessibilityState={{ disabled: !!p.disabled, selected: selected() }}
              style={{
                borderRadius: 7,
                paddingHorizontal: 12,
                paddingVertical: 3,
                backgroundColor: selected() ? c().raised : "transparent",
                boxShadow: selected() ? "0 1px 3px #00000020" : undefined,
              }}
              hoverStyle={p.disabled || selected() ? {} : { backgroundColor: c().wash }}
              focusVisibleStyle={{ outlineColor: c().accent, outlineWidth: 2 }}
              onPress={() => {
                if (!p.disabled) p.change(item().value);
              }}
            >
              <Label tone={selected() ? "ink" : "muted"} bold={selected()}>
                {item().label}
              </Label>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

export type ButtonProps = {
  label: string;
  id?: string;
  autofocus?: boolean;
  icon?: Glyph;
  iconOnly?: boolean;
  compact?: boolean;
  large?: boolean;
  dropdown?: boolean;
  size?: number;
  disabled?: boolean;
  kind?: "plain" | "primary" | "danger" | "link" | "quiet";
  selected?: boolean;
  tip?: string;
  onPress: (event: PressEvent) => void;
  onMenu?: () => void;
};
export function Button(p: ButtonProps) {
  const primary = () => p.kind === "primary",
    plain = () => !p.kind || p.kind === "plain";
  const color = () =>
    p.kind === "danger"
      ? c().attention
      : p.selected && p.iconOnly
        ? c().accent
        : primary()
          ? c().onAccent
          : p.kind === "link"
            ? c().accent
            : p.kind === "quiet" && !p.selected
              ? c().muted
              : c().ink;
  return (
    <View
      role="button"
      ref={p.autofocus ? (ref) => requestAnimationFrame(() => ref.focus()) : undefined}
      focusable={!p.disabled}
      testID={p.id}
      accessibilityLabel={p.label}
      tooltip={p.tip || p.iconOnly ? <Tip label={p.tip ?? p.label} /> : undefined}
      accessibilityState={{ disabled: !!p.disabled, selected: p.selected }}
      style={{
        ...horizontal,
        justifyContent: "center",
        borderRadius: 8,
        gap: 6,
        minHeight: p.large ? 36 : p.iconOnly && !p.compact ? 32 : 28,
        width: p.iconOnly ? (p.compact ? 28 : 32) : undefined,
        paddingHorizontal: p.iconOnly ? 0 : p.large ? 16 : plain() || primary() ? 12 : 6,
        backgroundColor: primary()
          ? c().accent
          : p.selected && !p.iconOnly
            ? c().selected
            : plain() && !p.iconOnly
              ? c().button
              : "transparent",
        opacity: p.disabled ? 0.45 : 1,
        cursor: p.disabled ? "default" : "pointer",
      }}
      hoverStyle={
        p.disabled || (p.selected && !p.iconOnly)
          ? {}
          : primary()
            ? { opacity: 0.88 }
            : { backgroundColor: plain() && !p.iconOnly ? c().buttonHover : c().wash }
      }
      pressedStyle={p.disabled ? {} : primary() ? { opacity: 0.76 } : { backgroundColor: c().pressed }}
      focusVisibleStyle={{ outlineColor: c().accent, outlineWidth: 2 }}
      onContextMenu={p.onMenu}
      onPress={(e) => {
        if (!p.disabled) p.onPress(e);
      }}
    >
      {p.icon ? <Icon name={p.icon} color={color()} size={p.size ?? (p.iconOnly ? 18 : 15)} /> : null}
      {!p.iconOnly ? (
        <Text
          style={{ color: color(), fontSize: p.large ? 14 : 13, lineHeight: 20, fontWeight: primary() ? 600 : 400 }}
        >
          {p.label}
        </Text>
      ) : null}
      {p.dropdown ? <Icon name="caret-down" color={color()} size={11} /> : null}
    </View>
  );
}
export function Tool(p: Omit<ButtonProps, "iconOnly"> & { icon: Glyph }) {
  return <Button kind="quiet" {...p} iconOnly />;
}
export type Items = readonly (MenuItem | false | null | undefined)[];
export function popup(items: Items, e?: Pick<PressEvent, "pagePosition">) {
  void Menu.popup(items, e?.pagePosition).catch(() => {});
}
export function More(p: {
  items: () => Items;
  label?: string;
  icon?: Glyph;
  id?: string;
  disabled?: boolean;
  compact?: boolean;
}) {
  return (
    <Tool
      compact={p.compact}
      id={p.id}
      icon={p.icon ?? "dots-three"}
      disabled={p.disabled}
      label={p.label ?? t("更多", "More")}
      onPress={(event) => popup(p.items(), event)}
    />
  );
}
export function Copy(p: { value: string; secret?: boolean; id?: string; label?: string; iconOnly?: boolean }) {
  const copied = signal(false),
    failed = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined,
    active = true;
  cleanup(() => {
    active = false;
    clearTimeout(timer);
  });
  async function copy() {
    try {
      if (p.secret) await api.copySecret(p.value);
      else await copyText(p.value);
      if (!active) return;
      failed.set(false);
      copied.set(true);
      clearTimeout(timer);
      timer = setTimeout(() => copied.set(false), 1400);
    } catch {
      copied.set(false);
      failed.set(true);
    }
  }
  return (
    <Button
      icon={copied() ? "check" : "copy"}
      id={p.id}
      iconOnly={p.iconOnly}
      kind={failed() ? "danger" : "quiet"}
      label={
        failed() ? t("复制失败", "Copy failed") : copied() ? t("已复制", "Copied") : (p.label ?? t("复制", "Copy"))
      }
      onPress={copy}
    />
  );
}

export function Field(p: {
  label: string;
  value: string;
  change: (value: string) => void;
  id?: string;
  disabled?: boolean;
  focus?: (field: import("nsh").InputRef) => void;
  editing?: (active: boolean) => void;
  keepFocus?: boolean;
  selectAll?: boolean;
  selection?: (range: { start: number; end: number }) => void;
  blur?: () => void;
  composition?: (active: boolean) => void;
  multiline?: boolean;
  secret?: boolean;
  autofocus?: boolean;
  submit?: Click;
  height?: number;
  width?: number;
  limit?: number;
  placeholder?: string;
  embedded?: boolean;
  bold?: boolean;
}) {
  const composing = signal(false),
    focused = signal(false);
  const active = () => p.editing?.(focused() && !composing());
  return (
    <Input
      ref={p.focus}
      testID={p.id}
      accessibilityLabel={p.label}
      value={p.value}
      placeholder={p.placeholder ?? p.label}
      selectTextOnFocus={p.selectAll}
      onSelectionChange={p.selection}
      autoFocus={p.autofocus}
      autoCorrect={false}
      spellCheck={false}
      masked={p.secret}
      readonly={p.disabled}
      onFocus={() => {
        focused.set(true);
        active();
      }}
      onBlur={() => {
        focused.set(false);
        active();
        p.blur?.();
      }}
      multiline={p.multiline}
      maxLength={p.limit}
      onCompositionChange={(event) => {
        composing.set(event.composing);
        p.composition?.(event.composing);
        active();
      }}
      onChange={(event) => p.change(event.value)}
      submitBehavior={p.keepFocus ? "submit" : undefined}
      onSubmit={() => {
        if (!composing() && !p.disabled) p.submit?.();
      }}
      style={{
        height: p.height ?? (p.multiline ? 114 : 34),
        width: p.width,
        paddingHorizontal: p.embedded ? 0 : 10,
        paddingVertical: 6,
        fontSize: p.embedded ? 15 : 14,
        fontWeight: p.bold ? 600 : 400,
        borderRadius: p.embedded ? 0 : 7,
        borderColor: c().border,
        borderWidth: p.embedded ? 0 : 1,
        color: c().ink,
        caretColor: c().accent,
        backgroundColor: p.embedded ? "transparent" : c().field,
        placeholderColor: c().dim,
        textAlignVertical: p.multiline ? "top" : "center",
      }}
      focusStyle={{ borderColor: c().accent }}
    />
  );
}
export function Choose(p: {
  label: string;
  value: string;
  items: SelectItem[];
  change: (value: string) => void;
  disabled?: boolean;
  searchable?: boolean;
  width?: number;
  id?: string;
  filter?: boolean;
  filterIcon?: Glyph;
  inline?: boolean;
}) {
  const all = () => p.filter && p.value === "*";
  const active = () => p.filter && !all();
  const title = () => p.items.find((i) => i.value === p.value)?.title ?? p.label;
  return (
    <Select
      testID={p.id}
      accessibilityLabel={p.label}
      items={p.items}
      value={p.value}
      disabled={p.disabled}
      searchable={p.searchable}
      placeholder={p.label}
      searchPlaceholder={t("搜索", "Search")}
      offset={4}
      margin={10}
      align={p.filter ? "start" : "end"}
      popupStyle={{
        minWidth: Math.max(180, p.width ?? 0),
        maxWidth: 420,
        maxHeight: 360,
        padding: 5,
        borderWidth: 1,
        borderRadius: 9,
        borderColor: c().border,
        backgroundColor: c().bg,
      }}
      searchStyle={{ height: 34, paddingHorizontal: 8, color: c().ink, backgroundColor: c().paper, fontSize: 14 }}
      itemStyle={{ fontSize: 14, color: c().ink, paddingHorizontal: 10, paddingVertical: 8 }}
      trigger={
        <View
          tooltip={p.filterIcon ? <Tip label={title()} /> : undefined}
          style={{
            minWidth: p.filter || p.inline ? undefined : (p.width ?? 128),
            maxWidth: p.filterIcon ? 126 : p.filter ? 210 : 346,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: p.filterIcon ? 7 : p.filter ? 11 : 10,
            height: p.filterIcon ? 32 : p.filter ? 28 : 30,
            backgroundColor: active()
              ? c().focus
              : p.filterIcon || p.inline
                ? "transparent"
                : p.filter
                  ? c().wash
                  : c().button,
            borderRadius: 8,
            opacity: p.disabled ? 0.5 : 1,
          }}
          hoverStyle={{ backgroundColor: c().buttonHover }}
          focusVisibleStyle={{ outlineWidth: 2, outlineColor: c().accent }}
        >
          {p.filterIcon && all() ? (
            <Icon name={p.filterIcon} size={17} color={active() ? c().accent : c().muted} />
          ) : null}
          {p.filterIcon && all() ? null : (
            <View style={{ flexShrink: 1 }}>
              <Label lines={1} tone={all() ? "muted" : active() ? "accent" : "ink"}>
                {all() ? p.label : title()}
              </Label>
            </View>
          )}
          {p.filter || p.inline ? null : <Space />}
          {!p.filterIcon ? (
            <Icon
              name={p.inline ? "caret-up-down" : "caret-down"}
              size={p.filter ? 10 : 12}
              color={active() ? c().accent : c().muted}
            />
          ) : null}
        </View>
      }
      renderItem={(item) => (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            borderRadius: 5,
            paddingVertical: 7,
            paddingHorizontal: 9,
            opacity: item.disabled ? 0.42 : 1,
            backgroundColor: item.value === p.value ? c().selected : "transparent",
          }}
          hoverStyle={{ backgroundColor: c().hover }}
        >
          <Label flex={1} lines={2}>
            {item.title}
          </Label>
          {item.value === p.value ? <Icon name="check" size={14} color={c().accent} /> : null}
        </View>
      )}
      onChange={(e) => {
        if (e.value !== null) p.change(e.value);
      }}
    />
  );
}
export const options = (values: readonly string[], title: (value: string) => string = (x) => x) =>
  values.map((value) => ({ title: title(value), value }));
export function Toggle(p: {
  label: string;
  value: boolean;
  change: (on: boolean) => void;
  disabled?: boolean;
  id?: string;
}) {
  return (
    <Switch
      testID={p.id}
      accessibilityLabel={p.label}
      checked={p.value}
      disabled={p.disabled}
      style={{ opacity: p.disabled ? 0.5 : 1, height: 30, justifyContent: "center", alignItems: "center" }}
      trackStyle={{
        width: 36,
        height: 20,
        padding: 2,
        borderRadius: 11,
        backgroundColor: p.value ? c().accent : c().border,
        alignItems: p.value ? "flex-end" : "flex-start",
      }}
      thumbStyle={{
        width: 16,
        height: 16,
        borderRadius: 8,
        backgroundColor: "#FFFFFF",
        boxShadow: "0 1px 2px #00000024",
      }}
      onChange={(event) => p.change(event.checked)}
    />
  );
}

const inRows = context(false);
export function Group(
  p: Children & { title?: string; help?: JSX.Element; hint?: string; id?: string; rows?: boolean },
) {
  return (
    <View style={{ gap: 8 }} testID={p.id}>
      {p.title ? (
        <Row gap={2} style={{ paddingHorizontal: 16 }}>
          <Label bold size={14}>
            {p.title}
          </Label>
          {p.help}
        </Row>
      ) : null}
      <View
        style={{
          backgroundColor: c().group,
          borderRadius: 12,
          paddingHorizontal: 16,
          paddingVertical: p.rows ? 0 : 10,
          // The separator starts one pixel above its row. Clip the first one
          // even when permission or filtering changes which row leads.
          overflow: p.rows ? "hidden" : "visible",
        }}
      >
        <inRows.Provider value={!!p.rows}>{p.children}</inRows.Provider>
      </View>
      {p.hint ? (
        <View style={{ paddingHorizontal: 16 }}>
          <Hint>{p.hint}</Hint>
        </View>
      ) : null}
    </View>
  );
}

export function Setting(
  p: Children & {
    title: string;
    detail?: string;
    icon?: Glyph;
    leading?: JSX.Element;
    danger?: boolean;
    id?: string;
    onPress?: Click;
    disabled?: boolean;
    help?: JSX.Element;
    trailing?: JSX.Element;
    top?: boolean;
    inlineDetail?: boolean;
    expanded?: boolean;
    action?: boolean;
  },
) {
  const grouped = inRows();
  const hasIcon = () => !!p.leading || !!p.icon;
  const enabled = () => !!p.onPress && !p.disabled;
  const chevron = () => <Icon name={p.expanded ? "caret-down" : "caret-right"} size={13} color={c().muted} />;
  return (
    <View
      style={{
        ...horizontal,
        gap: 10,
        paddingHorizontal: grouped ? 16 : 0,
        marginHorizontal: grouped ? -16 : 0,
        minHeight: 48,
        borderRadius: grouped ? 0 : 7,
        opacity: p.disabled ? 0.55 : 1,
      }}
      hoverStyle={enabled() ? { backgroundColor: c().wash } : undefined}
    >
      {grouped ? (
        <View
          style={{
            position: "absolute",
            top: -1,
            height: 1,
            left: hasIcon() ? 52 : 16,
            right: 16,
            backgroundColor: c().line,
          }}
        />
      ) : null}
      <View
        style={{
          ...horizontal,
          flex: 1,
          gap: 10,
          minHeight: 48,
          paddingVertical: p.top ? 14 : 9,
          alignItems: p.top ? "flex-start" : "center",
        }}
        role={p.onPress ? "button" : undefined}
        focusable={enabled()}
        accessibilityLabel={p.onPress ? p.title : undefined}
        accessibilityState={{ disabled: !!p.disabled, expanded: p.expanded }}
        focusVisibleStyle={{ outlineWidth: 2, outlineColor: c().accent, outlineOffset: -2, borderRadius: 6 }}
        testID={p.id}
        onPress={!p.disabled ? p.onPress : undefined}
      >
        {hasIcon() ? (
          <View style={{ width: 26, alignItems: "center", paddingTop: p.top ? 3 : 0 }}>
            {p.leading ?? <Icon name={p.icon!} size={18} color={c().body} />}
          </View>
        ) : null}
        <View style={{ flex: 1, gap: 2 }}>
          <Row gap={2} wrap={p.inlineDetail}>
            <View style={{ flexShrink: 1 }}>
              <Label tone={p.danger ? "attention" : "ink"} size={14}>
                {p.title}
              </Label>
            </View>
            {p.help}
            {p.inlineDetail && p.detail ? (
              <View style={{ paddingLeft: 6 }}>
                <Hint>{p.detail}</Hint>
              </View>
            ) : null}
          </Row>
          {!p.inlineDetail && p.detail ? <Hint>{p.detail}</Hint> : null}
        </View>
        {p.children}
        {p.onPress && !p.action && !p.trailing ? chevron() : null}
      </View>
      {p.trailing}
      {p.onPress && p.trailing ? (
        <View
          accessibilityElementsHidden
          onPress={enabled() ? p.onPress : undefined}
          style={{ minHeight: 44, paddingLeft: 8, justifyContent: "center" }}
        >
          {chevron()}
        </View>
      ) : null}
    </View>
  );
}
export function Failure(p: { error: unknown; retry?: Click; fallback?: string }) {
  return (
    <>
      {p.error ? (
        <Row>
          <View style={{ flex: 1 }}>
            <Hint danger>{requestErrorMessage(p.error, lang(), p.fallback)}</Hint>
          </View>
          {p.retry ? (
            <Button
              label={t("重试", "Retry")}
              onPress={() => {
                void api.noteDiagnosticButton("retry");
                p.retry?.();
              }}
            />
          ) : null}
        </Row>
      ) : null}
    </>
  );
}
// Avoid flashing an indicator for fast local reads and writes.
export function Loading(p: { text?: string; writing?: boolean }) {
  const shown = signal(false);
  const timer = setTimeout(() => shown.set(true), 350);
  cleanup(() => clearTimeout(timer));
  return (
    <>
      {shown() ? <Hint>{p.text ?? (p.writing ? t("正在处理…", "Working…") : t("正在读取…", "Loading…"))}</Hint> : null}
    </>
  );
}
export function Page(p: Children & { id: string; width?: number; gap?: number; title?: string; tools?: JSX.Element }) {
  const key = p.id,
    y = positions.get(key) ?? 0;
  let ref: ScrollRef | undefined,
    pending = y > 0,
    viewport = 0,
    height = 0;
  // A page can first mount as just its heading and a loading message.
  // Restore once there is enough content, yielding to any manual scroll.
  function restore() {
    if (!pending || !viewport || height - viewport < y) return;
    pending = false;
    ref?.scrollTo({ y, animated: false });
  }
  return (
    <Scroll
      testID={p.id}
      ref={(v) => (ref = v)}
      style={{ flex: 1 }}
      contentStyle={{
        alignItems: "center",
        paddingHorizontal: pageInset(),
        paddingTop: pageTop(),
        paddingBottom: pageEnd(),
      }}
      onLayout={(e) => {
        viewport = e.bounds.size.height;
        restore();
      }}
      onScroll={(e) => {
        if (e.offset.y > 0) pending = false;
        if (!pending) rememberOffset(key, e.offset.y);
      }}
    >
      <View
        onLayout={(e) => {
          height = e.bounds.size.height + pageTop() + pageEnd();
          restore();
        }}
        style={{ width: "100%", maxWidth: p.width ?? columnWidth, gap: p.gap ?? 20 }}
      >
        {p.title || p.tools ? (
          <Row>
            {p.title ? <Heading>{p.title}</Heading> : null}
            <Space />
            {p.tools}
          </Row>
        ) : null}
        {p.children}
      </View>
    </Scroll>
  );
}
export function Modal(
  p: Children & {
    title: string;
    id?: string;
    width?: number;
    busy?: boolean;
    footer?: JSX.Element;
    close?: Click;
    danger?: boolean;
    required?: boolean;
    banner?: JSX.Element;
  },
) {
  const close = () => {
    if (!p.busy && !p.required) (p.close ?? dismiss)();
  };
  return (
    <Dialog
      open
      testID={p.id}
      accessibilityLabel={p.title}
      role={p.danger ? "alertdialog" : "dialog"}
      onCancel={close}
      closeOnEscape={!p.busy && !p.required}
      closeOnBackdropPress={false}
      animation="none"
      backdropStyle={{ backgroundColor: p.banner ? "transparent" : "#11111645" }}
      style={{
        margin: "auto",
        borderColor: c().line,
        borderWidth: 1,
        width: p.width ?? 476,
        maxWidth: "94%",
        maxHeight: "90%",
        padding: p.banner ? 28 : 24,
        borderRadius: 16,
        backgroundColor: c().paper,
        gap: p.banner ? 12 : 16,
        boxShadow: "0 8px 32px #00000020, 0 1px 4px #00000012",
      }}
    >
      {p.banner}
      <Row>
        <Label bold size={p.banner ? 28 : 17} flex={1}>
          {p.title}
        </Label>
        {p.busy ? <Loading writing /> : null}
        {!p.required ? <Tool label={t("关闭", "Close")} icon="x" onPress={close} disabled={p.busy} /> : null}
      </Row>
      <Scroll style={{ flexShrink: 1 }} contentStyle={{ gap: p.banner ? 5 : 12 }}>
        {p.children}
      </Scroll>
      {p.footer}
    </Dialog>
  );
}
export function Footer(p: Children & { cancel?: Click; disabled?: boolean; label?: string }) {
  return (
    <Row>
      <Space />
      <Button label={p.label ?? t("取消", "Cancel")} disabled={p.disabled} onPress={p.cancel ?? dismiss} />
      {p.children}
    </Row>
  );
}
export function confirm(p: {
  title: string;
  message: string;
  label: string;
  submit: () => Promise<unknown>;
  done?: Click;
  danger?: boolean;
  allowed?: () => boolean;
}) {
  function Confirmation() {
    const job = action();
    return (
      <Modal
        title={p.title}
        id="confirmation"
        danger={p.danger}
        busy={job.busy()}
        footer={
          <Footer disabled={job.busy()}>
            <Button
              label={p.label}
              id="confirm"
              disabled={job.busy()}
              kind={p.danger ? "danger" : "primary"}
              onPress={() =>
                void job.run(p.submit, () => {
                  dismiss();
                  p.done?.();
                })
              }
            />
          </Footer>
        }
      >
        <Label>{p.message}</Label>
        <Failure error={job.error()} />
      </Modal>
    );
  }
  present(() => <Confirmation />, p.allowed);
}

export function Disclosure(p: Children & { title: string; id?: string; expanded?: boolean; detail?: string }) {
  const open = signal(!!p.expanded);
  return (
    <Stack gap={6}>
      <Setting
        id={p.id}
        title={p.title}
        detail={p.detail}
        icon={open() ? "caret-down" : "caret-right"}
        onPress={() => open.update((value) => !value)}
      />
      {open() ? <View style={{ paddingLeft: 18, gap: 8 }}>{p.children}</View> : null}
    </Stack>
  );
}
