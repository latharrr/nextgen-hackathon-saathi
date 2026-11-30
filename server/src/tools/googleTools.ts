import { z } from 'zod';
import { istDay } from '../queue/worker.js';
import { issueConnectToken, linksPerDay } from '../oauth/connectTokens.js';
import { disconnectGoogle, type GoogleDeps } from '../oauth/google.js';
import type { Tool } from './registry.js';

const notConfigured = { ok: false, data: null, error: 'google_not_configured: Google connect is not set up on this server yet' };

/** google = null when the GOOGLE_* env is absent: the tools exist but answer "not configured". */
export function googleTools(google: GoogleDeps | null): Tool[] {
  const connect: Tool<Record<string, never>> = {
    name: 'connect_google',
    description: 'Make a short-lived, single-use link where the student can connect their Google account. Send them the link exactly as returned.',
    level: 'draft',
    idempotent: false,
    input: z.object({}).strict(),
    run: async (ctx) => {
      if (!google) return notConfigured;
      const cap = linksPerDay(google.cfg);
      if (!(await ctx.db.bumpDailyCounter(istDay(), 'connect_link', ctx.studentId, cap))) return { ok: false, data: null, error: `link limit reached for today (${cap})` };
      const t = await issueConnectToken(ctx.db, ctx.studentId, google.cfg.connectTtlMinutes);
      return { ok: true, data: { link: `${google.cfg.publicBaseUrl}/connect?t=${t}`, expiresInMinutes: google.cfg.connectTtlMinutes } };
    },
  };

  const disconnect: Tool<Record<string, never>> = {
    name: 'disconnect_google',
    description: "Ask to disconnect the student's Google account. Sends a Yes / Edit / No card; nothing is deleted until they tap Yes.",
    level: 'draft',
    idempotent: false,
    input: z.object({}).strict(),
    run: async (ctx) => {
      if (!google) return notConfigured;
      if (!(await ctx.db.getOAuthTokens(ctx.studentId, 'google'))) return { ok: false, data: null, error: 'Google is not connected' };
      const r = await ctx.requestApproval({ tool: 'google_disconnect', action: 'disconnect', target: 'google', payload: {}, kind: 'action' });
      return r.ok ? { ok: true, data: { approvalId: r.approvalId, ref: r.ref, status: 'card sent; nothing deleted yet' }, approvalId: r.approvalId } : { ok: false, data: null, error: r.error };
    },
  };

  // internal commit tool: reached only by the Yes path of a disconnect card
  const disconnectCommit: Tool<{ approvalId: string; action: 'disconnect'; target?: string; payload: Record<string, never> }> = {
    name: 'google_disconnect',
    description: 'internal: revoke and delete Google tokens after an approved card',
    level: 'commit',
    idempotent: true,
    input: z.object({ approvalId: z.string().uuid(), action: z.literal('disconnect'), target: z.literal('google').optional(), payload: z.object({}).strict() }).strict(),
    describe: (r) => {
      const p = r.proof as { revoked?: boolean } | undefined;
      return p?.revoked ? 'Done. Google is disconnected and Saathi deleted its access.' : "Done. Saathi deleted its Google access. Google didn't confirm the revoke, so you can also remove Saathi at myaccount.google.com/permissions.";
    },
    run: async (ctx) => {
      if (!google) return notConfigured;
      const r = await disconnectGoogle(google, ctx.studentId);
      return { ok: true, data: r, proof: r };
    },
  };

  return [connect, disconnect, disconnectCommit] as Tool[];
}
