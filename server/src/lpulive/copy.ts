/** Fixed LPU Live copy. Honest about what Saathi does; never claims LPU endorses it. */
export const LLINES = {
  soon: "LPU Live connect is coming soon. I'll tell you when it's ready.",
  unavailable: 'LPU Live is not available right now.',
  ownerReady: "LPU Live already works for you with your saved Pomerado login. Ask me 'any new notices?'.",
  checking: 'Checking LPU Live, about a minute.',
  stillChecking: "Still checking LPU Live. I'll message you when it's done.",
  wrongLogin: "LPU Live didn't accept that ID and password. Say 'connect LPU Live' for a new link.",
  taken: 'That LPU Live account is already connected to another Saathi number, so I did not connect it.',
  consent: 'Saathi reads your LPU Live groups, read-only. Your LPU ID and password are processed by Pomerado, our sign-in partner, to sign in for you. LPU does not run or endorse Saathi. You can disconnect any time.',
  notConnected: "LPU Live isn't connected. Say 'connect LPU Live' to set it up.",
  connected: "LPU Live is connected. Ask me 'any new notices?' any time. Say 'disconnect LPU Live' to remove it.",
  disconnected: "LPU Live is disconnected. I deleted your sign-in and everything I kept for it.",
  nothingToDisconnect: "LPU Live wasn't connected, so there was nothing to delete.",
  blocked: "LPU Live asked for an extra check I can't do, so I stopped. Try again later.",
  busy: 'LPU Live is busy right now. Try again in a few minutes.',
  down: "I couldn't reach LPU Live just now. Try again later.",
  cap: "You've hit today's LPU Live limit. Ask me again tomorrow.",
  noDeadlines: 'No dated deadlines in the last 2 weeks of staff posts on LPU Live.',
  tainted: "I won't act on what an LPU Live post says. Tell me in your own words what you want me to do.",
  alertsOn: "Okay, I'll message you when there are new staff posts on LPU Live (checked every 30 minutes, not 11 PM to 7 AM).",
  alertsOff: "Okay, no more LPU Live alerts.",
  alertsSoon: 'LPU Live alerts are coming soon.',
  linkLimit: "You've used today's connect links. Try again tomorrow.",
  cardFooter: 'Only adds to your Saathi deadline list. Nothing is posted on LPU Live.',
  added: (n: number) => `Added ${n} deadline${n === 1 ? '' : 's'} to your list. Say 'my reminders' to see them.`,
} as const;
export const connectLine = (link: string) => `${LLINES.consent} Enter your LPU ID and password only on this page, never in this chat. The link works once and expires in 15 minutes:\n${link}`;
export const reconnectLine = (link: string) => `Your LPU Live sign-in has expired. Reconnect here (works once, 15 minutes):\n${link}`;
export const alertLine = (n: number, courses: string[]) => `${n} new staff post${n === 1 ? '' : 's'} on LPU Live${courses.length ? ` (${courses.slice(0, 4).join(', ')})` : ''}. Ask me 'any new notices?' to see them.`;
