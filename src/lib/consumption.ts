import type { ConsumptionRaw, MaxPowerRaw } from '@/api/datadis';
import { ym, ymd } from '@/lib/format';
import { maxPowerPeriod, periodFor, type Period } from '@/lib/periods';

/** Lectura normalizada: el intervalo empieza en `start`. */
export type Reading = {
  start: number; // epoch ms (hora local)
  day: string; // YYYY-MM-DD (del inicio del intervalo)
  month: string; // YYYY-MM
  hour: number; // 0..23
  weekday: number; // 0 = lunes ... 6 = domingo
  period: Period;
  kwh: number;
  real: boolean;
  surplus: number;
  generation: number;
  selfConsumption: number;
};

/** Formato compacto para guardar en caché */
/**
 * Lectura guardada: [fecha, hora, kWh, real (1) o estimada (0), excedentes, generación, autoconsumo].
 * Los tres últimos solo se guardan si no son todos 0 (sin placas, casi un tercio menos de espacio).
 */
export type CompactReading = [string, string, number, 0 | 1, number?, number?, number?];

export function compact(rows: ConsumptionRaw[]): CompactReading[] {
  return rows.map((r) => {
    const base: CompactReading = [r.date, r.time, r.consumptionKWh ?? 0, /real/i.test(r.obtainMethod ?? '') ? 1 : 0];
    const surplus = r.surplusEnergyKWh ?? 0;
    const generation = r.generationEnergyKWh ?? 0;
    const self = r.selfConsumptionEnergyKWh ?? 0;
    if (surplus || generation || self) base.push(surplus, generation, self);
    return base;
  });
}

function parseDateTime(date: string, time: string): Date | null {
  const dm = date.match(/^(\d{4})[/-](\d{2})[/-](\d{2})/);
  const tm = time.match(/^(\d{1,2}):(\d{2})/);
  if (!dm || !tm) return null;
  return new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), Number(tm[1]), Number(tm[2]));
}

/**
 * Datadis indica la hora de FIN del intervalo (01:00 = consumo de 00:00 a 01:00).
 * `intervalMin` es 60 para datos horarios y 15 para cuartohorarios.
 */
export function normalize(rows: CompactReading[], intervalMin: number): Reading[] {
  const out: Reading[] = [];
  // Filas repetidas (misma fecha y hora) y la fila «00:00» que a veces añade i-DE a un día que ya
  // trae sus 24 horas (01:00…24:00): se descartan para no contar dos veces el mismo intervalo.
  const seen = new Set<string>();
  const ends = new Set<number>();
  for (const [date, time] of rows) {
    if (!/^0?0:00/.test(time)) {
      const e = parseDateTime(date, time);
      if (e) ends.add(e.getTime());
    }
  }
  for (const [date, time, kwh, real, surplus, generation, selfConsumption] of rows) {
    // Solo se descartan filas idénticas: el día del cambio de hora de octubre (25 h) puede traer
    // dos veces la misma hora con consumos distintos, y las dos cuentan
    const id = `${date} ${time} ${kwh}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const end = parseDateTime(date, time);
    if (!end) continue;
    if (/^0?0:00/.test(time) && ends.has(end.getTime())) continue;
    const start = new Date(end.getTime() - intervalMin * 60_000);
    out.push({
      start: start.getTime(),
      day: ymd(start),
      month: ym(start),
      hour: start.getHours(),
      weekday: (start.getDay() + 6) % 7,
      period: periodFor(start),
      kwh: Number(kwh) || 0,
      real: real === 1,
      surplus: Number(surplus) || 0,
      generation: Number(generation) || 0,
      selfConsumption: Number(selfConsumption) || 0,
    });
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

/**
 * Lecturas normalizadas de un mes guardado, con caché: cada mes se convierte una sola vez aunque
 * lo pidan varias pantallas o gráficas (se reconoce por el propio array guardado). Se descartan
 * los intervalos que empiezan en otro mes (p. ej. la fila «00:00» del día 1), que ya vienen en el
 * fichero de ese otro mes.
 */
const monthCache = new WeakMap<CompactReading[], Map<number, Reading[]>>();

export function normalizeMonth(month: string, rows: CompactReading[], intervalMin: number): Reading[] {
  let byInterval = monthCache.get(rows);
  if (!byInterval) {
    byInterval = new Map();
    monthCache.set(rows, byInterval);
  }
  let out = byInterval.get(intervalMin);
  if (!out) {
    out = normalize(rows, intervalMin).filter((r) => r.month === month);
    byInterval.set(intervalMin, out);
  }
  return out;
}

/** Lecturas de varios meses (en orden) y, opcionalmente, solo entre dos días (YYYY-MM-DD) */
export function readingsOf(
  months: Record<string, CompactReading[]>,
  keys: string[],
  intervalMin: number,
  from?: string,
  to?: string,
): Reading[] {
  const out: Reading[] = [];
  for (const k of [...keys].sort()) {
    const rows = months[k];
    if (!rows?.length) continue;
    for (const r of normalizeMonth(k, rows, intervalMin)) {
      if ((from && r.day < from) || (to && r.day > to)) continue;
      out.push(r);
    }
  }
  return out;
}

export type Bucket = {
  key: string;
  total: number;
  P1: number;
  P2: number;
  P3: number;
  surplus: number;
  generation: number;
  selfConsumption: number;
  count: number;
  /** lecturas estimadas por la distribuidora (no medidas por el contador) */
  estimated: number;
};

function emptyBucket(key: string): Bucket {
  return { key, total: 0, P1: 0, P2: 0, P3: 0, surplus: 0, generation: 0, selfConsumption: 0, count: 0, estimated: 0 };
}

function addTo(b: Bucket, r: Reading) {
  b.total += r.kwh;
  b[r.period] += r.kwh;
  b.surplus += r.surplus;
  b.generation += r.generation;
  b.selfConsumption += r.selfConsumption;
  b.count += 1;
  if (!r.real) b.estimated += 1;
}

export function groupBy(readings: Reading[], keyOf: (r: Reading) => string): Bucket[] {
  const map = new Map<string, Bucket>();
  for (const r of readings) {
    const k = keyOf(r);
    let b = map.get(k);
    if (!b) {
      b = emptyBucket(k);
      map.set(k, b);
    }
    addTo(b, r);
  }
  return [...map.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export type Summary = {
  total: number;
  byPeriod: Record<Period, number>;
  surplus: number;
  generation: number;
  selfConsumption: number;
  days: number;
  avgPerDay: number;
  realCount: number;
  estimatedCount: number;
  peak: Reading | null;
  maxDay: Bucket | null;
  minDay: Bucket | null;
  baseLoadKW: number; // consumo base estimado (percentil 10 horario)
  hourProfile: number[]; // media kWh por hora del día (24)
  hourProfileByPeriod: Record<Period, number[]>; // misma media desglosada por periodo
  heat: number[][]; // [díaSemana 0=lunes][hora] media kWh
  weekdayAvg: number[]; // media kWh diaria por día de la semana (7)
  daily: Bucket[];
  monthly: Bucket[];
  firstDay: string | null;
  lastDay: string | null;
  hasSelfConsumption: boolean;
};

export function summarize(readings: Reading[], intervalMin: number): Summary {
  const byPeriod: Record<Period, number> = { P1: 0, P2: 0, P3: 0 };
  let total = 0;
  let surplus = 0;
  let generation = 0;
  let selfConsumption = 0;
  let realCount = 0;
  let peak: Reading | null = null;
  const hourSum = new Array(24).fill(0);
  const hourByPeriod: Record<Period, number[]> = {
    P1: new Array(24).fill(0),
    P2: new Array(24).fill(0),
    P3: new Array(24).fill(0),
  };
  const heatSum = Array.from({ length: 7 }, () => new Array(24).fill(0));
  const heatDays = Array.from({ length: 7 }, () => new Set<string>());

  for (const r of readings) {
    total += r.kwh;
    byPeriod[r.period] += r.kwh;
    surplus += r.surplus;
    generation += r.generation;
    selfConsumption += r.selfConsumption;
    if (r.real) realCount++;
    if (!peak || r.kwh > peak.kwh) peak = r;
    hourSum[r.hour] += r.kwh;
    hourByPeriod[r.period][r.hour] += r.kwh;
    heatSum[r.weekday][r.hour] += r.kwh;
    heatDays[r.weekday].add(r.day);
  }

  const daily = groupBy(readings, (r) => r.day);
  const monthly = groupBy(readings, (r) => r.month);
  const days = daily.length;

  // Para los días incompletos (p. ej. hoy) no penalizamos la media diaria
  const fullDays = daily.filter((d) => d.count >= (24 * 60) / intervalMin - 1);
  let maxDay: Bucket | null = null;
  let minDay: Bucket | null = null;
  for (const d of fullDays) {
    if (!maxDay || d.total > maxDay.total) maxDay = d;
    if (!minDay || d.total < minDay.total) minDay = d;
  }

  const weekdaySum = new Array(7).fill(0);
  const weekdayCount = new Array(7).fill(0);
  for (const d of fullDays) {
    const [y, m, dd] = d.key.split('-').map(Number);
    const wd = (new Date(y, m - 1, dd).getDay() + 6) % 7;
    weekdaySum[wd] += d.total;
    weekdayCount[wd] += 1;
  }

  // Consumo base: percentil 10 de lo que demanda la casa (red + lo cubierto por las placas;
  // si no, con placas saldría 0 porque de día no se toma nada de la red), en kW
  let baseLoadKW = 0;
  if (readings.length) {
    const sorted = readings.map((r) => r.kwh + r.selfConsumption).sort((a, b) => a - b);
    const p10 = sorted[Math.floor(sorted.length * 0.1)];
    baseLoadKW = p10 * (60 / intervalMin);
  }

  return {
    total,
    byPeriod,
    surplus,
    generation,
    selfConsumption,
    days,
    avgPerDay: fullDays.length ? fullDays.reduce((s, d) => s + d.total, 0) / fullDays.length : days ? total / days : 0,
    realCount,
    estimatedCount: readings.length - realCount,
    peak,
    maxDay,
    minDay,
    baseLoadKW,
    hourProfile: hourSum.map((s) => (days ? s / days : 0)),
    hourProfileByPeriod: {
      P1: hourByPeriod.P1.map((s) => (days ? s / days : 0)),
      P2: hourByPeriod.P2.map((s) => (days ? s / days : 0)),
      P3: hourByPeriod.P3.map((s) => (days ? s / days : 0)),
    },
    heat: heatSum.map((row, wd) => row.map((v) => (heatDays[wd].size ? v / heatDays[wd].size : 0))),
    weekdayAvg: weekdaySum.map((s, i) => (weekdayCount[i] ? s / weekdayCount[i] : 0)),
    daily,
    monthly,
    firstDay: daily[0]?.key ?? null,
    lastDay: daily[daily.length - 1]?.key ?? null,
    hasSelfConsumption: surplus > 0 || generation > 0 || selfConsumption > 0,
  };
}

// ---------- Coste estimado ----------

export type Prices = {
  energy: Record<Period, number>; // €/kWh
  powerP1: number; // €/kW·día
  powerP2: number; // €/kW·día
  surplus: number; // €/kWh compensación de excedentes
  electricityTax: number; // % impuesto eléctrico
  vat: number; // % IVA
  meterRental: number; // €/día alquiler contador
};

export const DEFAULT_PRICES: Prices = {
  energy: { P1: 0.2, P2: 0.13, P3: 0.09 },
  powerP1: 0.0863,
  powerP2: 0.0042,
  surplus: 0.05,
  electricityTax: 5.11,
  vat: 21,
  meterRental: 0.0266,
};

export type CostBreakdown = {
  energyByPeriod: Record<Period, number>; // energía de cada periodo antes del descuento
  energy: number; // término de energía (ya con descuento)
  discount: number; // descuento aplicado sobre la energía
  power: number;
  surplusCompensation: number;
  electricityTax: number;
  meterRental: number;
  extras: number; // servicios adicionales
  vat: number;
  total: number;
};

export const ZERO_COST: CostBreakdown = {
  energyByPeriod: { P1: 0, P2: 0, P3: 0 },
  energy: 0,
  discount: 0,
  power: 0,
  surplusCompensation: 0,
  electricityTax: 0,
  meterRental: 0,
  extras: 0,
  vat: 0,
  total: 0,
};

export function addCosts(a: CostBreakdown, b: CostBreakdown): CostBreakdown {
  return {
    energyByPeriod: { P1: a.energyByPeriod.P1 + b.energyByPeriod.P1, P2: a.energyByPeriod.P2 + b.energyByPeriod.P2, P3: a.energyByPeriod.P3 + b.energyByPeriod.P3 },
    energy: a.energy + b.energy,
    discount: a.discount + b.discount,
    power: a.power + b.power,
    surplusCompensation: a.surplusCompensation + b.surplusCompensation,
    electricityTax: a.electricityTax + b.electricityTax,
    meterRental: a.meterRental + b.meterRental,
    extras: a.extras + b.extras,
    vat: a.vat + b.vat,
    total: a.total + b.total,
  };
}

/**
 * Precio medio de la energía para un consumo constante (24 h × 7 días): de las 168 horas de la
 * semana, 40 son punta, 40 llano y 88 valle (noches, fines de semana).
 */
export function flatPrice(energy: Record<Period, number>): number {
  return (energy.P1 * 40 + energy.P2 * 40 + energy.P3 * 88) / 168;
}

/**
 * Coste estimado de un periodo. `prices` puede incluir `discountPct` (% sobre la energía) y
 * `extrasMonthly` (servicios €/mes, prorrateados por días).
 */
export function estimateCost(
  byPeriod: Record<Period, number>,
  surplusKWh: number,
  days: number,
  contractedKW: number[],
  prices: Prices & { discountPct?: number; extrasMonthly?: number },
): CostBreakdown {
  const gross = byPeriod.P1 * prices.energy.P1 + byPeriod.P2 * prices.energy.P2 + byPeriod.P3 * prices.energy.P3;
  const discount = (gross * (prices.discountPct ?? 0)) / 100;
  const energy = gross - discount;
  const p1 = contractedKW[0] ?? 0;
  const p2 = contractedKW[1] ?? p1;
  const power = days * (p1 * prices.powerP1 + p2 * prices.powerP2);
  // La compensación simplificada no puede superar el término de energía
  const surplusCompensation = Math.min(surplusKWh * prices.surplus, energy);
  const base = energy - surplusCompensation + power;
  const electricityTax = (base * prices.electricityTax) / 100;
  const meterRental = days * prices.meterRental;
  const extras = ((prices.extrasMonthly ?? 0) * days * 12) / 365;
  const vat = ((base + electricityTax + meterRental + extras) * prices.vat) / 100;
  return {
    energyByPeriod: { P1: byPeriod.P1 * prices.energy.P1, P2: byPeriod.P2 * prices.energy.P2, P3: byPeriod.P3 * prices.energy.P3 },
    energy,
    discount,
    power,
    surplusCompensation,
    electricityTax,
    meterRental,
    extras,
    vat,
    total: base + electricityTax + meterRental + extras + vat,
  };
}

// ---------- Potencias máximas ----------

export type MaxPowerReading = {
  key: string; // YYYY-MM
  date: string;
  time: string;
  kw: number;
  period: string;
};

export function normalizeMaxPower(rows: MaxPowerRaw[]): MaxPowerReading[] {
  // Datadis no documenta la unidad de maxPower y no todas las distribuidoras la usan igual:
  // unas devuelven vatios (4250) y otras kilovatios (4.25). Un pico doméstico está entre unos
  // cientos de vatios y unas decenas de kW, así que si algún valor pasa de 100 son vatios.
  const values = rows.map((r) => Number(r.maxPower)).filter((v) => Number.isFinite(v) && v > 0);
  const inWatts = values.some((v) => v > 100);
  return rows
    .map((r) => {
      const m = r.date.match(/^(\d{4})[/-](\d{2})/);
      return {
        key: m ? `${m[1]}-${m[2]}` : r.date,
        date: r.date,
        time: r.time,
        kw: inWatts ? Number(r.maxPower) / 1000 : Number(r.maxPower),
        // Periodo normalizado a P1/P2/P3 (cada distribuidora lo escribe a su manera)
        period: maxPowerPeriod(r.period),
      };
    })
    .filter((r) => Number.isFinite(r.kw))
    // Sin repetidos (la consulta se hace por tramos y un mismo pico podría llegar dos veces)
    .filter((r, i, all) => all.findIndex((x) => x.date === r.date && x.time === r.time && x.period === r.period) === i)
    .sort((a, b) => (a.date + a.time < b.date + b.time ? -1 : 1));
}

// ---------- CSV ----------

export function readingsToCsv(cups: string, readings: Reading[]): string {
  const lines = ['cups;fecha;hora_inicio;periodo;consumo_kwh;excedentes_kwh;generacion_kwh;autoconsumo_kwh;metodo'];
  for (const r of readings) {
    const d = new Date(r.start);
    const hh = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    lines.push(
      [
        cups,
        r.day,
        hh,
        r.period,
        r.kwh.toFixed(3).replace('.', ','),
        r.surplus.toFixed(3).replace('.', ','),
        r.generation.toFixed(3).replace('.', ','),
        r.selfConsumption.toFixed(3).replace('.', ','),
        r.real ? 'Real' : 'Estimada',
      ].join(';'),
    );
  }
  return lines.join('\n');
}

/** % de variación de a respecto a b (null si no se puede calcular) */
export function pctChange(a: number, b: number): number | null {
  if (!b || !Number.isFinite(a) || !Number.isFinite(b)) return null;
  return ((a - b) / b) * 100;
}
