import { DestroyRef } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AlertController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Observable } from 'rxjs';
import { FinancesDeletedEntityEvent } from '../../../services/finances.service';
import { copyTextToClipboard } from '../../../utils/clipboard-utils';

export const FINANCES_DESKTOP_BREAKPOINT_PX = 1100;
export const FINANCES_HIGHLIGHT_DURATION_MS = 2600;
export const FINANCES_PAGE_SIZE_OPTIONS = [25, 50, 100];
export const FINANCES_BLOCKING_OVERLAY_SELECTOR =
  'ion-modal, ion-alert, ion-popover, ion-action-sheet, ion-loading, ion-picker, ion-menu.show-menu';

/**
 * Checks whether a drawer or modal editor host is currently visible and not obscured by
 * a higher-priority Ionic overlay (alert, popover, loading, nested modal, etc.).
 */
export function isFinancesShortcutTargetActive(hostEl: HTMLElement | null | undefined): boolean {
  if (!hostEl || hostEl.getClientRects().length === 0) {
    return false;
  }
  const ownModal = hostEl.closest('ion-modal');
  const overlays = Array.from(document.querySelectorAll(FINANCES_BLOCKING_OVERLAY_SELECTOR)).filter(
    (el) => !el.classList.contains('overlay-hidden')
  );
  if (!ownModal) {
    return overlays.length === 0;
  }
  if (!overlays.includes(ownModal)) {
    return false;
  }
  const ownZIndex = Number(window.getComputedStyle(ownModal).zIndex) || 0;
  return !overlays.some((el) => {
    if (el === ownModal) return false;
    const zIndex = Number(window.getComputedStyle(el).zIndex) || 0;
    return zIndex >= ownZIndex;
  });
}

export function loadSavedFinancesPageSize(storageKey: string, defaultSize = 25): number {
  try {
    const saved = Number(localStorage.getItem(storageKey));
    if (FINANCES_PAGE_SIZE_OPTIONS.includes(saved)) return saved;
  } catch {
    // Ignore storage access failures
  }
  return defaultSize;
}

export function saveFinancesPageSize(storageKey: string, size: number): void {
  try {
    localStorage.setItem(storageKey, String(size));
  } catch {
    // Ignore storage access failures
  }
}

export interface FinancesDrawerEditor {
  hasUnsavedChanges(): boolean;
  saveAndReturn(): Promise<any>;
  saveInboxDraftAndReturn?: () => Promise<boolean>;
}

export function isFinancesDesktopViewport(): boolean {
  return typeof window !== 'undefined' && window.innerWidth >= FINANCES_DESKTOP_BREAKPOINT_PX;
}

export function scrollActiveFinancesRowIntoView(
  elementId: string,
  behavior: ScrollBehavior = 'auto',
  delayMs: number = 55,
  onScrolled?: () => void
): void {
  if (!elementId) return;
  setTimeout(() => {
    const el = document.getElementById(elementId);
    if (el) {
      const block: ScrollLogicalPosition = behavior === 'smooth' ? 'center' : 'nearest';
      el.scrollIntoView({ behavior, block, inline: 'nearest' });
    }
    onScrolled?.();
  }, delayMs);
}

let isConfirmingFinancesDrawer = false;

async function promptUnsavedDrawerChoice(
  alertCtrl: AlertController,
  translate: TranslateService,
  editor: FinancesDrawerEditor | null | undefined,
  options: {
    messageKey: string;
    saveLabelKey: string;
    onSave: () => Promise<any>;
  }
): Promise<boolean> {
  if (!editor?.hasUnsavedChanges()) {
    return true;
  }
  if (isConfirmingFinancesDrawer) {
    return false;
  }
  isConfirmingFinancesDrawer = true;

  return new Promise<boolean>(async (resolve) => {
    let resolved = false;
    const done = (val: boolean) => {
      if (!resolved) {
        resolved = true;
        isConfirmingFinancesDrawer = false;
        resolve(val);
      }
    };

    try {
      const alert = await alertCtrl.create({
        header: translate.instant('FINANCES.DOCUMENTS.UNSAVED_CHANGES_TITLE'),
        message: translate.instant(options.messageKey),
        buttons: [
          {
            text: translate.instant('FINANCES.DOCUMENTS.UNSAVED_STAY_BTN'),
            role: 'cancel',
            handler: () => done(false)
          },
          {
            text: translate.instant('FINANCES.DOCUMENTS.UNSAVED_DISCARD_BTN'),
            role: 'destructive',
            handler: () => done(true)
          },
          {
            text: translate.instant(options.saveLabelKey),
            handler: async () => {
              const saved = await options.onSave();
              done(Boolean(saved));
              return true;
            }
          }
        ]
      });
      await alert.present();
      void alert.onDidDismiss().then(() => done(false));
    } catch {
      done(false);
    }
  });
}

/**
 * Prompts Save / Discard / Stay if the active drawer editor has unsaved changes.
 */
export async function confirmFinancesDrawerContinue(
  alertCtrl: AlertController,
  translate: TranslateService,
  editor?: FinancesDrawerEditor | null
): Promise<boolean> {
  return promptUnsavedDrawerChoice(alertCtrl, translate, editor, {
    messageKey: 'FINANCES.DOCUMENTS.UNSAVED_CHANGES_MSG',
    saveLabelKey: 'FINANCES.DOCUMENTS.UNSAVED_SAVE_BTN',
    onSave: () => editor!.saveAndReturn()
  });
}

/**
 * Prompts Save Draft in Inbox / Discard / Stay when interrupting a modified Inbox review item.
 */
export async function confirmInboxDrawerContinue(
  alertCtrl: AlertController,
  translate: TranslateService,
  editor?: FinancesDrawerEditor | null
): Promise<boolean> {
  if (!editor?.hasUnsavedChanges()) {
    return true;
  }
  if (!editor.saveInboxDraftAndReturn) {
    return confirmFinancesDrawerContinue(alertCtrl, translate, editor);
  }
  return promptUnsavedDrawerChoice(alertCtrl, translate, editor, {
    messageKey: 'FINANCES.INBOX.UNSAVED_INBOX_MSG',
    saveLabelKey: 'FINANCES.INBOX.SAVE_DRAFT_IN_INBOX_BTN',
    onSave: () => editor.saveInboxDraftAndReturn!()
  });
}

/**
 * Dismisses a modal automatically (without prompting unsaved changes) if the record it is editing is deleted.
 */
export function closeModalOnEntityDeleted(
  destroyRef: DestroyRef,
  entityDeleted$: Observable<FinancesDeletedEntityEvent>,
  modalCtrl: ModalController,
  matches: (ev: FinancesDeletedEntityEvent) => boolean,
  onBeforeDismiss?: () => void
): void {
  entityDeleted$.pipe(takeUntilDestroyed(destroyRef)).subscribe((ev) => {
    if (!matches(ev)) return;
    onBeforeDismiss?.();
    void modalCtrl.dismiss({ deleted: true }, 'deleted').catch(() => {});
  });
}

async function copyAndShowToast(
  rawText: string | undefined,
  toastCtrl: ToastController,
  messageFactory: (cleanText: string) => string,
  position?: 'top' | 'bottom' | 'middle'
): Promise<void> {
  const cleanText = String(rawText || '').trim();
  if (!cleanText) return;

  if (await copyTextToClipboard(cleanText)) {
    const toast = await toastCtrl.create({
      message: messageFactory(cleanText),
      duration: 1800,
      color: 'success',
      ...(position ? { position } : {})
    });
    await toast.present();
  }
}

/**
 * Copies clicked OCR text to clipboard (with fallback) and shows a short confirmation toast.
 */
export async function copyOcrTextToClipboard(
  rawText: string,
  toastCtrl: ToastController,
  translate: TranslateService
): Promise<void> {
  await copyAndShowToast(
    rawText,
    toastCtrl,
    (cleanText) => {
      const previewText = cleanText.length > 60 ? `${cleanText.slice(0, 57)}...` : cleanText;
      return translate.instant('FINANCES.DOCUMENTS.OCR_COPIED_TO_CLIPBOARD', { text: previewText });
    },
    'bottom'
  );
}

/**
 * Copies a budget / sub-budget code to clipboard and shows a short confirmation toast.
 */
export async function copyCodeWithToast(
  rawCode: string | undefined,
  toastCtrl: ToastController,
  translate: TranslateService,
  event?: Event
): Promise<void> {
  if (event) event.stopPropagation();
  await copyAndShowToast(rawCode, toastCtrl, (code) =>
    translate.instant('FINANCES.BUDGET.CODE_COPIED', { code })
  );
}

/**
 * Optimistically toggles `isFlagged` on a document or transaction, rolls back on error,
 * and shows uniform toast feedback.
 */
export async function toggleFlaggableEntity<T extends { id?: string; isFlagged?: boolean }>(params: {
  entity: T;
  persist: (nextFlagged: boolean) => Promise<{ isFlagged: boolean }>;
  toastCtrl: ToastController;
  translate: TranslateService;
  onSuccess?: (nextFlagged: boolean) => void;
}): Promise<boolean | null> {
  const { entity, persist, toastCtrl, translate, onSuccess } = params;
  const prevFlagged = Boolean(entity.isFlagged);
  const nextFlagged = !prevFlagged;
  entity.isFlagged = nextFlagged;
  try {
    const res = await persist(nextFlagged);
    entity.isFlagged = Boolean(res.isFlagged);
    onSuccess?.(entity.isFlagged);
    const toast = await toastCtrl.create({
      message: translate.instant(entity.isFlagged ? 'FINANCES.FLAGS.FLAGGED_ON' : 'FINANCES.FLAGS.FLAGGED_OFF'),
      duration: 1800,
      color: entity.isFlagged ? 'warning' : 'medium'
    });
    await toast.present();
    return entity.isFlagged;
  } catch (err: any) {
    entity.isFlagged = prevFlagged;
    const toast = await toastCtrl.create({
      message: err?.error?.message || err?.message || translate.instant('FINANCES.FLAGS.FLAG_ERROR'),
      duration: 3000,
      color: 'danger'
    });
    await toast.present();
    return null;
  }
}
