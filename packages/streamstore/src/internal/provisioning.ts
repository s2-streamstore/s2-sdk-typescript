import {
	type ErrorCode,
	ProtocolError,
	ServerError,
	withS2Error,
} from "../error.js";
import type { ProvisionResult } from "../types.js";

export async function deleteResource(
	notFound: Extract<ErrorCode, `${string}_not_found`>,
	send: () => Promise<unknown>,
): Promise<void> {
	try {
		await withS2Error(send);
	} catch (error) {
		if (error instanceof ServerError && error.hasErrorCode(notFound)) return;
		throw error;
	}
}

const PROVISION_RESULT_HEADER = "s2-provision-result";

type ResponseLike = {
	status?: number;
	statusText?: string;
	headers?: {
		get(name: string): string | null;
	};
};

type GeneratedResponse<T> =
	| {
			data?: T;
			error?: unknown;
			response?: ResponseLike;
	  }
	| T;

export function provisionResultFromResponse(
	response: ResponseLike | undefined,
): ProvisionResult {
	const value = response?.headers?.get(PROVISION_RESULT_HEADER);
	if (value === "created" || value === "updated" || value === "noop") {
		return value;
	}
	return response?.status === 201 ? "created" : "updated";
}

export async function withS2DataAndResponse<T>(
	fn: () => Promise<GeneratedResponse<T>>,
): Promise<{ data: T; response?: ResponseLike }> {
	const result = (await withS2Error(fn)) as GeneratedResponse<T>;
	if (
		result &&
		typeof result === "object" &&
		(Object.prototype.hasOwnProperty.call(result, "data") ||
			Object.prototype.hasOwnProperty.call(result, "response") ||
			Object.prototype.hasOwnProperty.call(result, "error"))
	) {
		const response = (result as { response?: ResponseLike }).response;
		const data = (result as { data?: T }).data;
		if (typeof data !== "undefined") {
			return { data, response };
		}
		throw new ProtocolError(`Empty response (HTTP ${response?.status ?? 500})`);
	}
	return { data: result as T };
}
