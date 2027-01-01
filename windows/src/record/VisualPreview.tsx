import { Image, View } from "nsh";
import { invoke } from "../bridge";
import { present, t } from "../session";
import { Modal } from "../ui/Controls";
import { read, visible } from "../useResource";

export function VisualPreview(p: { id: string }) {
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
