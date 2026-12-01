import { GenericController, HandledError } from 'idea-aws';
import { runKsefSync } from '../services/ksefSyncService';

export const handler = async (ev: any, _: any, cb: any): Promise<void> =>
  await new KsefSyncScheduler(ev, cb).handleRequest();

class KsefSyncScheduler extends GenericController {
  async handleRequest(): Promise<void> {
    try {
      const summary = await runKsefSync({ trigger: 'SCHEDULE' });
      this.logger.info('Scheduled KSeF sync completed', summary);
      this.done(null);
    } catch (error) {
      this.logger.error('Scheduled KSeF sync failed', error);
      this.done(new HandledError('KSEF SYNC FAILED'));
    }
  }
}
