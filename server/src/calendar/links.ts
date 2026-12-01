/** The event's own link comes from Google (htmlLink). This is only the fallback for "please check your calendar". */
export const CALENDAR_HOME = 'https://calendar.google.com/calendar/r';
/** An event link opened in the connected account (authuser=<email>, the same rule as the Gmail links); unchanged without an email. */
export function withAuthuser(link: string, email: string | null): string {
  if (!email) return link;
  try {
    const u = new URL(link);
    if (!/(^|\.)google\.com$/.test(u.hostname)) return link;
    u.searchParams.set('authuser', email);
    return u.toString();
  } catch {
    return link;
  }
}
