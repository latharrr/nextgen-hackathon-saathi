/** Fixed calendar copy (Phase 7 spec). Plain, no jokes: cards, errors, consent and anything about the student's account. */
export const CLINES = {
  cardFooter: 'This adds an event to your own Google Calendar. Nobody is invited.',
  pastDate: 'That date has passed. Which date did you mean?',
  off: "Calendar isn't turned on yet.",
  deleted: 'That event was deleted from your calendar. Ask me again to add a new one.',
  failed: "That didn't work: Google Calendar refused the event. Nothing was added.",
  whichDate: 'Which date and time? For example: Friday 4 pm, or 5 Dec.',
  listHeader: 'From your calendar (next 7 days):',
  listEmpty: 'Nothing on your calendar in the next 7 days.',
} as const;
export const calendarCreated = (link: string, title: string, when: string) => `Added to your calendar. Nobody was invited. ${title}, ${when}. Open it:\n${link}`;
export const calendarExists = (link: string) => `That event already exists, I didn't make a second one:\n${link}`;
export const calendarConsent = (connectLink: string) => `I need your OK to add events to your Google Calendar. It only lets me add events you approve. Tap to allow:\n${connectLink}`;
export const calendarNotSure = (calendarLink: string) => `I couldn't confirm the event saved. Please check your calendar before I try again:\n${calendarLink}`;
