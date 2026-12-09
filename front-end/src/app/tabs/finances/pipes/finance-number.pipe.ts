import { Pipe, PipeTransform } from '@angular/core';
import { AppService } from '../../../app.service';
import { formatFinanceAmount, FinanceNumberFormatOptions } from '../../../utils/number-utils';

@Pipe({
  name: 'financeNumber',
  pure: false,
  standalone: true
})
export class FinanceNumberPipe implements PipeTransform {
  private lastCacheKey: string | null = null;
  private lastFormatted = '';

  constructor(private app: AppService) {}

  transform(value: number | null | undefined, options?: FinanceNumberFormatOptions): string {
    const mode = this.app.configurations?.financesConfig?.numberDisplayFormat || 'STANDARD';
    const locale = options?.locale || this.app.currentLanguage || 'pl';
    const key = `${value}|${mode}|${locale}|${options?.currency || ''}|${options?.forceSign ? 1 : 0}|${options?.minDecimals ?? ''}|${options?.maxDecimals ?? ''}|${options?.emptyPlaceholder ?? ''}`;
    if (this.lastCacheKey === key) {
      return this.lastFormatted;
    }
    this.lastCacheKey = key;
    this.lastFormatted = formatFinanceAmount(value, mode, { ...options, locale });
    return this.lastFormatted;
  }
}
