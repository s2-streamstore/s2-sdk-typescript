/** Metered size of a record with no body or headers. */
export const MIN_RECORD_BYTES = 8;

/** Maximum metered size of one record or an entire append batch (1 MiB). */
export const MAX_APPEND_BYTES = 1024 * 1024;

/** Maximum number of records in a single append batch. */
export const MAX_APPEND_RECORDS = 1000;

/** Maximum UTF-8 byte length of a fencing token. */
export const MAX_FENCING_TOKEN_BYTES = 36;

/** Maximum buffered unary response body size in bytes (8 MiB). */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
