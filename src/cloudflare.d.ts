// Minimal ambient types for the Cloudflare Workers runtime modules used by src/server.ts.
// The full types come from @cloudflare/workers-types when developing with Wrangler.
declare module 'cloudflare:node' {
  export function httpServerHandler(
    server: unknown,
  ): (request: any, env: any, ctx: any) => Promise<Response>;
}