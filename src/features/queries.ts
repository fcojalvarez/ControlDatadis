import { useMemo } from 'react';

import type { ContractDetail, DistributorError, MaxPowerRaw, ReactiveRow } from '@/api/datadis';
import { DatadisError, toYearMonth } from '@/api/datadis';
import { useSession } from '@/context/session';
import { DAY, HOUR, useCachedQuery } from '@/hooks/use-cached-query';

import { monthsBetween, rangeMonths, type SupplyRef } from './types';

/** TTL según si el rango incluye el mes en curso (datos que aún cambian) o no. */
function ttlFor(end: Date) {
  const now = new Date();
  const includesCurrent = end.getFullYear() === now.getFullYear() && end.getMonth() === now.getMonth();
  return includesCurrent ? DAY + HOUR : 7 * DAY; // Datadis no deja repetir una consulta antes de 24 h
}

export function useContract(supply: Pick<SupplyRef, 'cups' | 'distributorCode'>) {
  const { client, settings, username } = useSession();
  const nif = settings.activeNif ?? undefined;
  return useCachedQuery<{ contracts: ContractDetail[]; errors: DistributorError[] }>(
    `contract:${username}:${nif ?? 'me'}:${supply.cups}`,
    () => client.getContractDetail(supply.cups, supply.distributorCode, nif),
    DAY,
    { isEmpty: (d) => !d.contracts.length },
  );
}

/**
 * Pide el rango en bloques de hasta 12 meses. Si un bloque viene vacío o falla
 * (algunas distribuidoras fallan si el rango incluye el primer mes del contrato),
 * se reintenta mes a mes para no perder el resto.
 */
export async function fetchRanged<T>(
  start: Date,
  end: Date,
  fetchChunk: (s: string, e: string) => Promise<{ rows: T[]; errors: DistributorError[] }>,
): Promise<{ rows: T[]; errors: DistributorError[]; okMonths: Set<string> }> {
  const months = monthsBetween(start, end);
  const okMonths = new Set<string>(); // meses (YYYY/MM) que Datadis respondió correctamente
  const chunks: Date[][] = [];
  for (let i = 0; i < months.length; i += 12) chunks.push(months.slice(i, i + 12));

  const rows: T[] = [];
  const errors: DistributorError[] = [];
  let lastError: unknown = null;
  for (const chunk of chunks) {
    const s = toYearMonth(chunk[0]);
    const e = toYearMonth(chunk[chunk.length - 1]);
    let ok = false;
    try {
      const r = await fetchChunk(s, e);
      errors.push(...r.errors);
      if (r.rows.length || chunk.length === 1) {
        rows.push(...r.rows);
        ok = true;
        chunk.forEach((m) => okMonths.add(toYearMonth(m)));
      }
    } catch (err) {
      lastError = err;
      if (chunk.length === 1) continue;
    }
    if (!ok && chunk.length > 1) {
      // Mes a mes; si fallan dos seguidos, Datadis está caído: se deja para más tarde
      let consecutiveFailures = 0;
      for (const m of chunk) {
        try {
          const r = await fetchChunk(toYearMonth(m), toYearMonth(m));
          rows.push(...r.rows);
          errors.push(...r.errors);
          okMonths.add(toYearMonth(m));
          consecutiveFailures = 0;
        } catch (err) {
          lastError = err;
          if (++consecutiveFailures >= 2) break;
        }
      }
      if (consecutiveFailures >= 2) break;
    }
  }
  if (!rows.length && lastError) throw lastError;
  return { rows, errors, okMonths };
}

/**
 * Potencias máximas de los últimos 24 meses. La clave no lleva fechas: así no se crea un fichero
 * nuevo cada mes, y mientras se actualiza se sigue viendo lo guardado.
 */
export function useMaxPower(supply: SupplyRef) {
  const { client, settings, username } = useSession();
  const nif = settings.activeNif ?? undefined;
  const { start, end } = useMemo(() => rangeMonths('24m', supply), [supply]);
  return useCachedQuery<{ rows: MaxPowerRaw[]; errors: DistributorError[] }>(
    `maxp:${username}:${nif ?? 'me'}:${supply.cups}:24m`,
    () =>
      fetchRanged(start, end, (s, e) =>
        client.getMaxPower({
          cups: supply.cups,
          distributorCode: supply.distributorCode,
          startDate: s,
          endDate: e,
          authorizedNif: nif,
        }),
      ),
    ttlFor(end),
    { isEmpty: (d) => !d.rows.length },
  );
}

/**
 * Energía reactiva de los últimos 12 meses CERRADOS (la del mes en curso aún no está publicada y
 * algunas distribuidoras rechazan la consulta entera si lo incluye). Se pide como las potencias
 * máximas: en bloque y, si falla, mes a mes, para que un mes malo no deje sin nada.
 * Si Datadis no tiene reactiva para el suministro (lo normal en viviendas), se recuerda una semana.
 */
export function useReactive(supply: SupplyRef) {
  const { client, settings, username } = useSession();
  const nif = settings.activeNif ?? undefined;
  const { start, end } = useMemo(() => {
    const r = rangeMonths('12m', supply);
    const lastClosed = new Date(r.end.getFullYear(), r.end.getMonth() - 1, 1);
    return { start: new Date(lastClosed.getFullYear(), lastClosed.getMonth() - 11, 1), end: lastClosed };
  }, [supply]);
  return useCachedQuery<{ rows: ReactiveRow[]; code?: string; codeDesc?: string; errors: DistributorError[]; unavailable?: boolean }>(
    `react:${username}:${nif ?? 'me'}:${supply.cups}:12m`,
    async () => {
      let code: string | undefined;
      let codeDesc: string | undefined;
      try {
        const r = await fetchRanged(start, end, async (s, e) => {
          const x = await client.getReactive({ cups: supply.cups, distributorCode: supply.distributorCode, startDate: s, endDate: e, authorizedNif: nif });
          code = code ?? x.code;
          codeDesc = codeDesc ?? x.codeDesc;
          return { rows: x.rows, errors: x.errors };
        });
        // Datadis repite meses si los bloques se solapan: uno por mes
        const byMonth = new Map(r.rows.map((row) => [String(row.date), row]));
        return { rows: [...byMonth.values()].sort((a, b) => (String(a.date) < String(b.date) ? -1 : 1)), code, codeDesc, errors: r.errors };
      } catch (e) {
        // Consulta repetida o límite: que lo gestione la caché (se reintenta más tarde)
        if (e instanceof DatadisError && (e.repeated || e.rateLimited)) throw e;
        // Cualquier otro fallo en todos los meses: Datadis no tiene reactiva para este suministro
        return { rows: [], code, codeDesc: codeDesc ?? (e instanceof Error ? e.message : undefined), errors: [], unavailable: true };
      }
    },
    7 * DAY,
  );
}
