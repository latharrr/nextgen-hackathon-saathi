/**
 * Links back into Gmail. Not documented by Google, so treated as unverified: the per-draft fragment uses the
 * message id (not the draft id). On the phone the link may open the Gmail app's inbox instead of the draft, which is
 * why the reply always names the subject too. Without the account email (Phase 2 stores it at connect time) the
 * links fall back to the first signed-in account (/u/0/).
 */
export const draftsFolderLink = (email: string | null) => (email ? `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(email)}#drafts` : 'https://mail.google.com/mail/u/0/#drafts');
export const draftLink = (email: string | null, messageId: string) => `${draftsFolderLink(email)}?compose=${encodeURIComponent(messageId)}`;
/** The Sent folder, same unverified pattern as the Drafts link. */
export const sentFolderLink = (email: string | null) => (email ? `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(email)}#sent` : 'https://mail.google.com/mail/u/0/#sent');
