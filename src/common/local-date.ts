import { BadRequestException } from '@nestjs/common';

export type DurationUnit = 'days' | 'weeks' | 'months' | 'years';

export function parseLocalDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new BadRequestException('Enter a valid date');
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value ||
      date.getUTCFullYear() < 1900 || date.getUTCFullYear() > 9998) {
    throw new BadRequestException('Enter a valid date between 1900 and 9998');
  }
  return date;
}

export function gymDate(timeZone: string, date?: Date) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

export function calculateAge(birth: string, today: string) {
  const date = new Date(`${birth}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== birth || birth > today) {
    throw new BadRequestException('Date of birth must be a valid date on or before today');
  }
  const years = Number(today.slice(0, 4)) - Number(birth.slice(0, 4));
  return years - Number(today.slice(5) < birth.slice(5));
}

export function addDuration(value: string, duration: number, unit: DurationUnit) {
  const date = parseLocalDate(value);
  if (unit === 'days' || unit === 'weeks') {
    date.setUTCDate(date.getUTCDate() + duration * (unit === 'weeks' ? 7 : 1));
  } else {
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + duration * (unit === 'years' ? 12 : 1));
    const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, lastDay));
  }
  if (date.getUTCFullYear() > 9998) throw new BadRequestException('The resulting date is beyond the supported range');
  return date.toISOString().slice(0, 10);
}
