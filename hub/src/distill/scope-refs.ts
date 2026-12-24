/** One namespace per request. A thread mentioned in multiple facts, decisions
 * or summary targets must always have the same local id. */
export function scopeRefs() {
  const refs: Record<string, string> = {};
  function namespace(prefix: string) {
    const ids = new Map<string, string>();
    return (id: string) => {
      let ref = ids.get(id);
      if (!ref) {
        ref = prefix + (ids.size + 1);
        ids.set(id, ref);
        refs[ref] = id;
      }
      return ref;
    };
  }
  const thread = namespace("t"), project = namespace("p"), record = namespace("r");
  const audio = namespace("audio:a"), conversation = namespace("c");
  return {
    refs, thread, record,
    // The audio key is a clip identity, not a topic. Preserve equality within the
    // request, including pieces of the same clip, without repeating storage IDs.
    frameKey: (frame: { key: string; private: boolean }) => {
      if (!frame.key.startsWith("audio:")) return frame.key;
      return frame.private ? "audio:private" : audio(frame.key);
    },
    conversation,
    scope: (value: { thread_id?: string | null; project_id?: string | null }) => ({
      thread_id: value.thread_id ? thread(value.thread_id) : null,
      project_id: value.project_id ? project(value.project_id) : null,
    }),
  };
}
