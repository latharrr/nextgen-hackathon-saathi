import { z } from 'zod';
import type { Tool } from './registry.js';

export const nowIST = (d = new Date()) => ({
  iso: d.toISOString(),
  ist: new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'full', timeStyle: 'short' }).format(d),
});

export const getTime: Tool<Record<string, never>> = {
  name: 'get_time',
  description: 'Current date and time in India (IST).',
  level: 'read',
  idempotent: true,
  input: z.object({}).strict(),
  run: async () => ({ ok: true, data: nowIST() }),
};

export const saveNote: Tool<{ note: string }> = {
  name: 'save_note',
  description: "Save a note or to-do to the student's task list. Returns the task id as proof.",
  level: 'draft',
  idempotent: false,
  input: z.object({ note: z.string().min(1).max(200) }).strict(),
  run: async (ctx, { note }) => {
    const r = await ctx.db.insertTask(ctx.studentId, note, ctx.idempotencyKey);
    return { ok: true, data: { taskId: r.id, title: note }, proof: { taskId: r.id } };
  },
};

export const listTasks: Tool<Record<string, never>> = {
  name: 'list_tasks',
  description: "List the student's saved tasks and notes, grouped by status.",
  level: 'read',
  idempotent: true,
  input: z.object({}).strict(),
  run: async (ctx) => {
    const tasks = await ctx.db.listTasks(ctx.studentId, 50);
    const grouped: Record<string, { id: string; title: string }[]> = {};
    for (const t of tasks) (grouped[t.status] ??= []).push({ id: t.id, title: t.title });
    return { ok: true, data: { count: tasks.length, byStatus: grouped } };
  },
};

export const PHASE1_TOOLS = [getTime, saveNote, listTasks] as Tool[];
