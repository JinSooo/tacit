import { signal, Text, token, View, type JSX, type ViewStyle } from "nsh";
import { Input, Switch } from "nsh/base";
import { onMac } from "../platform/bridge";
import { palette as c, scaled } from "./display";

// On Windows the Chinese fallback renders 500 exactly like 400. Keep
// headings distinct from drafts and body copy without changing the Mac face.
export const headingWeight = () => (onMac() ? 500 : 600);

// Standard controls know about type, colour and input. Window menus, data
// requests and the lifetime of a sheet belong to each desktop host.
export const horizontal = { flexDirection: "row", alignItems: "center" } as const;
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
  p: Children & { id?: string; bold?: boolean; medium?: boolean; size?: number; serif?: boolean; tone?: Tone; lines?: number },
) {
  return (
    <Text
      testID={p.id}
      style={{
        fontSize: scaled(p.size ?? 15),
        fontFamily: p.serif && (p.size ?? 15) >= 18 ? token("font-serif") : undefined,
        lineHeight: scaled(Math.round((p.size ?? 15) * (p.serif ? 1.65 : p.bold || p.size === 17 ? 1.45 : 1.75))),
        fontWeight: p.bold ? 600 : p.medium ? headingWeight() : p.serif ? 500 : 400,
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
  size?: number;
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
        fontSize: p.size ?? (p.embedded ? 15 : 14),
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
        height: 16,
        padding: 2,
        borderRadius: 8,
        backgroundColor: p.value ? c().accent : c().border,
        alignItems: p.value ? "flex-end" : "flex-start",
      }}
      thumbStyle={{
        width: 20,
        height: 12,
        borderRadius: 6,
        backgroundColor: "#FFFFFF",
        boxShadow: "0 1px 2px #00000024",
      }}
      onChange={(event) => p.change(event.checked)}
    />
  );
}
