export type PeriodFilterMode = 'all' | 'year' | 'quarter' | 'month' | 'custom';

export interface PeriodFilterValue {
  mode: PeriodFilterMode;
  year: number;
  quarter: 1 | 2 | 3 | 4;
  month: number; // 1..12
  from: string; // YYYY-MM-DD
  to: string; // YYYY-MM-DD
}

export const DEFAULT_PERIOD_FILTER: PeriodFilterValue = {
  mode: 'all',
  year: 2026,
  quarter: 4,
  month: 12,
  from: '2026-10-01',
  to: '2026-12-31',
};

export const MONTH_NAMES_ES = [
  'Enero',
  'Febrero',
  'Marzo',
  'Abril',
  'Mayo',
  'Junio',
  'Julio',
  'Agosto',
  'Septiembre',
  'Octubre',
  'Noviembre',
  'Diciembre',
];

function lastDayOfMonth(year: number, month: number): string {
  const d = new Date(year, month, 0).getDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function getPeriodBounds(filter: PeriodFilterValue): { from: string | null; to: string | null } {
  if (filter.mode === 'all') return { from: null, to: null };
  if (filter.mode === 'year') {
    return { from: `${filter.year}-01-01`, to: `${filter.year}-12-31` };
  }
  if (filter.mode === 'quarter') {
    const startMonth = (filter.quarter - 1) * 3 + 1;
    const endMonth = startMonth + 2;
    return {
      from: `${filter.year}-${String(startMonth).padStart(2, '0')}-01`,
      to: lastDayOfMonth(filter.year, endMonth),
    };
  }
  if (filter.mode === 'month') {
    return {
      from: `${filter.year}-${String(filter.month).padStart(2, '0')}-01`,
      to: lastDayOfMonth(filter.year, filter.month),
    };
  }
  return {
    from: filter.from || null,
    to: filter.to || null,
  };
}

/**
 * Matches a date string (YYYY-MM-DD or YYYY-MM or YYYY-MM-DD HH:mm) against the selected period filter.
 */
export function matchesPeriodFilter(rawDate: string | undefined | null, filter: PeriodFilterValue): boolean {
  if (filter.mode === 'all') return true;
  if (!rawDate) return true;
  const clean = rawDate.trim().slice(0, 10);
  // Normalize YYYY-MM to YYYY-MM-15 for month-level series
  const normalized = /^\d{4}-\d{2}$/.test(clean) ? `${clean}-15` : clean;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) return true;

  const { from, to } = getPeriodBounds(filter);
  if (from && normalized < from) return false;
  if (to && normalized > to) return false;
  return true;
}

export function describePeriodFilter(filter: PeriodFilterValue): string {
  if (filter.mode === 'all') return 'Todo el histórico disponible';
  if (filter.mode === 'year') return `Ejercicio anual ${filter.year}`;
  if (filter.mode === 'quarter') {
    const labels: Record<number, string> = { 1: 'Ene–Mar', 2: 'Abr–Jun', 3: 'Jul–Sep', 4: 'Oct–Dic' };
    return `Trimestre Q${filter.quarter} ${filter.year} (${labels[filter.quarter]})`;
  }
  if (filter.mode === 'month') {
    return `${MONTH_NAMES_ES[filter.month - 1]} ${filter.year}`;
  }
  return `Periodo ${filter.from || '…'} a ${filter.to || '…'}`;
}

export function periodSlug(filter: PeriodFilterValue): string {
  if (filter.mode === 'all') return 'historico';
  if (filter.mode === 'year') return String(filter.year);
  if (filter.mode === 'quarter') return `${filter.year}-Q${filter.quarter}`;
  if (filter.mode === 'month') return `${filter.year}-${String(filter.month).padStart(2, '0')}`;
  return `${filter.from || 'inicio'}_${filter.to || 'fin'}`;
}
