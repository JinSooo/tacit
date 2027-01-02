import { computed, fontScale, host, Image, List, mount, signal, Text, View } from "nsh";
import { colorsFor } from "../theme/colors";
import { mobileLayout as layout } from "./layout";
import { marks } from "#marks";
import { fragments, inlineMeasurements, type Page, type Range, type Row, sourceMark, sourceTint } from "./model";

const page = signal(host.params as unknown as Page);
const colors = computed(() => colorsFor(page().dark, page().accent ?? null));

function Marked(p: { text: string; ranges?: Range[]; secondary?: boolean }) {
  const clipped = signal("");
  const parts = computed(() => fragments(p.text, p.ranges, clipped() === p.text));
  return (
    <Text
      style={{
        color: p.secondary ? colors().muted : colors().ink,
        fontSize: p.secondary ? 14 : 17, lineHeight: p.secondary ? 21 : 26,
        numberOfLines: fontScale() > 1.3 ? 3 : 2, textOverflow: "ellipsis",
      }}
      onTextLayout={({ lines }) => {
        const first = p.ranges?.[0];
        if (first && first[0] > 0 && lines.length && lines.map(x => x.text).join("").length < first[1])
          clipped.set(p.text);
      }}
    >
      <Each of={parts()}>
        {part => <Text style={{ backgroundColor: part().match ? colors().mark : undefined, color: part().match ? colors().ink : undefined }}>
          {part().text}
        </Text>}
      </Each>
    </Text>
  );
}

function Sources(p: { sources: string[] }) {
  return <Each of={p.sources}>
    {source => {
      const icon = () => sourceMark(source());
      return <Image accessible={false} fadeDuration={0} src={marks[icon()]} style={{
        width: 17, height: 17,
        tintColor: sourceTint(source(), page().dark, colors()),
      }} />;
    }}
  </Each>;
}

function Entry(p: { row: Row }) {
  const stacked = () => fontScale() > 1.28 || (p.row.until?.length ?? 0) > 8 || (p.row.time?.length ?? 0) > 8;
  const width = () => (Math.max(p.row.time?.length ?? 0, p.row.until?.length ?? 0) > 5 ? 79 : 49) * fontScale();
  return (
    <View style={{ flexDirection: stacked() ? "column" : "row", gap: stacked() ? 5 : 0 }}>
      <View style={{ width: stacked() ? undefined : width(), flexDirection: stacked() ? "row" : "column",
        gap: 3, alignItems: stacked() ? "center" : "flex-start", paddingTop: 12, flexWrap: "wrap" }}>
        <Text style={{ fontSize: 15, fontWeight: "600", lineHeight: 24, color: colors().ink,
          fontVariant: ["tabular-nums"] }}>{p.row.time}</Text>
        {p.row.until ? <Text style={{ fontSize: 14, lineHeight: 21, fontVariant: ["tabular-nums"],
          color: colors().muted }}>{(stacked() ? "– " : "") + p.row.until}</Text> : null}
      </View>
      {!stacked() ? <View style={{ width: 15, alignItems: "center" }}>
        <View style={{ width: 1, backgroundColor: colors().line, flex: 1 }} />
        <View style={{ position: "absolute", top: 21, height: 6, width: 6, borderRadius: 3,
          borderColor: colors().muted, borderWidth: 1, backgroundColor: p.row.draft ? colors().bg : colors().muted }} />
      </View> : null}
      <View style={{ gap: 5, flex: stacked() ? undefined : 1, paddingTop: stacked() ? 0 : layout.entryTop,
        paddingLeft: stacked() ? 0 : 5, paddingBottom: layout.entryBottom }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 9 }}>
          <Text style={{ flex: 1, color: p.row.subdued ? colors().muted : colors().ink,
            fontSize: layout.headingSize, lineHeight: layout.entryLine, fontWeight: p.row.regular ? "400" : "600",
            numberOfLines: p.row.lines ?? 3, textOverflow: "ellipsis" }}>{p.row.text}</Text>
          {p.row.sources?.length ? <View style={{ flexDirection: "row", gap: 4, paddingTop: 4 }}>
            <Sources sources={p.row.sources} />
          </View> : null}
        </View>
        {p.row.detail ? <Text style={{ color: colors().body, fontSize: layout.bodySize, lineHeight: layout.entryLine, numberOfLines: p.row.detailLines ?? layout.summaryLines, textOverflow: "ellipsis" }}>
          {p.row.detail}
        </Text> : null}
        {p.row.byline ? <Text style={{ color: colors().muted, fontSize: 13, lineHeight: 20 }}>{p.row.byline}</Text> : null}
      </View>
    </View>
  );
}

function Turn(p: { row: Row }) {
  return <View style={{ gap: 6, paddingTop: 8, paddingBottom: 14 }}>
    {p.row.title ? <Text role="header" style={{ color: colors().ink, fontWeight: "600", fontSize: 15, lineHeight: 22 }}>
      {p.row.title}
    </Text> : null}
    <Text style={{ color: colors().body, fontSize: layout.bodySize, lineHeight: layout.readingLine }}>{p.row.text}</Text>
  </View>;
}

function Passage(p: { row: Row }) {
  return <View style={{ paddingTop: p.row.top ?? 0, paddingBottom: p.row.bottom ?? 0 }}>
    <Text style={{ color: colors().body, fontSize: layout.bodySize, lineHeight: layout.readingLine }}>{p.row.text}</Text>
  </View>;
}

function Match(p: { row: Row }) {
  return <View style={{ gap: 5, paddingVertical: 12 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 7 }}>
      <Text style={{ fontSize: 14, lineHeight: 21, fontWeight: "500", color: colors().body, fontVariant: ["tabular-nums"] }}>{p.row.time}</Text>
      <Sources sources={p.row.sources ?? []} />
      {p.row.byline ? <Text style={{ fontSize: 14, lineHeight: 21, color: colors().muted }}>
        <Each of={fragments(p.row.byline, p.row.bylineMarks)}>
          {part => <Text style={{ backgroundColor: part().match ? colors().mark : undefined }}>{part().text}</Text>}
        </Each>
      </Text> : null}
    </View>
    {p.row.title ? <Text style={{ fontSize: 16, color: colors().ink, fontWeight: "600", lineHeight: 23 }}>
      <Each of={fragments(p.row.title, p.row.titleMarks)}>
        {part => <Text style={{ backgroundColor: part().match ? colors().mark : undefined }}>{part().text}</Text>}
      </Each>
    </Text> : null}
    <Marked text={p.row.text} ranges={p.row.marks} />
    {p.row.detail ? <Marked secondary text={p.row.detail} ranges={p.row.detailMarks} /> : null}
  </View>;
}

function Line(p: { row: Row; measure?: (key: string, height: number) => void }) {
  return <View
    onLayout={p.measure ? ({ bounds }) => p.measure?.(p.row.key, bounds.size.height) : undefined}
    role={p.row.kind === "date" ? "header" : undefined}
    style={{ borderRadius: 9 }}>
    {p.row.kind === "date" ?
      <Text style={{ color: colors().ink, fontSize: 21, fontWeight: "600", lineHeight: 28, marginTop: 15, marginBottom: 4 }}>{p.row.text}</Text>
    : p.row.kind === "note" ?
      <Text style={{ color: colors().muted, fontSize: 14, lineHeight: 21, marginTop: 12 }}>{p.row.text}</Text>
    : p.row.kind === "passage" ? <Passage row={p.row} />
    : p.row.kind === "entry" ? <Entry row={p.row} />
    : p.row.kind === "turn" ? <Turn row={p.row} />
    : <Match row={p.row} />}
  </View>;
}

export function Reader() {
  // A recycled surface may receive a late layout or animation frame from
  // its previous rows. Only reveal a page after *all* its own rows measured.
  const inline = computed(() => {
    const { rows, revision, inline } = page();
    if (!inline) return [];
    const measure = inlineMeasurements(rows.length, () => revision === page().revision,
      heights => host.post("reader", { revision, event: "layout", heights }),
      flush => requestAnimationFrame(flush));
    return rows.map(row => ({ id: String(revision) + "/" + row.key, row, measure }));
  });
  host.on<Page>("page", value => page.set(value));
  return <View style={{ flex: 1 }} accessibilityElementsHidden={page().inline}
      importantForAccessibility={page().inline ? "no-hide-descendants" : "auto"}>
    {page().inline ?
      <View style={{ flexShrink: 0 }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Each of={inline()} key={item => item.id}>
          {item => <Line row={item().row} measure={item().measure} />}
        </Each>
      </View>
    : <List each={page().rows} keyExtractor={row => row.key} estimatedItemSize={104}
        contentStyle={{ paddingBottom: 16 }} style={{ flex: 1 }}>
        {row => <Line row={row()} />}
      </List>}
  </View>;
}

mount(Reader);
