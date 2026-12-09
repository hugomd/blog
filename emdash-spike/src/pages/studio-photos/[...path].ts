import { env } from 'cloudflare:workers';
import shell from '../../../generated/photos.html?raw';
import script from '../../../public/spike/photos.js?raw';
import { studioGallery } from '../../photos/studio-gallery.mjs';

export async function ALL({ request, locals }) {
  return studioGallery(request, env, shell, script, locals.cfContext);
}
