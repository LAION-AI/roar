import type { APIRoute } from 'astro';
import protocol from '../../author-kit/REPRODUCE.md?raw';

export const GET: APIRoute = () =>
  new Response(protocol, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } });
