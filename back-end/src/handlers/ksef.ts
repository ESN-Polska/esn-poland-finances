import * as crypto from 'crypto';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { DynamoDB, HandledError, ResourceController } from 'idea-aws';
import { AppPermission, Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import {
  getAuthenticatedUser,
  getNormalizedHttpMethod,
  hasFinancesWriteAccess,
  loadConfigurationsAndApplyPermissions
} from '../services/controllerAuth';
import { KsefRateLimitError } from '../services/ksefClient';
import {
  acquireKsefSyncLock,
  deleteKsefCredentials,
  formatSafeKsefErrorMessage,
  getKsefCredentialsMetadata,
  getKsefModuleConfig,
  getKsefSyncState,
  importSingleKsefInvoice,
  KsefCredentialsAlreadyExistError,
  KsefSyncAlreadyInProgressError,
  releaseKsefSyncLockOnFailure,
  runKsefSync,
  saveKsefCredentials,
  saveKsefModuleConfig,
  testKsefAuthentication,
  validateKsefSyncPreflight
} from '../services/ksefSyncService';
import { writeAuditLog } from '../services/auditLogService';

const DDB_TABLES = {
  configurations: process.env.DDB_TABLE_configurations
};
const KSEF_SYNC_FUNCTION_NAME = process.env.KSEF_SYNC_FUNCTION_NAME || '';

const ddb = new DynamoDB();
const lambdaClient = new LambdaClient({});

export const handler = (ev: any, _: any, cb: any): Promise<void> => new KsefRC(ev, cb).handleRequest();

class KsefRC extends ResourceController {
  user: User | null = null;
  configurations!: Configurations;

  constructor(event: any, callback: any) {
    super(event, callback);
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    this.user = getAuthenticatedUser(this.event, status => {
      this.returnStatusCode = status;
    });
    this.configurations = await loadConfigurationsAndApplyPermissions(ddb, DDB_TABLES.configurations, this.user);

    const httpMethod = getNormalizedHttpMethod(this.httpMethod, this.event);
    const isReadMethod = httpMethod === 'GET';

    if (isReadMethod) {
      const canReadStatus =
        this.user.isAdministrator ||
        this.user.isManager ||
        this.user.isAuditor ||
        hasFinancesWriteAccess(this.user) ||
        this.user.hasPermission(AppPermission.FINANCES.VIEW_ALL) ||
        this.user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES);
      if (!canReadStatus) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - insufficient permissions to read KSeF status');
      }
      return;
    }

    // Hard block auditors on all KSeF mutations unless they hold explicit finances write access
    if (this.user.isAuditor && !hasFinancesWriteAccess(this.user)) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - auditor accounts cannot modify KSeF settings or credentials');
    }

    const canManage =
      hasFinancesWriteAccess(this.user) ||
      (!this.user.isAuditorOnly && this.user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES));

    if (!canManage) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - KSeF management requires finances or configurations.finances permissions');
    }
  }

  private getRawPath(): string {
    return (this.event as any)?.rawPath || (this.event as any)?.path || '';
  }

  protected async getResources(): Promise<any> {
    const rawPath = this.getRawPath();
    if (rawPath.endsWith('/ksef/status') || rawPath.endsWith('/status')) {
      const [credentials, syncState, ksefConfig] = await Promise.all([
        getKsefCredentialsMetadata(),
        getKsefSyncState(),
        getKsefModuleConfig()
      ]);
      return { credentials, syncState, ksefConfig };
    }

    this.returnStatusCode = 404;
    throw new HandledError('Unknown KSeF endpoint');
  }

  protected async putResources(): Promise<any> {
    const rawPath = this.getRawPath();
    if (rawPath.endsWith('/ksef/status') || rawPath.endsWith('/status')) {
      const incoming = this.body?.ksefConfig && typeof this.body.ksefConfig === 'object'
        ? this.body.ksefConfig
        : (this.body || {});
      try {
        const result = await saveKsefModuleConfig(incoming);
        await writeAuditLog(ddb, {
          level: 'INFO',
          category: 'KSEF',
          action: 'KSEF_CONFIG_UPDATED',
          summary: 'KSeF module configuration updated',
          actor: this.user,
          entityType: 'KSEF_CONFIG',
          entityId: 'ksef',
          event: this.event,
          logsConfig: this.configurations?.logsConfig
        });
        return { success: true, ...result };
      } catch (err: any) {
        this.returnStatusCode = 400;
        throw new HandledError(formatSafeKsefErrorMessage(err, 'Invalid KSeF configuration'));
      }
    }

    if (rawPath.endsWith('/ksef/credentials') || rawPath.endsWith('/credentials')) {
      const { certificatePem, privateKeyPem, passphrase, subjectIdentifierType } = this.body || {};
      if (!certificatePem || !privateKeyPem) {
        this.returnStatusCode = 400;
        throw new HandledError('Both certificatePem and privateKeyPem are required.');
      }

      try {
        const credentials = await saveKsefCredentials({
          certificatePem,
          privateKeyPem,
          passphrase,
          subjectIdentifierType
        });
        await writeAuditLog(ddb, {
          level: 'WARN',
          category: 'KSEF',
          action: 'KSEF_CREDENTIALS_UPDATED',
          summary: 'KSeF certificate/key credentials updated',
          actor: this.user,
          entityType: 'KSEF_CREDENTIALS',
          entityId: 'ksef',
          event: this.event,
          logsConfig: this.configurations?.logsConfig,
          metadata: { subjectIdentifierType }
        });
        return { success: true, credentials };
      } catch (err: any) {
        this.returnStatusCode = err instanceof KsefCredentialsAlreadyExistError ? 409 : 400;
        throw new HandledError(formatSafeKsefErrorMessage(err, 'Invalid KSeF certificate or private key'));
      }
    }

    this.returnStatusCode = 404;
    throw new HandledError('Unknown KSeF endpoint');
  }

  protected async postResources(): Promise<any> {
    const rawPath = this.getRawPath();

    if (rawPath.endsWith('/ksef/test') || rawPath.endsWith('/test')) {
      try {
        const result = await testKsefAuthentication();
        await writeAuditLog(ddb, {
          level: 'INFO',
          category: 'KSEF',
          action: 'KSEF_CONNECTION_TESTED',
          summary: 'KSeF authentication test succeeded',
          actor: this.user,
          event: this.event,
          logsConfig: this.configurations?.logsConfig
        });
        return result;
      } catch (err: any) {
        const safeMsg = formatSafeKsefErrorMessage(err, 'KSeF authentication test failed');
        await writeAuditLog(ddb, {
          level: 'ERROR',
          category: 'KSEF',
          action: 'KSEF_CONNECTION_TEST_FAILED',
          summary: `KSeF authentication test failed: ${safeMsg}`,
          actor: this.user,
          event: this.event,
          logsConfig: this.configurations?.logsConfig
        });
        this.returnStatusCode = err instanceof KsefRateLimitError ? 429 : 400;
        throw new HandledError(safeMsg);
      }
    }

    if (rawPath.endsWith('/ksef/invoice') || rawPath.endsWith('/invoice')) {
      const ksefNumber = String(this.body?.ksefNumber || '').trim();
      if (!ksefNumber) {
        this.returnStatusCode = 400;
        throw new HandledError('KSeF number is required.');
      }

      try {
        const result = await importSingleKsefInvoice(ksefNumber);
        await writeAuditLog(ddb, {
          level: 'INFO',
          category: 'KSEF',
          action: 'KSEF_INVOICE_FETCHED',
          summary: `KSeF invoice fetched (${ksefNumber})`,
          actor: this.user,
          entityType: 'KSEF_INVOICE',
          entityId: ksefNumber,
          entityLabel: ksefNumber,
          event: this.event,
          logsConfig: this.configurations?.logsConfig
        });
        return { success: true, ...result };
      } catch (err: any) {
        if (err instanceof HandledError) {
          throw err;
        }
        if (err instanceof KsefRateLimitError) {
          this.returnStatusCode = 429;
        } else if (err?.response?.status === 404) {
          this.returnStatusCode = 404;
        } else {
          this.returnStatusCode = 400;
        }
        console.error('Failed to fetch KSeF invoice:', ksefNumber, err?.message, err?.response?.status, err?.response?.data);
        const detail = formatSafeKsefErrorMessage(err, `Failed to fetch KSeF invoice ${ksefNumber}`);
        await writeAuditLog(ddb, {
          level: 'ERROR',
          category: 'KSEF',
          action: 'KSEF_INVOICE_FETCH_FAILED',
          summary: `Failed to fetch KSeF invoice ${ksefNumber}: ${detail}`,
          actor: this.user,
          entityType: 'KSEF_INVOICE',
          entityId: ksefNumber,
          entityLabel: ksefNumber,
          event: this.event,
          logsConfig: this.configurations?.logsConfig
        });
        throw new HandledError(detail);
      }
    }

    if (rawPath.endsWith('/ksef/sync') || rawPath.endsWith('/sync')) {
      const fromDate = this.body?.fromDate;
      const toDate = this.body?.toDate;
      const subjectTypes = Array.isArray(this.body?.subjectTypes) ? this.body.subjectTypes : undefined;

      try {
        await validateKsefSyncPreflight();
      } catch (preErr: any) {
        this.returnStatusCode = 400;
        throw new HandledError(formatSafeKsefErrorMessage(preErr, 'KSeF sync prerequisites not met'));
      }

      const runId = crypto.randomUUID();
      let lockState: any;
      try {
        lockState = await acquireKsefSyncLock({ trigger: 'MANUAL', runId });
      } catch (lockErr: any) {
        if (lockErr instanceof KsefSyncAlreadyInProgressError) {
          this.returnStatusCode = 202;
          return {
            success: true,
            accepted: true,
            started: false,
            alreadyRunning: true,
            syncState: await getKsefSyncState()
          };
        }
        this.returnStatusCode = 500;
        throw new HandledError(formatSafeKsefErrorMessage(lockErr, 'Failed to acquire KSeF sync lock'));
      }

      if (KSEF_SYNC_FUNCTION_NAME) {
        try {
          await lambdaClient.send(
            new InvokeCommand({
              FunctionName: KSEF_SYNC_FUNCTION_NAME,
              InvocationType: 'Event',
              Payload: Buffer.from(
                JSON.stringify({
                  ksefManualSync: true,
                  trigger: 'MANUAL',
                  runId,
                  lockAcquired: true,
                  fromDate,
                  toDate,
                  subjectTypes
                })
              )
            })
          );
          this.returnStatusCode = 202;
          return {
            success: true,
            accepted: true,
            started: true,
            runId,
            syncState: lockState
          };
        } catch (invokeErr: any) {
          const safeMsg = formatSafeKsefErrorMessage(invokeErr, 'Failed to start background KSeF sync');
          await releaseKsefSyncLockOnFailure(runId, safeMsg);
          this.returnStatusCode = 500;
          throw new HandledError(safeMsg);
        }
      }

      // Local/inline fallback when background Lambda function name is not set
      try {
        const summary = await runKsefSync({
          trigger: 'MANUAL',
          runId,
          lockAcquired: true,
          inline: true,
          fromDate,
          toDate,
          subjectTypes
        });
        return { success: true, summary };
      } catch (err: any) {
        this.returnStatusCode = err instanceof KsefRateLimitError ? 429 : 500;
        throw new HandledError(formatSafeKsefErrorMessage(err, 'KSeF sync failed'));
      }
    }

    this.returnStatusCode = 404;
    throw new HandledError('Unknown KSeF endpoint');
  }

  protected async deleteResources(): Promise<any> {
    const rawPath = this.getRawPath();
    if (rawPath.endsWith('/ksef/credentials') || rawPath.endsWith('/credentials')) {
      await deleteKsefCredentials();
      return { success: true };
    }

    this.returnStatusCode = 404;
    throw new HandledError('Unknown KSeF endpoint');
  }
}
