import type { Project, StatusSnapshot } from "./backendTypes";
import type { Lang } from "./i18n";
import type { Route } from "./Sidebar";

interface Props {
  day: string; today: string; setDay: (day: string) => void;
  detailed: boolean; setDetailed: (detailed: boolean) => void;
  lang: Lang; projects: Project[]; snapshot?: StatusSnapshot; go: (route: Route) => void; statusError: boolean;
}

export function Timeline({ day }: Props) {
  return <section className="reading-column"><h1>{day}</h1></section>;
}
