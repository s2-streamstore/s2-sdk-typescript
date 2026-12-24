import { ValidationError } from "./error.js";

const DEFAULTS = { account: "a.s2.dev", basin: "{basin}.b.s2.dev" };
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const MIN_BASIN_PREFIX_LENGTH = 8 + 1; // Shortest basin name and its dot.
const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;
const INVALID_ENDPOINT =
	"Expected an HTTP or HTTPS endpoint with a host and optional port";

export type S2EndpointsInit = {
	/** Account host with an optional scheme and port. */
	account: string;
	/** Use a leading {basin}. for a separate host per basin. */
	basin: string;
};

export class EndpointTemplate {
	readonly scheme: "http" | "https";
	readonly hostTemplate: string;
	readonly port: string;
	readonly hasBasinPlaceholder: boolean;
	readonly raw: string;
	readonly pathTemplate = "/v1";
	readonly explicitPathProvided: boolean;

	constructor({ endpoint }: { endpoint: string }) {
		// Check the original spelling before URL can discard paths or rewrite short IPv4 addresses.
		const match =
			typeof endpoint === "string" &&
			/^(?:(https?):\/\/)?(\{basin\}\.)?(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d+))?(?:\/([^\s?#]*))?$/i.exec(
				endpoint,
			);
		if (!match) throw new ValidationError(INVALID_ENDPOINT);
		const [, scheme = "https", prefix = "", host = "", port = "", path = ""] =
			match;
		if (port && (Number(port) < 1 || Number(port) > 65535))
			throw new ValidationError("Endpoint port must be between 1 and 65535");
		this.hasBasinPlaceholder = prefix !== "";
		const ipv6 = host.startsWith("[");
		const ip = ipv6 || IPV4.test(host);
		if (this.hasBasinPlaceholder && (prefix !== "{basin}." || ip)) {
			throw new ValidationError("The {basin}. prefix requires a DNS name");
		}
		if (!ip) {
			const name = host.replace(/\.$/, "");
			if (
				name.length + (this.hasBasinPlaceholder ? MIN_BASIN_PREFIX_LENGTH : 0) >
					253 ||
				!name.split(".").every((label) => DNS_LABEL.test(label))
			) {
				throw new ValidationError("Invalid endpoint DNS name");
			}
		}
		this.scheme = scheme.toLowerCase() === "http" ? "http" : "https";
		let url: URL;
		try {
			url = new URL(
				`${this.scheme}://${host}${port ? `:${Number(port)}` : ""}`,
			);
		} catch {
			throw new ValidationError("Invalid endpoint host or port");
		}
		if (!ipv6 && url.hostname !== host.toLowerCase()) {
			throw new ValidationError("Invalid endpoint host");
		}
		if (path) {
			// Never echo the raw endpoint or path so URL secrets cannot leak (issues #167, #178).
			throw new ValidationError(
				"Endpoint cannot include a path; pass the origin only (the SDK adds /v1)",
			);
		}
		this.raw = endpoint;
		this.hostTemplate = prefix + url.hostname;
		this.port = url.port;
		this.explicitPathProvided = endpoint.endsWith("/");
		Object.freeze(this);
	}

	baseUrl(basin?: string): string {
		const host = basin
			? this.hostTemplate.replace("{basin}", basin)
			: this.hostTemplate;
		if (host.replace(/\.$/, "").length > 253)
			throw new ValidationError("Basin hostname exceeds 253 characters");
		return `${this.scheme}://${host}${this.port ? `:${this.port}` : ""}${this.pathTemplate}`;
	}
}

/** Paired account and basin endpoints. Both default to HTTPS. */
export class S2Endpoints {
	readonly account: EndpointTemplate;
	readonly basin: EndpointTemplate;
	readonly includeBasinHeader: boolean;

	constructor(init: S2EndpointsInit = DEFAULTS) {
		const { account, basin } = init ?? {};
		if (!account || !basin)
			throw new ValidationError("Provide both account and basin endpoints");
		this.account = new EndpointTemplate({ endpoint: account });
		this.basin =
			basin === account
				? this.account
				: new EndpointTemplate({ endpoint: basin });
		if (this.account.hasBasinPlaceholder)
			throw new ValidationError("Only the basin endpoint can contain {basin}");
		if (this.account.scheme !== this.basin.scheme)
			throw new ValidationError(
				"Account and basin endpoints must use the same scheme",
			);
		this.includeBasinHeader = !this.basin.hasBasinPlaceholder;
		Object.freeze(this);
	}

	/**
	 * Use one direct endpoint for both account and basin requests.
	 *
	 * Sends the basin name in the `s2-basin` header and rejects `{basin}.`
	 * placeholders. Useful for single-host deployments such as `s2-lite`.
	 */
	static single(endpoint: string): S2Endpoints {
		if (!endpoint) throw new ValidationError(INVALID_ENDPOINT);
		return new S2Endpoints({ account: endpoint, basin: endpoint });
	}

	accountBaseUrl(): string {
		return this.account.baseUrl();
	}
	basinBaseUrl(basin: string): string {
		return this.basin.baseUrl(basin);
	}
}
