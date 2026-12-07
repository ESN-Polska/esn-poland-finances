import { DestroyRef } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AlertController, ModalController } from '@ionic/angular';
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
      el.scrollIntoView({ behavior, block: 'center', inline: 'nearest' });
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
