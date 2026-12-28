import { DynamoDB, SES } from 'idea-aws';
import { AuditLogActor, AuditLogEmailPreview, LogsModuleConfigurations } from '../models/audit-log.model';
import { User } from '../models/user.model';
import { DEFAULT_SES_TEMPLATE_SUBJECTS } from './sesTemplates';
import { parseSesRenderedTemplate } from './sesRenderedTemplateParser';
import { writeAuditLog } from './auditLogService';

export interface LogSesEmailInput {
  ddb: DynamoDB;
  ses?: SES;
  stage: string;
  toAddresses: string[];
  replyToAddresses?: string[];
  templateName?: string;
  templateData?: Record<string, any>;
  subject?: string;
  html?: string;
  attachments?: string[];
  actor?: User | AuditLogActor | null;
  entityType?: string;
  entityId?: string;
  entityLabel?: string;
  action?: string;
  status?: 'SENT' | 'FAILED';
  errorMessage?: string;
  event?: any;
  logsConfig?: Partial<LogsModuleConfigurations>;
}

/** Redacts one-time verification codes and guest invitation tokens before rendering email previews for logs. */
export function redactTemplateDataForPreview(
  templateData?: Record<string, any>
): Record<string, any> {
  if (!templateData || typeof templateData !== 'object') return {};
  const clone: Record<string, any> = { ...templateData };
  if (clone.code !== undefined && clone.code !== null && String(clone.code).trim() !== '') {
    clone.code = '••••••';
  }
  if (typeof clone.url === 'string' && clone.url.includes('guestToken=')) {
    clone.url = clone.url.replace(/([?&]guestToken=)[^&"'\s<>)]+/gi, '$1[REDACTED]');
  }
  return clone;
}

function interpolateFallbackSubject(
  rawSubject: string,
  templateData: Record<string, any>
): string {
  return String(rawSubject || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key) => {
    const val = templateData[key];
    return val !== undefined && val !== null ? String(val) : '';
  });
}

/**
 * Best-effort SES outbound email audit logger with rendered HTML preview.
 * Never throws or blocks the caller's email flow.
 */
export async function logSesEmailSent(input: LogSesEmailInput): Promise<void> {
  try {
    const status = input.status || 'SENT';
    const cleanTo = (input.toAddresses || []).map((e) => String(e || '').trim()).filter(Boolean);
    const cleanReplyTo = (input.replyToAddresses || []).map((e) => String(e || '').trim()).filter(Boolean);
    const safeData = redactTemplateDataForPreview(input.templateData);

    let resolvedSubject = input.subject ? String(input.subject).trim() : '';
    let resolvedHtml = typeof input.html === 'string' && input.html.trim() ? input.html : undefined;

    if (!resolvedHtml && input.templateName && input.ses && typeof input.ses.testTemplate === 'function') {
      try {
        const renderedRaw = await input.ses.testTemplate(`${input.templateName}-${input.stage}`, safeData);
        const parsed = parseSesRenderedTemplate(renderedRaw);
        if (parsed?.html) {
          resolvedHtml = parsed.html;
        }
        if (!resolvedSubject && parsed?.subject) {
          resolvedSubject = parsed.subject;
        }
      } catch (renderErr) {
        console.warn('Failed to render SES email preview for audit log', {
          templateName: input.templateName,
          err: renderErr
        });
      }
    }

    if (!resolvedSubject && input.templateName) {
      const stockSubject = DEFAULT_SES_TEMPLATE_SUBJECTS[input.templateName] || input.templateName;
      resolvedSubject = interpolateFallbackSubject(stockSubject, safeData);
    }
    if (!resolvedSubject) {
      resolvedSubject = input.templateName || 'SES Email';
    }

    const emailPreview: AuditLogEmailPreview = {
      to: cleanTo,
      ...(cleanReplyTo.length ? { replyTo: cleanReplyTo } : {}),
      subject: resolvedSubject,
      ...(input.templateName ? { templateName: input.templateName } : {}),
      ...(resolvedHtml ? { html: resolvedHtml } : {}),
      ...(input.attachments?.length ? { attachments: input.attachments } : {})
    };

    const action =
      input.action || (status === 'SENT' ? 'SES_EMAIL_SENT' : 'SES_EMAIL_FAILED');
    const summaryPrefix = status === 'SENT' ? 'Sent email' : 'Failed to send email';
    const recipientSummary = cleanTo.join(', ') || '—';

    await writeAuditLog(input.ddb, {
      level: status === 'SENT' ? 'INFO' : 'ERROR',
      category: 'SES',
      action,
      summary: `${summaryPrefix} "${resolvedSubject}" to ${recipientSummary}`,
      actor: input.actor || null,
      entityType: input.entityType,
      entityId: input.entityId,
      entityLabel: input.entityLabel,
      event: input.event,
      logsConfig: input.logsConfig,
      metadata: {
        status,
        to: cleanTo,
        ...(cleanReplyTo.length ? { replyTo: cleanReplyTo } : {}),
        ...(input.templateName ? { templateName: input.templateName } : {}),
        subject: resolvedSubject,
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        ...(input.errorMessage ? { error: String(input.errorMessage).slice(0, 240) } : {})
      },
      emailPreview
    });
  } catch (err) {
    console.warn('Failed to log SES email audit record', {
      templateName: input.templateName,
      err
    });
  }
}
