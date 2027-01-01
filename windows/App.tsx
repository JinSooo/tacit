import "unicode-segmenter/intl-polyfill";
import { host } from "nsh";
import { start } from "./src/main";

start(host, host.params.panel === true);
