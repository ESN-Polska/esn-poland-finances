import { Injectable } from '@angular/core';
import { IDEAApiService } from '@idea-ionic/common';
import { AuditLogsPageResponse, AuditLogsQueryParams } from '@models/audit-log.model';

export interface AuditLogsExportResponse {
  format: 'csv' | 'json';
  filename: string;
  truncated: boolean;
  count: number;
  content: string;
}

@Injectable({ providedIn: 'root' })
export class AuditLogsService {
  constructor(private api: IDEAApiService) {}

  private buildQueryParams(params: AuditLogsQueryParams): Record<string, string> {
    const out: Record<string, string> = {};
    if (params.from) out.from = params.from;
    if (params.to) out.to = params.to;
    if (params.category) out.category = params.category;
    if (params.level) out.level = params.level;
    if (params.action) out.action = params.action;
    if (params.actorId) out.actorId = params.actorId;
    if (params.entityType) out.entityType = params.entityType;
    if (params.entityId) out.entityId = params.entityId;
    if (params.search) out.search = params.search;
    if (params.limit) out.limit = String(params.limit);
    if (params.cursor) out.cursor = params.cursor;
    return out;
  }

  async getLogs(params: AuditLogsQueryParams = {}): Promise<AuditLogsPageResponse> {
    const raw = await this.api.getResource('logs', { params: this.buildQueryParams(params) });
    return {
      items: Array.isArray(raw?.items) ? raw.items : [],
      nextCursor: raw?.nextCursor || null,
      hasMore: Boolean(raw?.hasMore)
    };
  }

  async exportLogs(params: AuditLogsQueryParams, format: 'csv' | 'json'): Promise<AuditLogsExportResponse> {
    const query = { ...this.buildQueryParams(params), format };
    return await this.api.getResource('logs/export', { params: query });
  }
}
