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
} as const;

export const SIGNUP_LINES: readonly string[] = [LINES.invite, LINES.badCode, LINES.welcome];
