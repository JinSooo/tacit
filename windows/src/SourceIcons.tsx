import { colorScheme, computed, effect, Image, signal, View } from "nsh";
import { invoke, onMac } from "./bridge";
import { api } from "./api";
import { palette as c } from "./appearance";
import type { SourceApp, TimelineItem } from "./backendTypes";
import type { Lang } from "./i18n";
import { markStyle, sourceGlyph, sourcePresentation, timelineSourceApps } from "./sources";
import { sourceMarks } from "#artwork";
import { ServiceIcon, Tip } from "./ui/Controls";
import { visible } from "./useResource";

const cache = new Map<string, Promise<string | null>>();
function nativeIcon(exe: string, app: SourceApp) {
  const existing = cache.get(exe);
  if (existing) return existing;
  if (cache.size >= 128) cache.clear();
  const lookup = (onMac()
    ? invoke<string | null>("app_icon", { source: app.source, app: app.app })
    : api.icon(exe))
    .catch(() => null)
    .then((png) => {
      if (!png && cache.get(exe) === lookup) cache.delete(exe);
      return png;
    });
  cache.set(exe, lookup);
  return lookup;
}

export function SourceBadge(p: { glyph: string; size?: number }) {
  const frame = () => p.size ?? 28;
  // Round the original 88% plate to even DIPs. At 150%, odd sizes
  // blur the small cutouts by putting the SVG edge on half a pixel.
  const size = () => 2 * Math.round((frame() * 0.88) / 2);
  const color = () => {
    const dark = colorScheme() === "dark";
    switch (markStyle(p.glyph).tone) {
      case "accent":
        return c().accent;
      case "ochre":
        return dark ? "#D99F6C" : "#A46434";
      case "plum":
        return dark ? "#C99BC1" : "#80536E";
      case "blue":
        return dark ? "#8EB2D9" : "#42658B";
      case "jade":
        return dark ? "#7DB8A9" : "#3B7468";
      default:
        return c().body;
    }
  };
  return (
    <View style={{ width: frame(), height: frame(), alignItems: "center", justifyContent: "center" }}>
      <Image
        src={Object.hasOwn(sourceMarks, p.glyph) ? sourceMarks[p.glyph] : sourceMarks["squares-four"]}
        fadeDuration={0}
        style={{ width: size(), height: size(), tintColor: color() }}
      />
    </View>
  );
}

export function SourceIcon(p: { app: SourceApp; lang: Lang; size?: number }) {
  const info = computed(() => sourcePresentation(p.app, p.lang));
  const image = signal<string>();
  const size = () => p.size ?? 16;
  effect(() => {
    const names = onMac() ? [JSON.stringify([p.app.source, p.app.app])] : info().executables;
    image.set(undefined);
    if (!names.length || !visible()) return;
    let active = true;
    void (async () => {
      for (const exe of names) {
        const png = await nativeIcon(exe, p.app);
        if (!active) return;
        if (png) {
          image.set(png);
          return;
        }
      }
    })();
    return () => {
      active = false;
    };
  });
  return (
    <View role="image" tooltip={<Tip label={info().label} />} accessibilityLabel={info().label}>
      {image() ? (
        <Image
          testID="source-app-icon"
          src={image()}
          onError={() => image.set(undefined)}
          fadeDuration={0}
          style={{ width: size(), height: size() }}
        />
      ) : info().logo ? (
        <ServiceIcon id={info().logo!} size={size()} />
      ) : (
        <SourceBadge glyph={sourceGlyph(p.app.source, info().kind)} size={size()} />
      )}
    </View>
  );
}
export function SourceIcons(p: { item: TimelineItem; lang: Lang; size?: number }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Each of={timelineSourceApps(p.item, p.lang).slice(0, 3)} key={(item) => item.key}>
        {(item) => <SourceIcon app={item().app} lang={p.lang} size={p.size} />}
      </Each>
    </View>
  );
}
