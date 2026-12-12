import * as sdk from "@s2-dev/streamstore";
import { smoke } from "./smoke.mjs";

// The browser test page calls this with the server's address.
globalThis.runSmoke = (options) => smoke(sdk, options);
