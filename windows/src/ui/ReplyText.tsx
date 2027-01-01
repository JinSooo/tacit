import { computed, Text } from "nsh";
import { palette as c } from "../appearance";
import { openLink } from "../bridge";
import { scaled } from "./readingSize";

import { replyRuns } from "./replyRuns";

/** What an AI wrote, with its emphasis, code and links, in the same size as everything else that is read. */

export function ReplyText(p: { text: string }) {
  const runs = computed(() => replyRuns(p.text));
  return (
    <Text style={{ fontSize: scaled(15), lineHeight: scaled(25), color: c().body }}>
      <Each of={runs()}>
        {(run) => (
          <Text
            onPress={run().link ? () => void openLink(run().link!).catch(() => {}) : undefined}
            style={{
              color: run().link ? c().accent : c().body,
              backgroundColor: run().style.includes("code") ? c().paper : undefined,
              fontWeight: run().style.includes("bold") ? 600 : 400,
              fontStyle: run().style.includes("italic") ? "italic" : "normal",
              textDecorationLine: run().style.includes("strike") ? "line-through" : run().link ? "underline" : "none",
            }}
          >
            {run().text}
          </Text>
        )}
      </Each>
    </Text>
  );
}
