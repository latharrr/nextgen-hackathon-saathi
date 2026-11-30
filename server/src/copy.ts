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
} as const;

export const SIGNUP_LINES: readonly string[] = [LINES.invite, LINES.badCode, LINES.welcome];
