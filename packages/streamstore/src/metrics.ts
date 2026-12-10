import { validateBasinName } from "./basins.js";
import type { RetryConfig, S2RequestOptions } from "./common.js";
import { withS2Data } from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import {
	accountMetrics,
	basinMetrics,
	streamMetrics,
} from "./generated/index.js";
import { toCamelCase, toSnakeCase } from "./internal/case-transform.js";
import { openUnion } from "./internal/open.js";
import { snapshot } from "./internal/snapshot.js";
import type { ClientLifecycle } from "./lib/lifecycle.js";
import { withRetries } from "./lib/retry.js";
import { toUnixSeconds } from "./lib/validate.js";
import type * as Types from "./types.js";

function toEpochSeconds(
	name: string,
	value: Date | undefined,
): number | undefined {
	return value === undefined ? undefined : toUnixSeconds(name, value);
}

/** Convert API metric response to SDK types with Date conversions. */
export function fromAPIMetricSetResponse(
	response: unknown,
): Types.MetricSetResponse {
	const camelCased = toCamelCase<Types.MetricSetResponse>(response);
	const raw = (response as { values: unknown[] }).values;

	// Convert timeseries timestamps from seconds to Date
	return {
		values: camelCased.values.map((metric, i): Types.Metric => {
			if ("accumulation" in metric) {
				return {
					accumulation: {
						...metric.accumulation,
						values: metric.accumulation.values.map(
							([ts, value]) =>
								[new Date((ts as unknown as number) * 1000), value] as [
									Date,
									number,
								],
						),
					},
				};
			}
			if ("gauge" in metric) {
				return {
					gauge: {
						...metric.gauge,
						values: metric.gauge.values.map(
							([ts, value]) =>
								[new Date((ts as unknown as number) * 1000), value] as [
									Date,
									number,
								],
						),
					},
				};
			}
			if ("record" in metric) {
				return {
					record: {
						...metric.record,
						timestamp: new Date(
							(metric.record.timestamp as unknown as number) * 1000,
						),
						// Field names are data, not SDK property names: keep them as sent.
						fields: (raw[i] as { record: { fields: Record<string, string> } })
							.record.fields,
					},
				};
			}
			return openUnion(metric, ["scalar", "label"]) as Types.Metric;
		}),
	};
}

/**
 * Helper for querying account, basin, and stream level metrics.
 *
 * Access via {@link S2.metrics}. Responses are automatically converted to Date-friendly SDK types.
 */
export class S2Metrics {
	readonly client: Client;
	private readonly retryConfig?: RetryConfig;

	constructor(
		client: Client,
		retryConfig?: RetryConfig,
		private readonly lifecycle?: ClientLifecycle,
	) {
		this.client = client;
		this.retryConfig = retryConfig;
	}

	/**
	 * Account-level metrics.
	 *
	 * @param args.set Metric set to return
	 * @param args.start Optional start timestamp (milliseconds since Unix epoch)
	 * @param args.end Optional end timestamp (milliseconds since Unix epoch)
	 * @param args.interval Optional aggregation interval for timeseries sets
	 * @param args.tokenIds Access token IDs, required for the `token-activity` set
	 */
	public async account(
		args: Types.AccountMetricsInput,
		options?: S2RequestOptions,
	): Promise<Types.MetricSetResponse> {
		args = snapshot(args);
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					accountMetrics({
						client: this.client,
						query: {
							set: args.set,
							start: toEpochSeconds("start", args.start),
							end: toEpochSeconds("end", args.end),
							interval: args.interval,
							token_id: args.tokenIds,
						},
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "metrics.account" },
			},
		);
		return fromAPIMetricSetResponse(response);
	}

	/**
	 * Basin-level metrics.
	 *
	 * @param args.basin Basin name
	 * @param args.set Metric set to return
	 * @param args.start Optional start timestamp (milliseconds since Unix epoch)
	 * @param args.end Optional end timestamp (milliseconds since Unix epoch)
	 * @param args.interval Optional aggregation interval for timeseries sets
	 */
	public async basin(
		args: Types.BasinMetricsInput,
		options?: S2RequestOptions,
	): Promise<Types.MetricSetResponse> {
		args = snapshot(args);
		const basin = args?.basin;
		validateBasinName(basin);
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					basinMetrics({
						client: this.client,
						path: { basin },
						query: toSnakeCase({
							set: args.set,
							start: toEpochSeconds("start", args.start),
							end: toEpochSeconds("end", args.end),
							interval: args.interval,
						}),
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "metrics.basin", basin: args.basin },
			},
		);
		return fromAPIMetricSetResponse(response);
	}

	/**
	 * Stream-level metrics.
	 *
	 * @param args.basin Basin name
	 * @param args.stream Stream name
	 * @param args.set Metric set to return
	 * @param args.start Optional start timestamp (milliseconds since Unix epoch)
	 * @param args.end Optional end timestamp (milliseconds since Unix epoch)
	 * @param args.interval Optional aggregation interval for timeseries sets
	 */
	public async stream(
		args: Types.StreamMetricsInput,
		options?: S2RequestOptions,
	): Promise<Types.MetricSetResponse> {
		args = snapshot(args);
		const basin = args?.basin;
		validateBasinName(basin);
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					streamMetrics({
						client: this.client,
						path: { basin, stream: args.stream },
						query: toSnakeCase({
							set: args.set,
							start: toEpochSeconds("start", args.start),
							end: toEpochSeconds("end", args.end),
							interval: args.interval,
						}),
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: {
					operation: "metrics.stream",
					basin: args.basin,
					stream: args.stream,
				},
			},
		);
		return fromAPIMetricSetResponse(response);
	}
}
