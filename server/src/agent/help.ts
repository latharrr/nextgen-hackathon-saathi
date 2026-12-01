/** "help": one short line and four example asks, only for features that are on (their tools exist). */
const EXAMPLES: [string, string][] = [
  ['scan_tracker_deadlines', 'Check my tracker for deadlines'],
  ['search_jobs', 'Find SDE internships in Punjab'],
  ['create_reminder', 'Remind me to submit the Nimbus form tomorrow 6pm'],
  ['create_email_draft', 'Draft an email to the Acme recruiter for row 3'],
  ['send_email', 'Send the Acme email'],
  ['create_calendar_event', 'Add the placement talk on Friday 4pm to my calendar'],
  ['read_email', 'Any new emails from recruiters?'],
  ['web_search', 'What does Zeta ask for in its SDE intern role?'],
];

export function helpText(has: (tool: string) => boolean): string {
  const asks = EXAMPLES.filter(([tool]) => has(tool)).slice(0, 4).map(([, ask]) => `"${ask}"`);
  return ['I handle the boring side of college for you. Try:', ...asks].join('\n');
}
