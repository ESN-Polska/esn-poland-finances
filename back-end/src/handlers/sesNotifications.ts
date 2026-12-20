///
/// IMPORTS
///

import { SNSEventRecord } from 'aws-lambda';
import { GenericController, DynamoDB } from 'idea-aws';
import { maskEmailAddress } from '../models/audit-log.model';
import { SYSTEM_ACTOR, writeAuditLog } from '../services/auditLogService';

///
/// CONSTANTS, ENVIRONMENT VARIABLES, HANDLER
///

const PROJECT = process.env.PROJECT || 'esn-poland-finances';
const STAGE = process.env.STAGE || 'dev';
const BOUNCES_NUM_DAYS_IN_BLOCK_LIST = Number(process.env.BOUNCES_NUM_DAYS_IN_BLOCK_LIST ?? 30);
const DDB_TABLE_BLOCK_LIST =
  process.env.DDB_TABLE_idea_emailsBlocklist ||
  process.env.DDB_TABLE_BLOCK_LIST ||
  `${PROJECT}-${STAGE}-idea_emailsBlocklist`;
const ddb = new DynamoDB();

interface EmailInBlockList {
  email: string;
  expiresAt: number;
}

export const handler = (ev: any, _: any, cb: any): Promise<void> => new HandleSESNotifications(ev, cb).handleRequest();

///
/// RESOURCE CONTROLLER
///

class HandleSESNotifications extends GenericController {
  async handleRequest(): Promise<void> {
    const records = this.event.Records ?? [];
    for (const record of records) {
      const message = this.parseSNSMessage(record);
      if (!message) continue;

      try {
        const type = message.eventType ?? message.notificationType;
        switch (type) {
          case 'Bounce':
            await this.handleBounce(message.bounce);
            break;
          case 'Complaint':
            await this.handleComplaint(message.complaint);
            break;
          case 'Reject':
          case 'Rendering Failure':
          case 'DeliveryDelay':
            this.logger.warn('SES '.concat(message.eventType), { message });
            break;
          case 'Send':
          case 'Delivery':
          default:
            break;
        }
      } catch (err) {
        this.logger.error('SES '.concat(message.eventType ?? 'unknown'), err, { message });
        throw err;
      }
    }
  }

  private parseSNSMessage(snsRecord: SNSEventRecord): any {
    const messageStr = snsRecord?.Sns?.Message;
    if (!messageStr) return null;
    try {
      return JSON.parse(messageStr);
    } catch (err) {
      this.logger.error('SES message parsing', err, { messageStr });
      return null;
    }
  }

  private async handleBounce(bounce: { bouncedRecipients: { action: string; emailAddress: string }[] }): Promise<void> {
    const emailsToBlock = (bounce?.bouncedRecipients ?? []).map(x => x.emailAddress);
    for (const email of emailsToBlock) {
      await this.putEmailInBlockList(email);
      await writeAuditLog(ddb, {
        level: 'WARN',
        category: 'SES',
        action: 'SES_BOUNCE_RECORDED',
        summary: `Email added to SES bounce blocklist (${maskEmailAddress(email)})`,
        actor: SYSTEM_ACTOR,
        metadata: { email: maskEmailAddress(email) }
      });
    }
  }

  private async handleComplaint(complaint: { complainedRecipients?: { emailAddress: string }[] }): Promise<void> {
    const emailsToBlock = (complaint?.complainedRecipients ?? []).map(x => x.emailAddress);
    for (const email of emailsToBlock) {
      await this.putEmailInBlockList(email);
      await writeAuditLog(ddb, {
        level: 'WARN',
        category: 'SES',
        action: 'SES_COMPLAINT_RECORDED',
        summary: `Email added to SES complaint blocklist (${maskEmailAddress(email)})`,
        actor: SYSTEM_ACTOR,
        metadata: { email: maskEmailAddress(email) }
      });
    }
  }

  private async putEmailInBlockList(email: string): Promise<void> {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) return;
    const expiresAt = Math.floor(Date.now() / 1000 + BOUNCES_NUM_DAYS_IN_BLOCK_LIST * 86400);
    const emailInBlockList: EmailInBlockList = { email: normalized, expiresAt };
    await ddb.put({ TableName: DDB_TABLE_BLOCK_LIST, Item: emailInBlockList });
  }
}

export interface EmailBlockListStatus {
  blocked: boolean;
  email?: string;
  expiresAt?: string;
}

/**
 * Returns active SES bounce blocklist status for an email address (case-insensitive, TTL-aware).
 */
export const getEmailBlockListEntry = async (email?: string): Promise<EmailBlockListStatus> => {
  const raw = typeof email === 'string' ? email.trim() : '';
  if (!raw) return { blocked: false };

  const normalized = raw.toLowerCase();
  const candidates = normalized === raw ? [normalized] : [normalized, raw];
  const nowSec = Math.floor(Date.now() / 1000);

  for (const key of candidates) {
    try {
      const result: any = await ddb.get({ TableName: DDB_TABLE_BLOCK_LIST, Key: { email: key } });
      if (!result) continue;
      const expSec = Number(result.expiresAt);
      if (Number.isFinite(expSec) && expSec > 0 && expSec <= nowSec) {
        continue;
      }
      return {
        blocked: true,
        email: normalized,
        ...(Number.isFinite(expSec) && expSec > 0 ? { expiresAt: new Date(expSec * 1000).toISOString() } : {})
      };
    } catch {
      // Ignore lookup failures and fall through
    }
  }

  return { blocked: false };
};

/**
 * Removes an email address from the SES bounce blocklist (both lowercase and original casing if present).
 */
export const removeEmailFromBlockList = async (email?: string): Promise<void> => {
  const raw = typeof email === 'string' ? email.trim() : '';
  if (!raw) return;

  const normalized = raw.toLowerCase();
  const candidates = normalized === raw ? [normalized] : [normalized, raw];
  for (const key of candidates) {
    try {
      await ddb.delete({ TableName: DDB_TABLE_BLOCK_LIST, Key: { email: key } });
    } catch {
      // Best-effort cleanup across casing variants
    }
  }
};

/**
 * Whether an email is currently in the SES bounce block list.
 */
export const isEmailInBlockList = async (email: string): Promise<boolean> => {
  const status = await getEmailBlockListEntry(email);
  return status.blocked;
};
