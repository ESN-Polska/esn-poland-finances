import { DynamoDB, HandledError, ResourceController, S3 } from 'idea-aws';
import { FiscalMonthlyReport } from '../models/fiscal-report.model';
import { AppPermission, Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import { syncFiscalToTransactions } from '../services/financesSync';
import { assertYearOpenForMutation } from '../services/closedYearGuard';
import { invalidateBudgetExecutionCache } from '../services/budgetExecutionCache';
import {
  cleanupRemovedAttachmentsFromS3,
  fiscalReportContainsS3Key,
  isS3KeyUploadedByUser
} from '../services/attachmentCleanup';
import { buildOcrCacheKey } from '../services/documentOcrService';
import {
  assertFinancesWriteAccess,
  getAuthenticatedUser,
  getNormalizedHttpMethod,
  loadConfigurationsAndApplyPermissions
} from '../services/controllerAuth';
import { signS3GetUrl } from '../services/s3SignedUrls';
import { logEntityChange, writeAuditLog } from '../services/auditLogService';

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const S3_BUCKET_MEDIA = process.env.S3_BUCKET_MEDIA || `${PROJECT}-media`;

const DDB_TABLES = {
  fiscalReports: process.env.DDB_TABLE_fiscal_reports || `${PROJECT}-${STAGE}-fiscal_reports`,
  transactions: process.env.DDB_TABLE_cashflow_transactions || `${PROJECT}-${STAGE}-cashflow_transactions`,
  documents: process.env.DDB_TABLE_accounting_documents || `${PROJECT}-${STAGE}-accounting_documents`,
  documentInbox: process.env.DDB_TABLE_document_inbox,
  requests: process.env.DDB_TABLE_financial_requests,
  subledgers: process.env.DDB_TABLE_financial_subledgers || `${PROJECT}-${STAGE}-financial_subledgers`,
  configurations: process.env.DDB_TABLE_configurations
};

const ddb = new DynamoDB();
const s3 = new S3();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new FiscalReportsRC(ev, cb).handleRequest();

class FiscalReportsRC extends ResourceController {
  user: User | null = null;
  configurations!: Configurations;

  constructor(event: any, callback: any) {
    super(event, callback, { resourceId: 'id' });
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    this.user = getAuthenticatedUser(this.event, status => {
      this.returnStatusCode = status;
    });
    this.configurations = await loadConfigurationsAndApplyPermissions(ddb, DDB_TABLES.configurations, this.user);

    const httpMethod = getNormalizedHttpMethod(this.httpMethod, this.event);
    const isReadMethod = httpMethod === 'GET';

    const canView =
      this.user.isAdministrator ||
      this.user.isManager ||
      this.user.isAuditor ||
      this.user.hasPermission(AppPermission.FINANCES.PARENT) ||
      this.user.hasPermission(AppPermission.FINANCES.VIEW) ||
      this.user.hasPermission(AppPermission.FINANCES.MANAGE) ||
      this.user.hasPermission(AppPermission.FINANCES.FISCAL) ||
      (isReadMethod && this.user.hasPermission(AppPermission.FINANCES.EXPORT)) ||
      this.user.hasPermission(AppPermission.FINANCES.BUDGET) ||
      this.user.hasPermission(AppPermission.FINANCES.LINKS) ||
      this.user.hasPermission(AppPermission.FINANCES.SUB_BUDGETS);

    if (!canView) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden - insufficient finances permissions');
    }

    if (!isReadMethod) {
      assertFinancesWriteAccess(this.user, {
        onStatusCode: status => {
          this.returnStatusCode = status;
        }
      });
    }
  }

  protected async getResources(): Promise<any> {
    const yearParam = (this.pathParameters as any)?.year || (this.queryParams as any)?.year;
    const year = parseInt(yearParam, 10);

    const skipSignRaw = String((this.queryParams as any)?.skipSign || '').trim().toLowerCase();
    const skipSign = skipSignRaw === '1' || skipSignRaw === 'true';

    if (year && !isNaN(year)) {
      const items: any[] = await ddb.query({
        TableName: DDB_TABLES.fiscalReports,
        IndexName: 'byYear',
        KeyConditionExpression: '#yr = :year',
        ExpressionAttributeNames: { '#yr': 'year' },
        ExpressionAttributeValues: { ':year': year }
      }).catch(() => []);

      if (!items || items.length === 0) {
        // Return computed 12-month default shells in memory without mutating DynamoDB on GET
        const seeded: FiscalMonthlyReport[] = [];
        for (let m = 1; m <= 12; m++) {
          const rep = new FiscalMonthlyReport({
            id: `fisc_${year}_${m}`,
            year,
            month: m,
            monthKey: `${year}-${m.toString().padStart(2, '0')}`,
            monthName: FiscalMonthlyReport.MONTH_NAMES.pl[m - 1],
            grossTotal: 0,
            vatTotal: 0,
            netTotal: 0,
            dailyReports: []
          });
          seeded.push(rep);
        }
        return seeded;
      }

      const models = items.map((r: any) => new FiscalMonthlyReport(r));
      return skipSign ? models : Promise.all(models.map((m) => this.signReportAttachment(m)));
    }

    const all = await ddb.scan({ TableName: DDB_TABLES.fiscalReports }).catch(() => []);
    const allModels = (all || []).map((r: any) => new FiscalMonthlyReport(r));
    return skipSign ? allModels : Promise.all(allModels.map((m) => this.signReportAttachment(m)));
  }

  private async signSingleAttachment(att: any): Promise<void> {
    if (!att) return;
    if (att.s3Key) {
      try {
        att.url = await signS3GetUrl(s3, S3_BUCKET_MEDIA, att.s3Key);
      } catch {
        // Preserve existing url if presigning fails
      }
    }
    if (att.ocrS3Key) {
      try {
        att.ocrUrl = await signS3GetUrl(s3, S3_BUCKET_MEDIA, att.ocrS3Key);
      } catch {
        // Ignore OCR signing errors
      }
    }
  }

  private async signReportAttachment(report: FiscalMonthlyReport): Promise<FiscalMonthlyReport> {
    await this.signSingleAttachment(report.reportAttachment);
    for (const dr of report.dailyReports || []) {
      await this.signSingleAttachment(dr.reportAttachment);
    }
    return report;
  }

  protected async getResource(): Promise<any> {
    const id = (this.pathParameters as any)?.id;
    if (!id) return this.getResources();

    const report = await ddb.get({
      TableName: DDB_TABLES.fiscalReports,
      Key: { id }
    }).catch(() => null);

    if (!report) {
      this.returnStatusCode = 404;
      throw new HandledError('Fiscal report not found');
    }
    return this.signReportAttachment(new FiscalMonthlyReport(report));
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

  private assertValidIncomingFiscalKeys(
    report: FiscalMonthlyReport,
    existingReport: FiscalMonthlyReport | null
  ): void {
    const canAttachAnyStageKey = Boolean(this.user?.isAdministrator || this.user?.isManager);
    const callerUserId = this.user?.userId || '';

    const validateAttachment = (att: any) => {
      if (!att || typeof att !== 'object') return;

      const rawS3Key = String(att.s3Key || '').trim();
      let cleanS3Key = '';
      if (rawS3Key) {
        if (rawS3Key.includes('..') || rawS3Key.includes('\\')) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden - invalid attachment s3Key');
        }
        cleanS3Key = rawS3Key.replace(/^\/+/, '');
        const alreadyOnExisting =
          Boolean(existingReport) &&
          (fiscalReportContainsS3Key(existingReport, rawS3Key) || fiscalReportContainsS3Key(existingReport, cleanS3Key));
        if (!alreadyOnExisting) {
          if (!cleanS3Key.startsWith(`documents/${STAGE}/`)) {
            this.returnStatusCode = 403;
            throw new HandledError('Forbidden - invalid attachment s3Key');
          }
          const uploadedByCaller = Boolean(callerUserId && isS3KeyUploadedByUser(cleanS3Key, STAGE, callerUserId));
          if (!canAttachAnyStageKey && !uploadedByCaller) {
            this.returnStatusCode = 403;
            throw new HandledError('Forbidden - attachment key does not belong to the authenticated user');
          }
        }
      }

      const rawOcrKey = String(att.ocrS3Key || '').trim();
      if (rawOcrKey) {
        if (rawOcrKey.includes('..') || rawOcrKey.includes('\\')) {
          this.returnStatusCode = 403;
          throw new HandledError('Forbidden - invalid OCR cache s3Key');
        }
        const cleanOcrKey = rawOcrKey.replace(/^\/+/, '');
        const alreadyOnExisting =
          Boolean(existingReport) &&
          (fiscalReportContainsS3Key(existingReport, rawOcrKey) ||
            fiscalReportContainsS3Key(existingReport, cleanOcrKey));
        if (!alreadyOnExisting) {
          if (!cleanOcrKey.startsWith(`ocr-cache/documents/${STAGE}/`)) {
            this.returnStatusCode = 403;
            throw new HandledError('Forbidden - invalid OCR cache s3Key');
          }
          if (!cleanS3Key || cleanOcrKey !== buildOcrCacheKey(cleanS3Key)) {
            this.returnStatusCode = 403;
            throw new HandledError('Forbidden - OCR cache s3Key does not match attachment s3Key');
          }
        }
      }
    };

    validateAttachment(report.reportAttachment);
    for (const dr of report.dailyReports || []) {
      validateAttachment(dr?.reportAttachment);
    }
  }

  protected async putResource(): Promise<any> {
    const report = new FiscalMonthlyReport(this.body);
    if (!report.id) {
      report.id = `fisc_${report.year}_${report.month}`;
    }
    report.updatedAt = new Date().toISOString();
    assertYearOpenForMutation(this.configurations, report.year, (s) => {
      this.returnStatusCode = s;
    });

    const existingRaw = await ddb.get({
      TableName: DDB_TABLES.fiscalReports,
      Key: { id: report.id }
    }).catch(() => null);
    const existingReport = existingRaw ? new FiscalMonthlyReport(existingRaw) : null;
    if (existingReport?.year && existingReport.year !== report.year) {
      assertYearOpenForMutation(this.configurations, existingReport.year, (s) => {
        this.returnStatusCode = s;
      });
    }

    this.assertValidIncomingFiscalKeys(report, existingReport);

    await ddb.put({
      TableName: DDB_TABLES.fiscalReports,
      Item: report
    });

    await logEntityChange(ddb, {
      level: 'INFO',
      category: 'FISCAL_REPORTS',
      action: existingReport ? 'FISCAL_REPORT_UPDATED' : 'FISCAL_REPORT_CREATED',
      summary: existingReport
        ? `Fiscal report ${report.year}-${String(report.month).padStart(2, '0')} updated`
        : `Fiscal report ${report.year}-${String(report.month).padStart(2, '0')} created`,
      actor: this.user,
      entityType: 'FISCAL_REPORT',
      entityId: report.id,
      entityLabel: `${report.year}-${String(report.month).padStart(2, '0')}`,
      before: existingReport ? JSON.parse(JSON.stringify(existingReport)) : undefined,
      after: JSON.parse(JSON.stringify(report)),
      event: this.event,
      logsConfig: this.configurations?.logsConfig
    });

    await syncFiscalToTransactions(ddb, DDB_TABLES, existingReport, report, this.configurations);
    await invalidateBudgetExecutionCache(ddb, DDB_TABLES, [report.year, existingReport?.year]);

    if (existingReport) {
      await cleanupRemovedAttachmentsFromS3({
        ddb,
        s3,
        bucket: S3_BUCKET_MEDIA,
        stage: STAGE,
        tables: DDB_TABLES,
        prevRecord: existingReport,
        nextRecord: report,
        configurations: this.configurations,
        excludeFiscalReportId: report.id
      }).catch((err) => {
        console.warn('Failed to cleanup removed fiscal report attachments from S3', { id: report.id, err });
      });
    }

    return this.signReportAttachment(report);
  }

  protected async deleteResources(): Promise<any> {
    return this.deleteResource();
  }

  protected async deleteResource(): Promise<any> {
    const pathParams = (this.pathParameters || {}) as any;
    let id = String(pathParams.id || '').trim();
    if (!id && pathParams.year && pathParams.month) {
      const yrNum = parseInt(String(pathParams.year).trim(), 10);
      const moNum = parseInt(String(pathParams.month).trim(), 10);
      if (!Number.isInteger(yrNum) || !Number.isInteger(moNum) || moNum < 1 || moNum > 12) {
        this.returnStatusCode = 400;
        throw new HandledError('Invalid fiscal report year or month');
      }
      id = `fisc_${yrNum}_${moNum}`;
    }
    if (!id) {
      this.returnStatusCode = 400;
      throw new HandledError('Fiscal report ID required');
    }

    const existingRaw = await ddb
      .get({
        TableName: DDB_TABLES.fiscalReports,
        Key: { id }
      })
      .catch(() => null);
    const existingReport = existingRaw ? new FiscalMonthlyReport(existingRaw) : null;
    if (existingReport?.year) {
      assertYearOpenForMutation(this.configurations, existingReport.year, (s) => {
        this.returnStatusCode = s;
      });
    }

    await ddb.delete({
      TableName: DDB_TABLES.fiscalReports,
      Key: { id }
    });

    await writeAuditLog(ddb, {
      level: 'WARN',
      category: 'FISCAL_REPORTS',
      action: 'FISCAL_REPORT_DELETED',
      summary: `Fiscal report ${existingReport ? `${existingReport.year}-${String(existingReport.month).padStart(2, '0')}` : id} deleted`,
      actor: this.user,
      entityType: 'FISCAL_REPORT',
      entityId: id,
      entityLabel: existingReport ? `${existingReport.year}-${String(existingReport.month).padStart(2, '0')}` : id,
      event: this.event,
      logsConfig: this.configurations?.logsConfig
    });

    if (existingReport) {
      await syncFiscalToTransactions(ddb, DDB_TABLES, existingReport, null, this.configurations);
      if (existingReport.year) {
        await invalidateBudgetExecutionCache(ddb, DDB_TABLES, existingReport.year);
      }
      await cleanupRemovedAttachmentsFromS3({
        ddb,
        s3,
        bucket: S3_BUCKET_MEDIA,
        stage: STAGE,
        tables: DDB_TABLES,
        prevRecord: existingReport,
        nextRecord: null,
        configurations: this.configurations,
        excludeFiscalReportId: id
      }).catch((err) => {
        console.warn('Failed to cleanup deleted fiscal report attachments from S3', { id, err });
      });
    }

    return { success: true, deletedId: id };
  }
}
