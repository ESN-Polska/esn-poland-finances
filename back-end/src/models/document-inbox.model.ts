import { Resource } from 'idea-toolbox';
import {
  AccountingDocumentType,
  DocumentAttachmentItem
} from './accounting-document.model';
import { Currency } from './financial-request.model';
import { normalizeTaxId } from './nip.util';

export type DocumentInboxStatus = 'OCR_PENDING' | 'READY' | 'NEEDS_REVIEW' | 'ERROR';
export type OcrFieldConfidence = 'HIGH' | 'MEDIUM' | 'LOW';

export interface DocumentInboxDraftFields {
  year?: number;
  documentType?: AccountingDocumentType;
  invoiceNumber?: string;
  ksefNumber?: string;
  issuedOn?: string;
  saleDate?: string;
  paymentDeadline?: string;
  issuedBy?: string;
  issuedByTaxId?: string;
  issuedTo?: string;
  issuedToTaxId?: string;
  currency?: Currency | string;
  grossAmount?: number;
  netAmount?: number;
  vatAmount?: number;
  notes?: string;
}

export interface DocumentInboxOcrSummary {
  pageCount: number;
  processedAt?: string;
  errorMessage?: string;
  warnings?: string[];
}

export class DocumentInboxItem extends Resource {
  id: string;
  status: DocumentInboxStatus;
  attachment: DocumentAttachmentItem;
  draftFields: DocumentInboxDraftFields;
  fieldConfidence: Record<string, OcrFieldConfidence>;
  ocrSummary?: DocumentInboxOcrSummary;
  uploadedBy?: string;
  createdAt: string;
  updatedAt: string;

  constructor(data?: any) {
    super();
    if (data) {
      this.load(data);
    }
  }

  load(x: any): void {
    super.load(x);
    this.id = this.clean(x.id, String, '').trim();

    const rawStatus = String(x.status || 'OCR_PENDING').toUpperCase();
    this.status = (
      rawStatus === 'READY' || rawStatus === 'NEEDS_REVIEW' || rawStatus === 'ERROR'
        ? rawStatus
        : 'OCR_PENDING'
    ) as DocumentInboxStatus;

    const rawAtt = x.attachment || {};
    const fileName = this.clean(rawAtt.fileName || rawAtt.name, String, 'document.pdf');
    const ocrS3Key = this.clean(rawAtt.ocrS3Key, String, '').trim() || undefined;
    const ocrUrl = this.clean(rawAtt.ocrUrl, String, '').trim() || undefined;
    this.attachment = {
      fileId: this.clean(rawAtt.fileId, String, `file_${Date.now()}`),
      fileName,
      name: fileName,
      fileSize: this.clean(rawAtt.fileSize, Number, 0),
      contentType: this.clean(rawAtt.contentType, String, 'application/pdf'),
      s3Key: this.clean(rawAtt.s3Key, String, '').trim(),
      url: this.clean(rawAtt.url, String, '').trim(),
      uploadedAt: this.clean(rawAtt.uploadedAt, String, new Date().toISOString()),
      ...(ocrS3Key ? { ocrS3Key } : {}),
      ...(ocrUrl ? { ocrUrl } : {})
    };

    const rawDraft = x.draftFields || {};
    const draft: DocumentInboxDraftFields = {};
    if (rawDraft.year !== undefined && rawDraft.year !== null && Number.isFinite(Number(rawDraft.year))) {
      draft.year = Number(rawDraft.year);
    }
    if (rawDraft.documentType === 'COST' || rawDraft.documentType === 'REVENUE' || rawDraft.documentType === 'COMMISSION') {
      draft.documentType = rawDraft.documentType;
    }
    const copyStr = (key: keyof DocumentInboxDraftFields) => {
      if (rawDraft[key] !== undefined && rawDraft[key] !== null) {
        const val = String(rawDraft[key]).trim();
        if (val) (draft as any)[key] = val;
      }
    };
    copyStr('invoiceNumber');
    copyStr('ksefNumber');
    copyStr('issuedOn');
    copyStr('saleDate');
    copyStr('paymentDeadline');
    copyStr('issuedBy');
    copyStr('issuedTo');
    copyStr('notes');

    if (rawDraft.issuedByTaxId) {
      const nip = normalizeTaxId(String(rawDraft.issuedByTaxId));
      if (nip) draft.issuedByTaxId = nip;
    }
    if (rawDraft.issuedToTaxId) {
      const nip = normalizeTaxId(String(rawDraft.issuedToTaxId));
      if (nip) draft.issuedToTaxId = nip;
    }
    if (rawDraft.currency) {
      draft.currency = String(rawDraft.currency).trim().toUpperCase();
    }
    for (const numKey of ['grossAmount', 'netAmount', 'vatAmount'] as const) {
      if (rawDraft[numKey] !== undefined && rawDraft[numKey] !== null && Number.isFinite(Number(rawDraft[numKey]))) {
        draft[numKey] = Math.round(Number(rawDraft[numKey]) * 100) / 100;
      }
    }
    this.draftFields = draft;

    const conf: Record<string, OcrFieldConfidence> = {};
    if (x.fieldConfidence && typeof x.fieldConfidence === 'object') {
      for (const [k, v] of Object.entries(x.fieldConfidence)) {
        if (v === 'HIGH' || v === 'MEDIUM' || v === 'LOW') {
          conf[k] = v;
        }
      }
    }
    this.fieldConfidence = conf;

    if (x.ocrSummary && typeof x.ocrSummary === 'object') {
      this.ocrSummary = {
        pageCount: Math.max(1, Number(x.ocrSummary.pageCount) || 1),
        ...(x.ocrSummary.processedAt ? { processedAt: String(x.ocrSummary.processedAt) } : {}),
        ...(x.ocrSummary.errorMessage ? { errorMessage: String(x.ocrSummary.errorMessage) } : {}),
        ...(Array.isArray(x.ocrSummary.warnings)
          ? { warnings: x.ocrSummary.warnings.map((w: any) => String(w)).filter(Boolean) }
          : {})
      };
    }

    if (x.uploadedBy) {
      this.uploadedBy = String(x.uploadedBy).trim();
    }
    this.createdAt = this.clean(x.createdAt, String, new Date().toISOString());
    this.updatedAt = this.clean(x.updatedAt, String, new Date().toISOString());
  }

  validate(): string[] {
    const errors = super.validate();
    if (!this.attachment?.s3Key) {
      errors.push('attachment.s3Key is required.');
    }
    return errors;
  }
}
