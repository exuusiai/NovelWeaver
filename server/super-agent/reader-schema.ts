import { z } from 'zod'

export const readerSchema = z.object({
  knownFacts: z.array(z.string()),
  suspicions: z.array(z.string()),
  misconceptions: z.array(z.string()),
  rememberedClues: z.array(z.string()),
  openQuestions: z.array(z.string()),
  emotions: z.object({
    curiosity: z.number(),
    tension: z.number(),
    surprise: z.number(),
    confusion: z.number(),
  }),
  summary: z.string(),
  naturalReaction: z.string().optional(),
  highlightedQuotes: z.array(z.string()).optional(),
})
