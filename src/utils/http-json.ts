/**
 * Safely parses a JSON response body when `Content-Type` includes `application/json`.
 * Returns `null` for non-JSON responses or malformed JSON payloads.
 */
export async function parseJsonResponseSafe<T>(response: Response): Promise<T | null> {
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) return null;
  try {
    return (await response.json()) as T;
  } catch {
    return null;
  }
}
