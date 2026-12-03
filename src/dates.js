export function todayISO(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en', {
    timeZone: 'Europe/Minsk', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  return y >= 2000 && y <= 9999 && new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10) === value;
}

export function parseDate(value, today = todayISO()) {
  const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value?.trim() || '');
  const iso = match ? `${match[3]}-${match[2]}-${match[1]}` : value?.trim();
  return validDate(iso) && iso >= today ? iso : null;
}

export function displayDate(iso) {
  return validDate(iso) ? iso.split('-').reverse().join('.') : String(iso);
}
