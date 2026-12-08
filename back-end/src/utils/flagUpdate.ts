import { DynamoDB, HandledError } from 'idea-aws';
import { Configurations } from '../models/configurations.model';
import { assertYearOpenForMutation } from '../services/closedYearGuard';

export interface SetFlagParams {
  ddb: DynamoDB;
  tableName: string;
  configurations: Configurations;
  id?: string;
  body: any;
  notFoundMessage: string;
  setReturnStatusCode?: (statusCode: number) => void;
}

export interface SetFlagResult {
  id: string;
  year?: number;
  isFlagged: boolean;
  updatedAt: string;
}

/**
 * Atomically toggles the boolean `isFlagged` attribute on an open-year record
 * without re-running full document/transaction relation or S3 sync pipelines.
 */
export async function handleSetEntityFlag(params: SetFlagParams): Promise<SetFlagResult> {
  const { ddb, tableName, configurations, body, notFoundMessage, setReturnStatusCode } = params;
  const action = String(body?.action || '').trim().toUpperCase();
  if (action !== 'SET_FLAG') {
    setReturnStatusCode?.(400);
    throw new HandledError('Unsupported action');
  }

  const id = String(params.id || body?.id || '').trim();
  if (!id) {
    setReturnStatusCode?.(400);
    throw new HandledError('Record ID is required');
  }

  const existing = await ddb
    .get({
      TableName: tableName,
      Key: { id }
    })
    .catch(() => null);

  if (!existing) {
    setReturnStatusCode?.(404);
    throw new HandledError(notFoundMessage);
  }

  if (existing.year) {
    try {
      assertYearOpenForMutation(configurations, existing.year);
    } catch (err) {
      if (err instanceof HandledError) {
        setReturnStatusCode?.(403);
      }
      throw err;
    }
  }

  const isFlagged = Boolean(body?.isFlagged);
  const updatedAt = new Date().toISOString();

  await ddb.update({
    TableName: tableName,
    Key: { id },
    UpdateExpression: 'SET isFlagged = :flagged, updatedAt = :now',
    ConditionExpression: 'attribute_exists(id)',
    ExpressionAttributeValues: {
      ':flagged': isFlagged,
      ':now': updatedAt
    }
  });

  return {
    id,
    year: existing.year,
    isFlagged,
    updatedAt
  };
}

export interface ClearFlagsForYearParams {
  ddb: Pick<DynamoDB, 'query' | 'update'>;
  tableName: string;
  year: number;
  updatedAt?: string;
}

/**
 * Clears `isFlagged` on all flagged records for a closed fiscal year via the `byYear` GSI.
 */
export async function clearFlagsForYear(params: ClearFlagsForYearParams): Promise<number> {
  const { ddb, tableName, year } = params;
  const normalizedYear = Math.floor(Number(year));
  if (!tableName || !Number.isFinite(normalizedYear) || normalizedYear < 1900) {
    return 0;
  }

  const flaggedItems = await ddb
    .query({
      TableName: tableName,
      IndexName: 'byYear',
      KeyConditionExpression: '#yr = :year',
      FilterExpression: 'isFlagged = :true',
      ExpressionAttributeNames: { '#yr': 'year' },
      ExpressionAttributeValues: { ':year': normalizedYear, ':true': true },
      ProjectionExpression: 'id'
    })
    .catch(() => []);

  const ids = (flaggedItems || []).map((item: any) => String(item?.id || '').trim()).filter(Boolean);
  if (ids.length === 0) return 0;

  const updatedAt = params.updatedAt || new Date().toISOString();
  const BATCH_SIZE = 15;
  let cleared = 0;

  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const batch = ids.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map((id) =>
        ddb
          .update({
            TableName: tableName,
            Key: { id },
            UpdateExpression: 'SET isFlagged = :false, updatedAt = :now',
            ConditionExpression: 'attribute_exists(id)',
            ExpressionAttributeValues: { ':false': false, ':now': updatedAt }
          })
          .then(() => true)
          .catch(() => false)
      )
    );
    cleared += results.filter(Boolean).length;
  }

  return cleared;
}
