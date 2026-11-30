/** Every fixed line Saathi can send without the model. */
export const LINES = {
  invite: 'Hi! Send your access code to start using Saathi.',
  badCode: "That code didn't work.",
  welcome: "You're in. I'm Saathi — tell me what you need done.",
  unsupported: 'I can only read text for now.',
  dailyCap: "I've reached today's limit. Try again tomorrow.",
  failure: "Something went wrong on my side. I've logged it.",
  stepLimit: 'I hit my step limit for this request. Tell me which part to do first.',
  refusal: "I can't help with that one.",
  empty: "Sorry, I didn't get that. Could you say it another way?",
  // approval cards (fixed copy from the Phase 2 spec)
  cardFooter: 'Reply with a button, or type yes / edit / no.',
  declined: "Okay, I won't do that.",
  editPrompt: 'What should I change?',
  expired: 'That request expired. I can ask again if you want.',
  alreadyHandled: 'That one is already handled.',
  whichCard: 'You have more than one request open. Tap the button on the one you mean.',
  verifyFailed: "I couldn't verify that request, so I did nothing.",
  // google connect
  googleConnected: 'Google is connected.',
  googleFailed: "Google connection didn't finish. Ask me to connect again.",
  googleCancelled: 'Google connection cancelled.',
  // research and sheets (fixed copy from the Phase 3 spec)
  sourcesHeader: 'Sources:',
  noSource: "I couldn't find a reliable source for that.",
  sheetLinkNeeded: 'Send me the Google Sheets link.',
  sheetsReconnect: "I need new Google permission for Sheets. Say 'connect google' and we'll set it up again.",
  sheetUncertain: "I'm not sure that landed. Check the sheet before I try again.",
} as const;

export const SIGNUP_LINES: readonly string[] = [LINES.invite, LINES.badCode, LINES.welcome];

export const sheetSaved = (alias: string) => `Saved '${alias}'. I can read it whenever you ask.`;
export const sheetAppended = (title: string, row: number, values: string) => `Done. Added to '${title}' row ${row}: ${values}.`;
export const sheetUpdated = (title: string, range: string, before: string, after: string) => `Done. Updated '${title}' ${range}: ${before} -> ${after}.`;
