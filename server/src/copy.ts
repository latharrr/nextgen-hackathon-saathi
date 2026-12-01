/** Every fixed line Saathi can send without the model. */
export const LINES = {
  invite: 'Hi! Send your access code to start using Saathi.',
  badCode: "That code didn't work.",
  unsupported: "I can't read that kind of message yet, please type it.",
  dailyCap: "I've reached today's limit. Try again tomorrow.",
  failure: "Something went wrong on my side. I've logged it.",
  stepLimit: 'I hit my step limit for this request. Tell me which part to do first.',
  refusal: "I can't help with that one.",
  empty: "Sorry, I didn't get that. Could you say it another way?",
  // approval cards (fixed copy from the Phase 2 spec)
  cardFooter: 'Reply with a button, or type yes / edit / no.',
  declined: 'Okay, dropped it.',
  /** A plain "ok" / "thanks" right after a card was dismissed with No. */
  declinedAck: 'Got it, nothing added.',
  editPrompt: 'What should I change?',
  expired: 'That card expired, so I dropped it.',
  alreadyHandled: 'That one is already handled.',
  replaced: 'That card was replaced. Use the latest one.',
  undoNothing: "There's nothing waiting to cancel.",
  undoVoice: 'Okay, dropped that voice note.',
  undoFollowup: 'Okay, cancelled the follow-up suggestion.',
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
  // forms (fixed copy from the Phase 4 spec)
  formLinkNeeded: 'Send me the Google Form link.',
  formMissingPrefix: 'One thing I need for this form:',
  formOptionalHint: "(optional: reply 'skip' to leave it empty)",
  formRequiredNoSkip: "That one is required, so it can't be skipped.",
  formReviewHeader: "Here's what I'll put in the form:",
  formReviewAsk: 'Reply OK to build the link, or tell me what to change.',
  formChanged: "That form changed since I showed you the card. I'll prepare it again.",
  formHandover: "I can't submit this one myself. Here's a link with your answers filled in. Check it and press Submit:",
  formPrefill: "Your answers are ready. Open this, check them, and press Submit. Tell me 'done' after:",
  formUncertain: "I'm not sure that went through. Check the form's responses before I try again.",
  formNoResponseSheet: "I can't check this form's responses myself (no response sheet is linked). Did Google show you 'Your response has been recorded'?",
} as const;

/** First contact after a valid code: three short messages, sent in this order as separate WhatsApp messages. */
export const WELCOME: readonly string[] = [
  "Hey, I'm Saathi. I do the boring part of college so you don't have to.",
"Deadlines, forms, emails to professors, 'wait, what's due this week'. Send me a photo of a notice or a screenshot and I'll read it. I'll nudge you before things are due.",
  "One rule: I never do anything without your tap. I show you a card, you hit Yes, then it happens. What's your first name, and what do you have due soon?",
];

export const SIGNUP_LINES: readonly string[] = [LINES.invite, LINES.badCode, ...WELCOME];

export const sheetSaved = (alias: string) => `Saved '${alias}'. I can read it whenever you ask.`;
export const sheetAppended = (title: string, row: number, values: string) => `Done. Added to '${title}' row ${row}: ${values}.`;
export const sheetUpdated = (title: string, range: string, before: string, after: string) => `Done. Updated '${title}' ${range}: ${before} -> ${after}.`;

export const formManualVerified = (n: number, sheet: string) => `Got it. Response row ${n} in '${sheet}' matches what we prepared.`;
export const formManualNotFound = (sheet: string) => `I don't see your response in '${sheet}' yet. It can take a minute. Say 'done' again to recheck.`;
export const formSubmittedVerified = (form: string, n: number, sheet: string) => `Done. Submitted '${form}'. Response row ${n} in '${sheet}' matches.`;
export const formSubmittedConfirmed = (form: string, text: string) => `Done. Submitted '${form}'. Google showed: "${text}".`;
export const bundlePartial = (k: number, n: number, reason: string, done: string) => `Step ${k} of ${n} failed: ${reason}. I stopped there. Steps before it are done: ${done}.`;

/** Undo after the action already happened: plain, nothing is changed and no delete is ever called. */
export const ALREADY_DONE: Record<string, string> = {
  send_email: "That was already sent, I can't undo it.",
  create_email_draft: "That draft is already in your Gmail, I can't undo it from here.",
  create_calendar_event: "That event is already in your calendar, I can't undo it from here.",
  append_sheet_row: "That row is already in the sheet, I can't undo it from here.",
  update_sheet_range: "That sheet change is already made, I can't undo it from here.",
  submit_form: "That form was already submitted, I can't undo it.",
  bundle: "That was already done, I can't undo it.",
};
export const undoCardLine = (what: string) => `Okay, cancelled the card: ${what}`;

/**
 * Holding lines for a slow turn (Saathi's voice: short, plain). A task set when the student's words name the task, else
 * the general set; never the same line twice in a row for one student.
 */
export const HOLDING: { general: string[]; tasks: [RegExp, string[]][]; slow: string } = {
  general: ['Digging into this, one sec.', 'Still on it, checking now.', 'Working on it, one sec.', 'Looking into it now.', 'On it, this one needs a moment.', 'Give me a moment, checking.'],
  tasks: [
    [/\blpu\b|\bnotices?\b|\bca\d\b/i, ['Checking LPU Live, one sec.', 'Looking at your LPU Live groups now.']],
    [/\b(?:e-?mails?|mail|inbox|draft)\b/i, ['Working on the email, one sec.', 'Checking your email now.']],
    [/\b(?:drive|sheets?|tracker|spreadsheet)\b/i, ['Opening your sheet, one sec.', 'Checking your Drive now.']],
    [/\b(?:search|find|research|look up|jobs?|internships?)\b/i, ['Searching now, one sec.', 'Looking that up, one sec.']],
  ],
  slow: 'Still working, this one is slow.',
};
export function holdingLine(said: string, last: string | null, pick: (n: number) => number = (n) => Math.floor(Math.random() * n)): string {
  const set = HOLDING.tasks.find(([re]) => re.test(said))?.[1] ?? HOLDING.general;
  const options = set.filter((l) => l !== last);
  return options[pick(options.length)] ?? set[0]!;
}
