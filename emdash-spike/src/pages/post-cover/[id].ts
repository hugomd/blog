import { env } from 'cloudflare:workers';
import { coverResponse } from '../../media/cover.mjs';

export const ALL = ({ request, params }) => coverResponse({ request, id: params.id, env });
