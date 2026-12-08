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

/**
 * Queries all items of a given `subledgerType` via the `bySubledgerType` GSI, falling back to a
 * filtered scan if the GSI is unavailable (e.g. during rollout or in lightweight unit test mocks).
 */
export async function querySubledgersByType<T = any>(
  ddb: { query: (params: any) => Promise<any>; scan?: (params: any) => Promise<any> },
  tableName: string,
  subledgerType: string,
  onError?: (err: any) => void
): Promise<T[]> {
  try {
    const items = await ddb.query({
      TableName: tableName,
      IndexName: 'bySubledgerType',
      KeyConditionExpression: '#tp = :type',
      ExpressionAttributeNames: { '#tp': 'subledgerType' },
      ExpressionAttributeValues: { ':type': subledgerType }
    });
    return Array.isArray(items) ? items : [];
  } catch (queryErr) {
    if (typeof ddb.scan === 'function') {
      try {
        const scanned = await ddb.scan({
          TableName: tableName,
          FilterExpression: '#tp = :type',
          ExpressionAttributeNames: { '#tp': 'subledgerType' },
          ExpressionAttributeValues: { ':type': subledgerType }
        });
        return Array.isArray(scanned) ? scanned : [];
      } catch (scanErr) {
        onError?.(scanErr);
        return [];
      }
    }
    onError?.(queryErr);
    return [];
  }
}
