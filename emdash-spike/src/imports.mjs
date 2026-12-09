// Import identity and original timezone provenance are not editable content.
// Fetch a page of records together, keyed by immutable CMS ID (never its slug).
export async function postImports(db, entries) {
  const ids = entries.map(entry => entry.data.id).filter(Boolean);
  if (!ids.length) return new Map();
  const rows = await db.selectFrom('hugo_imports').selectAll().where('entry_id', 'in', ids).execute();
  return new Map(rows.map(row => [row.entry_id, row]));
}
