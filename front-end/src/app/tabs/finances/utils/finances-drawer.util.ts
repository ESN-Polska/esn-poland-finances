import { DestroyRef } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AlertController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Observable } from 'rxjs';
import { FinancesDeletedEntityEvent } from '../../../services/finances.service';

export const FINANCES_DESKTOP_BREAKPOINT_PX = 1100;
export const FINANCES_HIGHLIGHT_DURATION_MS = 2600;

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

/**
 * Prompts Save / Discard / Stay if the active drawer editor has unsaved changes.
 */
export async function confirmFinancesDrawerContinue(
  alertCtrl: AlertController,
  translate: TranslateService,
  editor?: FinancesDrawerEditor | null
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
        message: translate.instant('FINANCES.DOCUMENTS.UNSAVED_CHANGES_MSG'),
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
            text: translate.instant('FINANCES.DOCUMENTS.UNSAVED_SAVE_BTN'),
            handler: async () => {
              const saved = await editor.saveAndReturn();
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
        message: translate.instant('FINANCES.INBOX.UNSAVED_INBOX_MSG'),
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
            text: translate.instant('FINANCES.INBOX.SAVE_DRAFT_IN_INBOX_BTN'),
            handler: async () => {
              const saved = await editor.saveInboxDraftAndReturn!();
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

/**
 * Copies clicked OCR text to clipboard (with fallback) and shows a short confirmation toast.
 */
export async function copyOcrTextToClipboard(
  rawText: string,
  toastCtrl: ToastController,
  translate: TranslateService
): Promise<void> {
  const cleanText = String(rawText || '').trim();
  if (!cleanText) return;

  let copied = false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(cleanText);
      copied = true;
    } catch {
      copied = false;
    }
  }

  if (!copied && typeof document !== 'undefined') {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = cleanText;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      copied = document.execCommand('copy');
      document.body.removeChild(textarea);
    } catch {
      copied = false;
    }
  }

  if (copied) {
    const previewText = cleanText.length > 60 ? `${cleanText.slice(0, 57)}...` : cleanText;
    const toast = await toastCtrl.create({
      message: translate.instant('FINANCES.DOCUMENTS.OCR_COPIED_TO_CLIPBOARD', { text: previewText }),
      duration: 1800,
      color: 'success'
    });
    await toast.present();
  }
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
