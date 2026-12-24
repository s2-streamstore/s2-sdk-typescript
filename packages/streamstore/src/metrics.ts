import { validateBasinName } from "./basins.js";
import type { RetryConfig, S2RequestOptions } from "./common.js";
import { withOpScope, withS2Data } from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import {
	accountMetrics,
	basinMetrics,
	streamMetrics,
} from "./generated/index.js";
import type * as API from "./generated/types.gen.js";
import { metricDate, metricSeconds } from "./internal/dates.js";
import { unknownVariant } from "./internal/variants.js";
import { withRetries } from "./lib/retry.js";
import { validateStreamName } from "./streams.js";
import type * as Types from "./types.js";

/** Convert API metric response to SDK types with Date conversions. */
export function fromAPIMetricSetResponse(
	response: API.MetricSetResponse,
): Types.MetricSetResponse {
	// Convert timeseries timestamps from seconds to Date
	return {
		values: response.values.map((metric) => {
			if (typeof metric === "string") return unknownVariant(metric);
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
					},
				};
			}
			if ("label" in metric || "scalar" in metric) return metric;
			return unknownVariant(metric);
		}),
	};
}

function metricRange(
	args:
		| Types.AccountMetricsInput
		| Types.BasinMetricsInput
		| Types.StreamMetricsInput,
) {
	return {
		start: metricSeconds(args.start),
		end: metricSeconds(args.end),
		// The generated client only lists intervals known at build time.
		interval: args.interval as API.TimeseriesInterval | undefined,
	};
}

/**
 * Helper for querying account, basin, and stream level metrics.
 *
 * Access via {@link S2.metrics}. Responses are automatically converted to Date-friendly SDK types.
 */
export class S2Metrics {
	private readonly client: Client;
	private readonly retryConfig?: RetryConfig;

	private constructor(client: Client, retryConfig?: RetryConfig) {
		this.client = client;
		this.retryConfig = retryConfig;
	}

	/** @internal */
	static _create(client: Client, retryConfig?: RetryConfig): S2Metrics {
		return new S2Metrics(client, retryConfig);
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
			...metricRange(args),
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
				...metricRange(args),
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
			validateStreamName(stream);
			validateBasinName(basin);
			return {
				set: args.set,
				...metricRange(args),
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
