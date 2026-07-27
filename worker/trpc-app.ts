import * as cuid2 from '@paralleldrive/cuid2'
import { Prisma, PrismaClient } from '@prisma/client'
import { inferAsyncReturnType, initTRPC, TRPCError } from '@trpc/server'
import superjson from 'superjson'
import { z } from 'zod'
import {
  AccessLevel,
  canManageActivities,
  canRecordActivities,
  levelAtLeast,
  Session,
} from './router-types'

const idLength = 16
const createId = cuid2.init({ length: idLength })

type Context = inferAsyncReturnType<
  () => { prisma: PrismaClient; session: Session | null }
>
const t = initTRPC.context<Context>().create({
  transformer: superjson,
  errorFormatter: ({ shape, error }) => {
    if (error.cause instanceof Prisma.PrismaClientKnownRequestError) {
      switch (error.cause.code) {
        case 'P2025':
          return {
            ...shape,
            data: {
              ...shape.data,
              code: 'NOT_FOUND',
              httpStatus: 404,
            },
          }
      }
    }
    return shape
  },
})

// Define your data models using Zod for validation
const ObjectIdSchema = z.string().min(idLength).max(idLength)
const ColorSchema = z.string()
const LedgerMetaSchema = z.object({
  id: ObjectIdSchema,
  name: z.string(),
  startDate: z.date(),
  endDate: z.date(),
})
const LedgerTemplateSchema = z.object({
  ledgerId: ObjectIdSchema,
  id: ObjectIdSchema,
  title: z.string(),
  value: z.number(),
  unit: z.string(),
  group: z.string(),
  color: ColorSchema.nullish(),
  notes: z.string().nullish(),
  recordLevel: z.nativeEnum(AccessLevel).optional().default(AccessLevel.RECORD),
})
const LedgerEntrySchema = LedgerTemplateSchema.extend({
  multiplier: z.number(),
  timestamp: z.date().optional(),
  templateId: ObjectIdSchema.optional(),
})
const LedgerShareSchema = z.object({
  email: z.string(),
  level: z.optional(z.nativeEnum(AccessLevel)),
})
// Partial update schemas
const LedgerIdSchema = z.object({ ledgerId: ObjectIdSchema })
const LedgerObjectIdsSchema = LedgerIdSchema.and(
  z.object({ id: ObjectIdSchema }),
)
const PartialLedgerMetaSchema = LedgerMetaSchema.partial()
  .omit({ id: true })
  .and(LedgerIdSchema)
const PartialLedgerTemplateSchema = LedgerTemplateSchema.partial().and(
  LedgerObjectIdsSchema,
)
const PartialLedgerEntrySchema = LedgerEntrySchema.partial().and(
  LedgerObjectIdsSchema,
)
const LedgerCopySchema = LedgerIdSchema.and(
  z.object({
    source: ObjectIdSchema,
    ids: z.optional(z.array(ObjectIdSchema)),
  }),
)

const forbidden = () => new TRPCError({ code: 'FORBIDDEN' })

const procedure = t.procedure.use(async ({ ctx, input, next }) => {
  if (!ctx.session) {
    throw new TRPCError({ code: 'UNAUTHORIZED' })
  }
  return next({
    ctx: {
      session: ctx.session,
      userId: ctx.session.userId,
    },
  })
})

async function getLedgerAccess(
  ctx: Context & { userId: string },
  ledgerId: string,
): Promise<AccessLevel> {
  const access = await ctx.prisma.ledgerAccess.findUnique({
    where: {
      ledgerId_userId: { ledgerId: ledgerId, userId: ctx.userId },
    },
  })
  if (!access) {
    throw forbidden()
  }
  console.log(ctx.userId, ledgerId, access.level)
  return access.level as AccessLevel
}

const ledgerProc = procedure
  .input(LedgerIdSchema)
  .use(async ({ ctx, input, next }) => {
    const access = await getLedgerAccess(ctx, input.ledgerId)
    return next({ ctx: { access } })
  })

const adminProc = ledgerProc.use(({ ctx, next }) => {
  if (ctx.access !== AccessLevel.ADMIN) {
    throw forbidden()
  }
  return next()
})

const writeProc = ledgerProc.use(({ ctx, next }) => {
  if (!canManageActivities(ctx.access)) {
    throw forbidden()
  }
  return next()
})

const recordProc = ledgerProc.use(({ ctx, next }) => {
  if (!canRecordActivities(ctx.access)) {
    throw forbidden()
  }
  return next()
})

const EXPOSED_USER_FIELDS = {
  id: true,
  email: true,
  name: true,
  image: true,
}

// Define your tRPC procedures
export const appRouter = t.router({
  ledger: t.router({
    list: procedure.query(async ({ ctx }) =>
      ctx.prisma.ledgerMeta.findMany({
        where: {
          access: {
            some: {
              userId: ctx.userId,
            },
          },
        },
        include: {
          access: {
            select: {
              level: true,
              user: {
                select: EXPOSED_USER_FIELDS,
              },
            },
          },
        },
      }),
    ),
    get: ledgerProc.input(LedgerIdSchema).query(async ({ input, ctx }) => {
      const ledgerMeta = await ctx.prisma.ledgerMeta.findUniqueOrThrow({
        where: { id: input.ledgerId },
      })
      return {
        ...ledgerMeta,
        access: ctx.access,
      }
    }),
    create: procedure
      .input(LedgerMetaSchema.omit({ id: true }))
      .mutation(async ({ input, ctx }) =>
        ctx.prisma.ledgerMeta.create({
          data: {
            ...input,
            id: createId(),
            access: {
              create: [
                {
                  userId: ctx.userId,
                  level: AccessLevel.ADMIN,
                },
              ],
            },
          },
          include: {
            access: true,
          },
        }),
      ),
    update: adminProc
      .input(PartialLedgerMetaSchema)
      .mutation(async ({ input, ctx }) => {
        const { ledgerId, ...data } = input
        return ctx.prisma.ledgerMeta.update({
          where: { id: ledgerId },
          data,
        })
      }),
    delete: adminProc.input(LedgerIdSchema).mutation(async ({ input, ctx }) => {
      const ledger = await ctx.prisma.ledgerMeta.findUniqueOrThrow({
        where: { id: input.ledgerId },
        include: { templates: true, entries: true },
      })
      if (ledger.templates.length === 0 && ledger.entries.length === 0) {
        await ctx.prisma.updateLog.deleteMany({
          where: { ledgerId: input.ledgerId },
        })
      }
      return ctx.prisma.ledgerMeta.delete({ where: { id: input.ledgerId } })
    }),
    share: adminProc
      .input(LedgerIdSchema.and(LedgerShareSchema))
      .mutation(async ({ input, ctx }) => {
        const { ledgerId, email, level } = input
        if (ctx.session.user.email === email) {
          throw new TRPCError({ code: 'BAD_REQUEST' })
        }
        const user = await ctx.prisma.user.findUniqueOrThrow({
          where: { email },
          select: EXPOSED_USER_FIELDS,
        })
        const uniqueConstraint = {
          ledgerId_userId: {
            ledgerId,
            userId: user.id,
          },
        }
        if (level) {
          await ctx.prisma.ledgerAccess.upsert({
            where: uniqueConstraint,
            update: {
              level,
            },
            create: {
              userId: user.id,
              ledgerId: ledgerId,
              level,
            },
          })
        } else {
          await ctx.prisma.ledgerAccess.delete({
            where: uniqueConstraint,
          })
        }
        return user
      }),
  }),
  template: t.router({
    create: writeProc
      .input(LedgerTemplateSchema.omit({ id: true }))
      .mutation(async ({ input, ctx }) => {
        return await ctx.prisma.ledgerTemplate.create({
          data: {
            ...input,
            id: createId(),
            updates: {
              create: [
                {
                  ledgerId: input.ledgerId,
                  action: 'create',
                },
              ],
            },
          },
          // include: { updates: true },
        })
      }),

    getForLedger: ledgerProc
      .input(LedgerIdSchema)
      .query(
        async ({ input, ctx }) =>
          await ctx.prisma.ledgerTemplate.findMany({ where: input }),
      ),

    // Partial update for LedgerTemplate
    update: writeProc
      .input(PartialLedgerTemplateSchema)
      .mutation(async ({ input, ctx }) => {
        const { id, ledgerId, ...updateData } = input
        return await ctx.prisma.ledgerTemplate.update({
          where: { id, ledgerId },
          data: {
            ...updateData,
            updates: {
              create: [
                {
                  ledgerId,
                  action: 'update',
                },
              ],
            },
          },
          // include: { updates: true },
        })
      }),

    delete: writeProc
      .input(LedgerObjectIdsSchema)
      .mutation(
        async ({ input, ctx }) =>
          await ctx.prisma.ledgerTemplate.delete({ where: input }),
      ),

    copy: writeProc.input(LedgerCopySchema).mutation(async ({ input, ctx }) => {
      const { source, ids } = input
      await getLedgerAccess(ctx, source)
      const records = await ctx.prisma.ledgerTemplate.findMany({
        where: {
          ledgerId: source,
          ...(ids ? { id: { in: ids } } : {}),
        },
      })
      await ctx.prisma.ledgerTemplate.createMany({
        data: records.map((record) => ({
          ...record,
          id: createId(),
          ledgerId: input.ledgerId,
        })),
      })
    }),
  }),
  entry: t.router({
    // LedgerEntry procedures
    // Uses ledgerProc (not recordProc) so a template with recordLevel=READ
    // can be recorded by a viewer whose overall ledger access is READ.
    // Per-template gate is enforced inline via levelAtLeast.
    create: ledgerProc
      .input(LedgerEntrySchema.omit({ id: true }))
      .mutation(async ({ input, ctx }) => {
        const { templateId, recordLevel: _recordLevel, ...rest } = input
        if (!templateId) throw forbidden()
        const tmpl = await ctx.prisma.ledgerTemplate.findUnique({
          where: { ledgerId_id: { ledgerId: input.ledgerId, id: templateId } },
          select: { recordLevel: true },
        })
        if (!tmpl) throw forbidden()
        if (!levelAtLeast(ctx.access, tmpl.recordLevel as AccessLevel)) {
          throw forbidden()
        }
        return await ctx.prisma.ledgerEntry.create({
          data: {
            ...rest,
            id: createId(),
            author: ctx.session.user.name,
            updates: {
              create: [
                {
                  ledgerId: input.ledgerId,
                  action: 'create',
                },
              ],
            },
          },
          // include: { updates: true },
        })
      }),

    getForLedger: ledgerProc
      .input(LedgerIdSchema)
      .query(async ({ input, ctx }) => {
        return ctx.prisma.ledgerEntry.findMany({
          where: input,
        })
      }),

    // Partial update for LedgerEntry
    update: recordProc
      .input(PartialLedgerEntrySchema)
      .mutation(async ({ input, ctx }) => {
        const { id, templateId, recordLevel, ...updateData } = input
        return await ctx.prisma.ledgerEntry.update({
          where: { id },
          data: {
            ...updateData,
            updates: {
              create: [
                {
                  ledgerId: input.ledgerId,
                  action: 'update',
                },
              ],
            },
          },
          // include: { updates: true },
        })
      }),

    delete: recordProc
      .input(LedgerObjectIdsSchema)
      .mutation(async ({ input, ctx }) => {
        return await ctx.prisma.ledgerEntry.delete({ where: input })
      }),
  }),

  // Get updates since a given timestamp
  getUpdatesSince: ledgerProc
    .input(LedgerIdSchema.and(z.object({ since: z.date() })))
    .query(async ({ input, ctx }) => {
      return ctx.prisma.updateLog.findMany({
        where: {
          timestamp: {
            gt: input.since,
          },
          ledgerId: input.ledgerId,
        },
        orderBy: {
          timestamp: 'asc',
        },
        include: {
          ledgerTemplate: true,
          ledgerEntry: true,
        },
      })
    }),
})

// Export type router type signature,
// NOT the router itself.
export type AppRouter = typeof appRouter
