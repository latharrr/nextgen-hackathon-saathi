/** Fixed copy for images and voice notes (Phase 7 spec). Plain, no jokes. */
export const MEDIA_LINES = {
  imageUnsupported: 'I can only look at JPEG, PNG or WebP photos.',
  imageFetchFailed: "I couldn't open that image. Please send it again.",
  imagesOff: "Image understanding isn't turned on yet.",
  imageCap: "That's today's limit for images. Try again tomorrow.",
  voiceConfirm: 'Reply yes to use this, or type the correction.',
  voiceOff: "Voice notes aren't turned on yet. Please type it.",
  voiceFailed: "I couldn't make that out. Please try again or type it.",
  voiceCap: "I've reached today's limit for voice notes. Please type it.",
} as const;
export const imageTooLarge = (maxBytes: number) => `That image is too big for me. Send a smaller one, under ${Math.floor(maxBytes / 1_000_000)} MB.`;
export const voiceHeard = (t: string) => `I heard: ${t}`;
export const voiceTooLong = (seconds: number) => `That voice note is too long. Please keep it under ${seconds} seconds.`;
