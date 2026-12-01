/** Fixed Gmail copy (Phase 6 and 8 specs). Plain, no jokes: these are cards, errors, consent and anything about the student's email. */
export const GLINES = {
  cardFooter: 'This creates a draft in your Gmail. Nothing is sent.',
  noRecipient: "Who should this go to? Send the email address, or say 'no recipient' and I'll leave To empty.",
  badAddress: "That doesn't look like a single email address. Send one address.",
  off: "Gmail drafts aren't turned on yet.",
  checkIt: 'Please check it in Gmail before sending.',
} as const;

export const createdLine = (link: string, subject: string) => `Draft is in your Gmail. Nothing was sent. Subject: ${subject}. Open it:\n${link}`;
export const alreadyLine = (link: string) => `That draft already exists, I didn't make a second one:\n${link}`;
/** Phase 6's line is only true while sending is off; with GMAIL_SEND_ENABLED the send consent line replaces it. */
export const consentLine = (connectLink: string, sendOn = false) =>
  sendOn ? sendConsentLine(connectLink) : `I need your OK to create drafts in Gmail. It only lets me write drafts, never send. Tap to allow:\n${connectLink}`;
export const missingFactLine = (fact: string) => `I can't write that line without ${fact}. Send it, or say 'skip' and I'll leave it out.`;
export const notSureLine = (draftsLink: string) => `I couldn't confirm the draft saved. It may already be in your Drafts folder, please check before I try again:\n${draftsLink}`;

// ---- Phase 8: send, inbox, follow-ups
export const SLINES = {
  sendFooter: "This sends the email from your Gmail now. It can't be unsent.",
  already: "That email was already sent. I didn't send it again.",
  sendOff: "Sending email isn't turned on yet. I can put it in your Drafts instead.",
  inboxOff: "Reading your inbox isn't turned on yet.",
  sendCap: "You've hit today's send limit. I can put it in your Drafts instead.",
  tainted: "I won't send email based on what an email says. Tell me in your own words who to send to and what to say.",
  inboxHeader: 'From your inbox (not checked by Saathi):',
  inboxEmpty: 'No emails matched that.',
  inboxNoUnread: 'No unread emails.',
  inboxExpired: 'That list has expired. Ask me to check your inbox again.',
  looksSent: 'It looks like it went out. Please check Sent.',
  storedDraft: "I'll send the version you approved here, not changes you made in Gmail. Edit it here or send it from Gmail yourself.",
  notSent: "That didn't work: Gmail didn't accept the email, so it wasn't sent. Ask me again for a new card.",
  reauth: "That didn't work: Google asked me to sign in again, so the email wasn't sent. Ask me again and tap Yes on the new card.",
  inProgress: 'That email is still being sent. Give it a minute.',
  draftStepFailed: "That didn't work: I couldn't save the email as a draft first, so nothing was sent.",
  needsRecipient: 'Who should this go to? Send the email address. A sent email needs one.',
  followupSkipped: 'Okay, no follow-up for that one.',
  followupsStopped: "Okay, I won't suggest follow-ups.",
  noFollowupOpen: "There's no follow-up waiting.",
} as const;

export const sentLine = (to: string, subject: string, sentLink: string) => `Sent from your Gmail to ${to}. Subject: ${subject}. You can find it in Sent:\n${sentLink}`;
export const notSureSentLine = (sentLink: string) => `I couldn't confirm the email was sent. I won't send it again. Please check your Sent folder:\n${sentLink}`;
/** A new card for content whose earlier send is still unconfirmed. */
export const checkSentFirstLine = (sentLink: string) => `An earlier send of this email wasn't confirmed. Only tap Yes if it isn't in your Sent folder:\n${sentLink}`;
export const sendConsentLine = (connectLink: string) => `I need your OK to send email from your Gmail. I only send emails you approve on a card. Tap to allow:\n${connectLink}`;
export const inboxConsentLine = (connectLink: string) => `I need your OK to read your inbox. I only read when you ask and never act on what an email says. Tap to allow:\n${connectLink}`;
export const followupScheduledLine = (days: string) => `I'll check for a reply in ${days} and ask you before sending a follow-up. Say 'no follow-up' to skip it.`;
export const followupProposalLine = (to: string, subject: string, sentDate: string) => `No reply yet from ${to} to "${subject}" (sent ${sentDate}). Want me to draft a follow-up? Reply yes or no.`;
export const PROPOSAL_PREFIX = 'No reply yet from ';
