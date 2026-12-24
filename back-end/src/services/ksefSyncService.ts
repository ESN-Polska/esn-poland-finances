import * as crypto from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  DeleteParameterCommand,
  GetParameterCommand,
  PutParameterCommand,
  SSMClient
} from '@aws-sdk/client-ssm';
import { DynamoDB } from 'idea-aws';
import { DocumentRecord } from '../models/accounting-document.model';
import {
  cleanKsefModuleConfiguration,
  Configurations,
  DEFAULT_FINANCES_CONFIGURATIONS,
  DEFAULT_KSEF_CONFIGURATION,
  KsefEnvironment,
  KsefModuleConfiguration
} from '../models/configurations.model';
import { isValidPolishNip, normalizeNip } from '../models/nip.util';
import { KsefSyncRunSummary, KsefSyncStateRecord } from '../models/subledgers.model';
import {
  clearWarmKsefTokenCache,
  KsefApiClient,
  KsefBatchDeadlineError,
  KsefRateLimitError,
  KsefSubjectType
} from './ksefClient';
import { renderKsefInvoicePdfBuffer } from './ksefPdfRenderer';
import { mapKsefInvoiceToDocumentRecord, parseKsefInvoiceXml } from './ksefXmlParser';
import { recomputeDocumentPaymentState, syncDocumentRelations } from './financesSync';
import { resolveNbpEurRateBeforeDate, resolveNbpRateBeforeDate } from './nbpExchangeRate';
import { assertYearOpenForMutation } from './closedYearGuard';
import { invalidateBudgetExecutionCache } from './budgetExecutionCache';
import {
  KsefSubjectIdentifierType,
  ParsedKsefCertificateInfo,
  parseAndValidateKsefCredentials
} from './ksefXadesSigner';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || `${PROJECT}-media`;
const KSEF_KMS_KEY_ID = process.env.KSEF_KMS_KEY_ID || '';

const DDB_TABLES = {
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  transactions: process.env.DDB_TABLE_cashflow_transactions || `${PROJECT}-${STAGE}-cashflow_transactions`,
  subledgers: process.env.DDB_TABLE_financial_subledgers || `${PROJECT}-${STAGE}-financial_subledgers`,
  configurations: process.env.DDB_TABLE_configurations || `${PROJECT}-${STAGE}-configurations`
};

const SSM_PATHS = {
  certificate: `/${PROJECT}/${STAGE}/ksef/certificate_pem`,
  privateKey: `/${PROJECT}/${STAGE}/ksef/private_key_pem`,
  passphrase: `/${PROJECT}/${STAGE}/ksef/private_key_passphrase`,
  subjectIdentifierType: `/${PROJECT}/${STAGE}/ksef/subject_identifier_type`
};

const SYNC_STATE_ID = 'ksef_sync_state';
// Must exceed the 5-minute KSeF Lambda timeout so a crashed run releases its lock automatically.
const SYNC_LOCK_TTL_MS = 6 * 60 * 1000;

const ddb = new DynamoDB();
const ddbDoc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const ssmClient = new SSMClient({});
const s3Client = new S3Client({});

export interface KsefCredentialsMetadata {
  hasCertificate: boolean;
  hasPrivateKey: boolean;
  subjectIdentifierType: KsefSubjectIdentifierType;
  certificateInfo?: ParsedKsefCertificateInfo;
}

export interface KsefSyncOptions {
  trigger: 'SCHEDULE' | 'MANUAL';
  fromDate?: string;
  toDate?: string;
  subjectTypes?: KsefSubjectType[];
  runId?: string;
  lockAcquired?: boolean;
  inline?: boolean;
}

async function getSsmParameterOptional(name: string, withDecryption = true): Promise<string | null> {
  try {
    const res = await ssmClient.send(
      new GetParameterCommand({
        Name: name,
        WithDecryption: withDecryption
      })
    );
    return res.Parameter?.Value ?? null;
  } catch (err: any) {
    if (err?.name === 'ParameterNotFound' || String(err).includes('ParameterNotFound')) {
      return null;
    }
    throw err;
  }
}

async function putSsmSecret(name: string, value: string): Promise<void> {
  const byteLength = Buffer.byteLength(value, 'utf8');
  await ssmClient.send(
    new PutParameterCommand({
      Name: name,
      Value: value,
      Type: 'SecureString',
      Tier: byteLength > 4096 ? 'Advanced' : 'Standard',
      ...(KSEF_KMS_KEY_ID ? { KeyId: KSEF_KMS_KEY_ID } : {}),
      Overwrite: true
    })
  );
}

async function deleteSsmParameterIfExists(name: string): Promise<void> {
  try {
    await ssmClient.send(new DeleteParameterCommand({ Name: name }));
  } catch (err: any) {
    if (err?.name !== 'ParameterNotFound' && !String(err).includes('ParameterNotFound')) {
      throw err;
    }
  }
}

export class KsefCredentialsAlreadyExistError extends Error {
  constructor(message = 'KSeF credentials are already configured. Remove existing credentials before adding a new one.') {
    super(message);
    this.name = 'KsefCredentialsAlreadyExistError';
  }
}

export async function saveKsefCredentials(params: {
  certificatePem: string;
  privateKeyPem: string;
  passphrase?: string;
  subjectIdentifierType?: KsefSubjectIdentifierType;
}): Promise<KsefCredentialsMetadata> {
  const [existingCert, existingKey] = await Promise.all([
    getSsmParameterOptional(SSM_PATHS.certificate, false),
    getSsmParameterOptional(SSM_PATHS.privateKey, false)
  ]);

  if (existingCert || existingKey) {
    throw new KsefCredentialsAlreadyExistError();
  }

  const { certificatePem, info } = parseAndValidateKsefCredentials(
    params.certificatePem,
    params.privateKeyPem,
    params.passphrase
  );

  if (info.isExpired) {
    throw new Error(`X.509 certificate expired on ${info.validTo}. Please provide a valid non-expired certificate.`);
  }

  const normalizedKeyPem = String(params.privateKeyPem || '').replace(/\r\n/g, '\n').trim();
  const subjectIdentifierType: KsefSubjectIdentifierType =
    params.subjectIdentifierType === 'certificateFingerprint'
      ? 'certificateFingerprint'
      : 'certificateSubject';

  await putSsmSecret(SSM_PATHS.certificate, certificatePem);
  // Keep original private key PEM (retaining its passphrase encryption if provided)
  await putSsmSecret(SSM_PATHS.privateKey, normalizedKeyPem);
  if (params.passphrase) {
    await putSsmSecret(SSM_PATHS.passphrase, params.passphrase);
  } else {
    await deleteSsmParameterIfExists(SSM_PATHS.passphrase);
  }
  await ssmClient.send(
    new PutParameterCommand({
      Name: SSM_PATHS.subjectIdentifierType,
      Value: subjectIdentifierType,
      Type: 'String',
      Overwrite: true
    })
  );

  clearWarmKsefTokenCache();

  return {
    hasCertificate: true,
    hasPrivateKey: true,
    subjectIdentifierType,
    certificateInfo: info
  };
}

export async function deleteKsefCredentials(): Promise<void> {
  await Promise.all([
    deleteSsmParameterIfExists(SSM_PATHS.certificate),
    deleteSsmParameterIfExists(SSM_PATHS.privateKey),
    deleteSsmParameterIfExists(SSM_PATHS.passphrase),
    deleteSsmParameterIfExists(SSM_PATHS.subjectIdentifierType)
  ]);
  clearWarmKsefTokenCache();
}

export async function getKsefCredentialsMetadata(): Promise<KsefCredentialsMetadata> {
  const [certPem, keyPem, passphrase, subjectTypeRaw] = await Promise.all([
    getSsmParameterOptional(SSM_PATHS.certificate, true),
    getSsmParameterOptional(SSM_PATHS.privateKey, true),
    getSsmParameterOptional(SSM_PATHS.passphrase, true),
    getSsmParameterOptional(SSM_PATHS.subjectIdentifierType, false)
  ]);

  const subjectIdentifierType: KsefSubjectIdentifierType =
    subjectTypeRaw === 'certificateFingerprint' ? 'certificateFingerprint' : 'certificateSubject';

  if (!certPem || !keyPem) {
    return {
      hasCertificate: Boolean(certPem),
      hasPrivateKey: Boolean(keyPem),
      subjectIdentifierType
    };
  }

  try {
    const validated = parseAndValidateKsefCredentials(certPem, keyPem, passphrase || undefined);
    return {
      hasCertificate: true,
      hasPrivateKey: true,
      subjectIdentifierType,
      certificateInfo: validated.info
    };
  } catch {
    return {
      hasCertificate: Boolean(certPem),
      hasPrivateKey: Boolean(keyPem),
      subjectIdentifierType
    };
  }
}

export async function loadConfigurations(): Promise<Configurations> {
  const raw = await ddb
    .get({
      TableName: DDB_TABLES.configurations,
      Key: { PK: Configurations.PK }
    })
    .catch(() => null);
  return new Configurations(raw || {});
}

export class KsefSyncAlreadyInProgressError extends Error {
  constructor(message = 'KSeF synchronization is already in progress.') {
    super(message);
    this.name = 'KsefSyncAlreadyInProgressError';
  }
}

export async function getKsefModuleConfig(): Promise<KsefModuleConfiguration> {
  const configs = await loadConfigurations();
  return cleanKsefModuleConfiguration(configs.financesConfig?.ksefConfig);
}

/**
 * Validates and merges a KSeF module configuration update atomically into the
 * Configurations DynamoDB record without overwriting unrelated fields.
 */
export async function saveKsefModuleConfig(
  patch: Partial<KsefModuleConfiguration>
): Promise<{ ksefConfig: KsefModuleConfiguration; updatedAt: string }> {
  const maxAttempts = 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const raw = await ddb
      .get({
        TableName: DDB_TABLES.configurations,
        Key: { PK: Configurations.PK }
      })
      .catch(() => null);

    const existingUpdatedAt = raw?.updatedAt ? String(raw.updatedAt) : undefined;
    const currentKsef = raw?.financesConfig?.ksefConfig
      ? cleanKsefModuleConfiguration(raw.financesConfig.ksefConfig)
      : { ...DEFAULT_KSEF_CONFIGURATION };

    const nextKsef = cleanKsefModuleConfiguration({
      ...currentKsef,
      ...(patch || {})
    });

    if (nextKsef.esnPolandNip && !isValidPolishNip(nextKsef.esnPolandNip)) {
      throw new Error('Invalid fields: financesConfig.ksefConfig.esnPolandNip');
    }

    const newUpdatedAt = new Date().toISOString();

    try {
      if (!raw) {
        const fresh = new Configurations({
          PK: Configurations.PK,
          financesConfig: {
            ...DEFAULT_FINANCES_CONFIGURATIONS,
            ksefConfig: nextKsef
          },
          updatedAt: newUpdatedAt
        });
        await ddb.put({
          TableName: DDB_TABLES.configurations,
          Item: JSON.parse(JSON.stringify(fresh)),
          ConditionExpression: 'attribute_not_exists(PK)'
        });
      } else if (raw.financesConfig && typeof raw.financesConfig === 'object') {
        await ddbDoc.send(
          new UpdateCommand({
            TableName: DDB_TABLES.configurations,
            Key: { PK: Configurations.PK },
            UpdateExpression: 'SET financesConfig.ksefConfig = :ksef, updatedAt = :now',
            ConditionExpression: existingUpdatedAt ? '#u = :expectedUpdatedAt' : 'attribute_not_exists(#u)',
            ExpressionAttributeNames: { '#u': 'updatedAt' },
            ExpressionAttributeValues: {
              ':ksef': nextKsef,
              ':now': newUpdatedAt,
              ...(existingUpdatedAt ? { ':expectedUpdatedAt': existingUpdatedAt } : {})
            }
          })
        );
      } else {
        await ddbDoc.send(
          new UpdateCommand({
            TableName: DDB_TABLES.configurations,
            Key: { PK: Configurations.PK },
            UpdateExpression: 'SET financesConfig = :fc, updatedAt = :now',
            ConditionExpression: existingUpdatedAt ? '#u = :expectedUpdatedAt' : 'attribute_not_exists(#u)',
            ExpressionAttributeNames: { '#u': 'updatedAt' },
            ExpressionAttributeValues: {
              ':fc': {
                ...DEFAULT_FINANCES_CONFIGURATIONS,
                ksefConfig: nextKsef
              },
              ':now': newUpdatedAt,
              ...(existingUpdatedAt ? { ':expectedUpdatedAt': existingUpdatedAt } : {})
            }
          })
        );
      }

      return { ksefConfig: nextKsef, updatedAt: newUpdatedAt };
    } catch (err: any) {
      const isConflict =
        err?.name === 'ConditionalCheckFailedException' ||
        String(err).includes('ConditionalCheckFailed');
      if (isConflict && attempt + 1 < maxAttempts) {
        continue;
      }
      throw err;
    }
  }

  throw new Error('Failed to save KSeF configuration due to concurrent updates.');
}

export async function validateKsefSyncPreflight(): Promise<{
  enabled: boolean;
  environment: KsefEnvironment;
  nip: string;
}> {
  const configs = await loadConfigurations();
  const settings = getEffectiveSyncSettings(configs);
  if (!settings.enabled) {
    throw new Error('KSeF integration is disabled in Finances settings.');
  }
  if (!settings.nip) {
    throw new Error('ESN Poland NIP is not configured in Finances settings.');
  }
  await loadKsefAuthBundle();
  return {
    enabled: settings.enabled,
    environment: settings.environment,
    nip: settings.nip
  };
}

/**
 * Acquires a DynamoDB conditional-write lock on `ksef_sync_state` to prevent overlapping
 * EventBridge and manual KSeF runs. Automatically reclaims stale locks past `lockExpiresAt`.
 */
export async function acquireKsefSyncLock(params: {
  trigger: 'SCHEDULE' | 'MANUAL';
  runId: string;
}): Promise<KsefSyncStateRecord> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const lockExpiresAt = new Date(nowMs + SYNC_LOCK_TTL_MS).toISOString();

  try {
    const res = await ddbDoc.send(
      new UpdateCommand({
        TableName: DDB_TABLES.subledgers,
        Key: { id: SYNC_STATE_ID },
        UpdateExpression:
          'SET subledgerType = :st, #yr = :yr, isRunning = :true, activeRunId = :runId, activeTrigger = :trigger, runningSince = :now, lockExpiresAt = :exp, progressMessage = :msg, lastStatus = :running, updatedAt = :now',
        ConditionExpression:
          'attribute_not_exists(id) OR attribute_not_exists(isRunning) OR isRunning = :false OR lockExpiresAt < :now',
        ExpressionAttributeNames: { '#yr': 'year' },
        ExpressionAttributeValues: {
          ':st': 'ksef_sync',
          ':yr': 0,
          ':true': true,
          ':false': false,
          ':runId': params.runId,
          ':trigger': params.trigger,
          ':now': nowIso,
          ':exp': lockExpiresAt,
          ':msg': 'Authenticating with KSeF...',
          ':running': 'RUNNING'
        },
        ReturnValues: 'ALL_NEW'
      })
    );
    return (res.Attributes as KsefSyncStateRecord) || (await getKsefSyncState());
  } catch (err: any) {
    if (err?.name === 'ConditionalCheckFailedException' || String(err).includes('ConditionalCheckFailed')) {
      throw new KsefSyncAlreadyInProgressError();
    }
    throw err;
  }
}

export async function releaseKsefSyncLockOnFailure(runId: string, errorMessage: string): Promise<void> {
  const nowIso = new Date().toISOString();
  await ddbDoc
    .send(
      new UpdateCommand({
        TableName: DDB_TABLES.subledgers,
        Key: { id: SYNC_STATE_ID },
        UpdateExpression:
          'SET isRunning = :false, lastStatus = :errStatus, lastError = :msg, lastSyncAt = :now, updatedAt = :now REMOVE activeRunId, activeTrigger, runningSince, lockExpiresAt, progressMessage',
        ConditionExpression: 'activeRunId = :runId',
        ExpressionAttributeValues: {
          ':false': false,
          ':errStatus': 'ERROR',
          ':msg': errorMessage.slice(0, 1000),
          ':now': nowIso,
          ':runId': runId
        }
      })
    )
    .catch(() => {});
}

async function updateKsefSyncProgress(runId: string, progressMessage: string): Promise<void> {
  await ddbDoc
    .send(
      new UpdateCommand({
        TableName: DDB_TABLES.subledgers,
        Key: { id: SYNC_STATE_ID },
        UpdateExpression: 'SET progressMessage = :msg, updatedAt = :now',
        ConditionExpression: 'activeRunId = :runId AND isRunning = :true',
        ExpressionAttributeValues: {
          ':msg': progressMessage,
          ':now': new Date().toISOString(),
          ':runId': runId,
          ':true': true
        }
      })
    )
    .catch(() => {});
}

export async function getKsefSyncState(): Promise<KsefSyncStateRecord> {
  const existing = await ddb
    .get({
      TableName: DDB_TABLES.subledgers,
      Key: { id: SYNC_STATE_ID }
    })
    .catch(() => null);

  if (existing?.isRunning && existing?.lockExpiresAt && existing.lockExpiresAt < new Date().toISOString()) {
    return {
      ...existing,
      isRunning: false
    };
  }

  return (
    existing || {
      id: SYNC_STATE_ID,
      subledgerType: 'ksef_sync',
      year: 0,
      isRunning: false,
      recentRuns: []
    }
  );
}

async function saveKsefSyncState(state: KsefSyncStateRecord): Promise<void> {
  const latest = await ddb
    .get({
      TableName: DDB_TABLES.subledgers,
      Key: { id: SYNC_STATE_ID }
    })
    .catch(() => null);

  const mergedIgnored = Array.from(
    new Set(
      [...(state.ignoredKsefNumbers || []), ...(Array.isArray(latest?.ignoredKsefNumbers) ? latest.ignoredKsefNumbers : [])]
        .map((k) => String(k || '').trim())
        .filter(Boolean)
    )
  );

  const cleanState: any = {
    ...state,
    id: SYNC_STATE_ID,
    subledgerType: 'ksef_sync',
    year: 0,
    isRunning: false,
    ignoredKsefNumbers: mergedIgnored,
    updatedAt: new Date().toISOString()
  };
  delete cleanState.activeRunId;
  delete cleanState.activeTrigger;
  delete cleanState.runningSince;
  delete cleanState.lockExpiresAt;
  delete cleanState.progressMessage;

  await ddb.put({
    TableName: DDB_TABLES.subledgers,
    Item: cleanState
  });
}

export function buildNextIgnoredKsefNumbers(
  current: unknown,
  ksefNumber: string,
  action: 'ADD' | 'REMOVE'
): string[] {
  const clean = String(ksefNumber || '').trim();
  const list = Array.isArray(current)
    ? Array.from(new Set(current.map((x) => String(x || '').trim()).filter(Boolean)))
    : [];
  if (!clean) return list;
  if (action === 'ADD') {
    return list.includes(clean) ? list : [...list, clean];
  }
  return list.filter((x) => x !== clean);
}

export function isKsefNumberIgnored(ignoredList: unknown, ksefNumber: string): boolean {
  const clean = String(ksefNumber || '').trim();
  if (!clean || !Array.isArray(ignoredList)) return false;
  return ignoredList.some((x) => String(x || '').trim() === clean);
}

async function updateIgnoredKsefNumber(ksefNumber: string, action: 'ADD' | 'REMOVE'): Promise<void> {
  const clean = String(ksefNumber || '').trim();
  if (!clean) return;
  const existing = await ddb
    .get({
      TableName: DDB_TABLES.subledgers,
      Key: { id: SYNC_STATE_ID }
    })
    .catch(() => null);

  const current = Array.isArray(existing?.ignoredKsefNumbers) ? existing.ignoredKsefNumbers : [];
  const nextList = buildNextIgnoredKsefNumbers(current, clean, action);
  const unchanged =
    nextList.length === current.length && nextList.every((val, idx) => String(current[idx] || '').trim() === val);
  if (existing && unchanged) return;

  await ddbDoc.send(
    new UpdateCommand({
      TableName: DDB_TABLES.subledgers,
      Key: { id: SYNC_STATE_ID },
      UpdateExpression:
        'SET subledgerType = if_not_exists(subledgerType, :st), #yr = if_not_exists(#yr, :yr), ignoredKsefNumbers = :ignored, updatedAt = :now',
      ExpressionAttributeNames: { '#yr': 'year' },
      ExpressionAttributeValues: {
        ':st': 'ksef_sync',
        ':yr': 0,
        ':ignored': nextList,
        ':now': new Date().toISOString()
      }
    })
  );
}

export async function addIgnoredKsefNumber(ksefNumber: string): Promise<void> {
  await updateIgnoredKsefNumber(ksefNumber, 'ADD');
}

export async function removeIgnoredKsefNumber(ksefNumber: string): Promise<void> {
  await updateIgnoredKsefNumber(ksefNumber, 'REMOVE');
}

async function findExistingDocumentByKsefNumber(ksefNumber: string): Promise<DocumentRecord | null> {
  const byGsi: any[] = await ddb
    .query({
      TableName: DDB_TABLES.documents,
      IndexName: 'byKsefNumber',
      KeyConditionExpression: '#kn = :kn',
      ExpressionAttributeNames: { '#kn': 'ksefNumber' },
      ExpressionAttributeValues: { ':kn': ksefNumber }
    })
    .catch(() => []);

  if (Array.isArray(byGsi) && byGsi.length > 0) {
    return new DocumentRecord(byGsi[0]);
  }

  const deterministicId = `ksef_${ksefNumber.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const byId = await ddb
    .get({
      TableName: DDB_TABLES.documents,
      Key: { id: deterministicId }
    })
    .catch(() => null);

  return byId ? new DocumentRecord(byId) : null;
}

function getEffectiveSyncSettings(configs: Configurations): {
  enabled: boolean;
  environment: KsefEnvironment;
  nip: string;
  autoSyncEnabled: boolean;
  generatePdfOnSync: boolean;
  syncSubject3: boolean;
  initialSyncFromDate?: string;
} {
  const ksef = configs.financesConfig?.ksefConfig;
  return {
    enabled: Boolean(ksef?.enabled),
    environment: ksef?.environment || 'TEST',
    nip: normalizeNip(ksef?.esnPolandNip),
    autoSyncEnabled: Boolean(ksef?.autoSyncEnabled),
    generatePdfOnSync: ksef?.generatePdfOnSync !== false,
    syncSubject3: Boolean(ksef?.syncSubject3),
    initialSyncFromDate: ksef?.initialSyncFromDate
  };
}

const SUBJECT_WATERMARK_FIELDS: Record<
  KsefSubjectType,
  'lastWatermarkSubject1' | 'lastWatermarkSubject2' | 'lastWatermarkSubject3'
> = {
  Subject1: 'lastWatermarkSubject1',
  Subject2: 'lastWatermarkSubject2',
  Subject3: 'lastWatermarkSubject3'
};

export function resolveSyncSubjectTypes(
  syncSubject3: boolean,
  override?: KsefSubjectType[]
): KsefSubjectType[] {
  if (override?.length) {
    return override;
  }
  return syncSubject3 ? ['Subject1', 'Subject2', 'Subject3'] : ['Subject1', 'Subject2'];
}

async function loadKsefAuthBundle(): Promise<{
  certificatePem: string;
  privateKeyPem: string;
  passphrase?: string;
  subjectIdentifierType: KsefSubjectIdentifierType;
}> {
  const [certificatePem, privateKeyPem, passphrase, subjectRaw] = await Promise.all([
    getSsmParameterOptional(SSM_PATHS.certificate, true),
    getSsmParameterOptional(SSM_PATHS.privateKey, true),
    getSsmParameterOptional(SSM_PATHS.passphrase, true),
    getSsmParameterOptional(SSM_PATHS.subjectIdentifierType, false)
  ]);

  if (!certificatePem || !privateKeyPem) {
    throw new Error('KSeF certificate or private key is not configured.');
  }

  return {
    certificatePem,
    privateKeyPem,
    passphrase: passphrase || undefined,
    subjectIdentifierType:
      subjectRaw === 'certificateFingerprint' ? 'certificateFingerprint' : 'certificateSubject'
  };
}

export async function testKsefAuthentication(): Promise<{
  success: boolean;
  environment: KsefEnvironment;
  nip: string;
  accessTokenValidUntil?: string;
}> {
  const configs = await loadConfigurations();
  const settings = getEffectiveSyncSettings(configs);
  if (!settings.nip) {
    throw new Error('ESN Poland NIP is not configured in Finances KSeF settings.');
  }
  const creds = await loadKsefAuthBundle();
  const client = new KsefApiClient(settings.environment);
  const tokens = await client.authenticateWithCertificate({
    nip: settings.nip,
    ...creds
  });

  return {
    success: true,
    environment: settings.environment,
    nip: settings.nip,
    accessTokenValidUntil: tokens.accessTokenValidUntil
  };
}

export function computeKsefSyncWindowFrom(
  overrideFromDate: string | undefined,
  watermarkIso: string | undefined,
  initialSyncFromDate: string | undefined
): string {
  if (overrideFromDate) {
    const d = new Date(overrideFromDate);
    if (!isNaN(d.getTime())) return d.toISOString();
  }
  if (watermarkIso) {
    const ms = new Date(watermarkIso).getTime();
    if (!isNaN(ms)) {
      // 15-minute overlap safety window; duplicates are skipped via byKsefNumber
      return new Date(ms - 15 * 60 * 1000).toISOString();
    }
  }
  if (initialSyncFromDate) {
    const d = new Date(initialSyncFromDate);
    if (!isNaN(d.getTime())) return d.toISOString();
  }
  // Default: last 30 days
  return new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
}

export async function runKsefSync(options: KsefSyncOptions): Promise<KsefSyncRunSummary> {
  const configs = await loadConfigurations();
  const settings = getEffectiveSyncSettings(configs);
  const nowIso = new Date().toISOString();
  const runId = options.runId || crypto.randomUUID();

  if (options.trigger === 'SCHEDULE' && (!settings.enabled || !settings.autoSyncEnabled)) {
    return {
      runId,
      runAt: nowIso,
      trigger: options.trigger,
      status: 'SUCCESS',
      environment: settings.environment,
      fetchedCount: 0,
      createdCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      skippedReason: !settings.enabled ? 'DISABLED' : 'AUTO_SYNC_DISABLED'
    };
  }

  if (!settings.enabled) {
    if (options.lockAcquired) {
      await releaseKsefSyncLockOnFailure(runId, 'KSeF integration is disabled in Finances settings.');
    }
    throw new Error('KSeF integration is disabled in Finances settings.');
  }
  if (!settings.nip) {
    if (options.lockAcquired) {
      await releaseKsefSyncLockOnFailure(runId, 'ESN Poland NIP is not configured in Finances settings.');
    }
    throw new Error('ESN Poland NIP is not configured in Finances settings.');
  }

  if (!options.lockAcquired) {
    await acquireKsefSyncLock({ trigger: options.trigger, runId });
  }

  const syncState = await getKsefSyncState();
  const subjectTypes = resolveSyncSubjectTypes(settings.syncSubject3, options.subjectTypes);

  let fetchedCount = 0;
  let createdCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  let hasMore = false;
  let retryAfterSeconds: number | undefined;
  let partialReason = '';
  let anyWatermarkAdvanced = false;

  const isManual = options.trigger === 'MANUAL';
  const isInline = Boolean(options.inline);
  // Async worker (Fn_ksefSync) has a 5m timeout; fail fast on long 429s during MANUAL clicks
  // while letting scheduled runs wait through short 1-minute KSeF rate-limit windows.
  const maxRunMs = isInline ? 21000 : 240000;
  const maxRetryWaitMs = isInline ? 5000 : isManual ? 25000 : 65000;
  const deadlineMs = Date.now() + maxRunMs;
  let activeSubjectLabel: string = subjectTypes[0] || 'Subject1';

  const recordSyncOutcome = async (
    status: 'SUCCESS' | 'PARTIAL' | 'ERROR',
    summary: KsefSyncRunSummary,
    lastError: string,
    swallowSaveError: boolean
  ): Promise<void> => {
    syncState.lastSyncAt = nowIso;
    syncState.lastStatus = status;
    syncState.lastError = lastError;
    syncState.recentRuns = [summary, ...(syncState.recentRuns || [])].slice(0, 10);
    if (swallowSaveError) {
      await saveKsefSyncState(syncState).catch(() => {});
    } else {
      await saveKsefSyncState(syncState);
    }
  };

  const invalidatedYears = new Set<number>();

  try {
    const creds = await loadKsefAuthBundle();
    const client = new KsefApiClient(settings.environment, {
      maxRetryWaitMs,
      deadlineMs,
      onRateLimitWait: async ({ retryAfterSeconds: waitSec }) => {
        await updateKsefSyncProgress(
          runId,
          `${activeSubjectLabel}: KSeF limit (${waitSec}s wait, ${createdCount} new, ${skippedCount} existing)`
        );
      }
    });
    const { accessToken } = await client.authenticateWithCertificate({
      nip: settings.nip,
      ...creds
    });

    const toIso = options.toDate ? new Date(options.toDate).toISOString() : nowIso;

    subjectLoop: for (const subjectType of subjectTypes) {
      if (Date.now() >= deadlineMs) {
        hasMore = true;
        partialReason = 'Batch time limit reached; remaining invoices will continue on next sync.';
        break;
      }

      activeSubjectLabel = subjectType;
      const watermarkField = SUBJECT_WATERMARK_FIELDS[subjectType];
      const watermark = syncState[watermarkField];
      // Both MANUAL and SCHEDULE sync incrementally from the saved watermark;
      // initialSyncFromDate is only consulted on the very first run before a watermark exists.
      const fromIso = computeKsefSyncWindowFrom(options.fromDate, watermark, settings.initialSyncFromDate);

      await updateKsefSyncProgress(
        runId,
        `${subjectType}: querying from ${fromIso.slice(0, 10)} (${createdCount} new, ${skippedCount} existing)`
      );

      const advanceSubjectWatermark = (candidateIso?: string) => {
        if (!candidateIso) return;
        if (
          !options.fromDate &&
          !options.toDate &&
          (!syncState[watermarkField] || candidateIso > syncState[watermarkField]!)
        ) {
          syncState[watermarkField] = candidateIso;
          anyWatermarkAdvanced = true;
        }
      };

      const lookupBatchSize = 15;
      try {
        for await (const page of client.iterateInvoicesMetadata({
          accessToken,
          subjectType,
          fromIso,
          toIso,
          dateType: 'PermanentStorage'
        })) {
          if (page.invoices.length > 0 || page.pageOffset > 0) {
            await updateKsefSyncProgress(
              runId,
              `${subjectType}: checking ${page.windowStartIso.slice(0, 10)} (${createdCount} new, ${skippedCount} existing)`
            );
          }

          for (let offset = 0; offset < page.invoices.length; offset += lookupBatchSize) {
            const batch = page.invoices.slice(offset, offset + lookupBatchSize);
            const existingDocs = await Promise.all(
              batch.map((item) =>
                isKsefNumberIgnored(syncState.ignoredKsefNumbers, item.ksefNumber)
                  ? Promise.resolve(null)
                  : findExistingDocumentByKsefNumber(item.ksefNumber)
              )
            );

            for (let idx = 0; idx < batch.length; idx++) {
              if (Date.now() >= deadlineMs) {
                hasMore = true;
                partialReason = 'Batch time limit reached; remaining invoices will continue on next sync.';
                break subjectLoop;
              }

              const meta = batch[idx];
              const existing = existingDocs[idx];
              fetchedCount += 1;

              if (isKsefNumberIgnored(syncState.ignoredKsefNumbers, meta.ksefNumber)) {
                skippedCount += 1;
                advanceSubjectWatermark(meta.permanentStorageDate);
                continue;
              }

              const alreadyHasKsefFiles =
                Boolean(existing?.ksefSyncedAt) &&
                Boolean(existing?.ksefXmlS3Key) &&
                (!settings.generatePdfOnSync ||
                  Boolean(existing?.attachments?.some((a) => (a.contentType || '').includes('pdf'))));

              if (alreadyHasKsefFiles) {
                if (existing && !existing.ksefSettlementChecked && !configs?.isYearClosed?.(existing.year)) {
                  const hydrated = await hydrateLegacyKsefDocumentFromS3(existing, {
                    configurations: configs
                  }).catch(() => null);
                  if (hydrated?.updated) {
                    updatedCount += 1;
                  } else {
                    skippedCount += 1;
                  }
                } else {
                  skippedCount += 1;
                }
                advanceSubjectWatermark(meta.permanentStorageDate);
                continue;
              }

              let rawXml: string;
              try {
                rawXml = await client.downloadInvoiceXml(accessToken, meta.ksefNumber);
              } catch (dlErr: any) {
                if (dlErr instanceof KsefRateLimitError) {
                  hasMore = true;
                  retryAfterSeconds = dlErr.retryAfterSeconds;
                  partialReason = dlErr.message;
                  if (createdCount + updatedCount + skippedCount === 0 && !anyWatermarkAdvanced) {
                    throw dlErr;
                  }
                  break subjectLoop;
                }
                throw dlErr;
              }
              await processAndSaveKsefInvoiceXml({
                ksefNumber: meta.ksefNumber,
                rawXml,
                existing,
                settings,
                subjectHint: subjectType,
                ksefAcquisitionDate: meta.invoicingDate || meta.permanentStorageDate,
                configs,
                invalidatedYearsCollector: invalidatedYears
              });

              if (existing) {
                updatedCount += 1;
              } else {
                createdCount += 1;
              }

              if ((createdCount + updatedCount) % 5 === 0) {
                await updateKsefSyncProgress(
                  runId,
                  `${subjectType}: synced ${createdCount + updatedCount} (${skippedCount} existing)`
                );
              }

              advanceSubjectWatermark(meta.permanentStorageDate);
            }
          }

          if (page.windowCompleted) {
            advanceSubjectWatermark(page.windowEndIso);
          }
        }
      } catch (iterErr: any) {
        if (iterErr instanceof KsefBatchDeadlineError) {
          hasMore = true;
          partialReason = 'Batch time limit reached; remaining invoices will continue on next sync.';
          break subjectLoop;
        }
        if (iterErr instanceof KsefRateLimitError) {
          if (createdCount + updatedCount + skippedCount > 0 || anyWatermarkAdvanced) {
            hasMore = true;
            retryAfterSeconds = iterErr.retryAfterSeconds;
            partialReason = iterErr.message;
            break subjectLoop;
          }
        }
        throw iterErr;
      }

      advanceSubjectWatermark(toIso);
    }

    const finalStatus: 'SUCCESS' | 'PARTIAL' = hasMore ? 'PARTIAL' : 'SUCCESS';
    const summary: KsefSyncRunSummary = {
      runId,
      runAt: nowIso,
      trigger: options.trigger,
      status: finalStatus,
      environment: settings.environment,
      fetchedCount,
      createdCount,
      updatedCount,
      skippedCount,
      ...(hasMore ? { hasMore: true, retryAfterSeconds, error: partialReason.slice(0, 500) } : {})
    };

    await recordSyncOutcome(finalStatus, summary, hasMore ? partialReason.slice(0, 500) : '', false);
    return summary;
  } catch (err: any) {
    if (err instanceof KsefRateLimitError && (createdCount + updatedCount + skippedCount > 0 || anyWatermarkAdvanced)) {
      const summary: KsefSyncRunSummary = {
        runId,
        runAt: nowIso,
        trigger: options.trigger,
        status: 'PARTIAL',
        environment: settings.environment,
        fetchedCount,
        createdCount,
        updatedCount,
        skippedCount,
        hasMore: true,
        retryAfterSeconds: err.retryAfterSeconds,
        error: err.message.slice(0, 500)
      };
      await recordSyncOutcome('PARTIAL', summary, summary.error || '', true);
      return summary;
    }

    console.error('KSeF sync failed:', err?.message, err?.response?.status, err?.response?.data);
    const message = formatSafeKsefErrorMessage(err, 'KSeF sync failed');

    const summary: KsefSyncRunSummary = {
      runId,
      runAt: nowIso,
      trigger: options.trigger,
      status: 'ERROR',
      environment: settings.environment,
      fetchedCount,
      createdCount,
      updatedCount,
      skippedCount,
      error: message.slice(0, 500)
    };

    await recordSyncOutcome('ERROR', summary, summary.error || '', true);

    if (err instanceof KsefRateLimitError) {
      throw err;
    }
    throw new Error(message);
  } finally {
    if (invalidatedYears.size > 0) {
      await invalidateBudgetExecutionCache(ddb, DDB_TABLES, Array.from(invalidatedYears)).catch(() => null);
    }
  }
}

function stripHtmlAndBound(raw: string, maxLen: number): string {
  const stripped = String(raw || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped.length <= maxLen) return stripped;
  return `${stripped.slice(0, Math.max(0, maxLen - 3))}...`;
}

export function formatSafeKsefErrorMessage(err: any, fallback = 'KSeF request failed'): string {
  const baseMessage = stripHtmlAndBound(err?.message || '', 250);
  const data = err?.response?.data;
  let detail = '';

  if (typeof data === 'string') {
    detail = stripHtmlAndBound(data, 250);
  } else if (data && typeof data === 'object') {
    const exceptionDetails = Array.isArray(data?.exception?.exceptionDetailList)
      ? data.exception.exceptionDetailList
          .map((d: any) => d?.exceptionDescription || d?.description || d?.message || d?.exceptionCode)
          .filter(Boolean)
          .join('; ')
      : '';
    const candidate =
      exceptionDetails ||
      data?.status?.description ||
      data?.message ||
      data?.detail ||
      data?.title ||
      data?.error ||
      JSON.stringify(data);
    detail = stripHtmlAndBound(String(candidate || ''), 250);
  }

  if (baseMessage && detail && !baseMessage.includes(detail)) {
    return stripHtmlAndBound(`${baseMessage}: ${detail}`, 400);
  }
  return baseMessage || detail || fallback;
}

async function processAndSaveKsefInvoiceXml(params: {
  ksefNumber: string;
  rawXml: string;
  existing: DocumentRecord | null;
  settings: ReturnType<typeof getEffectiveSyncSettings>;
  subjectHint?: KsefSubjectType;
  ksefAcquisitionDate?: string;
  configs?: Configurations;
  invalidatedYearsCollector?: Set<number>;
}): Promise<DocumentRecord> {
  const parsed = parseKsefInvoiceXml(params.rawXml, params.ksefNumber);
  const docYear = parseInt(parsed.issuedOn.substring(0, 4), 10) || new Date().getFullYear();
  if (params.configs) {
    assertYearOpenForMutation(params.configs, params.existing?.year ?? docYear);
  }
  const safeKsef = params.ksefNumber.replace(/[^a-zA-Z0-9_-]/g, '_');

  const xmlS3Key = `documents/${STAGE}/ksef/${docYear}/${safeKsef}.xml`;
  const xmlBuffer = Buffer.from(params.rawXml, 'utf-8');
  await s3Client.send(
    new PutObjectCommand({
      Bucket: S3_BUCKET_MEDIA,
      Key: xmlS3Key,
      Body: xmlBuffer,
      ContentType: 'application/xml; charset=utf-8'
    })
  );

  const xmlAttachment = {
    fileId: `ksef_xml_${safeKsef}`,
    fileName: `${parsed.invoiceNumber.replace(/[^a-zA-Z0-9_-]/g, '_') || safeKsef}.xml`,
    fileSize: xmlBuffer.byteLength,
    contentType: 'application/xml',
    s3Key: xmlS3Key,
    uploadedAt: new Date().toISOString()
  };

  let pdfAttachment:
    | {
        fileId: string;
        fileName: string;
        fileSize: number;
        contentType: string;
        s3Key: string;
        uploadedAt: string;
      }
    | undefined;

  if (params.settings.generatePdfOnSync) {
    try {
      const pdfBuffer = await renderKsefInvoicePdfBuffer({
        rawXml: xmlBuffer,
        parsed,
        environment: params.settings.environment,
        ksefAcquisitionDate: params.ksefAcquisitionDate
      });
      const pdfS3Key = `documents/${STAGE}/ksef/${docYear}/${safeKsef}.pdf`;
      await s3Client.send(
        new PutObjectCommand({
          Bucket: S3_BUCKET_MEDIA,
          Key: pdfS3Key,
          Body: pdfBuffer,
          ContentType: 'application/pdf'
        })
      );
      pdfAttachment = {
        fileId: `ksef_pdf_${safeKsef}`,
        fileName: `${parsed.invoiceNumber.replace(/[^a-zA-Z0-9_-]/g, '_') || safeKsef}.pdf`,
        fileSize: pdfBuffer.byteLength,
        contentType: 'application/pdf',
        s3Key: pdfS3Key,
        uploadedAt: new Date().toISOString()
      };
    } catch (pdfErr) {
      console.error(`Failed to render PDF for KSeF invoice ${params.ksefNumber}`, pdfErr);
    }
  }

  const record = mapKsefInvoiceToDocumentRecord({
    parsed,
    esnPolandNip: params.settings.nip,
    subjectHint: params.subjectHint,
    existing: params.existing,
    xmlS3Key,
    pdfAttachment,
    xmlAttachment
  });

  if (record.originalCurrency && (!record.exchangeRate || !record.exchangeDate)) {
    const baseDate = (record.saleDate || record.issuedOn || '').substring(0, 10);
    if (baseDate) {
      const nbp = await resolveNbpRateBeforeDate(record.originalCurrency, baseDate);
      if (nbp && nbp.rate > 0) {
        record.exchangeRate = nbp.rate;
        record.exchangeDate = nbp.date;
        if (record.originalGrossAmount !== undefined) {
          record.grossAmount = Math.round(record.originalGrossAmount * nbp.rate * 100) / 100;
          record.vatAmount = Math.round((record.originalVatAmount || 0) * nbp.rate * 100) / 100;
          record.netAmount = Math.round((record.grossAmount - record.vatAmount) * 100) / 100;
        }
      }
    }
  } else if ((record.currency || 'PLN').toUpperCase() === 'EUR' && (!record.exchangeRate || !record.exchangeDate)) {
    const baseDate = (record.saleDate || record.issuedOn || '').substring(0, 10);
    if (baseDate) {
      const nbp = await resolveNbpEurRateBeforeDate(baseDate);
      if (nbp) {
        record.exchangeRate = nbp.rate;
        record.exchangeDate = nbp.date;
      }
    }
  }

  if (params.existing && Math.abs((record.grossAmount || 0) - (params.existing.grossAmount || 0)) > 0.01) {
    recomputeDocumentPaymentState(record);
  }

  await ddb.put({
    TableName: DDB_TABLES.documents,
    Item: JSON.parse(JSON.stringify(record))
  });
  const recordAffectedYears = [record.year - 1, record.year, record.year + 1];
  if (params.invalidatedYearsCollector) {
    for (const yr of recordAffectedYears) params.invalidatedYearsCollector.add(yr);
  } else {
    await invalidateBudgetExecutionCache(ddb, DDB_TABLES, recordAffectedYears);
  }

  const isKsefCorrection = String(record.ksefInvoiceType || '').toUpperCase().startsWith('KOR');
  if (
    isKsefCorrection &&
    (record.documentRelations || []).length === 0 &&
    ((record.ksefCorrectedKsefNumbers?.length || 0) > 0 || (record.ksefCorrectedInvoiceNumbers?.length || 0) > 0) &&
    !params.configs?.isYearClosed?.(record.year)
  ) {
    try {
      const targetDocs = await findCorrectionTargetsForKsefRecord(record);
      const validTargets = targetDocs.filter(
        (t) =>
          t.id !== record.id &&
          t.status !== 'CANCELLED' &&
          t.status !== 'DRAFT' &&
          !params.configs?.isYearClosed?.(t.year)
      );
      if (validTargets.length > 0) {
        for (const target of validTargets) {
          record.documentRelations.push({
            relationId: `rel_ksef_${target.id}`,
            role: 'CORRECTION_OF',
            targetDocId: target.id,
            targetInvoiceNumber: target.invoiceNumber || target.ksefNumber || target.id,
            targetKsefNumber: target.ksefNumber || '',
            targetYear: target.year,
            targetIssuedOn: target.issuedOn || '',
            targetGrossAmount: Number(target.grossAmount) || 0,
            affectsPayableBalance: true
          });
        }
        await syncDocumentRelations(ddb, DDB_TABLES, params.existing, record, {
          configurations: params.configs
        });
        const targetAffectedYears = validTargets.flatMap((t) => [t.year - 1, t.year, t.year + 1]);
        if (params.invalidatedYearsCollector) {
          for (const yr of targetAffectedYears) params.invalidatedYearsCollector.add(yr);
        } else {
          await invalidateBudgetExecutionCache(ddb, DDB_TABLES, targetAffectedYears);
        }
      }
    } catch (relErr) {
      console.warn(`Auto-linking KSeF correction ${record.ksefNumber} failed:`, relErr);
    }
  }

  return record;
}

async function findCorrectionTargetsForKsefRecord(record: DocumentRecord): Promise<DocumentRecord[]> {
  const matchedById = new Map<string, DocumentRecord>();

  for (const targetKsef of record.ksefCorrectedKsefNumbers || []) {
    const hit = await findExistingDocumentByKsefNumber(targetKsef).catch(() => null);
    if (hit && hit.id !== record.id) {
      matchedById.set(hit.id, hit);
    }
  }

  const unresolvedInvNums = (record.ksefCorrectedInvoiceNumbers || []).filter(
    (invNum) =>
      !Array.from(matchedById.values()).some(
        (m) => (m.invoiceNumber || '').trim().toLowerCase() === invNum.trim().toLowerCase()
      )
  );

  if (unresolvedInvNums.length > 0) {
    const yearsToSearch = Array.from(new Set([record.year, record.year - 1].filter((y) => y > 1990)));
    const yearLists = await Promise.all(
      yearsToSearch.map((yr) =>
        ddb
          .query({
            TableName: DDB_TABLES.documents,
            IndexName: 'byYear',
            KeyConditionExpression: '#yr = :year',
            ExpressionAttributeNames: { '#yr': 'year' },
            ExpressionAttributeValues: { ':year': yr }
          })
          .catch(() => [])
      )
    );
    const partyNip = record.documentType === 'REVENUE' ? record.issuedToTaxId : record.issuedByTaxId;
    for (const rawList of yearLists) {
      for (const rawD of rawList || []) {
        const d = new DocumentRecord(rawD);
        if (!d.id || d.id === record.id || d.documentType !== record.documentType) continue;
        const dInv = (d.invoiceNumber || '').trim().toLowerCase();
        if (!unresolvedInvNums.some((n) => n.trim().toLowerCase() === dInv)) continue;
        const dNip = d.documentType === 'REVENUE' ? d.issuedToTaxId : d.issuedByTaxId;
        if (partyNip && dNip && partyNip !== dNip) continue;
        matchedById.set(d.id, d);
      }
    }
  }

  return Array.from(matchedById.values());
}

/**
 * Fetches and imports/refreshes a single invoice directly from KSeF by `ksefNumber`,
 * automatically removing it from `ignoredKsefNumbers` while leaving sync watermarks intact.
 */
export async function importSingleKsefInvoice(ksefNumberInput: string): Promise<{
  document: DocumentRecord;
  created: boolean;
}> {
  const ksefNumber = String(ksefNumberInput || '').trim();
  if (!ksefNumber) {
    throw new Error('KSeF number is required.');
  }

  const configs = await loadConfigurations();
  const settings = getEffectiveSyncSettings(configs);
  if (!settings.enabled) {
    throw new Error('KSeF integration is disabled in Finances settings.');
  }
  if (!settings.nip) {
    throw new Error('ESN Poland NIP is not configured in Finances settings.');
  }

  const creds = await loadKsefAuthBundle();
  const client = new KsefApiClient(settings.environment, {
    maxRetryWaitMs: 5000,
    deadlineMs: Date.now() + 21000
  });
  const { accessToken } = await client.authenticateWithCertificate({
    nip: settings.nip,
    ...creds
  });

  const [rawXml, existing] = await Promise.all([
    client.downloadInvoiceXml(accessToken, ksefNumber),
    findExistingDocumentByKsefNumber(ksefNumber)
  ]);

  const record = await processAndSaveKsefInvoiceXml({
    ksefNumber,
    rawXml,
    existing,
    settings,
    configs
  });

  await removeIgnoredKsefNumber(ksefNumber);

  return {
    document: record,
    created: !existing
  };
}

/**
 * Lazily hydrates missing KSeF XML metadata (DaneFaKorygowanej refs and Rozliczenie settlement charges/deposits)
 * from the already-stored S3 XML file for open-year documents, persisting `ksefSettlementChecked = true`
 * so S3 is consulted at most once per legacy document.
 */
export async function hydrateLegacyKsefDocumentFromS3(
  doc: DocumentRecord,
  options?: { configurations?: Configurations; forceRefresh?: boolean }
): Promise<{ record: DocumentRecord; updated: boolean }> {
  if (!doc || !doc.ksefXmlS3Key) {
    return { record: doc, updated: false };
  }
  if (options?.configurations?.isYearClosed?.(doc.year)) {
    return { record: doc, updated: false };
  }

  const force = Boolean(options?.forceRefresh);
  const isKorDoc = String(doc.ksefInvoiceType || '').toUpperCase().startsWith('KOR');
  const missingCorrRefs =
    isKorDoc &&
    (doc.ksefCorrectedKsefNumbers?.length || 0) === 0 &&
    (doc.ksefCorrectedInvoiceNumbers?.length || 0) === 0;
  const needsSettlementCheck = !doc.ksefSettlementChecked;

  if (!force && !needsSettlementCheck && !missingCorrRefs) {
    return { record: doc, updated: false };
  }

  const s3Res = await s3Client.send(
    new GetObjectCommand({ Bucket: S3_BUCKET_MEDIA, Key: doc.ksefXmlS3Key })
  );
  const xmlStr = await s3Res.Body?.transformToString('utf-8');
  if (!xmlStr) {
    return { record: doc, updated: false };
  }

  const parsed = parseKsefInvoiceXml(xmlStr, doc.ksefNumber || doc.invoiceNumber || doc.id);
  const beforeDoc = new DocumentRecord(doc);
  let changed = false;

  if (
    (parsed.correctedInvoiceNumbers?.length || parsed.correctedKsefNumbers?.length) &&
    (force ||
      (doc.ksefCorrectedInvoiceNumbers?.length || 0) === 0 ||
      (doc.ksefCorrectedKsefNumbers?.length || 0) === 0)
  ) {
    doc.ksefCorrectedInvoiceNumbers = parsed.correctedInvoiceNumbers || [];
    doc.ksefCorrectedKsefNumbers = parsed.correctedKsefNumbers || [];
    changed = true;
  }

  let amountsUpdated = false;
  if (needsSettlementCheck || force) {
    if (!doc.ksefSettlementChecked) {
      doc.ksefSettlementChecked = true;
      changed = true;
    }

    if (parsed.additionalChargesAmount !== 0 || force) {
      const canOverwriteAmounts =
        force ||
        (!doc.originalCurrency &&
          Math.abs((doc.grossAmount || 0) - parsed.invoiceSubtotalGrossAmount) <= 0.02);

      if (
        force ||
        (doc.settlementCharges?.length || 0) === 0
      ) {
        doc.settlementCharges = parsed.settlementCharges;
        doc.additionalChargesAmount = parsed.additionalChargesAmount;
        doc.invoiceSubtotalGrossAmount =
          parsed.additionalChargesAmount !== 0 ? parsed.invoiceSubtotalGrossAmount : undefined;
        changed = true;
      }

      let lockedBySettledGrant = false;
      const docGrantIds = Array.from(
        new Set((doc.grantAllocations || []).map((a) => a?.grantId).filter(Boolean))
      );
      if (docGrantIds.length > 0) {
        const linkedGrants = await Promise.all(
          docGrantIds.map((gid) =>
            ddb.get({ TableName: DDB_TABLES.subledgers, Key: { id: gid } }).catch(() => null)
          )
        );
        lockedBySettledGrant = linkedGrants.some((g: any) => g && g.status === 'SETTLED');
      }

      if (canOverwriteAmounts && !doc.originalCurrency && !lockedBySettledGrant) {
        if (
          Math.abs((doc.grossAmount || 0) - parsed.grossAmount) > 0.01 ||
          Math.abs((doc.netAmount || 0) - parsed.netAmount) > 0.01 ||
          Math.abs((doc.vatAmount || 0) - parsed.vatAmount) > 0.01
        ) {
          doc.grossAmount = parsed.grossAmount;
          doc.vatAmount = parsed.vatAmount;
          doc.netAmount = parsed.netAmount;
          doc.invoiceSubtotalGrossAmount =
            parsed.additionalChargesAmount !== 0 ? parsed.invoiceSubtotalGrossAmount : undefined;
          amountsUpdated = true;
          changed = true;
        }
      }
    }
  }

  if (amountsUpdated) {
    recomputeDocumentPaymentState(doc);
  }

  if (changed) {
    doc.updatedAt = new Date().toISOString();
    await ddb
      .put({
        TableName: DDB_TABLES.documents,
        Item: JSON.parse(JSON.stringify(doc))
      })
      .catch(() => {});

    if (amountsUpdated && doc.correctionGroupId && (doc.correctionGroupMembers?.length || 0) > 1) {
      await syncDocumentRelations(ddb, DDB_TABLES, beforeDoc, doc, {
        configurations: options?.configurations
      }).catch(() => {});
    }
  }

  return { record: doc, updated: changed };
}
