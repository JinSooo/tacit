export const appearances = ["system", "light", "dark"] as const;
export const accents = ["jade", "blue", "plum"] as const;
export type Appearance = (typeof appearances)[number];
export type Accent = (typeof accents)[number];

export function initialAppearance(saved: string | null, existing: boolean): Appearance {
  if (saved !== null) return appearances.find((option) => option === saved) ?? "system";
  return existing ? "system" : "light";
}

const light = {
  bg: "#FAFAFA",
  sidebar: "#F0F0F2",
  paper: "#FFFFFF",
  selected: "#E6E6EA",
  hover: "#EFEFF2",
  wash: "#1212150D",
  button: "#12121511",
  buttonHover: "#1212151A",
  pressed: "#12121524",
  group: "#F0F0F2",
  field: "#FFFFFF",
  raised: "#FFFFFF",
  faint: "#888890",
  focus: "#FFECE3",
  line: "#E1E1E5",
  border: "#D6D6DC",
  ink: "#121215",
  body: "#38383E",
  muted: "#616169",
  dim: "#616169",
  accent: "#B8350B",
  onAccent: "#FFFFFF",
  attention: "#B11B48",
  mark: "#FFDAA8",
};
const dark: typeof light = {
  bg: "#111114",
  sidebar: "#1D1D21",
  paper: "#242428",
  selected: "#303036",
  hover: "#29292F",
  wash: "#F5F5F60F",
  button: "#F5F5F614",
  buttonHover: "#F5F5F61F",
  pressed: "#F5F5F629",
  group: "#1D1D21",
  field: "#29292F",
  raised: "#39393F",
  faint: "#898992",
  focus: "#41271F",
  line: "#323237",
  border: "#46464E",
  ink: "#F5F5F6",
  body: "#D4D4DA",
  muted: "#ACACB5",
  dim: "#ACACB5",
  accent: "#FF8C5D",
  onAccent: "#111114",
  attention: "#FF889F",
  mark: "#66371E",
};
export function colorsFor(night: boolean, accent: string | null) {
  const colors = night ? dark : light;
  const override = accents.find((a) => a === accent);
  return override
    ? {
        ...colors,
        focus: {
          jade: night ? "#19312D" : "#E5EFEB",
          blue: night ? "#1C2B40" : "#E5ECF6",
          plum: night ? "#362531" : "#F4E7EF",
        }[override],
        accent: {
          jade: night ? "#7DB8A9" : "#3B7468",
          blue: night ? "#91B2D8" : "#42658B",
          plum: night ? "#D0A1C0" : "#80536E",
        }[override],
      }
    : colors;
}
