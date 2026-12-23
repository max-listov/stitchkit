export function formatDateTime(value: Date | string): { date: string; time: string } {
  const date = typeof value === 'string' ? new Date(value) : value;
  return {
    date: new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(date),
    time: new Intl.DateTimeFormat('en', { timeStyle: 'short' }).format(date),
  };
}
