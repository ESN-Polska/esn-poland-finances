export type BudgetChartMode =
  | 'STRUCTURE'
  | 'REV_VS_EXP'
  | 'PLAN_VS_EXEC'
  | 'NET_RESULT'
  | 'YOY_COMPARISON';

export type BudgetChartVisualType = 'DONUT' | 'PIE' | 'BAR_V' | 'BAR_H';
export type BudgetChartBgTheme = 'TRANSPARENT' | 'LIGHT' | 'DARK' | 'CUSTOM';
export type BudgetChartPaletteId = 'ESN' | 'CLASSIC' | 'MONOCHROME';
export type BudgetChartLabelDisplay = 'BOTH' | 'AMOUNT' | 'PERCENT' | 'NONE';
export type BudgetChartLegendPosition = 'RIGHT' | 'BOTTOM' | 'NONE';
export type BudgetChartAspectRatio = 'WIDE' | 'STANDARD' | 'SQUARE';

export interface ChartSeriesItem {
  label: string;
  value: number;
  secondaryValue?: number;
  color?: string;
}

export interface BudgetChartRenderInput {
  mode: BudgetChartMode;
  visualType: BudgetChartVisualType;
  lang: 'pl' | 'en';
  title: string;
  subtitle?: string;
  items: ChartSeriesItem[];
  primarySeriesLabel: string;
  secondarySeriesLabel?: string;
  bgTheme: BudgetChartBgTheme;
  isDarkTheme?: boolean;
  customBgColor?: string;
  palette: BudgetChartPaletteId;
  labelDisplay: BudgetChartLabelDisplay;
  legendPosition: BudgetChartLegendPosition;
  showGrid: boolean;
  compactNumbers: boolean;
  aspectRatio: BudgetChartAspectRatio;
  primaryColorOverride?: string;
  secondaryColorOverride?: string;
}

export const CHART_PALETTES: Record<BudgetChartPaletteId, string[]> = {
  ESN: [
    '#00AEEF',
    '#EC008C',
    '#7AC143',
    '#F15A24',
    '#2E3192',
    '#0284C7',
    '#A855F7',
    '#14B8A6',
    '#F59E0B',
    '#64748B'
  ],
  CLASSIC: [
    '#2563EB',
    '#16A34A',
    '#F59E0B',
    '#DC2626',
    '#7C3AED',
    '#0D9488',
    '#EA580C',
    '#DB2777',
    '#4F46E5',
    '#64748B'
  ],
  MONOCHROME: [
    '#0369A1',
    '#0284C7',
    '#0EA5E9',
    '#38BDF8',
    '#7DD3FC',
    '#1E40AF',
    '#3B82F6',
    '#60A5FA',
    '#93C5FD',
    '#94A3B8'
  ]
};

function escapeXml(str: string | undefined | null): string {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateText(text: string, maxLen: number): string {
  const s = (text || '').trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(1, maxLen - 1)).replace(/\s+$/, '') + '…';
}

export function formatChartAmount(
  val: number,
  lang: 'pl' | 'en',
  compact: boolean,
  withCurrency = true
): string {
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : '';
  const suffix = withCurrency ? ' PLN' : '';

  if (compact) {
    if (abs >= 1_000_000) {
      const m = (abs / 1_000_000).toFixed(2).replace(/\.?0+$/, '');
      const formatted = lang === 'pl' ? m.replace('.', ',') : m;
      return `${sign}${formatted} ${lang === 'pl' ? 'mln' : 'M'}${suffix}`;
    }
    if (abs >= 1_000) {
      const k = (abs / 1_000).toFixed(1).replace(/\.0$/, '');
      const formatted = lang === 'pl' ? k.replace('.', ',') : k;
      return `${sign}${formatted} ${lang === 'pl' ? 'tys.' : 'k'}${suffix}`;
    }
  }

  const locale = lang === 'en' ? 'en-US' : 'pl-PL';
  const hasDecimals = Math.round(abs * 100) % 100 !== 0;
  const formatted = val.toLocaleString(locale, {
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: hasDecimals ? 2 : 0
  });
  return `${formatted}${suffix}`;
}

function niceTickStep(maxVal: number, targetTicks = 5): number {
  if (maxVal <= 0) return 100;
  const rough = maxVal / targetTicks;
  const mag = Math.pow(10, Math.floor(Math.log10(rough)));
  const norm = rough / mag;
  let nice = 1;
  if (norm <= 1) nice = 1;
  else if (norm <= 2) nice = 2;
  else if (norm <= 2.5) nice = 2.5;
  else if (norm <= 5) nice = 5;
  else nice = 10;
  return nice * mag;
}

function getDimensions(aspect: BudgetChartAspectRatio): { width: number; height: number } {
  switch (aspect) {
    case 'STANDARD':
      return { width: 960, height: 720 };
    case 'SQUARE':
      return { width: 820, height: 820 };
    case 'WIDE':
    default:
      return { width: 1120, height: 630 };
  }
}

interface ThemeColors {
  bg: string | null;
  title: string;
  subtitle: string;
  text: string;
  muted: string;
  grid: string;
  axis: string;
  centerBg: string;
}

function normalizeHexColor(color: string | undefined | null, fallback = '#FFFFFF'): string {
  const raw = (color || '').trim();
  const hex6 = /^#([0-9a-fA-F]{6})$/;
  if (hex6.test(raw)) return raw.toUpperCase();
  const hex3 = /^#([0-9a-fA-F]{3})$/.exec(raw);
  if (hex3) {
    const [r, g, b] = hex3[1].split('');
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  return fallback;
}

function getHexLuminance(hex: string): number {
  const clean = normalizeHexColor(hex, '#FFFFFF').slice(1);
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function getThemeColors(theme: BudgetChartBgTheme, customBgColor?: string, isDarkTheme = false): ThemeColors {
  if (theme === 'CUSTOM') {
    const bg = normalizeHexColor(customBgColor, '#EEF2FF');
    const isDark = getHexLuminance(bg) <= 0.58;
    return isDark
      ? {
          bg,
          title: '#F8FAFC',
          subtitle: '#CBD5E1',
          text: '#F1F5F9',
          muted: '#CBD5E1',
          grid: 'rgba(255, 255, 255, 0.16)',
          axis: 'rgba(255, 255, 255, 0.45)',
          centerBg: bg
        }
      : {
          bg,
          title: '#0F172A',
          subtitle: '#475569',
          text: '#1E293B',
          muted: '#475569',
          grid: 'rgba(15, 23, 42, 0.14)',
          axis: 'rgba(15, 23, 42, 0.4)',
          centerBg: bg
        };
  }
  if (theme === 'DARK' || (theme === 'TRANSPARENT' && isDarkTheme)) {
    return {
      bg: theme === 'DARK' ? '#0F172A' : null,
      title: '#F8FAFC',
      subtitle: '#CBD5E1',
      text: '#F1F5F9',
      muted: '#CBD5E1',
      grid: 'rgba(148, 163, 184, 0.22)',
      axis: 'rgba(148, 163, 184, 0.55)',
      centerBg: '#0F172A'
    };
  }
  if (theme === 'LIGHT') {
    return {
      bg: '#FFFFFF',
      title: '#0F172A',
      subtitle: '#64748B',
      text: '#1E293B',
      muted: '#64748B',
      grid: '#E2E8F0',
      axis: '#94A3B8',
      centerBg: '#FFFFFF'
    };
  }
  return {
    bg: null,
    title: '#0F172A',
    subtitle: '#475569',
    text: '#1E293B',
    muted: '#475569',
    grid: 'rgba(100, 116, 139, 0.22)',
    axis: 'rgba(71, 85, 105, 0.5)',
    centerBg: '#FFFFFF'
  };
}

function getContrastTextColor(hex: string): string {
  return getHexLuminance(hex) > 0.64 ? '#0F172A' : '#FFFFFF';
}

export function buildBudgetChartSvg(input: BudgetChartRenderInput): string {
  const { width, height } = getDimensions(input.aspectRatio);
  const theme = getThemeColors(input.bgTheme, input.customBgColor, !!input.isDarkTheme);
  const palette = CHART_PALETTES[input.palette] || CHART_PALETTES.ESN;
  const fontFamily = "'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

  const padX = 44;
  let topY = 38;

  let headerSvg = '';
  if (input.title?.trim()) {
    headerSvg += `<text x="${padX}" y="${topY + 18}" font-size="24" font-weight="700" fill="${theme.title}" font-family="${fontFamily}">${escapeXml(input.title.trim())}</text>`;
    topY += 32;
  }
  if (input.subtitle?.trim()) {
    headerSvg += `<text x="${padX}" y="${topY + 14}" font-size="14" font-weight="500" fill="${theme.subtitle}" font-family="${fontFamily}">${escapeXml(input.subtitle.trim())}</text>`;
    topY += 24;
  }
  topY += 14;

  const isDualSeries =
    input.mode === 'REV_VS_EXP' || input.mode === 'PLAN_VS_EXEC' || input.mode === 'YOY_COMPARISON';

  const items = input.items || [];
  if (items.length === 0) {
    const emptyMsg =
      input.lang === 'en' ? 'No data available for the selected options' : 'Brak danych dla wybranych ustawień';
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  ${theme.bg ? `<rect width="${width}" height="${height}" fill="${theme.bg}" rx="12"/>` : ''}
  ${headerSvg}
  <text x="${width / 2}" y="${height / 2}" text-anchor="middle" font-size="16" font-weight="500" fill="${theme.muted}" font-family="${fontFamily}">${escapeXml(emptyMsg)}</text>
</svg>`;
  }

  let bodySvg = '';
  const isCircular = (input.visualType === 'DONUT' || input.visualType === 'PIE') && !isDualSeries && input.mode === 'STRUCTURE';

  if (isCircular) {
    bodySvg = renderCircularChart(input, items, width, height, padX, topY, theme, palette, fontFamily);
  } else if (input.visualType === 'BAR_H') {
    bodySvg = renderHorizontalBarChart(input, items, isDualSeries, width, height, padX, topY, theme, palette, fontFamily);
  } else {
    bodySvg = renderVerticalBarChart(input, items, isDualSeries, width, height, padX, topY, theme, palette, fontFamily);
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  ${theme.bg ? `<rect width="${width}" height="${height}" fill="${theme.bg}"/>` : ''}
  ${headerSvg}
  ${bodySvg}
</svg>`;
}

function renderCircularChart(
  input: BudgetChartRenderInput,
  rawItems: ChartSeriesItem[],
  width: number,
  height: number,
  padX: number,
  topY: number,
  theme: ThemeColors,
  palette: string[],
  fontFamily: string
): string {
  const positiveItems = rawItems.filter((i) => i.value > 0);
  const total = positiveItems.reduce((sum, i) => sum + i.value, 0);

  if (total <= 0) {
    const msg = input.lang === 'en' ? 'All values are zero' : 'Wszystkie wartości wynoszą 0 PLN';
    return `<text x="${width / 2}" y="${(topY + height) / 2}" text-anchor="middle" font-size="15" fill="${theme.muted}" font-family="${fontFamily}">${escapeXml(msg)}</text>`;
  }

  const isDonut = input.visualType === 'DONUT';
  const bottomPad = 28;
  const availH = height - topY - bottomPad;
  const availW = width - padX * 2;

  let legendSvg = '';
  let chartAreaW = availW;
  let chartAreaH = availH;

  const legendItems = positiveItems.slice(0, 14);
  if (input.legendPosition === 'RIGHT') {
    const legendW = Math.min(390, Math.round(availW * 0.44));
    chartAreaW = availW - legendW - 24;
    const legendX = padX + chartAreaW + 24;
    const rowH = Math.min(34, Math.max(22, Math.floor(availH / Math.max(legendItems.length, 1))));
    const legendStartY = topY + Math.max(0, (availH - legendItems.length * rowH) / 2);

    legendItems.forEach((it, idx) => {
      const color = it.color || palette[idx % palette.length];
      const pct = ((it.value / total) * 100).toFixed(1);
      const valStr = formatChartAmount(it.value, input.lang, input.compactNumbers);
      const y = legendStartY + idx * rowH;
      legendSvg += `
        <g transform="translate(${legendX}, ${y})">
          <rect x="0" y="2" width="14" height="14" rx="4" fill="${color}"/>
          <text x="22" y="13" font-size="13" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(truncateText(it.label, 24))}</text>
          <text x="${legendW}" y="13" text-anchor="end" font-size="12.5" font-weight="600" fill="${theme.muted}" font-family="${fontFamily}">${escapeXml(valStr)} (${pct}%)</text>
        </g>`;
    });
  } else if (input.legendPosition === 'BOTTOM') {
    const cols = input.aspectRatio === 'SQUARE' ? 2 : 3;
    const rows = Math.ceil(legendItems.length / cols);
    const rowH = 26;
    const legendH = rows * rowH + 10;
    chartAreaH = Math.max(180, availH - legendH);
    const colW = availW / cols;
    const legendStartY = topY + chartAreaH + 14;

    legendItems.forEach((it, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const color = it.color || palette[idx % palette.length];
      const pct = ((it.value / total) * 100).toFixed(1);
      const x = padX + col * colW;
      const y = legendStartY + row * rowH;
      const label = `${truncateText(it.label, 20)} · ${pct}%`;
      legendSvg += `
        <g transform="translate(${x}, ${y})">
          <rect x="0" y="1" width="12" height="12" rx="3" fill="${color}"/>
          <text x="18" y="11" font-size="12" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(label)}</text>
        </g>`;
    });
  }

  const cx = padX + chartAreaW / 2;
  const cy = topY + chartAreaH / 2;
  const outerR = Math.max(70, Math.min(chartAreaW, chartAreaH) * 0.43);
  const innerR = isDonut ? outerR * 0.56 : 0;

  let slicesSvg = '';
  let labelsSvg = '';

  if (positiveItems.length === 1) {
    const color = positiveItems[0].color || palette[0];
    if (isDonut) {
      const midR = (outerR + innerR) / 2;
      const strokeW = outerR - innerR;
      slicesSvg += `<circle cx="${cx}" cy="${cy}" r="${midR}" fill="none" stroke="${color}" stroke-width="${strokeW}"/>`;
    } else {
      slicesSvg += `<circle cx="${cx}" cy="${cy}" r="${outerR}" fill="${color}"/>`;
    }
    if (input.labelDisplay !== 'NONE' && !isDonut) {
      const txt = formatSliceLabel(positiveItems[0].value, 100, input);
      labelsSvg += `<text x="${cx}" y="${cy + 5}" text-anchor="middle" font-size="14" font-weight="700" fill="${getContrastTextColor(color)}" font-family="${fontFamily}">${escapeXml(txt)}</text>`;
    }
  } else {
    let currentAngle = -Math.PI / 2;
    const strokeSep = theme.bg
      ? theme.bg
      : input.isDarkTheme
      ? 'rgba(15, 23, 42, 0.65)'
      : 'rgba(255, 255, 255, 0.65)';

    positiveItems.forEach((it, idx) => {
      const sliceAngle = (it.value / total) * Math.PI * 2;
      const startAngle = currentAngle;
      const endAngle = currentAngle + sliceAngle;
      currentAngle = endAngle;

      const color = it.color || palette[idx % palette.length];
      const largeArc = sliceAngle > Math.PI ? 1 : 0;

      const x1 = cx + outerR * Math.cos(startAngle);
      const y1 = cy + outerR * Math.sin(startAngle);
      const x2 = cx + outerR * Math.cos(endAngle);
      const y2 = cy + outerR * Math.sin(endAngle);

      let d = '';
      if (isDonut) {
        const ix1 = cx + innerR * Math.cos(endAngle);
        const iy1 = cy + innerR * Math.sin(endAngle);
        const ix2 = cx + innerR * Math.cos(startAngle);
        const iy2 = cy + innerR * Math.sin(startAngle);
        d = `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${outerR.toFixed(2)} ${outerR.toFixed(2)} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} L ${ix1.toFixed(2)} ${iy1.toFixed(2)} A ${innerR.toFixed(2)} ${innerR.toFixed(2)} 0 ${largeArc} 0 ${ix2.toFixed(2)} ${iy2.toFixed(2)} Z`;
      } else {
        d = `M ${cx.toFixed(2)} ${cy.toFixed(2)} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${outerR.toFixed(2)} ${outerR.toFixed(2)} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`;
      }

      slicesSvg += `<path d="${d}" fill="${color}" stroke="${strokeSep}" stroke-width="2"/>`;

      const pct = (it.value / total) * 100;
      if (input.labelDisplay !== 'NONE' && sliceAngle >= 0.25) {
        const midAngle = startAngle + sliceAngle / 2;
        const labelR = isDonut ? (outerR + innerR) / 2 : outerR * 0.65;
        const lx = cx + labelR * Math.cos(midAngle);
        const ly = cy + labelR * Math.sin(midAngle) + 4;
        const labelTxt = formatSliceLabel(it.value, pct, input);
        labelsSvg += `<text x="${lx.toFixed(2)}" y="${ly.toFixed(2)}" text-anchor="middle" font-size="12" font-weight="700" fill="${getContrastTextColor(color)}" font-family="${fontFamily}">${escapeXml(labelTxt)}</text>`;
      }
    });
  }

  let centerSvg = '';
  if (isDonut) {
    const totalLabel = input.lang === 'en' ? 'Total' : 'Suma';
    const totalValStr = formatChartAmount(total, input.lang, input.compactNumbers);
    centerSvg = `
      <text x="${cx}" y="${cy - 8}" text-anchor="middle" font-size="13" font-weight="600" fill="${theme.muted}" font-family="${fontFamily}">${escapeXml(totalLabel)}</text>
      <text x="${cx}" y="${cy + 16}" text-anchor="middle" font-size="18" font-weight="700" fill="${theme.title}" font-family="${fontFamily}">${escapeXml(totalValStr)}</text>
    `;
  }

  return `${slicesSvg}${labelsSvg}${centerSvg}${legendSvg}`;
}

function formatSliceLabel(value: number, pct: number, input: BudgetChartRenderInput): string {
  const pctStr = `${pct.toFixed(1)}%`;
  if (input.labelDisplay === 'PERCENT') return pctStr;
  const amtStr = formatChartAmount(value, input.lang, true, false);
  if (input.labelDisplay === 'AMOUNT') return amtStr;
  return pct >= 8 ? `${pctStr}` : pctStr;
}

function formatBarValueLabel(value: number, total: number, input: BudgetChartRenderInput): string {
  if (input.labelDisplay === 'NONE') return '';
  if (input.labelDisplay === 'PERCENT') {
    const pct = total > 0 ? ((value / total) * 100).toFixed(1) : '0.0';
    return `${pct}%`;
  }
  const amt = formatChartAmount(value, input.lang, input.compactNumbers, false);
  if (input.labelDisplay === 'BOTH' && input.mode === 'STRUCTURE' && total > 0) {
    const pct = ((value / total) * 100).toFixed(1);
    return `${amt} (${pct}%)`;
  }
  return amt;
}

function renderVerticalBarChart(
  input: BudgetChartRenderInput,
  items: ChartSeriesItem[],
  isDualSeries: boolean,
  width: number,
  height: number,
  padX: number,
  topY: number,
  theme: ThemeColors,
  palette: string[],
  fontFamily: string
): string {
  let legendSvg = '';
  let chartTop = topY;
  const primaryColor = input.primaryColorOverride || (input.mode === 'REV_VS_EXP' ? '#16A34A' : palette[0]);
  const secondaryColor = input.secondaryColorOverride || (input.mode === 'REV_VS_EXP' ? '#DC2626' : palette[1] || '#EC008C');

  if (isDualSeries && input.legendPosition !== 'NONE') {
    const s1 = input.primarySeriesLabel || '';
    const s2 = input.secondarySeriesLabel || '';
    legendSvg = `
      <g transform="translate(${padX}, ${chartTop})">
        <rect x="0" y="0" width="14" height="14" rx="3" fill="${primaryColor}"/>
        <text x="20" y="12" font-size="13" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(s1)}</text>
        <rect x="200" y="0" width="14" height="14" rx="3" fill="${secondaryColor}"/>
        <text x="220" y="12" font-size="13" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(s2)}</text>
      </g>`;
    chartTop += 32;
  }

  const allValues: number[] = [0];
  items.forEach((i) => {
    allValues.push(i.value);
    if (isDualSeries && i.secondaryValue !== undefined) {
      allValues.push(i.secondaryValue);
    }
  });

  const rawMax = Math.max(...allValues);
  const rawMin = Math.min(...allValues);
  const absMax = Math.max(Math.abs(rawMax), Math.abs(rawMin), 1);
  const step = niceTickStep(absMax, 4);
  const yMax = rawMax > 0 ? Math.ceil(rawMax / step) * step : 0;
  const yMin = rawMin < 0 ? Math.floor(rawMin / step) * step : 0;
  const range = Math.max(yMax - yMin, step);

  const rotateLabels = items.length > 5 || items.some((i) => i.label.length > 13);
  const bottomPad = rotateLabels ? 96 : 54;
  const leftPad = padX + 68;
  const rightPad = padX + 10;
  const plotW = width - leftPad - rightPad;
  const plotH = Math.max(140, height - chartTop - bottomPad);

  const valueToY = (v: number): number => chartTop + ((yMax - v) / range) * plotH;
  const zeroY = valueToY(0);

  let gridSvg = '';
  const tickCount = Math.round(range / step);
  for (let t = 0; t <= tickCount; t++) {
    const val = yMin + t * step;
    const y = valueToY(val);
    const isZero = Math.abs(val) < 0.001;
    if (input.showGrid || isZero) {
      gridSvg += `<line x1="${leftPad}" y1="${y.toFixed(1)}" x2="${leftPad + plotW}" y2="${y.toFixed(1)}" stroke="${isZero ? theme.axis : theme.grid}" stroke-width="${isZero ? 1.5 : 1}"/>`;
    }
    const tickLabel = formatChartAmount(val, input.lang, true, false);
    gridSvg += `<text x="${leftPad - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="12" font-weight="500" fill="${theme.muted}" font-family="${fontFamily}">${escapeXml(tickLabel)}</text>`;
  }

  const totalPrimary = items.reduce((s, i) => s + Math.max(0, i.value), 0);
  const groupW = plotW / items.length;
  let barsSvg = '';
  let labelsSvg = '';
  let xLabelsSvg = '';

  items.forEach((it, idx) => {
    const gx = leftPad + idx * groupW;
    const gCenter = gx + groupW / 2;

    if (isDualSeries) {
      const barW = Math.min(72, Math.max(12, groupW * 0.30));
      const gap = Math.min(12, Math.max(4, barW * 0.16));
      const x1 = gCenter - barW - gap / 2;
      const x2 = gCenter + gap / 2;
      const v1 = it.value || 0;
      const v2 = it.secondaryValue || 0;

      const y1 = v1 >= 0 ? valueToY(v1) : zeroY;
      const h1 = Math.max(2, Math.abs(valueToY(v1) - zeroY));
      barsSvg += `<rect x="${x1.toFixed(1)}" y="${y1.toFixed(1)}" width="${barW.toFixed(1)}" height="${h1.toFixed(1)}" rx="5" fill="${primaryColor}"/>`;

      const y2 = v2 >= 0 ? valueToY(v2) : zeroY;
      const h2 = Math.max(2, Math.abs(valueToY(v2) - zeroY));
      barsSvg += `<rect x="${x2.toFixed(1)}" y="${y2.toFixed(1)}" width="${barW.toFixed(1)}" height="${h2.toFixed(1)}" rx="5" fill="${secondaryColor}"/>`;

      if (input.labelDisplay !== 'NONE') {
        const lbl1 = formatChartAmount(v1, input.lang, true, false);
        const lbl2 = formatChartAmount(v2, input.lang, true, false);
        labelsSvg += `<text x="${(x1 + barW / 2).toFixed(1)}" y="${(v1 >= 0 ? y1 - 6 : y1 + h1 + 14).toFixed(1)}" text-anchor="middle" font-size="11.5" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(lbl1)}</text>`;
        labelsSvg += `<text x="${(x2 + barW / 2).toFixed(1)}" y="${(v2 >= 0 ? y2 - 6 : y2 + h2 + 14).toFixed(1)}" text-anchor="middle" font-size="11.5" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(lbl2)}</text>`;
      }
    } else {
      const barW = Math.min(130, Math.max(20, groupW * 0.46));
      const bx = gCenter - barW / 2;
      const v = it.value || 0;
      const color =
        input.mode === 'NET_RESULT'
          ? v >= 0
            ? '#16A34A'
            : '#DC2626'
          : it.color || palette[idx % palette.length];
      const by = v >= 0 ? valueToY(v) : zeroY;
      const bh = Math.max(2, Math.abs(valueToY(v) - zeroY));
      barsSvg += `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="6" fill="${color}"/>`;

      if (input.labelDisplay !== 'NONE') {
        const lbl = formatBarValueLabel(v, totalPrimary, input);
        const ly = v >= 0 ? by - 8 : by + bh + 16;
        labelsSvg += `<text x="${gCenter.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-size="12.5" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(lbl)}</text>`;
      }
    }

    const xLabelText = truncateText(it.label, rotateLabels ? 20 : 22);
    const axisY = chartTop + plotH + 20;
    if (rotateLabels) {
      xLabelsSvg += `<text x="${gCenter.toFixed(1)}" y="${axisY}" text-anchor="end" transform="rotate(-28 ${gCenter.toFixed(1)} ${axisY})" font-size="11.5" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(xLabelText)}</text>`;
    } else {
      xLabelsSvg += `<text x="${gCenter.toFixed(1)}" y="${axisY + 2}" text-anchor="middle" font-size="13" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(xLabelText)}</text>`;
    }
  });

  return `${legendSvg}${gridSvg}${barsSvg}${labelsSvg}${xLabelsSvg}`;
}

function renderHorizontalBarChart(
  input: BudgetChartRenderInput,
  items: ChartSeriesItem[],
  isDualSeries: boolean,
  width: number,
  height: number,
  padX: number,
  topY: number,
  theme: ThemeColors,
  palette: string[],
  fontFamily: string
): string {
  let legendSvg = '';
  let chartTop = topY;
  const primaryColor = input.primaryColorOverride || (input.mode === 'REV_VS_EXP' ? '#16A34A' : palette[0]);
  const secondaryColor = input.secondaryColorOverride || (input.mode === 'REV_VS_EXP' ? '#DC2626' : palette[1] || '#EC008C');

  if (isDualSeries && input.legendPosition !== 'NONE') {
    const s1 = input.primarySeriesLabel || '';
    const s2 = input.secondarySeriesLabel || '';
    legendSvg = `
      <g transform="translate(${padX}, ${chartTop})">
        <rect x="0" y="0" width="14" height="14" rx="3" fill="${primaryColor}"/>
        <text x="20" y="12" font-size="13" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(s1)}</text>
        <rect x="200" y="0" width="14" height="14" rx="3" fill="${secondaryColor}"/>
        <text x="220" y="12" font-size="13" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(s2)}</text>
      </g>`;
    chartTop += 30;
  }

  const maxLabelChars = Math.min(32, Math.max(12, ...items.map((i) => i.label.length)));
  const leftColW = Math.min(Math.round(width * 0.34), Math.max(130, maxLabelChars * 7.8));
  const leftPad = padX + leftColW;
  const rightPad = padX + 96;
  const bottomPad = 38;
  const plotW = Math.max(180, width - leftPad - rightPad);
  const plotH = Math.max(140, height - chartTop - bottomPad);

  const allValues: number[] = [0];
  items.forEach((i) => {
    allValues.push(i.value);
    if (isDualSeries && i.secondaryValue !== undefined) {
      allValues.push(i.secondaryValue);
    }
  });
  const rawMax = Math.max(...allValues);
  const rawMin = Math.min(...allValues);
  const absMax = Math.max(Math.abs(rawMax), Math.abs(rawMin), 1);
  const step = niceTickStep(absMax, 4);
  const xMax = rawMax > 0 ? Math.ceil(rawMax / step) * step : 0;
  const xMin = rawMin < 0 ? Math.floor(rawMin / step) * step : 0;
  const range = Math.max(xMax - xMin, step);

  const valueToX = (v: number): number => leftPad + ((v - xMin) / range) * plotW;
  const zeroX = valueToX(0);

  let gridSvg = '';
  const tickCount = Math.round(range / step);
  for (let t = 0; t <= tickCount; t++) {
    const val = xMin + t * step;
    const x = valueToX(val);
    const isZero = Math.abs(val) < 0.001;
    if (input.showGrid || isZero) {
      gridSvg += `<line x1="${x.toFixed(1)}" y1="${chartTop}" x2="${x.toFixed(1)}" y2="${chartTop + plotH}" stroke="${isZero ? theme.axis : theme.grid}" stroke-width="${isZero ? 1.5 : 1}"/>`;
    }
    const tickLbl = formatChartAmount(val, input.lang, true, false);
    gridSvg += `<text x="${x.toFixed(1)}" y="${chartTop + plotH + 18}" text-anchor="middle" font-size="11" font-weight="500" fill="${theme.muted}" font-family="${fontFamily}">${escapeXml(tickLbl)}</text>`;
  }

  const totalPrimary = items.reduce((s, i) => s + Math.max(0, i.value), 0);
  const rowH = plotH / items.length;
  let barsSvg = '';
  let labelsSvg = '';
  let yLabelsSvg = '';

  items.forEach((it, idx) => {
    const ry = chartTop + idx * rowH;
    const rCenter = ry + rowH / 2;

    yLabelsSvg += `<text x="${leftPad - 12}" y="${(rCenter + 4).toFixed(1)}" text-anchor="end" font-size="12" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(truncateText(it.label, 30))}</text>`;

    if (isDualSeries) {
      const barH = Math.min(30, Math.max(8, rowH * 0.34));
      const gap = Math.min(8, Math.max(3, barH * 0.18));
      const y1 = rCenter - barH - gap / 2;
      const y2 = rCenter + gap / 2;
      const v1 = it.value || 0;
      const v2 = it.secondaryValue || 0;

      const x1 = v1 >= 0 ? zeroX : valueToX(v1);
      const w1 = Math.max(2, Math.abs(valueToX(v1) - zeroX));
      barsSvg += `<rect x="${x1.toFixed(1)}" y="${y1.toFixed(1)}" width="${w1.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" fill="${primaryColor}"/>`;

      const x2 = v2 >= 0 ? zeroX : valueToX(v2);
      const w2 = Math.max(2, Math.abs(valueToX(v2) - zeroX));
      barsSvg += `<rect x="${x2.toFixed(1)}" y="${y2.toFixed(1)}" width="${w2.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" fill="${secondaryColor}"/>`;

      if (input.labelDisplay !== 'NONE') {
        const lbl1 = formatChartAmount(v1, input.lang, input.compactNumbers, false);
        const lbl2 = formatChartAmount(v2, input.lang, input.compactNumbers, false);
        labelsSvg += `<text x="${(v1 >= 0 ? x1 + w1 + 6 : x1 - 6).toFixed(1)}" y="${(y1 + barH / 2 + 4).toFixed(1)}" text-anchor="${v1 >= 0 ? 'start' : 'end'}" font-size="10.5" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(lbl1)}</text>`;
        labelsSvg += `<text x="${(v2 >= 0 ? x2 + w2 + 6 : x2 - 6).toFixed(1)}" y="${(y2 + barH / 2 + 4).toFixed(1)}" text-anchor="${v2 >= 0 ? 'start' : 'end'}" font-size="10.5" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(lbl2)}</text>`;
      }
    } else {
      const barH = Math.min(54, Math.max(12, rowH * 0.5));
      const by = rCenter - barH / 2;
      const v = it.value || 0;
      const color =
        input.mode === 'NET_RESULT'
          ? v >= 0
            ? '#16A34A'
            : '#DC2626'
          : it.color || palette[idx % palette.length];
      const bx = v >= 0 ? zeroX : valueToX(v);
      const bw = Math.max(2, Math.abs(valueToX(v) - zeroX));
      barsSvg += `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${barH.toFixed(1)}" rx="4" fill="${color}"/>`;

      if (input.labelDisplay !== 'NONE') {
        const lbl = formatBarValueLabel(v, totalPrimary, input);
        const lx = v >= 0 ? bx + bw + 8 : bx - 8;
        labelsSvg += `<text x="${lx.toFixed(1)}" y="${(rCenter + 4).toFixed(1)}" text-anchor="${v >= 0 ? 'start' : 'end'}" font-size="11.5" font-weight="600" fill="${theme.text}" font-family="${fontFamily}">${escapeXml(lbl)}</text>`;
      }
    }
  });

  return `${legendSvg}${gridSvg}${barsSvg}${labelsSvg}${yLabelsSvg}`;
}

export async function rasterizeSvgStringToPngBlob(svgString: string, scale = 2): Promise<Blob> {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgString, 'image/svg+xml');
  const svgEl = doc.querySelector('svg');
  const width = Number(svgEl?.getAttribute('width')) || 1120;
  const height = Number(svgEl?.getAttribute('height')) || 630;

  const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Failed to load SVG into image'));
      image.src = url;
    });

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable');
    }
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Failed to create PNG blob'));
      }, 'image/png');
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}
