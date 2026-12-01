const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const pad = (n: number) => String(n).padStart(2, '0');

// Dates look the same whatever the phone's locale is. All are in local time.

/** 2026 Dec 01 */
export function formatDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()} ${MONTHS[d.getMonth()]} ${pad(d.getDate())}`;
}

/** 07:30 PM */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  return `${pad(d.getHours() % 12 || 12)}:${pad(d.getMinutes())} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
}

/** 2026 Dec 01, 07:30 PM */
export const formatDateTime = (iso: string) => `${formatDate(iso)}, ${formatTime(iso)}`;
