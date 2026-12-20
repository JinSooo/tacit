import { createContext } from "react";
import type { UpdateCheck } from "../settingsTypes";

export interface TrayCheck {
  result: Promise<UpdateCheck>;
  consumer?: object;
}

export const TrayUpdateCheck = createContext<TrayCheck | undefined>(undefined);
