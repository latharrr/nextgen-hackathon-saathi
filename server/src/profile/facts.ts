/** Fact keys are an allowlist; extend only by a code change. */
const LABELS = {
  name_preferred: 'Preferred name',
  college: 'College',
  branch: 'Branch',
  year: 'Year',
  cgpa: 'CGPA',
  skills: 'Skills',
  target_roles: 'Target roles',
  city: 'City',
  languages: 'Languages',
  roll_number: 'Roll number',
  twelfth_percentage: '12th percentage',
  resume_link: 'Resume link',
} as const;
export type FactKey = keyof typeof LABELS;
export const FACT_KEYS = Object.keys(LABELS) as [FactKey, ...FactKey[]];

export const factLabel = (key: string) => (key in LABELS ? LABELS[key as FactKey] : 'Unknown');

/** Returns the normalised value, or an error message for the model. */
export function validateFact(key: string, raw: string): { ok: true; value: string } | { ok: false; error: string } {
  if (!(key in LABELS)) return { ok: false, error: `unknown fact key "${key}". Allowed: ${FACT_KEYS.join(', ')}` };
  const value = raw.trim();
  if (!value) return { ok: false, error: 'value is empty' };
  if (value.length > 200) return { ok: false, error: 'value is longer than 200 characters' };
  if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, error: 'value contains control characters' };
  if (key === 'resume_link') return /^https:\/\/\S{4,190}$/.test(value) ? { ok: true, value } : { ok: false, error: 'resume link must be one https:// link' };
  if (/(https?:\/\/|www\.)/i.test(value)) return { ok: false, error: 'value must not contain links' };
  if (key === 'cgpa') {
    const n = Number(value);
    if (!/^\d{1,2}(\.\d{1,2})?$/.test(value) || n < 0 || n > 10) return { ok: false, error: 'CGPA must be a number from 0 to 10' };
  }
  if (key === 'twelfth_percentage' && (!/^\d{1,3}(\.\d{1,2})?$/.test(value) || Number(value) > 100)) return { ok: false, error: '12th percentage must be a number from 0 to 100' };
  if (key === 'year' && !/^[1-6]$/.test(value)) return { ok: false, error: 'year must be a whole number from 1 to 6' };
  return { ok: true, value };
}
