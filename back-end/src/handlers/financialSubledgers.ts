import { DynamoDB, HandledError, ResourceController, S3 } from 'idea-aws';
import { DocumentRecord } from '../models/accounting-document.model';
import { AppPermission, Configurations } from '../models/configurations.model';
import { isValidPolishNip, normalizeNipList } from '../models/nip.util';
import {
  AdvanceRecord,
  DelegationRecord,
  extractIsoYear,
  isTermDepositVisibleInYear,
  MeetingFolderRecord,
  MeetingRecord,
  SectionProfileRecord,
  SectionSubAccount
} from '../models/subledgers.model';
import { User } from '../models/user.model';
import { applyLiveSubBudgetsExecution } from '../services/budgetExecution';
import {
  checkSubledgerCodesUniqueness,
  checkSubledgerCodeUniqueness
} from '../services/codeUniqueness';
import {
  applyDocsSummaryToAdvance,
  syncAdvanceToTransactions,
  syncDelegationToTransaction
} from '../services/financesSync';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || `${PROJECT}-media`;

const DDB_TABLES = {
  subledgers: process.env.DDB_TABLE_financial_subledgers || `${PROJECT}-${STAGE}-financial_subledgers`,
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  transactions: process.env.DDB_TABLE_cashflow_transactions || `${PROJECT}-${STAGE}-cashflow_transactions`,
  budgets: process.env.DDB_TABLE_annual_budgets || `${PROJECT}-${STAGE}-annual_budgets`,
  fiscalReports: process.env.DDB_TABLE_fiscal_reports || `${PROJECT}-${STAGE}-fiscal_reports`,
  configurations: process.env.DDB_TABLE_configurations
};

const ddb = new DynamoDB();
const s3 = new S3();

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

  private async signAttachmentItem(att: any): Promise<void> {
    if (att?.s3Key) {
      try {
        att.url = (await s3.signedURLGet(S3_BUCKET_MEDIA, att.s3Key)).url;
      } catch {
        // Preserve existing url if presigning fails
      }
    }
  }

  private async signDelegationAttachments(record: any): Promise<any> {
    if (!record || record.subledgerType !== 'delegations') return record;
    const tasks: Promise<void>[] = [];
    if (record.delegationFormAttachment) {
      tasks.push(this.signAttachmentItem(record.delegationFormAttachment));
    }
    for (const att of record.ticketAttachments || []) {
      tasks.push(this.signAttachmentItem(att));
    }
    for (const att of record.otherReceipts || []) {
      tasks.push(this.signAttachmentItem(att));
    }
    await Promise.all(tasks);
    return record;
  }

  private async enrichAdvancesWithDocuments(advancesRaw: any[], year: number): Promise<any[]> {
    if (!advancesRaw || advancesRaw.length === 0) return [];
    const years = [year - 1, year, year + 1].filter((y) => y > 1990);
    const [fallbackRate, ...yearDocs] = await Promise.all([
      this.getFallbackEurRateForYear(year),
      ...years.map((yr) =>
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
    ]);

    const docMap = new Map<string, DocumentRecord>();
    for (const list of yearDocs) {
      for (const rawD of list || []) {
        if (!rawD?.id || docMap.has(rawD.id)) continue;
        docMap.set(rawD.id, new DocumentRecord(rawD));
      }
    }

    const docsByAdvance = new Map<string, DocumentRecord[]>();
    for (const doc of Array.from(docMap.values())) {
      if (doc.status === 'CANCELLED' || doc.status === 'DRAFT') continue;
      if (doc.paymentOrigin !== 'ADVANCE') continue;
      const advId = doc.linkedAdvanceId || doc.advanceId;
      if (!advId) continue;
      const arr = docsByAdvance.get(advId) || [];
      arr.push(doc);
      docsByAdvance.set(advId, arr);
    }

    return advancesRaw.map((raw) => {
      const adv = new AdvanceRecord(raw);
      const matchedDocs = (docsByAdvance.get(adv.id) || []).sort((a, b) =>
        (b.issuedOn || '').localeCompare(a.issuedOn || '')
      );
      applyDocsSummaryToAdvance(adv, matchedDocs, fallbackRate);
      return {
        ...raw,
        ...JSON.parse(JSON.stringify(adv)),
        subledgerType: 'advances'
      };
    });
  }

  private async getFallbackEurRateForYear(year: number): Promise<number> {
    if (!year || isNaN(year)) return 1;
    const budget = await ddb
      .get({
        TableName: DDB_TABLES.budgets,
        Key: { year }
      })
      .catch(() => null);
    return Number(budget?.openingBalances?.eurExchangeRate) || 1;
  }

  protected async getResources(): Promise<any> {
    const yearParam = (this.queryParams as any)?.year || (this.pathParameters as any)?.year;
    const type = (this.pathParameters as any)?.type || (this.queryParams as any)?.type;
    const year = parseInt(yearParam, 10);

    if (type === 'section_profile') {
      const map = await this.loadSectionProfilesMap();
      return Array.from(map.values());
    }

    if (type === 'deposits' && year && !isNaN(year)) {
      const allDeposits: any[] = await ddb
        .scan({
          TableName: DDB_TABLES.subledgers,
          FilterExpression: '#tp = :type',
          ExpressionAttributeNames: { '#tp': 'subledgerType' },
          ExpressionAttributeValues: { ':type': 'deposits' }
        })
        .catch(() => []);
      const visible = (allDeposits || []).filter((item: any) => isTermDepositVisibleInYear(item, year));
      visible.sort((a, b) => (b.startDate || b.updatedAt || '').localeCompare(a.startDate || a.updatedAt || ''));
      return visible;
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
      if (type === 'meeting_folders' && items) {
        items.sort((a, b) => {
          const orderA = a.displayOrder ?? Number.MAX_SAFE_INTEGER;
          const orderB = b.displayOrder ?? Number.MAX_SAFE_INTEGER;
          if (orderA !== orderB) return orderA - orderB;
          return (a.name || '').localeCompare(b.name || '', 'pl');
        });
        return items;
      }
      if (type === 'sections') {
        const profileMap = await this.loadSectionProfilesMap();
        return this.mergeSectionProfiles(items || [], profileMap);
      }
      if (type === 'meetings' && items && items.length > 0) {
        const meetings = items.map((m: any) => new MeetingRecord(m));
        const fallbackRate = await this.getFallbackEurRateForYear(year);
        return await applyLiveSubBudgetsExecution(
          ddb,
          DDB_TABLES,
          meetings,
          year,
          fallbackRate,
          this.configurations
        );
      }
      if (type === 'delegations' && items && items.length > 0) {
        await Promise.all(items.map((item) => this.signDelegationAttachments(item)));
        items.sort((a, b) =>
          (b.receivedDate || b.startDate || b.updatedAt || '').localeCompare(
            a.receivedDate || a.startDate || a.updatedAt || ''
          )
        );
        return items;
      }
      if (type === 'advances' && items && items.length > 0) {
        const enriched = await this.enrichAdvancesWithDocuments(items, year);
        enriched.sort((a, b) =>
          (b.payoutDate || b.updatedAt || '').localeCompare(a.payoutDate || a.updatedAt || '')
        );
        return enriched;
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
    if (item.subledgerType === 'delegations') {
      await this.signDelegationAttachments(item);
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

  private async runInBatches<T>(items: T[], batchSize: number, fn: (item: T) => Promise<unknown>): Promise<void> {
    for (let i = 0; i < items.length; i += batchSize) {
      await Promise.all(items.slice(i, i + batchSize).map(fn));
    }
  }

  private replaceMatchingCodes(obj: Record<string, any>, fields: string[], oldLower: string, newCode: string): boolean {
    let changed = false;
    for (const field of fields) {
      const val = obj[field];
      if (typeof val === 'string' && val.trim().toLowerCase() === oldLower && val !== newCode) {
        obj[field] = newCode;
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Propagates a section code rename across section profiles, other years' section records,
   * internal transfers, delegations, advances, meetings, accounting documents, and bank transactions.
   */
  private async cascadeSectionCodeRename(
    oldCode: string,
    newCode: string,
    savedSection: SectionSubAccount,
    validatedNips: { sectionNips: string[]; universityNips: string[] }
  ): Promise<void> {
    const oldLower = oldCode.trim().toLowerCase();
    const newLower = newCode.trim().toLowerCase();
    const now = new Date().toISOString();
    const safeOldCode = oldLower.replace(/[^a-z0-9_-]/g, '_');
    const safeNewCode = newLower.replace(/[^a-z0-9_-]/g, '_');
    const oldProfileId = safeOldCode ? `profile_${safeOldCode}` : '';
    const newProfileId = safeNewCode ? `profile_${safeNewCode}` : '';

    const [allSubledgers, allDocs, allTxs, allFiscal] = await Promise.all([
      ddb.scan({ TableName: DDB_TABLES.subledgers }).catch(() => []),
      ddb.scan({ TableName: DDB_TABLES.documents }).catch(() => []),
      ddb.scan({ TableName: DDB_TABLES.transactions }).catch(() => []),
      DDB_TABLES.fiscalReports ? ddb.scan({ TableName: DDB_TABLES.fiscalReports }).catch(() => []) : Promise.resolve([])
    ]);

    const yearsWithTargetCode = new Set<number>();
    if (oldLower !== newLower) {
      for (const item of allSubledgers || []) {
        if (
          item?.subledgerType === 'sections' &&
          item.id !== savedSection.id &&
          String(item.sectionCode || item.code || '').trim().toLowerCase() === newLower
        ) {
          yearsWithTargetCode.add(Number(item.year));
        }
      }
    }

    const profileDeletes: string[] = [];
    const subledgerPuts: any[] = [];
    for (const item of allSubledgers || []) {
      if (!item?.id) continue;
      if (item.subledgerType === 'section_profile') {
        const matchesProfile =
          item.id === oldProfileId ||
          String(item.sectionCode || '').trim().toLowerCase() === oldLower;
        if (item.id !== newProfileId && matchesProfile) {
          profileDeletes.push(item.id);
        }
      } else if (item.subledgerType === 'sections') {
        if (
          item.id !== savedSection.id &&
          !yearsWithTargetCode.has(Number(item.year)) &&
          this.replaceMatchingCodes(item, ['sectionCode', 'code'], oldLower, newCode)
        ) {
          item.sectionNips = validatedNips.sectionNips;
          item.universityName = savedSection.universityName || '';
          item.universityNips = validatedNips.universityNips;
          item.updatedAt = now;
          subledgerPuts.push(item);
        }
      } else if (item.subledgerType === 'transfers') {
        if (this.replaceMatchingCodes(item, ['fromBudgetCode', 'fromCode', 'toBudgetCode', 'toCode'], oldLower, newCode)) {
          item.updatedAt = now;
          subledgerPuts.push(item);
        }
      } else if (item.subledgerType === 'delegations') {
        if (
          this.replaceMatchingCodes(
            item,
            ['expensesBudgetCode', 'travelBudgetCode', 'budgetCode', 'diemsBudgetCode', 'diemBudgetCode'],
            oldLower,
            newCode
          )
        ) {
          item.updatedAt = now;
          subledgerPuts.push(item);
        }
      } else if (item.subledgerType === 'advances') {
        if (this.replaceMatchingCodes(item, ['budgetCode'], oldLower, newCode)) {
          item.updatedAt = now;
          subledgerPuts.push(item);
        }
      } else if (item.subledgerType === 'meetings') {
        if (
          this.replaceMatchingCodes(
            item,
            ['budgetCode', 'linkedBudgetLineCode', 'revenueBudgetCode', 'expenseBudgetCode'],
            oldLower,
            newCode
          )
        ) {
          item.updatedAt = now;
          subledgerPuts.push(item);
        }
      }
    }

    const docPuts: any[] = [];
    for (const doc of allDocs || []) {
      if (!doc?.id || !Array.isArray(doc.codeAllocations)) continue;
      let docChanged = false;
      for (const alloc of doc.codeAllocations) {
        if (!alloc || (alloc.linkedCodeType && alloc.linkedCodeType !== 'SECTION_CODE')) continue;
        if (this.replaceMatchingCodes(alloc, ['linkedCode', 'code'], oldLower, newCode)) {
          docChanged = true;
        }
      }
      if (docChanged) {
        doc.updatedAt = now;
        docPuts.push(doc);
      }
    }

    const txPuts: any[] = [];
    for (const tx of allTxs || []) {
      if (!tx?.id) continue;
      let txChanged = this.replaceMatchingCodes(tx, ['directBudgetCode', 'directBudgetLineCode'], oldLower, newCode);
      if (Array.isArray(tx.directCodeSplits)) {
        for (const sp of tx.directCodeSplits) {
          if (!sp || (sp.codeType && sp.codeType !== 'SECTION_CODE')) continue;
          if (this.replaceMatchingCodes(sp, ['code'], oldLower, newCode)) {
            txChanged = true;
          }
        }
      }
      if (Array.isArray(tx.settlements)) {
        for (const st of tx.settlements) {
          if (
            st?.targetType === 'DIRECT_BUDGET_LINE' &&
            this.replaceMatchingCodes(st, ['targetId', 'targetLabel'], oldLower, newCode)
          ) {
            txChanged = true;
          }
        }
      }
      if (txChanged) {
        tx.updatedAt = now;
        txPuts.push(tx);
      }
    }

    const fiscalPuts: any[] = [];
    for (const rep of allFiscal || []) {
      if (!rep?.id || !Array.isArray(rep.dailyReports)) continue;
      let repChanged = false;
      for (const dr of rep.dailyReports) {
        if (!dr) continue;
        if (this.replaceMatchingCodes(dr, ['linkedBudgetCode'], oldLower, newCode)) {
          repChanged = true;
        }
        if (Array.isArray(dr.codeAllocations)) {
          for (const alloc of dr.codeAllocations) {
            if (!alloc || (alloc.linkedCodeType && alloc.linkedCodeType !== 'SECTION_CODE')) continue;
            if (this.replaceMatchingCodes(alloc, ['linkedCode', 'code'], oldLower, newCode)) {
              repChanged = true;
            }
          }
        }
      }
      if (repChanged) {
        rep.updatedAt = now;
        fiscalPuts.push(rep);
      }
    }

    await Promise.all([
      this.runInBatches(profileDeletes, 15, (id) =>
        ddb.delete({ TableName: DDB_TABLES.subledgers, Key: { id } })
      ),
      this.runInBatches(subledgerPuts, 15, (item) =>
        ddb.put({ TableName: DDB_TABLES.subledgers, Item: item })
      ),
      this.runInBatches(docPuts, 15, (doc) =>
        ddb.put({ TableName: DDB_TABLES.documents, Item: doc })
      ),
      this.runInBatches(txPuts, 15, (tx) =>
        ddb.put({ TableName: DDB_TABLES.transactions, Item: tx })
      ),
      ...(DDB_TABLES.fiscalReports
        ? [this.runInBatches(fiscalPuts, 15, (rep) => ddb.put({ TableName: DDB_TABLES.fiscalReports!, Item: rep }))]
        : [])
    ]);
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

    const existing = record.id
      ? await ddb.get({ TableName: DDB_TABLES.subledgers, Key: { id: record.id } }).catch(() => null)
      : null;

    if (record.subledgerType === 'sections') {
      const validated = this.validateSectionNipInputs(record.sectionNips, record.universityNips);
      record.sectionNips = validated.sectionNips;
      record.universityNips = validated.universityNips;
      record.universityName = typeof record.universityName === 'string' ? record.universityName.trim() : '';

      const secObj = new SectionSubAccount(record);
      if (!secObj.sectionCode) {
        this.returnStatusCode = 400;
        throw new HandledError('Section code is required');
      }

      const sectionCollision = await checkSubledgerCodeUniqueness(ddb, DDB_TABLES, {
        year: Number(secObj.year),
        code: secObj.sectionCode,
        kind: 'SECTION',
        excludeId: record.id
      });
      if (sectionCollision) {
        this.returnStatusCode = 400;
        throw new HandledError(sectionCollision);
      }

      record.sectionCode = secObj.sectionCode;
      if ('code' in record) {
        record.code = secObj.sectionCode;
      }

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

      if (record.subledgerType === 'meeting_folders') {
      const folderObj = new MeetingFolderRecord(record);
      if (!folderObj.name) {
        this.returnStatusCode = 400;
        throw new HandledError('Folder name is required');
      }
      record.folderKind = folderObj.folderKind;
      record.name = folderObj.name;
      record.description = folderObj.description || '';
      record.year = Number(folderObj.year) || new Date().getFullYear();
    }

    if (record.subledgerType === 'meetings') {
      const meetingObj = new MeetingRecord(record);
      if (!meetingObj.name || !meetingObj.name.trim()) {
        this.returnStatusCode = 400;
        throw new HandledError('Sub-budget name is required');
      }

      if (meetingObj.subBudgetKind === 'GROUP') {
        for (const ln of meetingObj.lines) {
          if (!ln.code) {
            this.returnStatusCode = 400;
            throw new HandledError(`Sub-budget line "${ln.name || ln.id}" must have a code`);
          }
          if (!ln.name) {
            this.returnStatusCode = 400;
            throw new HandledError(`Sub-budget line "${ln.code}" must have a name`);
          }
          if (ln.plannedAmount < 0 || Number.isNaN(ln.plannedAmount)) {
            this.returnStatusCode = 400;
            throw new HandledError(`Sub-budget line "${ln.code}" planned amount must be >= 0`);
          }
        }

        const groupCollision = await checkSubledgerCodesUniqueness(ddb, DDB_TABLES, {
          year: Number(meetingObj.year),
          codes: meetingObj.lines.map((l) => l.code),
          kind: 'SUB_BUDGET',
          excludeId: record.id
        });
        if (groupCollision) {
          this.returnStatusCode = 400;
          throw new HandledError(groupCollision);
        }

        record.subBudgetKind = 'GROUP';
        record.code = '';
        record.folderId = meetingObj.folderId;
        record.revenueBudgetCode = '';
        record.totalRevenue = 0;
        record.federationGrant = 0;
        record.expenseBudgetCode = meetingObj.expenseBudgetCode;
        record.budgetCode = meetingObj.expenseBudgetCode;
        record.isActive = meetingObj.isActive;
        record.termPeriod = meetingObj.termPeriod;
        record.ownerName = meetingObj.ownerName;
        record.lines = meetingObj.lines;
        record.plannedAmount = meetingObj.plannedAmount;
      } else {
        if (!meetingObj.code) {
          this.returnStatusCode = 400;
          throw new HandledError('Sub-budget code is required');
        }
        const meetingCollision = await checkSubledgerCodeUniqueness(ddb, DDB_TABLES, {
          year: Number(meetingObj.year),
          code: meetingObj.code,
          kind: 'SUB_BUDGET',
          excludeId: record.id
        });
        if (meetingCollision) {
          this.returnStatusCode = 400;
          throw new HandledError(meetingCollision);
        }
        record.subBudgetKind = 'EVENT';
        record.code = meetingObj.code;
        record.isActive = meetingObj.isActive;
        record.folderId = meetingObj.folderId;
      }
    }

    record.updatedAt = new Date().toISOString();
      await ddb.put({
        TableName: DDB_TABLES.subledgers,
        Item: record
      });

      const oldCode = existing && existing.subledgerType === 'sections'
        ? String(existing.sectionCode || existing.code || '').trim()
        : '';
      if (oldCode && oldCode !== secObj.sectionCode) {
        await this.cascadeSectionCodeRename(oldCode, secObj.sectionCode, secObj, validated);
      }

      return record;
    }

    if (record.subledgerType === 'delegations') {
      const del = new DelegationRecord(record);
      if (!del.sequenceNumber || !/^\d{1,2}\/\d{2}\/\d{4}$/.test(del.sequenceNumber)) {
        this.returnStatusCode = 400;
        throw new HandledError('Delegation number must follow XX/MM/YYYY format');
      }
      if (!del.recipientName) {
        this.returnStatusCode = 400;
        throw new HandledError('Delegated person name is required');
      }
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
      await this.signDelegationAttachments(plainDel);
      return plainDel;
    }

    if (record.subledgerType === 'advances') {
      const adv = new AdvanceRecord(record);
      if (!adv.advanceNumber || !/^\d{1,3}\/\d{4}$/.test(adv.advanceNumber)) {
        this.returnStatusCode = 400;
        throw new HandledError('Advance number must follow X/YYYY format');
      }
      if (!adv.recipientName) {
        this.returnStatusCode = 400;
        throw new HandledError('Advance recipient name is required');
      }
      const updatedAt = new Date().toISOString();
      const plainAdv = {
        ...record,
        ...JSON.parse(JSON.stringify(adv)),
        subledgerType: 'advances',
        updatedAt
      };
      const [enriched] = await this.enrichAdvancesWithDocuments([plainAdv], adv.year || new Date().getFullYear());
      const itemToSave = { ...(enriched || plainAdv), subledgerType: 'advances', updatedAt };
      await ddb.put({
        TableName: DDB_TABLES.subledgers,
        Item: itemToSave
      });
      await syncAdvanceToTransactions(
        ddb,
        DDB_TABLES,
        existing && existing.subledgerType === 'advances' ? new AdvanceRecord(existing) : null,
        new AdvanceRecord(itemToSave)
      );
      return itemToSave;
    }

    if (record.subledgerType === 'deposits') {
      if (record.status === 'ACTIVE') {
        delete record.endedAtYear;
      } else {
        const maturityYear = extractIsoYear(record.maturityDate);
        const rawEndedYear = Number(record.endedAtYear);
        if (Number.isFinite(rawEndedYear) && rawEndedYear > 1900) {
          record.endedAtYear = Math.round(rawEndedYear);
        } else if (existing?.subledgerType === 'deposits' && existing.status === record.status && existing.endedAtYear) {
          record.endedAtYear = existing.endedAtYear;
        } else {
          record.endedAtYear =
            (record.status === 'MATURED' && maturityYear) ||
            Number(record.year) ||
            new Date().getFullYear();
        }
      }
    }

    if (record.subledgerType === 'meeting_folders') {
      const folderObj = new MeetingFolderRecord(record);
      if (!folderObj.name) {
        this.returnStatusCode = 400;
        throw new HandledError('Folder name is required');
      }
      record.folderKind = folderObj.folderKind;
      record.name = folderObj.name;
      record.description = folderObj.description || '';
      record.year = Number(folderObj.year) || new Date().getFullYear();
    }

    if (record.subledgerType === 'meetings') {
      const meetingObj = new MeetingRecord(record);
      if (!meetingObj.name || !meetingObj.name.trim()) {
        this.returnStatusCode = 400;
        throw new HandledError('Sub-budget name is required');
      }

      if (meetingObj.subBudgetKind === 'GROUP') {
        for (const ln of meetingObj.lines) {
          if (!ln.code) {
            this.returnStatusCode = 400;
            throw new HandledError(`Sub-budget line "${ln.name || ln.id}" must have a code`);
          }
          if (!ln.name) {
            this.returnStatusCode = 400;
            throw new HandledError(`Sub-budget line "${ln.code}" must have a name`);
          }
          if (ln.plannedAmount < 0 || Number.isNaN(ln.plannedAmount)) {
            this.returnStatusCode = 400;
            throw new HandledError(`Sub-budget line "${ln.code}" planned amount must be >= 0`);
          }
        }

        const groupCollision = await checkSubledgerCodesUniqueness(ddb, DDB_TABLES, {
          year: Number(meetingObj.year),
          codes: meetingObj.lines.map((l) => l.code),
          kind: 'SUB_BUDGET',
          excludeId: record.id
        });
        if (groupCollision) {
          this.returnStatusCode = 400;
          throw new HandledError(groupCollision);
        }

        record.subBudgetKind = 'GROUP';
        record.code = '';
        record.folderId = meetingObj.folderId;
        record.revenueBudgetCode = '';
        record.totalRevenue = 0;
        record.federationGrant = 0;
        record.expenseBudgetCode = meetingObj.expenseBudgetCode;
        record.budgetCode = meetingObj.expenseBudgetCode;
        record.isActive = meetingObj.isActive;
        record.termPeriod = meetingObj.termPeriod;
        record.ownerName = meetingObj.ownerName;
        record.lines = meetingObj.lines;
        record.plannedAmount = meetingObj.plannedAmount;
      } else {
        if (!meetingObj.code) {
          this.returnStatusCode = 400;
          throw new HandledError('Sub-budget code is required');
        }
        const meetingCollision = await checkSubledgerCodeUniqueness(ddb, DDB_TABLES, {
          year: Number(meetingObj.year),
          code: meetingObj.code,
          kind: 'SUB_BUDGET',
          excludeId: record.id
        });
        if (meetingCollision) {
          this.returnStatusCode = 400;
          throw new HandledError(meetingCollision);
        }
        record.subBudgetKind = 'EVENT';
        record.code = meetingObj.code;
        record.isActive = meetingObj.isActive;
        record.folderId = meetingObj.folderId;
      }
    }

    record.updatedAt = new Date().toISOString();

    await ddb.put({
      TableName: DDB_TABLES.subledgers,
      Item: record
    });

    if (record.subledgerType === 'meetings' && record.year) {
      const meeting = new MeetingRecord(record);
      const fallbackRate = await this.getFallbackEurRateForYear(Number(record.year));
      const [computed] = await applyLiveSubBudgetsExecution(
        ddb,
        DDB_TABLES,
        [meeting],
        Number(record.year),
        fallbackRate,
        this.configurations
      );
      return computed || meeting;
    }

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

    if (existing && existing.subledgerType === 'advances') {
      await syncAdvanceToTransactions(ddb, DDB_TABLES, new AdvanceRecord(existing), null);
    }

    if (existing && existing.subledgerType === 'meeting_folders' && existing.year) {
      const yearMeetings: any[] = await ddb
        .query({
          TableName: DDB_TABLES.subledgers,
          IndexName: 'byYearType',
          KeyConditionExpression: '#yr = :year AND #tp = :type',
          ExpressionAttributeNames: { '#yr': 'year', '#tp': 'subledgerType' },
          ExpressionAttributeValues: { ':year': Number(existing.year), ':type': 'meetings' }
        })
        .catch(() => []);
      const affected = (yearMeetings || []).filter((m) => m.folderId === existing.id);
      if (affected.length > 0) {
        const now = new Date().toISOString();
        await Promise.all(
          affected.map((m) => {
            const cleaned = { ...m, updatedAt: now };
            delete cleaned.folderId;
            return ddb.put({ TableName: DDB_TABLES.subledgers, Item: cleaned });
          })
        );
      }
    }

    return { success: true, deletedId: id };
  }
}
