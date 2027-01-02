import { Image, View, nativeComponent } from "nsh";
import { invoke, onMac } from "../bridge";
import { present, t } from "../session";
import { Modal } from "../ui/Controls";
import { read, visible } from "../useResource";

const Frame = nativeComponent<{ content: { page: string; id: string } }>("tacit.system", { props: ["content"] });

export function VisualPreview(p: { id: string; source?: string }) {
  if (onMac()) {
    if (p.source !== "mac.screen") return null;
    const file = read(() => invoke<boolean>("mac_frame_exists", { id: p.id }), { key: () => p.id, enabled: visible });
    return <>{file.value() && visible() ? (
      <Frame content={{ page: "frame", id: p.id }} style={{ width: "100%", height: 240 }} />
    ) : null}</>;
  }
  if (p.source === "mac.screen") return null;
  const image = read(() => invoke<string | null>("visual_preview", { id: p.id }), {
    key: () => p.id,
    enabled: visible,
  });
  const title = t("查看截图", "View screenshot");
  return (
    <>
      {image.value() ? (
        <View
          role="button"
          focusable
          accessibilityLabel={title}
          testID="visual-preview"
          onPress={() =>
            present(() => (
              <Modal title={title} id="screenshot" width={1140}>
                {image.value() ? (
                  <Image src={image.value()!} style={{ width: "100%", height: 680, objectFit: "contain" }} />
                ) : null}
              </Modal>
            ))
          }
        >
          <Image src={image.value()!} style={{ width: "100%", height: 235, objectFit: "contain" }} />
        </View>
      ) : null}
    </>
  );
}
