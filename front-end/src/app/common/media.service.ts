import { Injectable } from '@angular/core';
import { IDEAApiService } from '@idea-ionic/common';
import { ToastController } from '@ionic/angular';

export type AttachmentContextType =
  | 'request'
  | 'document'
  | 'document_inbox'
  | 'subledger'
  | 'fiscal'
  | 'closed_year'
  | 'assigned_context';

export interface AttachmentSignContext {
  contextType?: AttachmentContextType;
  contextId?: string;
  itemKind?: string;
  itemId?: string;
}

export interface AttachmentLike {
  url?: string;
  s3Key?: string;
  ocrUrl?: string;
  ocrS3Key?: string;
}

const PRIVATE_S3_PREFIXES = ['/documents/', '/receipts/', '/ocr-cache/'];

export function isPrivateCdnUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return PRIVATE_S3_PREFIXES.some((prefix) => parsed.pathname.startsWith(prefix));
  } catch {
    return false;
  }
}

export function isPresignedUrlExpired(url?: string, bufferSeconds = 120): boolean {
  if (!url) return true;
  try {
    const parsed = new URL(url);
    const amzDate = parsed.searchParams.get('X-Amz-Date');
    const amzExpires = parsed.searchParams.get('X-Amz-Expires');
    if (!amzDate || !amzExpires) {
      return false;
    }
    const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate);
    if (!match) return false;
    const issuedAtMs = Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6])
    );
    const expiresSec = Number(amzExpires);
    if (!Number.isFinite(expiresSec)) return false;
    const expiresAtMs = issuedAtMs + expiresSec * 1000;
    return Date.now() >= expiresAtMs - bufferSeconds * 1000;
  } catch {
    return false;
  }
}

@Injectable({ providedIn: 'root' })
export class MediaService {
  private readonly inFlightSignRequests = new Map<string, Promise<string>>();

  constructor(
    private api: IDEAApiService,
    private toastCtrl: ToastController
  ) {}

  /**
   * Upload a new image file and get its URI identifier.
   */
  async uploadImage(file: File): Promise<string> {
    const { url, id } = await this.api.postResource('media');
    await fetch(url, {
      method: 'PUT',
      body: file,
      headers: { 'Content-Type': file.type }
    });
    // Brief pause to allow S3 object visibility
    await new Promise(resolve => setTimeout(resolve, 1500));
    return id;
  }

  /**
   * Upload a new private document file (accessed via short-lived presigned URLs)
   * or a public document (served via CloudFront CDN).
   */
  async uploadDocument(
    file: File,
    options?: { isPublic?: boolean }
  ): Promise<{ id: string; url: string; s3Key: string }> {
    const extension = file.name.split('.').pop()?.toLowerCase() || 'pdf';
    const type = options?.isPublic ? 'public_document' : 'document';
    const res = await this.api.postResource('media', {
      body: { type, extension, filename: file.name }
    });
    const putRes = await fetch(res.url, {
      method: 'PUT',
      body: file,
      headers: { 'Content-Type': file.type || 'application/octet-stream' }
    });
    if (!putRes.ok) {
      throw new Error(`Upload to storage failed (${putRes.status} ${putRes.statusText})`);
    }
    // Brief pause to allow S3 object visibility
    await new Promise(resolve => setTimeout(resolve, 1500));
    const resolvedUrl = options?.isPublic
      ? res.cdnUrl || res.url
      : res.getUrl || res.cdnUrl || res.url;
    return { id: res.id, url: resolvedUrl, s3Key: res.key };
  }

  /**
   * Upload a public resource document (rules, terms, privacy policy, delegation templates).
   */
  async uploadPublicDocument(file: File): Promise<{ id: string; url: string; s3Key: string }> {
    return this.uploadDocument(file, { isPublic: true });
  }

  /**
   * Deletes a newly uploaded private S3 attachment (and its OCR cache) only if it is
   * not referenced by any persisted record in DynamoDB. Best-effort, never throws.
   */
  public deleteUnreferencedAttachment(s3Key?: string, options?: { keepalive?: boolean }): void {
    const cleanKey = String(s3Key || '').replace(/^\/+/, '').trim();
    if (!cleanKey) return;

    if (options?.keepalive && typeof fetch === 'function') {
      const baseUrl = String(this.api.baseURL || '').replace(/\/+$/, '');
      if (baseUrl) {
        const url = `${baseUrl}/media?s3Key=${encodeURIComponent(cleanKey)}`;
        const sendKeepalive = (authHeader?: string | null) => {
          const headers: Record<string, string> = {};
          if (authHeader) headers['Authorization'] = authHeader;
          if (this.api.apiKey) headers['X-API-Key'] = String(this.api.apiKey);
          void fetch(url, { method: 'DELETE', headers, keepalive: true }).catch(() => {});
        };
        const rawTok = this.api.authToken as any;
        if (typeof rawTok === 'function') {
          void Promise.resolve(rawTok()).then((tok) => sendKeepalive(tok)).catch(() => {});
        } else {
          sendKeepalive(rawTok ? String(rawTok) : null);
        }
        return;
      }
    }

    void this.api.deleteResource('media', { params: { s3Key: cleanKey } }).catch(() => {});
  }

  public deleteUnreferencedAttachments(keys: string[], options?: { keepalive?: boolean }): void {
    const unique = Array.from(
      new Set((keys || []).map((k) => String(k || '').replace(/^\/+/, '').trim()).filter(Boolean))
    );
    for (const key of unique) {
      this.deleteUnreferencedAttachment(key, options);
    }
  }

  public createSessionUploadTracker(options?: { autoCleanupOnUnload?: boolean }): SessionUploadTracker {
    return new SessionUploadTracker(this, options);
  }

  public needsRefresh(url?: string, s3Key?: string): boolean {
    if (!s3Key) return false;
    return !url || isPrivateCdnUrl(url) || isPresignedUrlExpired(url, 120);
  }

  public async getSignedAttachmentUrl(
    s3Key: string,
    context?: AttachmentSignContext
  ): Promise<string> {
    const cleanKey = String(s3Key || '').replace(/^\/+/, '').trim();
    if (!cleanKey) {
      throw new Error('Missing attachment s3Key');
    }

    const params: Record<string, string> = { s3Key: cleanKey };
    if (context?.contextType) params['contextType'] = context.contextType;
    if (context?.contextId) params['contextId'] = context.contextId;
    if (context?.itemKind) params['itemKind'] = context.itemKind;
    if (context?.itemId) params['itemId'] = context.itemId;

    const dedupeKey = JSON.stringify(params);
    const existing = this.inFlightSignRequests.get(dedupeKey);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      const res: any = await this.api.getResource('media', { params });
      if (!res?.url) {
        throw new Error('Failed to obtain signed attachment URL');
      }
      return String(res.url);
    })().finally(() => {
      this.inFlightSignRequests.delete(dedupeKey);
    });

    this.inFlightSignRequests.set(dedupeKey, promise);
    return promise;
  }

  public async ensureFreshAttachmentUrl(
    att: AttachmentLike | null | undefined,
    context?: AttachmentSignContext,
    options?: { forceRefresh?: boolean }
  ): Promise<string | undefined> {
    if (!att) return undefined;
    if (att.s3Key && (options?.forceRefresh || this.needsRefresh(att.url, att.s3Key))) {
      const freshUrl = await this.getSignedAttachmentUrl(att.s3Key, context);
      att.url = freshUrl;
      return freshUrl;
    }
    return att.url;
  }

  public async ensureFreshOcrUrl(
    att: AttachmentLike | null | undefined,
    context?: AttachmentSignContext,
    options?: { forceRefresh?: boolean }
  ): Promise<string | undefined> {
    if (!att) return undefined;
    if (att.ocrS3Key && (options?.forceRefresh || this.needsRefresh(att.ocrUrl, att.ocrS3Key))) {
      const freshUrl = await this.getSignedAttachmentUrl(att.ocrS3Key, context);
      att.ocrUrl = freshUrl;
      return freshUrl;
    }
    return att.ocrUrl;
  }

  public async openProtectedAttachment(
    att: AttachmentLike | null | undefined,
    context?: AttachmentSignContext,
    event?: Event
  ): Promise<void> {
    if (!att) return;

    const shouldRefresh = Boolean(att.s3Key && this.needsRefresh(att.url, att.s3Key));
    if (!shouldRefresh && att.url && !isPrivateCdnUrl(att.url)) {
      if (!event) {
        window.open(att.url, '_blank', 'noopener,noreferrer');
      }
      return;
    }

    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }

    if (!att.s3Key) {
      if (att.url) {
        window.open(att.url, '_blank', 'noopener,noreferrer');
      }
      return;
    }

    // Open blank tab synchronously within the user gesture so pop-up blockers do not block it
    const newTab = window.open('about:blank', '_blank');
    if (newTab) {
      try {
        newTab.opener = null;
      } catch {
        // Ignore cross-origin opener restrictions
      }
    }

    try {
      const freshUrl = await this.getSignedAttachmentUrl(att.s3Key, context);
      att.url = freshUrl;
      if (newTab && !newTab.closed) {
        newTab.location.replace(freshUrl);
      } else {
        window.open(freshUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (err: any) {
      if (newTab && !newTab.closed) {
        newTab.close();
      }
      if (att.url && !isPrivateCdnUrl(att.url)) {
        window.open(att.url, '_blank', 'noopener,noreferrer');
        return;
      }
      const toast = await this.toastCtrl.create({
        message: err?.message || 'Failed to open protected attachment',
        duration: 3500,
        position: 'bottom',
        color: 'danger'
      });
      await toast.present();
    }
  }
}

/**
 * Tracks private S3 attachment keys uploaded during an unsaved edit session so any
 * key removed before saving — or abandoned when cancelling/closing the form — is
 * cleaned up via `DELETE /media?s3Key=...`.
 */
export class SessionUploadTracker {
  private readonly pendingKeys = new Set<string>();
  private readonly pageHideHandler?: () => void;

  constructor(
    private readonly mediaService: MediaService,
    options?: { autoCleanupOnUnload?: boolean }
  ) {
    if (options?.autoCleanupOnUnload !== false && typeof window !== 'undefined') {
      this.pageHideHandler = () => {
        this.cleanupAll({ keepalive: true });
      };
      window.addEventListener('pagehide', this.pageHideHandler);
    }
  }

  public track(s3Key?: string): void {
    const clean = String(s3Key || '').replace(/^\/+/, '').trim();
    if (clean) this.pendingKeys.add(clean);
  }

  public release(s3Key?: string): void {
    const clean = String(s3Key || '').replace(/^\/+/, '').trim();
    if (!clean) return;
    if (this.pendingKeys.delete(clean)) {
      this.mediaService.deleteUnreferencedAttachment(clean);
    }
  }

  public markSaved(savedKeys: Array<string | undefined>): void {
    const savedSet = new Set(
      (savedKeys || []).map((k) => String(k || '').replace(/^\/+/, '').trim()).filter(Boolean)
    );
    const abandoned: string[] = [];
    for (const key of this.pendingKeys) {
      if (!savedSet.has(key)) {
        abandoned.push(key);
      }
    }
    this.pendingKeys.clear();
    if (abandoned.length > 0) {
      this.mediaService.deleteUnreferencedAttachments(abandoned);
    }
  }

  public cleanupAll(options?: { keepalive?: boolean }): void {
    if (this.pendingKeys.size === 0) return;
    const keys = Array.from(this.pendingKeys);
    this.pendingKeys.clear();
    this.mediaService.deleteUnreferencedAttachments(keys, options);
  }

  public destroy(options?: { skipCleanup?: boolean }): void {
    if (this.pageHideHandler && typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.pageHideHandler);
    }
    if (!options?.skipCleanup) {
      this.cleanupAll();
    }
  }
}
