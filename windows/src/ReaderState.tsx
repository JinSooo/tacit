import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import type { ExtensionSource } from "./backendTypes";

type Disclosure = boolean | string | undefined;
const ReaderVersion = createContext("");
const Disclosures = createContext<Map<string, Disclosure> | undefined>(undefined);
const ReadingPlaces = createContext<Map<string, unknown> | undefined>(undefined);

export interface CalendarRead { dates: string[]; at: number; authoritative: boolean }
const CalendarDays = createContext<Map<string, CalendarRead> | undefined>(undefined);
const SourceCatalog = createContext<ExtensionSource[] | undefined>(undefined);

export function ReaderState({ version, extensions, children }: { version: string; extensions?: ExtensionSource[]; children: ReactNode }) {
  const [disclosures] = useState(() => new Map<string, Disclosure>());
  const [places] = useState(() => new Map<string, unknown>());
  const [calendar] = useState(() => new Map<string, CalendarRead>());
  return <ReaderVersion.Provider value={version}>
    <Disclosures.Provider value={disclosures}>
      <ReadingPlaces.Provider value={places}>
        <CalendarDays.Provider value={calendar}><SourceCatalog.Provider value={extensions}>{children}</SourceCatalog.Provider></CalendarDays.Provider>
      </ReadingPlaces.Provider>
    </Disclosures.Provider>
  </ReaderVersion.Provider>;
}

export const useCalendarDays = () => useContext(CalendarDays);
export const useSourceCatalog = () => useContext(SourceCatalog);
export const useReaderVersion = () => useContext(ReaderVersion);

// Keep the last visit through a lock/unlock, without reusing a previous search hit
// or keeping a separate selection and set of filters for every day ever visited.
export function ReadingScope({ id, children }: { id: string | number; children: ReactNode }) {
  const [saved, save] = useReadingPlace("scope", () => ({ id, places: new Map<string, unknown>() }));
  if (saved.id !== id) save({ id, places: new Map() });
  return <ReadingPlaces.Provider key={id} value={saved.places}>{children}</ReadingPlaces.Provider>;
}

// Only navigation, filters and disclosure choices belong here. The page itself is discarded on lock.
export function useReadingPlace<T>(key: string, initial: T | (() => T)) {
  const places = useContext(ReadingPlaces);
  const [value, setValue] = useState<T>(() => places?.has(key) ? places.get(key) as T
    : typeof initial === "function" ? (initial as () => T)() : initial);
  useLayoutEffect(() => { places?.set(key, value); }, [places, key, value]);
  return [value, setValue] as const;
}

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
