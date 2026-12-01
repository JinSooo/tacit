import { createContext, useContext, useState, type ReactNode } from "react";

type Disclosure = boolean | string | undefined;
const ReaderVersion = createContext("");
const Disclosures = createContext<Map<string, Disclosure> | undefined>(undefined);

export function ReaderState({ version, children }: { version: string; children: ReactNode }) {
  const [disclosures] = useState(() => new Map<string, Disclosure>());
  return <ReaderVersion.Provider value={version}>
    <Disclosures.Provider value={disclosures}>{children}</Disclosures.Provider>
  </ReaderVersion.Provider>;
}

export const useReaderVersion = () => useContext(ReaderVersion);

// A refetch may replace a list's children. Keep their disclosure choices by identity, without keeping their data.
export function useDisclosure<T extends Disclosure>(key: string, initial: T) {
  const disclosures = useContext(Disclosures);
  const [state, setState] = useState({ key, value: initial });
  const value = disclosures?.has(key) ? disclosures.get(key) as T : state.key === key ? state.value : initial;
  function set(next: T) {
    disclosures?.set(key, next);
    setState({ key, value: next });
  }
  return [value, set] as const;
}
