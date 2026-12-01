/** Fixed copy for job search (Phase 7 spec). */
export const JOB_LINES = {
  footer: 'Listings can be old or closed. Open the link to check before applying.',
  none: "I couldn't find solid listings for that. Try a different role or city.",
  off: "Job search isn't turned on yet.",
  expired: 'That list has expired. Search again and pick from the new list.',
  onlyBoards: 'All of these are job boards, not company pages. Open the posting to check it is real.',
  allInTracker: 'Those links are already in your tracker. Nothing to add.',
  tooMany: 'I can add up to 3 at a time. Pick up to 3.',
  noNew: 'No new listings since your last search.',
} as const;
export const jobsSkipped = (n: number[]) => `Skipped ${n.join(', ')}: already in your tracker.`;
