/**
 * Returns true when a DynamoDB/idea-aws error indicates the requested item or resource
 * does not exist (as opposed to a transient outage or permissions error).
 */
export function isDdbNotFoundError(err: any): boolean {
  const name = String(err?.name || err?.code || '');
  const msg = String(err?.message || err || '');
  return msg.includes('Not found') || name === 'ResourceNotFoundException';
}

/**
 * Wraps `ddb.get(...)`, returning `null` for missing items while propagating real database failures.
 */
export async function getDdbRecordOrNull<T = any>(ddb: any, params: any): Promise<T | null> {
  try {
    return (await ddb.get(params)) ?? null;
  } catch (err) {
    if (isDdbNotFoundError(err)) {
      return null;
    }
    throw err;
  }
}

/**
 * Converts class instances / typed records into plain JSON-serializable objects for DynamoDB persistence.
 */
export function toPlainObject<T = any>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}
