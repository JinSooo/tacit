import type { api } from "../api";
import { t as l } from "../session";
import { Button, Hint, Row, Stack } from "../ui/Controls";
import { action } from "../useResource";

export type FirewallState = Awaited<ReturnType<typeof api.deviceFirewall>>;

// A firewall that cannot be read, for example because another program took over, is no reason to refuse.
export const keepsDevicesOut = (state?: FirewallState) => state === "blocked" || state === "public";

export function FirewallLine(p: { state: FirewallState; allow: () => Promise<void> }) {
  const job = action();
  return (
    <Stack>
      <Hint danger>
        {job.error()
          ? l("没有开放成功，其他设备还连不进来。", "That didn't work. Other devices still can't connect.")
          : p.state === "public"
            ? l(
                "Windows 把当前网络当成公用网络，其他设备连不进来。允许后，只有配对过的设备能连上。",
                "Windows treats this network as public, so other devices can't connect. If you allow it, only paired devices can.",
              )
            : l("Windows 防火墙挡住了其他设备的连接。", "Windows Firewall blocks connections from other devices.")}
      </Hint>
      <Row>
        <Button
          label={l("允许连接", "Allow connections")}
          id="allow-device"
          disabled={job.busy()}
          onPress={() => void job.run(p.allow)}
        />
      </Row>
    </Stack>
  );
}
