import { signal } from "nsh";
import { api } from "../api";
import { t } from "../session";
import { Button, Failure, Icon, Label, Row, Stack } from "../ui/Controls";
import { action } from "../useResource";

export function UpdateNotice(p: { version: string }) {
  const skipped = signal(""),
    job = action();
  return (
    <>
      {skipped() !== p.version ? (
        <Stack>
          <Row wrap>
            <Icon name="arrow-clockwise" />
            <Label flex={1}>{t("Tacit " + p.version + " 可以更新了", "Update available for Tacit " + p.version)}</Label>
            <Button
              id="skip-update"
              kind="quiet"
              disabled={job.busy()}
              label={t("跳过这个版本", "Skip this version")}
              onPress={() => void job.run(api.skipUpdate, () => skipped.set(p.version))}
            />
            <Button
              id="install-update"
              kind="link"
              disabled={job.busy()}
              label={job.busy() ? t("正在更新…", "Updating…") : t("更新", "Update")}
              onPress={() => void job.run(api.installUpdate)}
            />
          </Row>
          <Failure error={job.error()} fallback={t("没能更新，稍后再试", "Couldn’t update. Try again later.")} />
        </Stack>
      ) : null}
    </>
  );
}
