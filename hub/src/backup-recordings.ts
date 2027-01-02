import { createHash } from "node:crypto";
import { originalsError, type MediaObject, type Originals } from "./backup-originals.ts";

// Input names have already passed validateOriginals. Expose no transcript,
// device, topic, directory or recorder ID in the picker or process arguments.
export function backupRecordings(media: Originals) {
  const groups = new Map<string, MediaObject[]>();
  for (const item of media.files) {
    if (!item.name.startsWith("audio/")) continue;
    const prefix = item.name.slice(0, item.name.lastIndexOf("/"));
    const group = groups.get(prefix);
    if (group) group.push(item);
    else groups.set(prefix, [item]);
  }
  const rows = Array.from(groups, ([prefix, files]) => {
    const meta = files.find(f => f.name === prefix + "/meta.json");
    if (!meta || files.length < 2) throw originalsError("backup_file_changed");
    const time = meta.time;
    if (time !== undefined && (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time))) {
      throw originalsError("backup_file_changed");
    }
    const hash = createHash("sha256").update("tacit/recording/v1/").update(prefix);
    let bytes = 0;
    for (const item of files) {
      hash.update(item.hash);
      bytes += item.size;
    }
    return { files, choice: { token: hash.digest("hex"), day: prefix.split("/")[1]!, time, bytes } };
  });
  if (rows.length !== media.counts.recordings) throw originalsError("backup_file_changed");
  return rows.sort((a, b) => b.choice.day.localeCompare(a.choice.day) ||
    (b.choice.time ?? "").localeCompare(a.choice.time ?? ""));
}
