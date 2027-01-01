import "unicode-segmenter/intl-polyfill";
import { start } from "../src/main";
import { testHost } from "./fixture";
start(testHost("setup").transport, false);
