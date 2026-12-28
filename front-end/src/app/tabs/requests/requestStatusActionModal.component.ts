import { Component, Input, OnInit } from '@angular/core';
import { ModalController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { FinancialRequest } from '@models/financial-request.model';
import { parseLocaleNumber } from '../../utils/number-utils';

export type RequestStatusActionMode = 'APPROVE' | 'CHANGES_REQUESTED' | 'REJECTED';

export interface RequestStatusActionModalResult {
  comment: string;
  corrected?: boolean;
  correctedAmount?: number;
  correctedAmountEUR?: number;
  correctionNote?: string;
}

@Component({
  selector: 'app-request-status-action-modal',
  template: `
    <ion-header>
      <ion-toolbar color="ideaToolbar">
        <ion-title class="modal-title">{{ headerTitle | translate }}</ion-title>
        <ion-buttons slot="end">
          <ion-button [title]="'COMMON.CLOSE' | translate" (click)="close()">
            <ion-icon name="close-outline" slot="icon-only"></ion-icon>
          </ion-button>
        </ion-buttons>
      </ion-toolbar>
    </ion-header>

    <ion-content class="modal-content-wrap">
      <div class="maxWidthContainer">
        <!-- Request Summary Card (matches MarkPaidModalComponent) -->
        <div class="summary-box">
          <div class="summary-row header-row">
            <span class="req-id">{{ request.displayId }}</span>
            <span class="req-amount">{{ amountDisplay }}</span>
          </div>
          <div class="summary-divider"></div>
          <div class="summary-grid">
            <div class="grid-item">
              <span class="grid-label">{{ 'REQUESTS.MANAGE_PANEL.APPLICANT' | translate }}</span>
              <span class="grid-value font-medium">{{ request.userDisplayName || request.userEmail || request.userId }}</span>
            </div>
            <div class="grid-item">
              <span class="grid-label">{{ 'COMMON.TYPE' | translate }}</span>
              <span class="grid-value">{{ ('REQUESTS.TYPES_SHORT.' + request.requestType) | translate }}</span>
            </div>
          </div>
        </div>

        <!-- Mode-specific helper description -->
        <p class="action-desc" *ngIf="mode === 'CHANGES_REQUESTED'">
          {{ 'REQUESTS.MANAGE_PANEL.REQUEST_CHANGES_DESC' | translate }}
        </p>
        <p class="action-desc" *ngIf="mode === 'REJECTED'">
          {{ 'REQUESTS.MANAGE_PANEL.REJECT_DESC' | translate }}
        </p>

        <!-- Comment / Remarks / Reason field -->
        <div class="field-group" *ngIf="mode === 'APPROVE'">
          <label class="field-label" for="statusActionComment">
            {{ 'REQUESTS.MANAGE_PANEL.OPTIONAL_COMMENT' | translate }}
          </label>
          <textarea
            id="statusActionComment"
            rows="2"
            class="std-textarea"
            [(ngModel)]="comment"
            [placeholder]="'REQUESTS.MANAGE_PANEL.OPTIONAL_COMMENT' | translate"
          ></textarea>
        </div>

        <div class="field-group" *ngIf="mode === 'CHANGES_REQUESTED'">
          <label class="field-label" for="statusActionRemarks">
            {{ 'REQUESTS.REVIEWER_REMARKS' | translate }} *
          </label>
          <textarea
            id="statusActionRemarks"
            rows="4"
            class="std-textarea"
            [class.is-invalid]="!!commentError"
            [(ngModel)]="comment"
            (ngModelChange)="commentError = ''"
            [placeholder]="'REQUESTS.MANAGE_PANEL.REQUIRED_CHANGES_PLACEHOLDER' | translate"
          ></textarea>
          <span class="field-error" *ngIf="commentError">{{ commentError }}</span>
        </div>

        <div class="field-group" *ngIf="mode === 'REJECTED'">
          <label class="field-label" for="statusActionReason">
            {{ 'REQUESTS.REJECTION_REASON' | translate }} *
          </label>
          <textarea
            id="statusActionReason"
            rows="4"
            class="std-textarea"
            [class.is-invalid]="!!commentError"
            [(ngModel)]="comment"
            (ngModelChange)="commentError = ''"
            [placeholder]="'REQUESTS.MANAGE_PANEL.REJECTION_REASON_PLACEHOLDER' | translate"
          ></textarea>
          <span class="field-error" *ngIf="commentError">{{ commentError }}</span>
        </div>

        <!-- Optional Correction block (on APPROVE for all request types) -->
        <div
          class="correction-card"
          [class.active]="corrected"
          *ngIf="mode === 'APPROVE'"
        >
          <div class="correction-header">
            <div class="correction-title-wrap">
              <span class="correction-title">{{ 'REQUESTS.REQUEST_CORRECTION.TOGGLE_LABEL' | translate }}</span>
              <span class="correction-desc">{{ 'REQUESTS.REQUEST_CORRECTION.TOGGLE_HINT' | translate }}</span>
            </div>
            <ion-toggle [(ngModel)]="corrected"></ion-toggle>
          </div>

          <div class="correction-fields" *ngIf="corrected">
            <!-- Single-currency amount input -->
            <div class="field-group" *ngIf="!isMixedCurrency">
              <label class="field-label" for="correctedAmountInput">
                {{ 'REQUESTS.REQUEST_CORRECTION.NEW_AMOUNT_LABEL' | translate:{ currency: requestCurrency } }}
              </label>
              <div class="currencyInputWrapper">
                <input
                  id="correctedAmountInput"
                  type="text"
                  inputmode="decimal"
                  class="std-input amount-input"
                  [class.is-invalid]="!!amountError"
                  [(ngModel)]="correctedAmountInput"
                  (ngModelChange)="amountError = ''"
                  maxlength="15"
                  placeholder="0,00"
                />
                <span class="currencySuffix">{{ requestCurrency }}</span>
              </div>
              <span class="field-hint">{{ 'REQUESTS.REQUEST_CORRECTION.NEW_AMOUNT_PH' | translate }}</span>
              <span class="field-error" *ngIf="amountError">{{ amountError }}</span>
            </div>

            <!-- Mixed-currency amount inputs (PLN + EUR) -->
            <ng-container *ngIf="isMixedCurrency">
              <div class="mixed-amount-grid">
                <div class="field-group">
                  <label class="field-label" for="correctedAmountPlnInput">
                    {{ 'REQUESTS.REQUEST_CORRECTION.NEW_AMOUNT_LABEL' | translate:{ currency: 'PLN' } }}
                  </label>
                  <div class="currencyInputWrapper">
                    <input
                      id="correctedAmountPlnInput"
                      type="text"
                      inputmode="decimal"
                      class="std-input amount-input"
                      [class.is-invalid]="!!amountError"
                      [(ngModel)]="correctedAmountInput"
                      (ngModelChange)="amountError = ''"
                      maxlength="15"
                      placeholder="0,00"
                    />
                    <span class="currencySuffix">PLN</span>
                  </div>
                  <span class="field-error" *ngIf="amountError">{{ amountError }}</span>
                </div>

                <div class="field-group">
                  <label class="field-label" for="correctedAmountEurInput">
                    {{ 'REQUESTS.REQUEST_CORRECTION.NEW_AMOUNT_LABEL' | translate:{ currency: 'EUR' } }}
                  </label>
                  <div class="currencyInputWrapper">
                    <input
                      id="correctedAmountEurInput"
                      type="text"
                      inputmode="decimal"
                      class="std-input amount-input"
                      [class.is-invalid]="!!amountEurError"
                      [(ngModel)]="correctedAmountEurInput"
                      (ngModelChange)="amountEurError = ''"
                      maxlength="15"
                      placeholder="0,00"
                    />
                    <span class="currencySuffix">EUR</span>
                  </div>
                  <span class="field-error" *ngIf="amountEurError">{{ amountEurError }}</span>
                </div>
              </div>
              <span class="field-hint">{{ 'REQUESTS.REQUEST_CORRECTION.NEW_AMOUNT_PH' | translate }}</span>
            </ng-container>

            <div class="field-group">
              <label class="field-label" for="correctionNoteInput">
                {{ 'REQUESTS.REQUEST_CORRECTION.NOTE_LABEL' | translate }} *
              </label>
              <textarea
                id="correctionNoteInput"
                rows="3"
                maxlength="500"
                class="std-textarea"
                [class.is-invalid]="!!noteError"
                [(ngModel)]="correctionNote"
                (ngModelChange)="noteError = ''"
                [placeholder]="'REQUESTS.REQUEST_CORRECTION.NOTE_PH' | translate"
              ></textarea>
              <span class="field-error" *ngIf="noteError">{{ noteError }}</span>
            </div>

            <div class="correction-hint-row">
              <ion-icon name="information-circle-outline"></ion-icon>
              <span>{{ 'REQUESTS.REQUEST_CORRECTION.MODAL_INFO_HINT' | translate }}</span>
            </div>
          </div>
        </div>
      </div>
    </ion-content>

    <ion-footer class="modal-footer">
      <ion-toolbar class="modal-footer-toolbar">
        <div class="modal-footer-actions">
          <ion-button fill="clear" color="medium" class="cancel-btn" (click)="close()">
            {{ 'COMMON.CANCEL' | translate }}
          </ion-button>
          <ion-button
            [color]="confirmColor"
            fill="solid"
            class="confirm-btn"
            (click)="confirm()"
          >
            <ion-icon [name]="confirmIcon" slot="start"></ion-icon>
            <span>{{ confirmLabel | translate }}</span>
          </ion-button>
        </div>
      </ion-toolbar>
    </ion-footer>
  `,
  styles: [
    `
      .modal-title {
        font-size: 1rem;
        padding-inline-end: 12px;
      }
      .modal-content-wrap {
        --background: var(--bg-body, #f8fafc);
      }
      .maxWidthContainer {
        max-width: 560px;
        margin: 0 auto;
        display: flex;
        flex-direction: column;
        gap: 16px;
        padding: 16px 16px 24px;
      }
      @media (max-width: 520px) {
        .maxWidthContainer {
          padding: 12px 12px 20px;
          gap: 12px;
        }
      }
      .modal-footer {
        border-top: 1px solid var(--border-color, #e2e8f0);
      }
      .modal-footer-toolbar {
        --background: var(--bg-card, #ffffff);
        --border-width: 0;
        --min-height: 0;
        --padding-top: 0;
        --padding-bottom: 0;
        --padding-start: 0;
        --padding-end: 0;
      }
      .modal-footer-actions {
        max-width: 560px;
        margin: 0 auto;
        display: flex;
        align-items: center;
        justify-content: flex-end;
        flex-wrap: wrap;
        gap: 8px;
        padding: 10px 16px calc(10px + env(safe-area-inset-bottom, 0px));
      }
      .confirm-btn {
        font-weight: 600;
        --border-radius: 6px;
        --box-shadow: none;
        --padding-start: 16px;
        --padding-end: 16px;
        border-radius: 6px;
        height: 38px;
        min-height: 38px;
        font-size: 0.84rem;
        letter-spacing: 0.03em;
        margin: 0;
      }
      .confirm-btn::part(native) {
        border-radius: 6px;
      }
      .cancel-btn {
        font-weight: 600;
        --border-radius: 6px;
        height: 38px;
        margin: 0;
      }
      @media (max-width: 520px) {
        .modal-footer-actions {
          padding: 10px 12px calc(12px + env(safe-area-inset-bottom, 0px));
        }
        .confirm-btn {
          --padding-start: 12px;
          --padding-end: 12px;
          font-size: 0.8rem;
        }
      }
      .summary-box {
        background: var(--bg-card, #ffffff);
        border: 1px solid var(--border-color, #e2e8f0);
        border-radius: 12px;
        padding: 14px 16px;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .summary-row.header-row {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
      }
      .req-id {
        font-weight: 700;
        font-size: 1.05rem;
        color: var(--ion-color-primary, #00aeef);
      }
      .req-amount {
        font-weight: 700;
        font-size: 1.05rem;
        color: var(--text-dark, #0f172a);
        font-variant-numeric: tabular-nums;
      }
      .summary-divider {
        height: 1px;
        background: var(--border-color, #e2e8f0);
      }
      .summary-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 10px 14px;
      }
      @media (max-width: 480px) {
        .summary-grid {
          grid-template-columns: minmax(0, 1fr);
        }
      }
      .grid-item {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
      }
      .grid-label {
        font-size: 0.7rem;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--text-medium, #64748b);
      }
      .grid-value {
        font-size: 0.88rem;
        color: var(--text-dark, #0f172a);
        overflow-wrap: anywhere;
      }
      .font-medium {
        font-weight: 600;
      }
      .action-desc {
        margin: 0;
        font-size: 0.86rem;
        line-height: 1.45;
        color: var(--text-medium, #475569);
      }
      .field-group {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .field-label {
        font-size: 0.75rem;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.03em;
        color: var(--text-medium, #64748b);
      }
      .field-hint {
        font-size: 0.76rem;
        color: var(--text-medium, #64748b);
      }
      .std-input,
      .std-textarea {
        width: 100%;
        border: 1px solid var(--border-color, #cbd5e1);
        border-radius: 8px;
        background: var(--bg-card, #ffffff);
        color: var(--text-dark, #0f172a);
        padding: 10px 12px;
        font-size: 0.95rem;
        outline: none;
        transition: border-color 0.15s ease;
      }
      .std-input:focus,
      .std-textarea:focus {
        border-color: var(--ion-color-primary, #00aeef);
      }
      .std-input.is-invalid,
      .std-textarea.is-invalid {
        border-color: var(--ion-color-danger, #eb445a);
      }
      .mixed-amount-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 10px;
      }
      @media (max-width: 480px) {
        .mixed-amount-grid {
          grid-template-columns: minmax(0, 1fr);
        }
      }
      .currencyInputWrapper {
        position: relative;
        display: flex;
        align-items: center;
      }
      .amount-input {
        text-align: right;
        padding-right: 48px;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
      }
      .currencySuffix {
        position: absolute;
        right: 14px;
        color: var(--text-medium, #64748b);
        font-weight: 600;
        pointer-events: none;
        font-size: 0.95rem;
      }
      .std-textarea {
        resize: vertical;
        min-height: 76px;
        font-size: 0.9rem;
      }
      .field-error {
        font-size: 0.78rem;
        color: var(--ion-color-danger, #eb445a);
      }
      .correction-card {
        background: var(--bg-card, #ffffff);
        border: 1px solid var(--border-color, #e2e8f0);
        border-radius: 12px;
        padding: 14px 16px;
        display: flex;
        flex-direction: column;
        gap: 14px;
        transition: border-color 0.15s ease, background-color 0.15s ease;
      }
      .correction-card.active {
        border-color: rgba(var(--ion-color-primary-rgb, 0, 174, 239), 0.45);
        background: rgba(var(--ion-color-primary-rgb, 0, 174, 239), 0.04);
      }
      .correction-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
      }
      .correction-title-wrap {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
      }
      .correction-title {
        font-size: 0.9rem;
        font-weight: 700;
        color: var(--text-dark, #0f172a);
      }
      .correction-desc {
        font-size: 0.8rem;
        color: var(--text-medium, #64748b);
        line-height: 1.35;
      }
      .correction-fields {
        display: flex;
        flex-direction: column;
        gap: 12px;
        padding-top: 8px;
        border-top: 1px solid var(--border-color, #e2e8f0);
      }
      .correction-hint-row {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        font-size: 0.78rem;
        line-height: 1.4;
        color: var(--text-medium, #64748b);
      }
      .correction-hint-row ion-icon {
        font-size: 1rem;
        color: var(--ion-color-primary, #00aeef);
        flex-shrink: 0;
        margin-top: 1px;
      }
      :host-context(body.dark) .std-input,
      :host-context(body.dark) .std-textarea {
        background: rgba(255, 255, 255, 0.05);
        border-color: rgba(255, 255, 255, 0.14);
        color: #f8fafc;
      }
      :host-context(body.dark) .summary-divider,
      :host-context(body.dark) .correction-fields {
        background: transparent;
        border-color: rgba(255, 255, 255, 0.1);
      }
      :host-context(body.dark) .summary-divider {
        background: rgba(255, 255, 255, 0.1);
      }
      :host-context(body.dark) .correction-card.active {
        border-color: rgba(56, 189, 248, 0.45);
        background: rgba(56, 189, 248, 0.08);
      }
      :host-context(body.dark) .modal-footer {
        border-top-color: rgba(255, 255, 255, 0.1);
      }
      :host-context(body.dark) .modal-footer-toolbar {
        --background: var(--bg-card, #1e293b);
      }
    `
  ]
})
export class RequestStatusActionModalComponent implements OnInit {
  @Input() request!: FinancialRequest;
  @Input() mode: RequestStatusActionMode = 'APPROVE';

  public comment = '';
  public commentError = '';
  public corrected = false;
  public correctedAmountInput = '';
  public correctedAmountEurInput = '';
  public correctionNote = '';
  public noteError = '';
  public amountError = '';
  public amountEurError = '';

  constructor(
    private modalCtrl: ModalController,
    private translate: TranslateService
  ) {}

  ngOnInit(): void {
    if (this.mode === 'APPROVE' && this.request?.corrected) {
      this.corrected = true;
      if (this.request.correctedAmount !== undefined && this.request.correctedAmount !== null) {
        this.correctedAmountInput = Number(this.request.correctedAmount).toFixed(2).replace('.', ',');
      }
      if (this.request.correctedAmountEUR !== undefined && this.request.correctedAmountEUR !== null) {
        this.correctedAmountEurInput = Number(this.request.correctedAmountEUR).toFixed(2).replace('.', ',');
      }
      this.correctionNote = this.request.correctionNote || '';
    }
  }

  public get isMixedCurrency(): boolean {
    return typeof this.request?.isMixedCurrency === 'function' && this.request.isMixedCurrency();
  }

  public get requestCurrency(): string {
    return (this.request?.currency || 'PLN').toUpperCase();
  }

  public get headerTitle(): string {
    if (this.mode === 'CHANGES_REQUESTED') return 'REQUESTS.MANAGE_PANEL.REQUEST_CHANGES_HEADER';
    if (this.mode === 'REJECTED') return 'REQUESTS.MANAGE_PANEL.REJECT_HEADER';
    return 'REQUESTS.MANAGE_PANEL.APPROVE_HEADER';
  }

  public get confirmLabel(): string {
    if (this.mode === 'CHANGES_REQUESTED') return 'REQUESTS.MANAGE_PANEL.SEND_REQUEST_CHANGES';
    if (this.mode === 'REJECTED') return 'REQUESTS.STATUSES.REJECTED';
    return 'REQUESTS.STATUSES.APPROVED';
  }

  public get confirmColor(): string {
    if (this.mode === 'CHANGES_REQUESTED') return 'warning';
    if (this.mode === 'REJECTED') return 'danger';
    return 'success';
  }

  public get confirmIcon(): string {
    if (this.mode === 'CHANGES_REQUESTED') return 'create-outline';
    if (this.mode === 'REJECTED') return 'close-circle-outline';
    return 'checkmark-circle-outline';
  }

  public get amountDisplay(): string {
    if (!this.request) return '';
    if (this.isMixedCurrency) {
      const pln = this.request.getOriginalGrossAmountPLN().toFixed(2).replace('.', ',');
      const eur = this.request.getOriginalGrossAmountEUR().toFixed(2).replace('.', ',');
      return `${pln} PLN + ${eur} EUR`;
    }
    const val =
      typeof this.request.getOriginalGrossAmount === 'function'
        ? this.request.getOriginalGrossAmount()
        : Number(this.request.totalGrossAmount) || 0;
    return `${val.toFixed(2).replace('.', ',')} ${this.requestCurrency}`;
  }

  public confirm(): void {
    this.commentError = '';
    this.amountError = '';
    this.amountEurError = '';
    this.noteError = '';

    const trimmedComment = (this.comment || '').trim();
    if (this.mode === 'CHANGES_REQUESTED' && !trimmedComment) {
      this.commentError = this.translate.instant('REQUESTS.MANAGE_PANEL.REMARKS_REQUIRED');
      return;
    }
    if (this.mode === 'REJECTED' && !trimmedComment) {
      this.commentError = this.translate.instant('REQUESTS.MANAGE_PANEL.REASON_REQUIRED');
      return;
    }

    if (this.mode === 'APPROVE') {
      let parsedAmount: number | undefined;
      let parsedAmountEur: number | undefined;
      let trimmedNote: string | undefined;
      if (this.corrected) {
        const raw = (this.correctedAmountInput || '').trim();
        if (raw) {
          const val = parseLocaleNumber(raw);
          if (val === undefined || !Number.isFinite(val) || val < 0) {
            this.amountError = this.translate.instant('REQUESTS.REQUEST_CORRECTION.INVALID_AMOUNT');
            return;
          }
          parsedAmount = Math.round(val * 100) / 100;
        }
        if (this.isMixedCurrency) {
          const rawEur = (this.correctedAmountEurInput || '').trim();
          if (rawEur) {
            const valEur = parseLocaleNumber(rawEur);
            if (valEur === undefined || !Number.isFinite(valEur) || valEur < 0) {
              this.amountEurError = this.translate.instant('REQUESTS.REQUEST_CORRECTION.INVALID_AMOUNT');
              return;
            }
            parsedAmountEur = Math.round(valEur * 100) / 100;
          }
        }
        trimmedNote = (this.correctionNote || '').trim();
        if (!trimmedNote) {
          this.noteError = this.translate.instant('REQUESTS.REQUEST_CORRECTION.NOTE_REQUIRED');
          return;
        }
      }

      const result: RequestStatusActionModalResult = {
        comment: trimmedComment,
        corrected: this.corrected,
        ...(this.corrected
          ? {
              correctedAmount: parsedAmount,
              ...(this.isMixedCurrency ? { correctedAmountEUR: parsedAmountEur } : {}),
              correctionNote: trimmedNote
            }
          : {})
      };
      this.modalCtrl.dismiss(result, 'confirm');
      return;
    }

    this.modalCtrl.dismiss({ comment: trimmedComment } as RequestStatusActionModalResult, 'confirm');
  }

  public close(): void {
    this.modalCtrl.dismiss(null, 'cancel');
  }
}
