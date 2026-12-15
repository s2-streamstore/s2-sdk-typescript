import { validateBasinName } from "./basins.js";
import type { RetryConfig, S2RequestOptions } from "./common.js";
import { withOpScope, withS2Data } from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import {
	accountMetrics,
	basinMetrics,
	streamMetrics,
} from "./generated/index.js";
import { toCamelCase } from "./internal/case-transform.js";
import { metricDate, metricSeconds } from "./internal/dates.js";
import { withRetries } from "./lib/retry.js";
import type * as Types from "./types.js";

/** Convert API metric response to SDK types with Date conversions. */
export function fromAPIMetricSetResponse(
	response: unknown,
): Types.MetricSetResponse {
	const camelCased = toCamelCase<Types.MetricSetResponse>(response);
	const raw = (response as { values: unknown[] }).values;

	// Convert timeseries timestamps from seconds to Date
	return {
		values: camelCased.values.map((metric, i) => {
			if ("accumulation" in metric) {
				return {
					accumulation: {
						...metric.accumulation,
						values: metric.accumulation.values.map(
							([ts, value]) => [metricDate(ts), value] as [Date, number],
						),
					},
				};
			}
			if ("gauge" in metric) {
				return {
					gauge: {
						...metric.gauge,
						values: metric.gauge.values.map(
							([ts, value]) => [metricDate(ts), value] as [Date, number],
						),
					},
				};
			}
			if ("record" in metric) {
				return {
					record: {
						...metric.record,
						timestamp: metricDate(metric.record.timestamp),
						// Field names are data, not SDK property names: keep them as sent.
						fields: (raw[i] as { record: { fields: Record<string, string> } })
							.record.fields,
					},
				};
			}
			return metric;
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

	constructor(client: Client, retryConfig?: RetryConfig) {
		this.client = client;
		this.retryConfig = retryConfig;
	}

	/**
	 * Account-level metrics.
	 *
	 * @param args.set Metric set to return
	 * @param args.start Optional start timestamp (Date or integer Unix seconds)
	 * @param args.end Optional end timestamp (Date or integer Unix seconds)
	 * @param args.interval Optional aggregation interval for timeseries sets
	 * @param args.tokenIds Access token IDs, required for the `token-activity` set
	 */
	public async account(
		args: Types.AccountMetricsInput,
		options?: S2RequestOptions,
	): Promise<Types.MetricSetResponse> {
		const op = { operation: "accountMetrics", readOnly: true };
		const query = withOpScope(op, () => ({
			set: args.set,
			start: metricSeconds(args.start),
			end: metricSeconds(args.end),
			interval: args.interval,
			token_id: args.tokenIds?.slice(),
		}));
		return await withRetries(
			this.retryConfig,
			async (signal, headers) => {
				const response = await withS2Data(() =>
					accountMetrics({
						client: this.client,
						query,
						headers,
						signal,
					}),
				);
				return fromAPIMetricSetResponse(response);
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}

	/**
	 * Basin-level metrics.
	 *
	 * @param args.basin Basin name
	 * @param args.set Metric set to return
	 * @param args.start Optional start timestamp (Date or integer Unix seconds)
	 * @param args.end Optional end timestamp (Date or integer Unix seconds)
	 * @param args.interval Optional aggregation interval for timeseries sets
	 */
	public async basin(
		args: Types.BasinMetricsInput,
		options?: S2RequestOptions,
	): Promise<Types.MetricSetResponse> {
		const basin = args?.basin;
		const op = { operation: "basinMetrics", basin, readOnly: true };
		const query = withOpScope(op, () => {
			validateBasinName(basin);
			return {
				set: args.set,
				start: metricSeconds(args.start),
				end: metricSeconds(args.end),
				interval: args.interval,
			};
		});
		return await withRetries(
			this.retryConfig,
			async (signal, headers) => {
				const response = await withS2Data(() =>
					basinMetrics({
						client: this.client,
						path: { basin },
						query,
						headers,
						signal,
					}),
				);
				return fromAPIMetricSetResponse(response);
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}

	/**
	 * Stream-level metrics.
	 *
	 * @param args.basin Basin name
	 * @param args.stream Stream name
	 * @param args.set Metric set to return
	 * @param args.start Optional start timestamp (Date or integer Unix seconds)
	 * @param args.end Optional end timestamp (Date or integer Unix seconds)
	 * @param args.interval Optional aggregation interval for timeseries sets
	 */
	public async stream(
		args: Types.StreamMetricsInput,
		options?: S2RequestOptions,
	): Promise<Types.MetricSetResponse> {
		const basin = args?.basin;
		const stream = args.stream;
		const op = { operation: "streamMetrics", basin, stream, readOnly: true };
		const query = withOpScope(op, () => {
			validateBasinName(basin);
			return {
				set: args.set,
				start: metricSeconds(args.start),
				end: metricSeconds(args.end),
				interval: args.interval,
			};
		});
		return await withRetries(
			this.retryConfig,
			async (signal, headers) => {
				const response = await withS2Data(() =>
					streamMetrics({
						client: this.client,
						path: { basin, stream },
						query,
						headers,
						signal,
					}),
				);
				return fromAPIMetricSetResponse(response);
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}
}
