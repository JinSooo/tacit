import { cleanup, computed, keymap, nativeComponent, Scroll, signal, View } from "nsh";
import { invoke, listen } from "./bridge";
import { Button, Choose, Hint, Label, Loading, Row, Space } from "./ui/Controls";

type Command = { type: "button"; id: string; label: string; enabled: boolean; primary: boolean; danger: boolean };
type Item = Command
  | { type: "select"; id: string; label: string; titles: string[]; selected: number }
  | { type: "value"; id: string; label: string; text: string; warning: boolean }
  | { type: "field"; id: string; label: string }
  | { type: "note"; id: string; text: string; warning: boolean };
type Form = { revision: number; title: string; busy: boolean; rows: Item[]; footer: Command[] };
type Line = Exclude<Item, Command> | { type: "buttons"; id: string; buttons: Command[] };
const Input = nativeComponent<{ content: { field: string; busy: boolean } }>("tacit.system", { props: ["content"] });

function lines(items: Item[]) {
  const rows: Line[] = [];
  for (const item of items) {
    if (item.type === "button") {
      const last = rows[rows.length - 1];
      if (last?.type === "buttons") last.buttons.push(item);
      else rows.push({ type: "buttons", id: item.id, buttons: [item] });
    } else rows.push(item);
  }
  return rows;
}

export function MacForm(p: { initial: unknown }) {
  const form = signal(p.initial as Form);
  // Backup forms supply a "progress" note while busy. Keep it visible even
  // when the fields scroll, instead of showing an additional generic loader.
  const progress = computed(() => {
    if (!form().busy) return;
    const note = form().rows.find(row => row.id === "progress");
    return note?.type === "note" ? note : undefined;
  });
  const rows = computed(() => lines(form().rows.filter(item => item !== progress())));
  const sending = signal(false);
  const busy = () => form().busy || sending();
  function show(next: Form) {
    if (next.revision > form().revision) form.set(next);
  }
  cleanup(listen<Form>("form-state", show));
  void invoke<Form>("form_ready").then(show).catch(() => {});
  async function act(id: string, index?: number) {
    if (busy()) return;
    sending.set(true);
    try {
      await invoke("form_action", { id, revision: form().revision, index });
    } catch {
      // A changed choice is not safe to replay against the latest sheet.
      await invoke<Form>("form_ready").then(show).catch(() => {});
    } finally {
      sending.set(false);
    }
  }
  cleanup(keymap.bind({ escape: () => {
    const close = form().footer.find((c) => c.id === "close" && c.enabled);
    if (close) void act(close.id);
  }}));
  function commands(items: Command[]) {
    return (
      <Row wrap gap={8}>
        <Each of={items} key={(item) => item.id}>
          {(item) => (
            <Button
              id={"form-" + item().id}
              label={item().label}
              disabled={busy() || !item().enabled}
              kind={item().danger ? "danger" : item().primary ? "primary" : undefined}
              onPress={() => void act(item().id)}
            />
          )}
        </Each>
      </Row>
    );
  }
  function line(row: Line) {
    switch (row.type) {
      case "buttons": return commands(row.buttons);
      case "value": return (
        <View style={{ gap: 4 }} selectable>
          <Label bold>{row.label}</Label>
          {row.text ? <Hint danger={row.warning}>{row.text}</Hint> : null}
        </View>
      );
      case "note": return <Hint danger={row.warning}>{row.text}</Hint>;
      case "select": return (
        <Row gap={12}>
          <Label>{row.label}</Label>
          <Space />
          <Choose
            id={"form-" + row.id}
            label={row.label}
            value={String(row.selected)}
            items={row.titles.map((title, index) => ({ title, value: String(index) }))}
            width={288}
            disabled={busy()}
            change={(value) => void act(row.id, Number(value))}
          />
        </Row>
      );
      case "field": return (
        <Row gap={12}>
          <View style={{ width: 166 }}><Label>{row.label}</Label></View>
          <Input content={{ field: row.id, busy: form().busy }} style={{ flex: 1, height: 34 }} />
        </Row>
      );
    }
  }
  return (
    <View style={{ flex: 1, padding: 24, gap: 18 }}>
      <Label size={20} bold>{form().title}</Label>
      <Scroll style={{ flex: 1 }} contentStyle={{ gap: 12, padding: 3 }}>
        <Each of={rows()} key={(item) => item.id}>
          {(row) => <View>{line(row())}</View>}
        </Each>
      </Scroll>
      {progress() ? <Hint>{progress()!.text}</Hint> : null}
      <Row gap={10}>
        {form().busy && !progress() ? <Loading /> : null}
        <Space />
        {commands(form().footer)}
      </Row>
    </View>
  );
}
