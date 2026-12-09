import { env } from 'cloudflare:workers';
import { handlePocketID } from './pocket-id.mjs';

export const GET = context => handlePocketID(context, env);
