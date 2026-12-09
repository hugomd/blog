// Publication time is lifecycle metadata, not part of a restorable body draft.
// Keep an imported post's original calendar day while its instant is unchanged.
// New or re-dated posts use the site's timezone.
export function publication(data, locale = 'en', timezone = 'Australia/Melbourne', original = data.legacy_metadata?.date) {
  const value = data.publishedAt ?? data.date;
  if (!value) return { iso: '', label: '' };
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw Error('Invalid publication timestamp');
  const offset = typeof original === 'string' && /(Z|[+-]\d{2}:\d{2})$/.exec(original)?.[1];
  let display = date;
  if (offset && Date.parse(original) === date.getTime()) {
    const minutes = offset === 'Z' ? 0 : (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4))) * (offset[0] === '-' ? -1 : 1);
    display = new Date(date.getTime() + minutes * 60_000);
    timezone = 'UTC';
  }
  return { iso: date.toISOString(), label: display.toLocaleDateString(locale === 'en' ? 'en-US' : locale, {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: timezone,
  }).replaceAll(',', '') };
}
