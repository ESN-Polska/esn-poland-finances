import { ModalController } from '@ionic/angular';
import { DocumentScannerModalComponent } from './document-scanner-modal.component';

/**
 * Opens the multi-page phone/browser document scanner modal and returns the generated PDF File, or null on cancel.
 */
export async function openDocumentScannerModal(
  modalCtrl: ModalController,
  defaultFileName: string
): Promise<File | null> {
  const modal = await modalCtrl.create({
    component: DocumentScannerModalComponent,
    componentProps: { defaultFileName },
    cssClass: 'modal-large',
    backdropDismiss: false
  });
  await modal.present();
  const { data, role } = await modal.onWillDismiss();
  if (role === 'scanned' && data?.file instanceof File) {
    return data.file;
  }
  return null;
}
