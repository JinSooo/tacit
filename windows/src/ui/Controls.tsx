import { serviceFile, serviceTint } from "../../../packages/tacit-ui/theme/service-icons";
import { toolbarDiameter, toolbarItem, toolbarLabelInset, ToolbarGroup } from "../../../packages/tacit-ui/components/Chrome";
export { ToolbarGroup };
export { ReadingLead } from "../../../packages/tacit-ui/components/ReadingLead";
import { copyText } from "./clipboard";
import {
  cleanup,
  colorScheme,
  context,
  Image,
  Scroll,
  Text,
  View,
  windowSize,
  signal,
  type JSX,
  type ScrollRef,
  type PressEvent,
} from "nsh";
import { Dialog, Select, Tooltip, type SelectItem } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { icons, logos } from "#artwork";
import { api } from "../api";
import { palette as c } from "../appearance";
import { dismiss, lang, locked, positions, rememberOffset, present, t, withdrawal } from "../session";
import { action } from "../useResource";
import { requestErrorMessage } from "../words";
import { columnWidth, pageEnd, pageInset, pageTop } from "./layout";
import { Heading, Hint, Label, Row, Space, Stack, horizontal, type Click } from "../../../packages/tacit-ui/components/Primitives";
export {
  Field, Heading, Hint, Label, Line, Prose, Row, Segmented, Space, Stack, Toggle, headingWeight, horizontal, type Click,
} from "../../../packages/tacit-ui/components/Primitives";

type Children = { children?: JSX.Element };

export type Glyph = keyof typeof icons;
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
export function ServiceIcon(p: { id: string; size?: number }) {
  const small = () => p.id === "tacit" && (p.size ?? 20) < 48;
  const file = () => serviceFile(p.id);
  const src = () =>
    small() ? logos[(p.size ?? 20) <= 32 ? "tacit-compact" : "tacit-standard"] : logos[file()];
  const tint = () => {
    if (small()) return c().accent;
    return serviceTint(p.id, colorScheme() === "dark", c().ink);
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
  const inBar = toolbarItem();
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
            : !inBar && p.kind === "quiet" && !p.selected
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
        borderRadius: inBar ? toolbarDiameter() / 2 : 8,
        gap: 6,
        minHeight: inBar ? toolbarDiameter() : p.large ? 36 : p.iconOnly && !p.compact ? 32 : 28,
        width: p.iconOnly ? (inBar ? toolbarDiameter() : p.compact ? 28 : 32) : undefined,
        paddingHorizontal: p.iconOnly ? 0 : inBar ? (plain() ? 16 : toolbarLabelInset()) : p.large ? 16 : plain() || primary() ? 12 : 6,
        backgroundColor: inBar ? "transparent" : primary()
          ? c().accent
          : p.selected && !p.iconOnly
            ? c().selected
            : plain() && !p.iconOnly
              ? c().button
              : "transparent",
        opacity: p.disabled ? (inBar ? 0.30 : 0.45) : 1,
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
          style={{ color: color(), fontSize: p.large ? 14 : 13, lineHeight: 20, fontWeight: primary() || inBar ? 600 : 400 }}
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
  if (locked()) return;
  // A native menu can outlive its view. Unlocking must not re-enable the
  // callbacks of a menu opened before a lock, withdrawal or backend switch.
  const opened = withdrawal();
  const guard = (entry: Items[number]): Items[number] => {
    if (!entry || "type" in entry) return entry;
    const { onSelect, submenu } = entry;
    return {
      ...entry,
      ...(submenu && { submenu: submenu.map(guard) }),
      ...(onSelect && { onSelect: () => {
        if (!locked() && withdrawal() === opened) onSelect();
      } }),
    };
  };
  void Menu.popup(items.map(guard), e?.pagePosition).catch(() => {});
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
              : p.filter || p.inline
                ? "transparent"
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
              <Label size={p.filter ? 12 : 13} lines={1} tone={all() ? "muted" : active() ? "accent" : "ink"}>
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
const inRows = context(false);
const formInset = 10;
export function Group(
  p: Children & { title?: string; help?: JSX.Element; hint?: string; id?: string; rows?: boolean; separated?: boolean },
) {
  return (
    <View style={{ gap: 6, paddingTop: p.separated ? 20 : 0 }} testID={p.id}>
      {p.title ? (
        <Row gap={2} style={{ paddingHorizontal: formInset }}>
          <Label bold>
            {p.title}
          </Label>
          {p.help}
        </Row>
      ) : null}
      <View
        style={{
          backgroundColor: c().group,
          borderRadius: 12,
          paddingHorizontal: p.rows ? formInset : 16,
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
  // Navigation rows have larger artwork and a larger click target than form controls.
  const rowHeight = () => grouped && (p.leading || (p.onPress && !p.action)) ? 52 : 44;
  const chevron = () => <Icon name={p.expanded ? "caret-down" : "caret-right"} size={13} color={c().muted} />;
  return (
    <View
      style={{
        ...horizontal,
        gap: 10,
        paddingHorizontal: grouped ? formInset : 0,
        marginHorizontal: grouped ? -formInset : 0,
        minHeight: rowHeight(),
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
            left: formInset,
            right: formInset,
            backgroundColor: c().wash,
          }}
        />
      ) : null}
      <View
        style={{
          ...horizontal,
          flex: 1,
          gap: 12,
          minHeight: rowHeight(),
          paddingVertical: p.top ? 10 : 7,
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
          <View style={{ width: p.leading ? 28 : 24, alignItems: "center", paddingTop: p.top ? 3 : 0 }}>
            {p.leading ?? <Icon name={p.icon!} size={18} color={c().body} />}
          </View>
        ) : null}
        <View style={{ flex: 1, gap: 2 }}>
          <Row gap={2} wrap={p.inlineDetail}>
            <View style={{ flexShrink: 1 }}>
              <Label tone={p.danger ? "attention" : "ink"}>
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
          style={{ minHeight: rowHeight(), paddingLeft: 4, justifyContent: "center" }}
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
    standalone?: (height: number) => void;
  },
) {
  const close = () => {
    if (!p.busy && !p.required) (p.close ?? dismiss)();
  };
  if (p.standalone) return (
    <Scroll style={{ flex: 1 }}>
      <View testID={p.id} onLayout={event => p.standalone?.(event.bounds.size.height)}
        style={{ gap: 14, padding: 22 }}>
        <Label bold size={17}>{p.title}</Label>
        <View style={{ gap: 12 }}>{p.children}</View>
        {p.footer}
      </View>
    </Scroll>
  );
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
        // A percentage can resolve against the unbounded dialog content.
        // Cap the body against the actual window so the footer stays visible.
        maxHeight: Math.floor(windowSize().height * 0.9),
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
      <Scroll style={{ flexShrink: 1, minHeight: 0 }} contentStyle={{ gap: p.banner ? 5 : 12 }}>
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
