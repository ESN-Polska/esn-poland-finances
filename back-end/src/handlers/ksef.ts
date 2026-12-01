import { DynamoDB, HandledError, ResourceController } from 'idea-aws';
import { AppPermission, Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import { KsefRateLimitError } from '../services/ksefClient';
import {
  deleteKsefCredentials,
  getKsefCredentialsMetadata,
  getKsefSyncState,
  KsefCredentialsAlreadyExistError,
  runKsefSync,
  saveKsefCredentials,
  testKsefAuthentication
} from '../services/ksefSyncService';

const DDB_TABLES = {
  configurations: process.env.DDB_TABLE_configurations
};

const ddb = new DynamoDB();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new KsefRC(ev, cb).handleRequest();

class KsefRC extends ResourceController {
  user: User | null = null;
  configurations!: Configurations;

  constructor(event: any, callback: any) {
    super(event, callback);
  }

  private getAuthenticatedUser(): User {
    const userRaw = (this.event as any)?.requestContext?.authorizer?.lambda?.user || (this.event as any)?.user;
    if (!userRaw) {
      this.returnStatusCode = 401;
      throw new HandledError('Unauthorized');
    }
    return new User(userRaw);
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    this.user = this.getAuthenticatedUser();

    if (DDB_TABLES.configurations) {
      const configsData = await ddb
        .get({
          TableName: DDB_TABLES.configurations,
          Key: { PK: Configurations.PK }
        })
        .catch(() => null);
      this.configurations = new Configurations(configsData || {});
      User.applyConfigurationPermissions(this.user, this.configurations);
    } else {
      this.configurations = new Configurations();
    }

    const canManage =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT) ||
      this.user.hasPermission(AppPermission.CONFIGURATIONS.FINANCES);

    if (!canManage) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - KSeF management requires finances or configurations permissions');
    }
  }

  private getRawPath(): string {
    return (this.event as any)?.rawPath || (this.event as any)?.path || '';
  }

  protected async getResources(): Promise<any> {
    const rawPath = this.getRawPath();
    if (rawPath.endsWith('/ksef/status') || rawPath.endsWith('/status')) {
      const [credentials, syncState] = await Promise.all([
        getKsefCredentialsMetadata(),
        getKsefSyncState()
      ]);
      return { credentials, syncState };
    }

    this.returnStatusCode = 404;
    throw new HandledError('Unknown KSeF endpoint');
  }

  protected async putResources(): Promise<any> {
    const rawPath = this.getRawPath();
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
        return { success: true, credentials };
      } catch (err: any) {
        this.returnStatusCode = err instanceof KsefCredentialsAlreadyExistError ? 409 : 400;
        throw new HandledError(err?.message || 'Invalid KSeF certificate or private key');
      }
    }

    this.returnStatusCode = 404;
    throw new HandledError('Unknown KSeF endpoint');
  }

  protected async postResources(): Promise<any> {
    const rawPath = this.getRawPath();

    if (rawPath.endsWith('/ksef/test') || rawPath.endsWith('/test')) {
      try {
        return await testKsefAuthentication();
      } catch (err: any) {
        this.returnStatusCode = err instanceof KsefRateLimitError ? 429 : 400;
        throw new HandledError(err?.message || 'KSeF authentication test failed');
      }
    }

    if (rawPath.endsWith('/ksef/sync') || rawPath.endsWith('/sync')) {
      try {
        const summary = await runKsefSync({
          trigger: 'MANUAL',
          fromDate: this.body?.fromDate,
          toDate: this.body?.toDate,
          subjectTypes: Array.isArray(this.body?.subjectTypes) ? this.body.subjectTypes : undefined
        });
        return { success: true, summary };
      } catch (err: any) {
        this.returnStatusCode = err instanceof KsefRateLimitError ? 429 : 500;
        throw new HandledError(err?.message || 'KSeF sync failed');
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
