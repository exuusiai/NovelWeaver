import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { planningPolicy } from '../shared/planning'
import { LiveBlueprint } from '../src/components/LiveBlueprint'

const policy = planningPolicy(1000000)
const book = { title: '归航', format: 'novel', policy } as const

it('shows the planned structure only after confirming that there are no volumes', () => {
  const review = { written: 0, chapters: 0, percent: '0%', loading: true }
  const loading = renderToStaticMarkup(<LiveBlueprint {...book} review={review} />)
  expect(loading).toContain('review-skeleton')
  expect(loading).not.toContain('第1卷')
  const empty = renderToStaticMarkup(<LiveBlueprint {...book} review={{ ...review, loading: false, volumes: [] }} />)
  expect(empty).toContain('0 / 1,000,000 字 · 0 卷 · 0 章')
  expect(empty).toContain('预计 · 第7卷')
  expect(empty).not.toContain('review-skeleton')
})

it('keeps saved volume counts separate from the planned chapter target', () => {
  const review = {
    written: 232964, chapters: 80, percent: '23.3%', loading: false,
    volumes: [
      { id: 'a', title: '退潮', chapter_count: 50, character_count: 150000 },
      { id: 'b', title: '海雾', chapter_count: 30, character_count: 82964 },
    ],
  }
  const html = renderToStaticMarkup(<LiveBlueprint {...book} review={review} />)
  expect(html).toContain('232,964 / 1,000,000 字 · 2 卷 · 80 章')
  expect(html).toContain('海雾')
  expect(html).toContain('30 章 / 82,964 字')
  expect(html).toContain('/ 336 章')
  expect(html).not.toContain('预计 · 第')
})
