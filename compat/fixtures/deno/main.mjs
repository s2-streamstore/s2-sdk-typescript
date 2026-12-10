import * as sdk from "@s2-dev/streamstore";
import { optionsFromEnv, smoke } from "./smoke.mjs";

console.log(await smoke(sdk, optionsFromEnv(Deno.env.toObject())));
