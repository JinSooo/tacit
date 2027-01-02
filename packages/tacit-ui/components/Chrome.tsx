import { colorScheme, context, View, type JSX, type ViewStyle } from "nsh";
import { onMac } from "../platform/bridge";
import { palette as c, preference } from "./display";

// AppKit owns the behind-window sidebar and the popover glass. Paint their
// paper once, leaving the reader, fields and sheets completely opaque.
const transparent = () => onMac() && preference("mac.reduceTransparency") !== "true";
// AppKit's sidebar material is brighter in dark mode than SwiftUI's
// sidebar list. Tint it separately so the selected row remains visible.
export const sidebarPaper = () => {
  if (!transparent()) return c().sidebar;
  return colorScheme() === "dark" ? "#141417CC" : "#F2F2F3CC";
};
export const panelPaper = () => c().bg + (transparent() ? "E0" : "");

export function sidebarStyle(): ViewStyle {
  return {
    backgroundColor: sidebarPaper(),
    borderRightWidth: onMac() ? 0.5 : 1,
    borderRightColor: c().ink + "1C",
  };
}

export const toolbarItem = context(false);
export const toolbarDiameter = () => (onMac() ? 36 : 32);
export const toolbarLabelInset = () => (onMac() ? 18 : 10);

// One native surface per group. A shared capsule must not capture a
// neighbour's presses or the drag region between groups.
export function ToolbarGroup(p: { id?: string; children?: JSX.Element }) {
  const glass = () => transparent() && preference("mac.glass") === "true";
  return (
    <View
      testID={p.id}
      style={{
        flexDirection: "row",
        alignItems: "center",
        height: toolbarDiameter(),
        borderRadius: toolbarDiameter() / 2,
        glassEffect: glass() ? "regular" : "none",
        // The full-size window has no system toolbar item bezel. Restore
        // its hairline without painting over the live material.
        boxShadow: glass() ? "0 0 0 0.5px #00000022, 0 3px 8px #00000006" : "none",
        backgroundColor: glass() ? "transparent" : c().button,
      }}
    >
      <toolbarItem.Provider value={true}>{p.children}</toolbarItem.Provider>
    </View>
  );
}
