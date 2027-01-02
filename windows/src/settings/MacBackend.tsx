import { cleanup, computed, nativeComponent, View, type JSX } from "nsh";
import { invoke, listen } from "../bridge";
import { t } from "../session";
import { Button, Failure, Group, Hint, Row, Setting, Space, Toggle } from "../ui/Controls";
import { action, read, sameSnapshot } from "../useResource";

type Command = {
  id: string;
  label: string;
  enabled: boolean;
  style: "normal" | "primary" | "danger";
};
type Item = { title: string } & (
  | { type: "row"; detail?: string; warning: boolean }
  | { type: "note"; warning: boolean }
  | { type: "invitation" | "address" }
  | { type: "toggle"; id: string; enabled: boolean; on: boolean }
  | ({ type: "action" } & Command)
);
type Page = { revision: number; local: boolean; rows: Item[]; backup: Item[] };
type Entry = { title: string; type: "buttons"; commands: Command[] };
type RowItem = Entry | Exclude<Item, { type: "action" }>;
const Input = nativeComponent<{ content: { page: string } }>("tacit.system", { props: ["content"] });

// Keep actions such as Cancel / Check together and give them space to wrap
// when the user increases the text size or narrows the window.
function entries(items: Item[]) {
  const rows: RowItem[] = [];
  for (const item of items) {
    if (item.type !== "action") rows.push(item);
    else {
      const last = rows[rows.length - 1];
      if (!item.title && last?.type === "buttons" && !last.title) last.commands.push(item);
      else rows.push({ type: "buttons", title: item.title, commands: [item] });
    }
  }
  return rows;
}

export function MacBackend(p: { local: () => JSX.Element }) {
  const page = read(() => invoke<Page>("mac_service_page"), { interval: 5000, equal: sameSnapshot });
  const job = action();
  cleanup(listen("mac-service-change", page.reload));
  function submit(id: string) {
    const revision = page.value()?.revision;
    if (revision === undefined || page.error()) return;
    void job.run(async () => {
      try {
        await invoke("mac_service_action", { action: id, revision });
      } finally {
        page.reload();
      }
    });
  }
  function buttons(actions: Command[]) {
    return (
      <Row wrap>
        <Each of={actions} key={(a) => a.id}>
          {(a) => (
            <Button
              id={"service-" + a().id}
              kind={a().style === "normal" ? undefined : a().style === "danger" ? "danger" : "primary"}
              label={a().label}
              disabled={!a().enabled || job.busy() || !!page.error()}
              onPress={() => submit(a().id)}
            />
          )}
        </Each>
      </Row>
    );
  }
  function render(row: RowItem) {
    switch (row.type) {
      case "note":
        return <Hint danger={row.warning}>{row.title}</Hint>;
      case "row":
        return <Setting title={row.title} detail={row.detail} danger={row.warning} />;
      case "invitation":
      case "address":
        return (
          <Setting title={row.title}>
            <Input content={{ page: row.type }} style={{ width: 250, height: 32 }} />
          </Setting>
        );
      case "toggle":
        return (
          <Setting title={row.title}>
            <Toggle id="service-phones" label={row.title} value={row.on} disabled={!row.enabled || job.busy()} change={() => submit(row.id)} />
          </Setting>
        );
      case "buttons":
        return row.title ? <Setting title={row.title}>{buttons(row.commands)}</Setting> : (
          <Row style={{ paddingVertical: 10 }}><Space />{buttons(row.commands)}</Row>
        );
    }
  }
  function Rows(p: { items: Item[] }) {
    const rows = computed(() => entries(p.items));
    return (
      <Each of={rows()} key={(row, index) => row.type + "/" + index}>
        {(row) => <View>{render(row())}</View>}
      </Each>
    );
  }
  return (
    <>
      {page.value()?.local ? <Group>{p.local()}</Group> : null}
      {page.value()?.rows.length ? <Group><Rows items={page.value()!.rows} /></Group> : null}
      {page.value()?.backup.length ? (
        <Group title={t("本机备份", "Local backup")}><Rows items={page.value()!.backup} /></Group>
      ) : null}
      <Failure error={job.error() ?? page.error()} retry={() => { job.clear(); page.reload(); }} />
    </>
  );
}
