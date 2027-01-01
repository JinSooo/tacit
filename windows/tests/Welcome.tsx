import "unicode-segmenter/intl-polyfill";
import { testHost } from "./fixture";
import { start } from "../src/main";
start(testHost("welcome").transport, false);
