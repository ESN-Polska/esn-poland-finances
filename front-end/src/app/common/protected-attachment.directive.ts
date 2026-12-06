import { Directive, HostListener, Input } from '@angular/core';
import { AttachmentContextType, AttachmentLike, AttachmentSignContext, MediaService } from './media.service';

@Directive({
  selector: '[appProtectedAttachment]',
  standalone: true
})
export class ProtectedAttachmentDirective {
  @Input('appProtectedAttachment') attachment?: AttachmentLike | null;
  @Input() attachmentContextType?: AttachmentContextType;
  @Input() attachmentContextId?: string;
  @Input() attachmentItemKind?: string;
  @Input() attachmentItemId?: string;

  constructor(private mediaService: MediaService) {}

  private buildContext(): AttachmentSignContext | undefined {
    if (!this.attachmentContextType && !this.attachmentContextId && !this.attachmentItemKind && !this.attachmentItemId) {
      return undefined;
    }
    return {
      contextType: this.attachmentContextType,
      contextId: this.attachmentContextId,
      itemKind: this.attachmentItemKind,
      itemId: this.attachmentItemId
    };
  }

  @HostListener('click', ['$event'])
  public onClick(event: MouseEvent): void {
    if (!this.attachment) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      // If user modifier-clicks and URL is expired, still refresh cleanly via openProtectedAttachment
      if (this.attachment.s3Key && this.mediaService.needsRefresh(this.attachment.url, this.attachment.s3Key)) {
        void this.mediaService.openProtectedAttachment(this.attachment, this.buildContext(), event);
      }
      return;
    }
    void this.mediaService.openProtectedAttachment(this.attachment, this.buildContext(), event);
  }

  @HostListener('auxclick', ['$event'])
  public onAuxClick(event: MouseEvent): void {
    if (event.button !== 1 || !this.attachment) return;
    if (this.attachment.s3Key && this.mediaService.needsRefresh(this.attachment.url, this.attachment.s3Key)) {
      void this.mediaService.openProtectedAttachment(this.attachment, this.buildContext(), event);
    }
  }
}
