import { Component, DestroyRef, EventEmitter, Input, OnChanges, OnDestroy, OnInit, Output, SimpleChanges, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AlertController, LoadingController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { DocumentAttachmentItem, DocumentRecord } from '@models/accounting-document.model';
import { Currency } from '@models/financial-request.model';
import { matchesSearch, normalizeSearchText } from '@models/search.util';
import {
  CompensationLineItem,
  DocumentCompensationRecord,
  getCompensationEffectiveDate
} from '@models/subledgers.model';
import { FinancesService } from '../../../../services/finances.service';
import { AppService } from '../../../../app.service';
import { MediaService } from '../../../../common/media.service';
import { FinancesDrawerEditor, confirmFinancesDrawerContinue } from '../../utils/finances-drawer.util';

function round2(v: number): number {
  return Math.round((Number(v) || 0) * 100) / 100;
}

@Component({
  selector: 'app-compensation-modal',
  templateUrl: './compensation-modal.component.html',
  styleUrls: ['./compensation-modal.component.scss']
})
export class CompensationModalComponent implements OnInit, OnChanges, OnDestroy, FinancesDrawerEditor {
  private destroyRef = inject(DestroyRef);
  private modalCtrl = inject(ModalController);
  private alertCtrl = inject(AlertController);
  private toastCtrl = inject(ToastController);
  private loadingCtrl = inject(LoadingController);
  private financesService = inject(FinancesService);
  private mediaService = inject(MediaService);
  private translate = inject(TranslateService);
  public app = inject(AppService);
  private uploadTracker = this.mediaService.createSessionUploadTracker();

  ngOnDestroy(): void {
    this.uploadTracker.destroy();
  }

  @Input() embeddedMode: boolean = false;
  @Input() year: number = new Date().getFullYear();
  @Input() canEdit: boolean = true;
  @Input() preselectedDoc?: DocumentRecord;
  @Input() initialCompensationId?: string;
  @Input() selectionNonce: number = 0;

  @Output() savedCompensation = new EventEmitter<DocumentCompensationRecord>();
  @Output() compensationsChanged = new EventEmitter<void>();
  @Output() openDocumentRequested = new EventEmitter<{ docId: string; year?: number }>();
  @Output() closedPanel = new EventEmitter<{ changed?: boolean; skipUnsavedCheck?: boolean }>();

  private initialized: boolean = false;
  private initialFormSnapshot: string = '';

  public viewMode: 'LIST' | 'FORM' = 'LIST';
  public loading: boolean = true;
  public saving: boolean = false;
  public isUploading: boolean = false;
  public hasChanges: boolean = false;

  public compensations: DocumentCompensationRecord[] = [];
  public allCandidateDocs: DocumentRecord[] = [];
  private docsById = new Map<string, DocumentRecord>();
  public includeAdjacentOpenYears: boolean = false;

  // Editing form state
  public editingId?: string;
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
    this.financesService.entityDeleted$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((ev) => {
      if (
        ev.kind === 'SUBLEDGER' &&
        ev.subledgerType === 'compensations' &&
        Boolean(this.editingId) &&
        ev.id === this.editingId
      ) {
        this.uploadTracker.cleanupAll();
        this.editingId = undefined;
        this.initialFormSnapshot = '';
        this.viewMode = 'LIST';
      }
    });
    await this.applyInputs(true);
    this.initialized = true;
  }

  async ngOnChanges(changes: SimpleChanges): Promise<void> {
    if (!this.initialized) return;
    if (
      changes['year'] ||
      changes['initialCompensationId'] ||
      changes['preselectedDoc'] ||
      changes['selectionNonce']
    ) {
      await this.applyInputs(true);
    }
  }

  private async applyInputs(reloadData: boolean): Promise<void> {
    if (reloadData) {
      await this.loadData();
    }
    if (this.initialCompensationId) {
      const hit = this.compensations.find((c) => c.id === this.initialCompensationId);
      if (hit) {
        this.openEditForm(hit);
        return;
      }
    }
    if (this.preselectedDoc) {
      this.startNewWithDocument(this.preselectedDoc);
      return;
    }
    this.editingId = undefined;
    this.initialFormSnapshot = '';
    this.viewMode = 'LIST';
  }

  public get drawerTitle(): string {
    if (this.viewMode === 'LIST') {
      return this.translate.instant('FINANCES.COMPENSATIONS.TITLE');
    }
    return this.translate.instant(
      this.editingId ? 'FINANCES.COMPENSATIONS.EDIT_TITLE' : 'FINANCES.COMPENSATIONS.ADD_TITLE'
    );
  }

  private buildFormSnapshot(): string {
    return JSON.stringify({
      editingId: this.editingId || '',
      counterpartyName: this.counterpartyName.trim(),
      counterpartyTaxId: this.counterpartyTaxId.trim(),
      currency: this.currency,
      costItems: (this.costItems || []).map((i) => ({ docId: i.docId, amt: round2(i.compensatedAmount) })),
      revenueItems: (this.revenueItems || []).map((i) => ({ docId: i.docId, amt: round2(i.compensatedAmount) })),
      attachments: (this.attachments || []).map((a) => a.s3Key || a.fileId || a.url || a.fileName || a.name || ''),
      notes: this.notes.trim()
    });
  }

  public hasUnsavedChanges(): boolean {
    if (this.viewMode !== 'FORM' || !this.initialFormSnapshot) return false;
    return this.buildFormSnapshot() !== this.initialFormSnapshot;
  }

  public async saveAndReturn(): Promise<boolean> {
    return this.saveCompensation();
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

      const docMap = new Map<string, DocumentRecord>();
      for (const list of docLists) {
        for (const d of list || []) {
          if (d?.id && !docMap.has(d.id)) {
            docMap.set(d.id, d);
          }
        }
      }
      if (this.preselectedDoc?.id && !docMap.has(this.preselectedDoc.id)) {
        docMap.set(this.preselectedDoc.id, this.preselectedDoc);
      }
      this.docsById = docMap;
      this.allCandidateDocs = Array.from(docMap.values());

      this.compensations = (comps || [])
        .map((c) => this.hydrateCompensationFromLiveDocs(c))
        .sort((a, b) => {
          const dateCmp = this.getCompDisplayDate(b).localeCompare(this.getCompDisplayDate(a));
          if (dateCmp !== 0) return dateCmp;
          return (b.updatedAt || '').localeCompare(a.updatedAt || '');
        });
    } finally {
      this.loading = false;
    }
  }

  private hydrateLineItemFromLiveDoc(item: CompensationLineItem): CompensationLineItem {
    const liveDoc = item?.docId ? this.docsById.get(item.docId) : undefined;
    if (!liveDoc) return { ...item };
    return {
      ...item,
      invoiceNumber: liveDoc.invoiceNumber || liveDoc.ksefNumber || item.invoiceNumber || liveDoc.id,
      issuedOn: (liveDoc.issuedOn || '').substring(0, 10) || item.issuedOn || '',
      year: liveDoc.year || item.year
    };
  }

  private hydrateCompensationFromLiveDocs(comp: DocumentCompensationRecord): DocumentCompensationRecord {
    const costItems = (comp.costItems || []).map((i) => this.hydrateLineItemFromLiveDoc(i));
    const revenueItems = (comp.revenueItems || []).map((i) => this.hydrateLineItemFromLiveDoc(i));
    return new DocumentCompensationRecord({
      ...comp,
      costItems,
      revenueItems,
      compensationDate: getCompensationEffectiveDate({
        costItems,
        revenueItems,
        compensationDate: comp.compensationDate,
        updatedAt: comp.updatedAt
      })
    });
  }

  public getCompDisplayDate(comp: DocumentCompensationRecord): string {
    return getCompensationEffectiveDate(comp);
  }

  public startNew(): void {
    this.uploadTracker.cleanupAll();
    this.editingId = undefined;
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
    this.initialFormSnapshot = this.buildFormSnapshot();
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
    this.initialFormSnapshot = this.buildFormSnapshot();
  }

  public openEditForm(comp: DocumentCompensationRecord): void {
    this.uploadTracker.cleanupAll();
    this.editingId = comp.id;
    this.counterpartyName = comp.counterpartyName || '';
    this.counterpartyTaxId = comp.counterpartyTaxId || '';
    this.currency = comp.currency || 'PLN';
    this.costItems = (comp.costItems || []).map((i) => this.hydrateLineItemFromLiveDoc(i));
    this.revenueItems = (comp.revenueItems || []).map((i) => this.hydrateLineItemFromLiveDoc(i));
    this.attachments = (comp.attachments || []).map((a) => ({ ...a }));
    this.notes = comp.notes || '';
    this.costSearchQuery = '';
    this.revSearchQuery = '';
    this.viewMode = 'FORM';
    this.initialFormSnapshot = this.buildFormSnapshot();
  }

  public async backToList(): Promise<void> {
    if (this.preselectedDoc && !this.editingId) {
      this.dismiss();
      return;
    }
    if (this.hasUnsavedChanges()) {
      const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
      if (!canContinue) return;
    }
    this.uploadTracker.cleanupAll();
    this.initialFormSnapshot = '';
    this.viewMode = 'LIST';
  }

  public getDocTargetGross(doc: DocumentRecord): number {
    return round2(
      doc.correctionGroupId && doc.groupTargetGrossAmount !== undefined
        ? Number(doc.groupTargetGrossAmount) || 0
        : Number(doc.grossAmount) || 0
    );
  }

  public getDocRemaining(doc: DocumentRecord): number {
    const targetGross = this.getDocTargetGross(doc);
    const txPaid = Number(doc.paidAmount) || 0;
    const otherCompAmt = (doc.linkedCompensations || [])
      .filter((c) => c.compensationId !== this.editingId)
      .reduce((s, c) => s + (Number(c.amount) || 0), 0);
    const nonOtherCompPaid = Math.max(0, txPaid - (Number(doc.compensatedAmount) || 0) + otherCompAmt);
    return Math.max(0, round2(targetGross - nonOtherCompPaid));
  }

  public getLineNumAmount(item: CompensationLineItem): number {
    return Math.max(0, round2(Number(item?.compensatedAmount) || 0));
  }

  public getLineDocTargetGross(item: CompensationLineItem): number | null {
    const doc = item?.docId ? this.docsById.get(item.docId) : undefined;
    return doc ? this.getDocTargetGross(doc) : null;
  }

  public getLineDocAvailable(item: CompensationLineItem): number | null {
    const doc = item?.docId ? this.docsById.get(item.docId) : undefined;
    return doc ? this.getDocRemaining(doc) : null;
  }

  public isLineFullAvailable(item: CompensationLineItem): boolean {
    const available = this.getLineDocAvailable(item);
    if (available === null || available <= 0) return false;
    return Math.abs(this.getLineNumAmount(item) - available) <= 0.005;
  }

  public isLineOverAvailable(item: CompensationLineItem): boolean {
    const available = this.getLineDocAvailable(item);
    if (available === null) return false;
    return round2(Number(item?.compensatedAmount) || 0) > round2(available) + 0.005;
  }

  public getLineCompPercent(item: CompensationLineItem): number {
    const refTotal = this.getLineDocAvailable(item) ?? this.getLineDocTargetGross(item);
    if (!refTotal || refTotal <= 0) return 0;
    return Math.min(100, Math.round((this.getLineNumAmount(item) / refTotal) * 100));
  }

  public setLineToAvailable(item: CompensationLineItem): void {
    const available = this.getLineDocAvailable(item);
    if (available !== null && available >= 0) {
      item.compensatedAmount = round2(available);
    }
  }

  public get hasNonPositiveLineAmount(): boolean {
    return [...this.costItems, ...this.revenueItems].some(
      (i) => !Number.isFinite(Number(i.compensatedAmount)) || round2(Number(i.compensatedAmount) || 0) <= 0
    );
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
    return this.costTotal > 0 && this.revenueTotal > 0 && this.imbalanceDelta === 0;
  }

  public get effectiveOffsetAmount(): number {
    return round2(Math.min(this.costTotal, this.revenueTotal));
  }

  public get canSaveCompensation(): boolean {
    return this.isBalanced && !this.hasNonPositiveLineAmount;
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
      this.uploadTracker.track(uploadRes.s3Key);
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
    const [removed] = this.attachments.splice(idx, 1);
    this.uploadTracker.release(removed?.s3Key);
  }

  public async jumpToDoc(docId: string, docYear?: number): Promise<void> {
    if (!docId) return;
    if (this.embeddedMode) {
      this.openDocumentRequested.emit({ docId, year: docYear || this.year });
      return;
    }
    const canContinue = await confirmFinancesDrawerContinue(this.alertCtrl, this.translate, this);
    if (!canContinue) return;
    await this.modalCtrl.dismiss(
      { changed: this.hasChanges, jumpToDoc: { docId, year: docYear || this.year } },
      this.hasChanges ? 'saved' : 'cancel'
    );
  }

  public async saveCompensation(): Promise<boolean> {
    if (!this.canEdit || this.saving) return false;
    if (!this.canSaveCompensation) {
      const msgKey = this.hasNonPositiveLineAmount
        ? 'FINANCES.COMPENSATIONS.VALIDATION_POSITIVE_AMOUNTS'
        : this.costTotal <= 0 || this.revenueTotal <= 0
          ? 'FINANCES.COMPENSATIONS.VALIDATION_BALANCE'
          : 'FINANCES.COMPENSATIONS.VALIDATION_EQUAL_SIDES';
      const toast = await this.toastCtrl.create({
        message: this.translate.instant(msgKey),
        duration: 3500,
        color: 'warning'
      });
      await toast.present();
      return false;
    }

    const effectiveOffset = this.costTotal;
    const normalizedCostItems = this.costItems.map((i) => ({ ...i, compensatedAmount: round2(i.compensatedAmount) }));
    const normalizedRevenueItems = this.revenueItems.map((i) => ({
      ...i,
      compensatedAmount: round2(i.compensatedAmount)
    }));

    this.saving = true;
    const loading = await this.loadingCtrl.create({ message: this.translate.instant('COMMON.SAVING') });
    await loading.present();
    try {
      const payload = new DocumentCompensationRecord({
        id: this.editingId,
        year: this.year,
        compensationDate: getCompensationEffectiveDate({
          costItems: normalizedCostItems,
          revenueItems: normalizedRevenueItems
        }),
        counterpartyName: this.counterpartyName.trim() || '-',
        counterpartyTaxId: this.counterpartyTaxId.trim(),
        currency: this.currency,
        costItems: normalizedCostItems,
        revenueItems: normalizedRevenueItems,
        totalCompensatedAmount: effectiveOffset,
        attachments: this.attachments,
        notes: this.notes.trim()
      });

      const saved = await this.financesService.saveCompensation(payload);
      this.uploadTracker.markSaved((saved.attachments || this.attachments).map((a: any) => a?.s3Key));
      this.hasChanges = true;
      this.savedCompensation.emit(saved);
      this.compensationsChanged.emit();
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('FINANCES.COMPENSATIONS.SAVE_SUCCESS'),
        duration: 2500,
        color: 'success'
      });
      await toast.present();

      if (this.embeddedMode) {
        this.initialFormSnapshot = '';
        if (this.preselectedDoc) {
          this.closedPanel.emit({ changed: true, skipUnsavedCheck: true });
          return true;
        }
        await this.loadData();
        this.viewMode = 'LIST';
        return true;
      }

      if (this.preselectedDoc) {
        await this.modalCtrl.dismiss({ compensation: saved, changed: true }, 'saved');
        return true;
      }

      await this.loadData();
      this.initialFormSnapshot = '';
      this.viewMode = 'LIST';
      return true;
    } catch (err: any) {
      const toast = await this.toastCtrl.create({
        message: err?.message || this.translate.instant('COMMON.SAVE_ERROR'),
        duration: 4000,
        color: 'danger'
      });
      await toast.present();
      return false;
    } finally {
      this.saving = false;
      await loading.dismiss();
    }
  }

  public async deleteCompensation(comp: DocumentCompensationRecord): Promise<void> {
    if (!this.canEdit || !comp.id) return;
    const docsLabel = [
      ...(comp.costItems || []).map((i) => i.invoiceNumber),
      ...(comp.revenueItems || []).map((i) => i.invoiceNumber)
    ]
      .filter(Boolean)
      .slice(0, 3)
      .join(', ');
    const summaryLabel = [comp.counterpartyName, docsLabel].filter(Boolean).join(' — ') || '';
    const alert = await this.alertCtrl.create({
      header: this.translate.instant('FINANCES.COMPENSATIONS.DELETE_TITLE'),
      message: this.translate.instant('FINANCES.COMPENSATIONS.DELETE_CONFIRM', { num: summaryLabel }),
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
              if (this.editingId === comp.id) {
                this.uploadTracker.cleanupAll();
                this.editingId = undefined;
                this.initialFormSnapshot = '';
                this.viewMode = 'LIST';
              }
              this.hasChanges = true;
              this.compensationsChanged.emit();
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
    this.uploadTracker.cleanupAll();
    if (this.embeddedMode) {
      this.closedPanel.emit({ changed: this.hasChanges });
      return;
    }
    this.modalCtrl.dismiss({ changed: this.hasChanges }, this.hasChanges ? 'saved' : 'cancel');
  }
}
