import { DynamoDB, HandledError, ResourceController } from 'idea-aws';
import { AppPermission, Configurations } from '../models/configurations.model';
import { isValidPolishNip, normalizeNipList } from '../models/nip.util';
import { DelegationRecord, SectionProfileRecord, SectionSubAccount } from '../models/subledgers.model';
import { User } from '../models/user.model';
import { syncDelegationToTransaction } from '../services/financesSync';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';

const DDB_TABLES = {
  subledgers: process.env.DDB_TABLE_financial_subledgers || `${PROJECT}-${STAGE}-financial_subledgers`,
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  transactions: process.env.DDB_TABLE_cashflow_transactions || `${PROJECT}-${STAGE}-cashflow_transactions`,
  configurations: process.env.DDB_TABLE_configurations
};

const ddb = new DynamoDB();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new FinancialSubledgersRC(ev, cb).handleRequest();

class FinancialSubledgersRC extends ResourceController {
  user: User | null = null;
  configurations!: Configurations;

  constructor(event: any, callback: any) {
    super(event, callback, { resourceId: 'id' });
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
      const configsData = await ddb.get({
        TableName: DDB_TABLES.configurations,
        Key: { PK: Configurations.PK }
      }).catch(() => null);
      this.configurations = new Configurations(configsData || {});
      User.applyConfigurationPermissions(this.user, this.configurations);
    } else {
      this.configurations = new Configurations();
    }

    const httpMethod = (this.event as any)?.httpMethod || (this.event as any)?.requestContext?.httpMethod || 'GET';
    const isReadMethod = httpMethod === 'GET';

    const typeParam = (this.pathParameters as any)?.type || (this.queryParams as any)?.type;
    const canViewSections =
      isReadMethod &&
      (typeParam === 'sections' || typeParam === 'section_profile') &&
      this.user.hasPermission(AppPermission.FINANCES.SECTIONS);

    const canView =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT) ||
      canViewSections;

    if (!canView) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - insufficient finances permissions');
    }

    if (!isReadMethod) {
      const canEdit =
        this.user.isAdministrator ||
        this.user.isManager ||
        this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
        this.user.hasPermission(AppPermission.FINANCES.PARENT);

      if (!canEdit) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden - write access required');
      }
    }
  }

  private async loadSectionProfilesMap(): Promise<Map<string, SectionProfileRecord>> {
    const profiles: any[] = await ddb
      .query({
        TableName: DDB_TABLES.subledgers,
        IndexName: 'byYearType',
        KeyConditionExpression: '#yr = :year AND #tp = :type',
        ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
        ExpressionAttributeValues: { ':year': 0, ':type': 'section_profile' }
      })
      .catch(() => []);

    const map = new Map<string, SectionProfileRecord>();
    for (const p of profiles || []) {
      const rec = new SectionProfileRecord(p);
      if (rec.sectionCode) {
        map.set(rec.sectionCode.toLowerCase(), rec);
      }
    }
    return map;
  }

  private mergeSectionProfiles(items: any[], profileMap: Map<string, SectionProfileRecord>): any[] {
    if (!profileMap.size) return items;
    return items.map((item) => {
      const code = String(item.sectionCode || item.code || '').trim().toLowerCase();
      const profile = code ? profileMap.get(code) : undefined;
      if (!profile) return item;
      return {
        ...item,
        sectionNips: profile.sectionNips?.length ? profile.sectionNips : item.sectionNips || [],
        universityName: profile.universityName || item.universityName || '',
        universityNips: profile.universityNips?.length ? profile.universityNips : item.universityNips || []
      };
    });
  }

  protected async getResources(): Promise<any> {
    const yearParam = (this.queryParams as any)?.year || (this.pathParameters as any)?.year;
    const type = (this.pathParameters as any)?.type || (this.queryParams as any)?.type;
    const year = parseInt(yearParam, 10);

    if (type === 'section_profile') {
      const map = await this.loadSectionProfilesMap();
      return Array.from(map.values());
    }

    if (year && !isNaN(year) && type) {
      const items: any[] = await ddb.query({
        TableName: DDB_TABLES.subledgers,
        IndexName: 'byYearType',
        KeyConditionExpression: '#yr = :year AND #tp = :type',
        ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
        ExpressionAttributeValues: { ':year': year, ':type': type }
      }).catch(() => []);
      if (items && items.length > 0) {
        items.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      }
      if (type === 'sections') {
        const profileMap = await this.loadSectionProfilesMap();
        return this.mergeSectionProfiles(items || [], profileMap);
      }
      return items || [];
    }

    if (year && !isNaN(year)) {
      const all: any[] = await ddb.scan({ TableName: DDB_TABLES.subledgers }).catch(() => []);
      const filtered = (all || []).filter((item: any) => item.year === year && (!type || item.subledgerType === type));
      filtered.sort((a: any, b: any) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      return filtered;
    }

    const all = await ddb.scan({ TableName: DDB_TABLES.subledgers }).catch(() => []);
    all.sort((a: any, b: any) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    return all || [];
  }

  protected async getResource(): Promise<any> {
    const id = (this.pathParameters as any)?.id;
    if (!id) return this.getResources();

    const item = await ddb.get({
      TableName: DDB_TABLES.subledgers,
      Key: { id }
    }).catch(() => null);

    if (!item) {
      this.returnStatusCode = 404;
      throw new HandledError('Record not found');
    }
    return item;
  }

  protected async postResources(): Promise<any> {
    return this.putResource();
  }

  protected async putResources(): Promise<any> {
    return this.putResource();
  }

  protected async postResource(): Promise<any> {
    return this.putResource();
  }

  private validateSectionNipInputs(rawSectionNips: unknown, rawUniversityNips: unknown): {
    sectionNips: string[];
    universityNips: string[];
  } {
    const validateList = (raw: unknown, label: string): string[] => {
      if (!Array.isArray(raw)) return [];
      for (const entry of raw) {
        const str = String(entry ?? '').trim();
        if (str && !isValidPolishNip(str)) {
          this.returnStatusCode = 400;
          throw new HandledError(`Invalid ${label}: "${str}"`);
        }
      }
      const normalized = normalizeNipList(raw);
      if (normalized.length > 1) {
        this.returnStatusCode = 400;
        throw new HandledError(`At most one ${label} is allowed`);
      }
      return normalized;
    };

    return {
      sectionNips: validateList(rawSectionNips, 'Section NIP'),
      universityNips: validateList(rawUniversityNips, 'University NIP')
    };
  }

  protected async putResource(): Promise<any> {
    const record = this.body;
    if (record.subledgerType === 'reconciliation' && record.year) {
      record.id = record.id || `reconciliation_${record.year}`;
    } else if (record.subledgerType === 'section_profile') {
      const profile = new SectionProfileRecord(record);
      const validated = this.validateSectionNipInputs(record.sectionNips, record.universityNips);
      profile.sectionNips = validated.sectionNips;
      profile.universityNips = validated.universityNips;
      profile.updatedAt = new Date().toISOString();
      await ddb.put({
        TableName: DDB_TABLES.subledgers,
        Item: JSON.parse(JSON.stringify(profile))
      });
      return profile;
    } else if (!record.id) {
      record.id = `sub_${Date.now()}`;
    }

    if (record.subledgerType === 'sections') {
      const validated = this.validateSectionNipInputs(record.sectionNips, record.universityNips);
      record.sectionNips = validated.sectionNips;
      record.universityNips = validated.universityNips;
      record.universityName = typeof record.universityName === 'string' ? record.universityName.trim() : '';

      const secObj = new SectionSubAccount(record);
      if (secObj.sectionCode) {
        const profile = new SectionProfileRecord({
          sectionCode: secObj.sectionCode,
          sectionName: secObj.sectionName,
          sectionNips: validated.sectionNips,
          universityName: record.universityName,
          universityNips: validated.universityNips,
          updatedAt: new Date().toISOString()
        });
        await ddb.put({
          TableName: DDB_TABLES.subledgers,
          Item: JSON.parse(JSON.stringify(profile))
        });
      }
    }

    const existing = record.id
      ? await ddb.get({ TableName: DDB_TABLES.subledgers, Key: { id: record.id } }).catch(() => null)
      : null;

    if (record.subledgerType === 'delegations') {
      const del = new DelegationRecord(record);
      const updatedAt = new Date().toISOString();
      const plainDel = {
        ...record,
        ...JSON.parse(JSON.stringify(del)),
        subledgerType: 'delegations',
        updatedAt
      };
      await ddb.put({
        TableName: DDB_TABLES.subledgers,
        Item: plainDel
      });
      await syncDelegationToTransaction(
        ddb,
        DDB_TABLES,
        existing && existing.subledgerType === 'delegations' ? new DelegationRecord(existing) : null,
        del
      );
      return plainDel;
    }

    record.updatedAt = new Date().toISOString();

    await ddb.put({
      TableName: DDB_TABLES.subledgers,
      Item: record
    });
    return record;
  }

  protected async deleteResource(): Promise<any> {
    const id = (this.pathParameters as any)?.id;
    if (!id) {
      this.returnStatusCode = 400;
      throw new HandledError('Record ID required');
    }

    const existing = await ddb.get({
      TableName: DDB_TABLES.subledgers,
      Key: { id }
    }).catch(() => null);

    await ddb.delete({
      TableName: DDB_TABLES.subledgers,
      Key: { id }
    });

    if (existing && existing.subledgerType === 'delegations') {
      await syncDelegationToTransaction(ddb, DDB_TABLES, new DelegationRecord(existing), null);
    }

    return { success: true, deletedId: id };
  }
}
