import { sql } from 'kysely';

// Earlier plugin versions used trusted Hugo blocks. Their immutable capture
// receipts protect those drafts and every revision without rewriting content.
export async function isWriterCapture(db, id) {
  if (!id) return false;
  return Boolean(await db.selectFrom('_plugin_storage').select('id')
    .where('plugin_id', '=', 'ia-writer').where('collection', '=', 'captures')
    .where(sql`json_extract(data, '$.entryId')`, '=', id).executeTakeFirst());
}
