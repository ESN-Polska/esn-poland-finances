import { round2 } from '@models/accounting-document.model';
import { FinancesService } from '../../../services/finances.service';
import { fetchNbpRateBeforeDate } from '../../../utils/nbp-currency.util';
import {
  computeCurrentBankBalances,
  computeSectionReservesBalance
} from '../subtabs/budget/budget-export.util';

export interface ClosingBalancesFromPrevYearResult {
  prevYear: number;
  cutoffIso: string;
  bankPlnStartingBalance: number;
  bankEurStartingBalance: number;
  eurExchangeRate: number;
  eurExchangeDate: string;
  bankEurInPln: number;
  termDepositsStartingBalance: number;
  cashDeskStartingBalance: number;
  sectionReservesStartingBalance: number;
  unspentOperatingSurplusCarryover: number;
  activeDepositsCount: number;
  sectionsCount: number;
  hasPrevBudget: boolean;
}

/**
 * Computes ending balances as of `Y-12-31` from year `Y = targetYear - 1` along with the NBP EUR/PLN
 * reference exchange rate strictly prior to `targetYear-01-01` for prefilling `openingBalances`.
 */
export async function computeClosingBalancesFromPrevYear(params: {
  financesService: FinancesService;
  targetYear: number;
  isGrossMode?: boolean;
}): Promise<ClosingBalancesFromPrevYearResult> {
  const { financesService, targetYear, isGrossMode = false } = params;
  const prevYear = targetYear - 1;
  const cutoffIso = `${prevYear}-12-31`;

  const [
    prevBudget,
    txs,
    deposits,
    sections,
    documents,
    transfers,
    delegations,
    nbpRate
  ] = await Promise.all([
    financesService.getBudget(prevYear).catch(() => null),
    financesService.getTransactions(prevYear).catch(() => []),
    financesService.getDeposits(prevYear).catch(() => []),
    financesService.getSections(prevYear).catch(() => []),
    financesService.getDocuments(prevYear, { skipSign: true }).catch(() => []),
    financesService.getTransfers(prevYear).catch(() => []),
    financesService.getDelegations(prevYear, { skipSign: true }).catch(() => []),
    fetchNbpRateBeforeDate('EUR', `${targetYear}-01-01`).catch(() => null)
  ]);

  const effectiveRate = Number(nbpRate?.rate) || Number(prevBudget?.openingBalances?.eurExchangeRate) || 1;
  const effectiveRateDate = nbpRate?.date || prevBudget?.openingBalances?.eurExchangeDate || '';

  const sectionReserves = computeSectionReservesBalance(prevYear, sections || [], {
    asOfDate: cutoffIso,
    txs: txs || [],
    documents: documents || [],
    transfers: transfers || [],
    delegations: delegations || [],
    isGrossMode,
    fallbackEurRate: effectiveRate
  });

  const balances = computeCurrentBankBalances(
    prevBudget,
    txs || [],
    deposits || [],
    nbpRate ? { rate: nbpRate.rate, date: nbpRate.date } : undefined,
    cutoffIso,
    sectionReserves
  );

  const bankPln = round2(balances.bankPln);
  const bankEur = round2(balances.bankEur);
  const bankEurInPln = round2(bankEur * effectiveRate);
  const termDepositsPln = round2(balances.termDepositsPln);
  const cashDeskPln = round2(balances.cashDeskPln || 0);
  const unspentOperatingSurplusCarryover = round2(
    bankPln + bankEurInPln + termDepositsPln + cashDeskPln - sectionReserves
  );

  const visibleSections = (sections || []).filter(
    (s: any) => !(s?.deactivatedAtYear && s.deactivatedAtYear < prevYear && !s.isActive)
  );
  const activeDepositsCount = (deposits || []).filter((d: any) => {
    const isActive = !d?.status || d.status === 'ACTIVE';
    if (!isActive) return false;
    if (d?.startDate && String(d.startDate).substring(0, 10) > cutoffIso) return false;
    return true;
  }).length;

  return {
    prevYear,
    cutoffIso,
    bankPlnStartingBalance: bankPln,
    bankEurStartingBalance: bankEur,
    eurExchangeRate: effectiveRate,
    eurExchangeDate: effectiveRateDate,
    bankEurInPln,
    termDepositsStartingBalance: termDepositsPln,
    cashDeskStartingBalance: cashDeskPln,
    sectionReservesStartingBalance: round2(sectionReserves),
    unspentOperatingSurplusCarryover,
    activeDepositsCount,
    sectionsCount: visibleSections.length,
    hasPrevBudget: Boolean(prevBudget)
  };
}
