import { Component, Input, OnInit, inject } from '@angular/core';
import { AlertController, LoadingController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { DocumentAttachmentItem, DocumentRecord } from '@models/accounting-document.model';
import { Currency } from '@models/financial-request.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import { CompensationLineItem, DocumentCompensationRecord, scaleCompensationSideToTarget } from '@models/subledgers.model';
import { FinancesService } from '../../../../services/finances.service';
import { FinancesNavigationService } from '../../../../services/finances-navigation.service';
import { AppService } from '../../../../app.service';
import { MediaService } from '../../../../common/media.service';

function round2(v: number): number {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function getTodayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

@Component({
  selector: 'app-compensation-modal',
  templateUrl: './compensation-modal.component.html',
  styleUrls: ['./compensation-modal.component.scss']
})
export class CompensationModalComponent implements OnInit {
  private modalCtrl = inject(ModalController);
  private alertCtrl = inject(AlertController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  private navService = inject(FinancesNavigationService);
  private mediaService = inject(MediaService);
  private translate = inject(TranslateService);
  public app = inject(AppService);

  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() preselectedDoc?: DocumentRecord;
  @Input() initialCompensationId?: string;

  public viewMode: 'LIST' | 'FORM' = 'LIST';
  public loading: boolean = true;
  public saving: boolean = false;
  public isUploading: boolean = false;
  public hasChanges: boolean = false;

  public compensations: DocumentCompensationRecord[] = [];
  public allCandidateDocs: DocumentRecord[] = [];
  public includeAdjacentOpenYears: boolean = false;

  // Editing form state
  public editingId?: string;
  public compensationNumber: string = '';
  public compensationDate: string = getTodayIso();
  public counterpartyName: string = '';
  public counterpartyTaxId: string = '';
  public currency: Currency = 'PLN';
  public costItems: CompensationLineItem[] = [];
  public revenueItems: CompensationLineItem[] = [];
  public attachments: DocumentAttachmentItem[] = [];
  public notes: string = '';

  public costSearchQuery: string = '';
  public revSearchQuery: string = '';

  async ngOnInit(): Promise<void> {
    await this.loadData();
    if (this.initialCompensationId) {
      const hit = this.compensations.find((c) => c.id === this.initialCompensationId);
      if (hit) {
        this.openEditForm(hit);
        return;
      }
    }
    if (this.preselectedDoc) {
      this.startNewWithDocument(this.preselectedDoc);
    }
  }

  public isYearClosed(yr: number): boolean {
    return Boolean(this.app.configurations?.isYearClosed?.(yr));
  }

  private async loadData(): Promise<void> {
    this.loading = true;
    try {
      const yearsToLoad = [this.year];
      if (!this.isYearClosed(this.year - 1)) yearsToLoad.push(this.year - 1);
      if (!this.isYearClosed(this.year + 1)) yearsToLoad.push(this.year + 1);

      const [comps, ...docLists] = await Promise.all([
        this.financesService.getCompensations(this.year).catch(() => []),
        ...yearsToLoad.map((yr) => this.financesService.getDocuments(yr, { skipSign: true }).catch(() => []))
      ]);

      this.compensations = comps || [];
      const docMap = new Map<string, DocumentRecord>();
      for (const list of docLists) {
        for (const d of list || []) {
          if (d?.id && !docMap.has(d.id)) {
            docMap.set(d.id, d);
          }
        }
      }
      this.allCandidateDocs = Array.from(docMap.values());
    } finally {
      this.loading = false;
    }
  }

  public get nextSuggestedNumber(): string {
    const prefix = `KOMP/`;
    const maxNum = this.compensations.reduce((max, c) => {
      const m = (c.compensationNumber || '').match(/(\d+)\/\d{4}$/);
      return m ? Math.max(max, parseInt(m[1], 10) || 0) : max;
    }, 0);
    return `${prefix}${String(maxNum + 1).padStart(2, '0')}/${this.year}`;
  }

  public startNew(): void {
    this.editingId = undefined;
    this.compensationNumber = this.nextSuggestedNumber;
    this.compensationDate = getTodayIso();
    this.counterpartyName = '';
    this.counterpartyTaxId = '';
    this.currency = 'PLN';
    this.costItems = [];
    this.revenueItems = [];
    this.attachments = [];
    this.notes = '';
    this.costSearchQuery = '';
    this.revSearchQuery = '';
    this.viewMode = 'FORM';
  }

  public startNewWithDocument(doc: DocumentRecord): void {
    this.startNew();
    const isRev = doc.documentType === 'REVENUE';
    this.currency = (doc.currency || 'PLN') as Currency;
    this.counterpartyTaxId = (isRev ? doc.issuedToTaxId : doc.issuedByTaxId) || '';
    this.counterpartyName = (isRev ? doc.issuedTo || doc.issuedBy : doc.issuedBy) || '';
    if (!doc.originalCurrency) {
      this.addDocToSide(doc, isRev ? 'REVENUE' : 'COST');
    }
  }

  public openEditForm(comp: DocumentCompensationRecord): void {
    this.editingId = comp.id;
    this.compensationNumber = comp.compensationNumber;
    this.compensationDate = (comp.compensationDate || '').substring(0, 10) || getTodayIso();
    this.counterpartyName = comp.counterpartyName || '';
    this.counterpartyTaxId = comp.counterpartyTaxId || '';
    this.currency = comp.currency || 'PLN';
    this.costItems = (comp.costItems || []).map((i) => ({ ...i }));
    this.revenueItems = (comp.revenueItems || []).map((i) => ({ ...i }));
    this.attachments = (comp.attachments || []).map((a) => ({ ...a }));
    this.notes = comp.notes || '';
    this.costSearchQuery = '';
    this.revSearchQuery = '';
    this.viewMode = 'FORM';
  }

  public backToList(): void {
    if (this.preselectedDoc && !this.editingId) {
      this.dismiss();
      return;
    }
    this.viewMode = 'LIST';
  }

  public getDocRemaining(doc: DocumentRecord): number {
    const targetGross =
      doc.correctionGroupId && doc.groupTargetGrossAmount !== undefined
        ? Number(doc.groupTargetGrossAmount) || 0
        : Number(doc.grossAmount) || 0;
    const txPaid = Number(doc.paidAmount) || 0;
    const otherCompAmt = (doc.linkedCompensations || [])
      .filter((c) => c.compensationId !== this.editingId)
      .reduce((s, c) => s + (Number(c.amount) || 0), 0);
    const nonOtherCompPaid = Math.max(0, txPaid - (Number(doc.compensatedAmount) || 0) + otherCompAmt);
    return Math.max(0, round2(targetGross - nonOtherCompPaid));
  }

  public get costTotal(): number {
    return round2(this.costItems.reduce((s, i) => s + (Number(i.compensatedAmount) || 0), 0));
  }

  public get revenueTotal(): number {
    return round2(this.revenueItems.reduce((s, i) => s + (Number(i.compensatedAmount) || 0), 0));
  }

  public get imbalanceDelta(): number {
    return round2(Math.abs(this.costTotal - this.revenueTotal));
  }

  public get isBalanced(): boolean {
    return this.costTotal > 0 && this.revenueTotal > 0 && this.imbalanceDelta <= 0.01;
  }

  public get effectiveOffsetAmount(): number {
    return round2(Math.min(this.costTotal, this.revenueTotal));
  }

  public get canSaveCompensation(): boolean {
    return Boolean(this.compensationNumber.trim()) && this.costTotal > 0 && this.revenueTotal > 0;
  }

  public getCandidates(side: 'COST' | 'REVENUE'): DocumentRecord[] {
    const selectedIds = new Set(
      (side === 'COST' ? this.costItems : this.revenueItems).map((i) => i.docId)
    );
    const query = normalizeSearchText(side === 'COST' ? this.costSearchQuery : this.revSearchQuery);
    const targetNip = (this.counterpartyTaxId || '').trim();
    const targetNameNorm = normalizeSearchText(this.counterpartyName);

    return this.allCandidateDocs
      .filter((d) => {
        if (!d.id || selectedIds.has(d.id)) return false;
        if (d.status === 'CANCELLED' || d.status === 'DRAFT') return false;
        if (this.isYearClosed(d.year)) return false;
        if (!this.includeAdjacentOpenYears && d.year !== this.year) return false;
        if (d.originalCurrency || (d.currency || 'PLN').toUpperCase() !== this.currency) return false;
        if (side === 'REVENUE' ? d.documentType !== 'REVENUE' : d.documentType === 'REVENUE') return false;
        if (this.getDocRemaining(d) <= 0.01) return false;
        if (!query) return true;
        const party = side === 'REVENUE' ? (d.issuedTo || d.issuedBy) : d.issuedBy;
        const taxId = side === 'REVENUE' ? d.issuedToTaxId : d.issuedByTaxId;
        return matchesSearch(
          [d.invoiceNumber, d.ksefNumber, party, taxId, (Number(d.grossAmount) || 0).toFixed(2)].join(' '),
          query
        );
      })
      .sort((a, b) => {
        const aNip = side === 'REVENUE' ? a.issuedToTaxId : a.issuedByTaxId;
        const bNip = side === 'REVENUE' ? b.issuedToTaxId : b.issuedByTaxId;
        const aParty = normalizeSearchText(side === 'REVENUE' ? (a.issuedTo || a.issuedBy) : a.issuedBy);
        const bParty = normalizeSearchText(side === 'REVENUE' ? (b.issuedTo || b.issuedBy) : b.issuedBy);

        const aMatch = (targetNip && aNip === targetNip) || (targetNameNorm && aParty.includes(targetNameNorm.slice(0, 8)));
        const bMatch = (targetNip && bNip === targetNip) || (targetNameNorm && bParty.includes(targetNameNorm.slice(0, 8)));
        if (Boolean(aMatch) !== Boolean(bMatch)) return aMatch ? -1 : 1;
        return (b.issuedOn || '').localeCompare(a.issuedOn || '');
      })
      .slice(0, 30);
  }

  public addDocToSide(doc: DocumentRecord, side: 'COST' | 'REVENUE'): void {
    const rem = this.getDocRemaining(doc);
    const otherTotal = side === 'COST' ? this.revenueTotal : this.costTotal;
    const ownTotal = side === 'COST' ? this.costTotal : this.revenueTotal;
    const neededDiff = otherTotal > ownTotal ? round2(otherTotal - ownTotal) : 0;
    const defaultAmt = neededDiff > 0 ? round2(Math.min(rem, neededDiff)) : rem;

    const item: CompensationLineItem = {
      docId: doc.id,
      year: doc.year,
      documentType: side,
      invoiceNumber: doc.invoiceNumber || doc.ksefNumber || doc.id,
      issuedOn: doc.issuedOn || '',
      currency: doc.currency || 'PLN',
      compensatedAmount: defaultAmt
    };

    if (side === 'COST') {
      this.costItems = [...this.costItems, item];
    } else {
      this.revenueItems = [...this.revenueItems, item];
    }

    if (!this.counterpartyTaxId) {
      this.counterpartyTaxId = (side === 'REVENUE' ? doc.issuedToTaxId : doc.issuedByTaxId) || '';
    }
    if (!this.counterpartyName) {
      this.counterpartyName = (side === 'REVENUE' ? (doc.issuedTo || doc.issuedBy) : doc.issuedBy) || '';
    }
  }

  public removeLine(side: 'COST' | 'REVENUE', idx: number): void {
    if (side === 'COST') {
      this.costItems.splice(idx, 1);
    } else {
      this.revenueItems.splice(idx, 1);
    }
  }

  public onCurrencyChange(nextCurr: Currency): void {
    if (nextCurr === this.currency) return;
    this.currency = nextCurr;
    this.costItems = this.costItems.filter((i) => (i.currency || 'PLN').toUpperCase() === nextCurr);
    this.revenueItems = this.revenueItems.filter((i) => (i.currency || 'PLN').toUpperCase() === nextCurr);
  }

  public getDocPartyLabel(doc: DocumentRecord): string {
    return (doc.documentType === 'REVENUE' ? (doc.issuedTo || doc.issuedBy) : doc.issuedBy) || '-';
  }

  public async onFileSelected(event: any): Promise<void> {
    const file = event.target?.files?.[0];
    if (!file) return;
    this.isUploading = true;
    try {
      const uploadRes = await this.mediaService.uploadDocument(file);
      this.attachments.push({
        fileId: uploadRes.id,
        fileName: file.name,
        name: file.name,
        fileSize: file.size,
        contentType: file.type || 'application/pdf',
        url: uploadRes.url,
        s3Key: uploadRes.s3Key,
        uploadedAt: new Date().toISOString()
      });
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('FINANCES.DOCUMENTS.UPLOAD_ERROR'),
        duration: 3500,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.isUploading = false;
      if (event.target) event.target.value = '';
    }
  }

  public removeAttachment(idx: number): void {
    this.attachments.splice(idx, 1);
  }

  public async jumpToDoc(docId: string, docYear?: number): Promise<void> {
    if (!docId) return;
    await this.modalCtrl.dismiss({ changed: this.hasChanges }, this.hasChanges ? 'saved' : 'cancel');
    this.navService.jumpToDocument(docId, docYear || this.year);
  }

  public async saveCompensation(): Promise<void> {
    if (!this.canEdit || this.saving) return;
    if (!this.canSaveCompensation) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.COMPENSATIONS.VALIDATION_BALANCE'),
        duration: 3500,
        color: 'warning'
      });
      await toast.present();
      return;
    }

    const effectiveOffset = this.effectiveOffsetAmount;
    const scaledCostItems = scaleCompensationSideToTarget(this.costItems, effectiveOffset);
    const scaledRevenueItems = scaleCompensationSideToTarget(this.revenueItems, effectiveOffset);

    this.saving = true;
    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.SAVING') });
    await loading.present();
    try {
      const payload = new DocumentCompensationRecord({
        id: this.editingId,
        year: this.year,
        compensationNumber: this.compensationNumber.trim(),
        compensationDate: this.compensationDate || getTodayIso(),
        counterpartyName: this.counterpartyName.trim() || '-',
        counterpartyTaxId: this.counterpartyTaxId.trim(),
        currency: this.currency,
        costItems: scaledCostItems,
        revenueItems: scaledRevenueItems,
        totalCompensatedAmount: effectiveOffset,
        attachments: this.attachments,
        notes: this.notes.trim()
      });

      const saved = await this.financesService.saveCompensation(payload);
      this.hasChanges = true;
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.COMPENSATIONS.SAVE_SUCCESS'),
        duration: 2500,
        color: 'success'
      });
      await toast.present();

      if (this.preselectedDoc) {
        await this.modalCtrl.dismiss({ compensation: saved, changed: true }, 'saved');
        return;
      }

      await this.loadData();
      this.viewMode = 'LIST';
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('COMMON.SAVE_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
    } finally {
      this.saving = false;
      await loading.dismiss();
    }
  }

  public async deleteCompensation(comp: DocumentCompensationRecord): Promise<void> {
    if (!this.canEdit || !comp.id) return;
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.COMPENSATIONS.DELETE_TITLE'),
      message: this.translate.instant('FINANCES.COMPENSATIONS.DELETE_CONFIRM', { num: comp.compensationNumber }),
      buttons: [
        { text: this.translate.instant('COMMON.CANCEL'), role: 'cancel' },
        {
          text: this.translate.instant('COMMON.DELETE'),
          role: 'destructive',
          handler: async () => {
            const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.DELETING') });
            await loading.present();
            try {
              await this.financesService.deleteCompensation(comp.id, comp.year);
              this.hasChanges = true;
              await this.loadData();
              const toast = await this.toastCtrl.create({
                message: this.translate.instant('COMMON.DELETE_SUCCESS'),
                duration: 2500,
                color: 'success'
              });
              await toast.present();
            } catch (err: any) {
              const toast = await this.toastCtrl.create({
                message: err?.message || this.translate.instant('COMMON.DELETE_ERROR'),
                duration: 4000,
                color: 'danger'
              });
              await toast.present();
            } finally {
              await loading.dismiss();
            }
          }
        }
      ]
    });
    await alert.present();
  }

  public dismiss(): void {
    this.modalCtrl.dismiss({ changed: this.hasChanges }, this.hasChanges ? 'saved' : 'cancel');
  }
}
