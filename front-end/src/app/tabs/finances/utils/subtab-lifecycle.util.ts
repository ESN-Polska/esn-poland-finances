import { Subscription } from 'rxjs';
import { FinancesStateService } from '../../../services/finances-state.service';
import { FinancesService } from '../../../services/finances.service';

export interface SubtabKeepAliveHandle {
  subscription: Subscription;
  markLoaded: (year: number, epochSnapshot?: number) => void;
}

/**
 * Coordinates lifecycle reloads for keep-alive Finances subtabs (`[hidden]` in DOM):
 * - Avoids reloading hidden tabs when only the active year changes (`pendingYearLoad`).
 * - Returns to clean cached subtabs in 0ms without API calls or DOM rebuilds.
 * - Triggers a silent reload automatically if dependent caches were invalidated while hidden.
 */
export function attachSubtabKeepAliveSync(params: {
  subtab: string;
  stateService: FinancesStateService;
  financesService: FinancesService;
  isLoading: () => boolean;
  canSilentReload?: () => boolean;
  onYearChanged?: (year: number, prevYear: number | null) => void;
  load: (year: number, options?: { silent?: boolean }) => void | Promise<void>;
}): SubtabKeepAliveHandle {
  const { subtab, stateService, financesService, isLoading, canSilentReload, onYearChanged, load } = params;

  let hasAttached = false;
  let loadedYear: number | null = null;
  let loadedEpoch: number | null = null;
  let pendingYearLoad = false;
  let inFlightYear: number | null = null;

  const triggerLoad = (year: number, silent: boolean): void => {
    inFlightYear = year;
    Promise.resolve(load(year, { silent })).finally(() => {
      if (inFlightYear === year) {
        inFlightYear = null;
      }
    });
  };

  const syncIfActive = (fromViewEnter = false): void => {
    if (stateService.activeSubtab !== subtab) return;
    const year = stateService.activeYear;

    if (!hasAttached && !fromViewEnter) {
      hasAttached = true;
      if (inFlightYear === year || loadedEpoch !== null) {
        return;
      }
    }

    if (pendingYearLoad || loadedYear !== year) {
      pendingYearLoad = false;
      loadedYear = year;
      if (inFlightYear !== year) {
        triggerLoad(year, false);
      }
      return;
    }

    if (loadedEpoch === null) {
      if (inFlightYear !== year) {
        triggerLoad(year, false);
      }
      return;
    }

    const currentEpoch = financesService.getDomainEpoch(subtab);
    if (loadedEpoch !== currentEpoch) {
      if (canSilentReload && !canSilentReload()) {
        return;
      }
      if (inFlightYear !== year) {
        triggerLoad(year, true);
      }
      return;
    }

    if (!fromViewEnter && !isLoading()) {
      stateService.notifyContentRendered(subtab, year);
    }
  };

  const sub = new Subscription();

  sub.add(
    stateService.activeYear$.subscribe((year) => {
      const prevYear = loadedYear;
      if (prevYear !== year) {
        onYearChanged?.(year, prevYear);
      }
      loadedYear = year;
      loadedEpoch = null;

      if (stateService.activeSubtab !== subtab) {
        pendingYearLoad = true;
        return;
      }

      pendingYearLoad = false;
      triggerLoad(year, false);
    })
  );

  sub.add(
    stateService.activeSubtab$.subscribe((active) => {
      if (active !== subtab) return;
      syncIfActive(false);
    })
  );

  if (stateService.viewEntered$) {
    sub.add(
      stateService.viewEntered$.subscribe(() => {
        syncIfActive(true);
      })
    );
  }

  return {
    subscription: sub,
    markLoaded: (year: number, epochSnapshot?: number) => {
      if (loadedYear !== null && loadedYear !== year) return;
      loadedYear = year;
      loadedEpoch = epochSnapshot ?? financesService.getDomainEpoch(subtab);
      pendingYearLoad = false;
      if (inFlightYear === year) {
        inFlightYear = null;
      }
    }
  };
}
