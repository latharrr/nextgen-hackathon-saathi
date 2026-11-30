/** Fixed Gmail-draft copy (Phase 6 spec). Plain, no jokes: these are cards, errors, consent and anything about the student's email. */
export const GLINES = {
  cardFooter: 'This creates a draft in your Gmail. Nothing is sent.',
  noRecipient: "Who should this go to? Send the email address, or say 'no recipient' and I'll leave To empty.",
  badAddress: "That doesn't look like a single email address. Send one address.",
  off: "Gmail drafts aren't turned on yet.",
  checkIt: 'Please check it in Gmail before sending.',
} as const;

export const createdLine = (link: string, subject: string) => `Draft is in your Gmail. Nothing was sent. Open it: ${link}. Subject: ${subject}.`;
export const alreadyLine = (link: string) => `That draft already exists: ${link}. I didn't make a second one.`;
export const consentLine = (connectLink: string) => `I need your OK to create drafts in Gmail. It only lets me write drafts, never send. Tap to allow: ${connectLink}`;
export const missingFactLine = (fact: string) => `I can't write that line without ${fact}. Send it, or say 'skip' and I'll leave it out.`;
export const notSureLine = (draftsLink: string) => `I couldn't confirm the draft saved. It may already be in your Drafts folder, please check before I try again: ${draftsLink}.`;
