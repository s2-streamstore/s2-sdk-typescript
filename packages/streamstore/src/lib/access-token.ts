import { ValidationError } from "../error.js";
import * as Redacted from "./redacted.js";

/**
 * Characters valid in an HTTP header value, which the token is sent in,
 * with no trailing space or tab (invalid in HTTP/2 per RFC 9113 §8.2.1).
 */
const ACCESS_TOKEN_REGEX = /^[\t\x20-\x7e\x80-\xff]*[\x21-\x7e\x80-\xff]$/;

/**
 * Validate an access token and wrap it in a {@link Redacted.Redacted} container.
 *
 * @throws {ValidationError} If the token is empty, not a string, or invalid in an HTTP header.
 */
export function resolveAccessToken(accessToken: string): Redacted.Redacted {
	if (
		typeof accessToken !== "string" ||
		!ACCESS_TOKEN_REGEX.test(accessToken)
	) {
		throw new ValidationError(
			"Invalid access token: it must be non-empty and valid in an HTTP header.",
		);
	}
	return Redacted.make(accessToken);
}
