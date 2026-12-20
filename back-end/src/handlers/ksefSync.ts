import { DynamoDB, GenericController, HandledError } from 'idea-aws';
import {
  KsefSyncAlreadyInProgressError,
  releaseKsefSyncLockOnFailure,
  runKsefSync
} from '../services/ksefSyncService';
import { SYSTEM_ACTOR, writeAuditLog } from '../services/auditLogService';

const ddb = new DynamoDB();

export const handler = async (ev: any, _: any, cb: any): Promise<void> =>
  await new KsefSyncScheduler(ev, cb).handleRequest();

class KsefSyncScheduler extends GenericController {
  async handleRequest(): Promise<void> {
    const payload = (this.event as any) || {};
    const isManualWorker = Boolean(payload.ksefManualSync);
    const runId: string | undefined = payload.runId;
    const lockAcquired: boolean = Boolean(payload.lockAcquired);

    try {
      const summary = await runKsefSync({
        trigger: isManualWorker ? 'MANUAL' : 'SCHEDULE',
        runId,
        lockAcquired,
        fromDate: payload.fromDate,
        toDate: payload.toDate,
        subjectTypes: Array.isArray(payload.subjectTypes) ? payload.subjectTypes : undefined
      });
      if (summary?.skippedReason) {
        this.logger.info('KSeF scheduled sync skipped', summary);
        this.done(null);
        return;
      }
      await writeAuditLog(ddb, {
        level: 'INFO',
        category: 'KSEF',
        action: 'KSEF_SYNC_COMPLETED',
        summary: `KSeF sync completed (${isManualWorker ? 'manual' : 'schedule'})`,
        actor: SYSTEM_ACTOR,
        metadata: {
          trigger: isManualWorker ? 'MANUAL' : 'SCHEDULE',
          runId,
          ...(summary && typeof summary === 'object' ? (summary as any) : {})
        }
      });
      this.logger.info('KSeF sync completed', summary);
      this.done(null);
    } catch (error: any) {
      if (error instanceof KsefSyncAlreadyInProgressError) {
        this.logger.info('KSeF sync skipped because another run is already active');
        this.done(null);
        return;
      }
      if (lockAcquired && runId) {
        await releaseKsefSyncLockOnFailure(runId, error?.message || 'Unexpected worker error');
      }
      this.logger.error('KSeF sync failed', error);
      await writeAuditLog(ddb, {
        level: 'ERROR',
        category: 'KSEF',
        action: 'KSEF_SYNC_FAILED',
        summary: `KSeF sync failed (${isManualWorker ? 'manual' : 'schedule'}): ${String(error?.message || 'Unexpected error').slice(0, 200)}`,
        actor: SYSTEM_ACTOR,
        metadata: {
          trigger: isManualWorker ? 'MANUAL' : 'SCHEDULE',
          runId
        }
      });
      this.done(new HandledError('KSEF SYNC FAILED'));
    }
  }
}
