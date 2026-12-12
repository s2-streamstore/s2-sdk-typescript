import * as sdk from "@s2-dev/streamstore";
import { smoke } from "./smoke.mjs";

export default {
	async fetch(request) {
		try {
			return new Response(await smoke(sdk, await request.json()));
		} catch (error) {
			return new Response(String(error?.stack ?? error), { status: 500 });
		}
	},
};
