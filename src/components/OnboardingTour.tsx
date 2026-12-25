import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowRight, BookOpenCheck, Compass, Feather, GitBranch, PenLine } from 'lucide-react'
import { Button, tooltip } from './ui'

const storageKey = 'novelweaver.tour.v1'
const steps = [
  { title: '从一个想法开始', area: '创作首页', icon: Feather, path: '/', jump: '去首页试试',
    text: '点击书架上的「创作新项目」，选择体裁、字数和结构。写下一句灵感，交给 AI 生成世界观与故事线，或从空白工作台开始。' },
  { title: '安排故事的转折', area: '大纲与故事线', icon: GitBranch, path: '/storyline', jump: '去大纲与故事线看看',
    text: '从全书总大纲拆出分卷细纲，再按卷生成逐章细纲。切到伏笔台账，可调整节拍、读者边界和伏笔的 8 个阶段。' },
  { title: '让一个节拍变成一场戏', area: '写作台', icon: PenLine, path: '/write', jump: '去写作台体验',
    text: '在任意节拍上点「双视角写作」，再点「一键双视角写这一场」。正文会逐字出现，盲测读者只看可见内容，帮你检查线索是否清楚、秘密是否露得太早。' },
  { title: '把满意的版本写进作品', area: '保存与记忆', icon: BookOpenCheck, path: '/write', jump: '去写作台体验',
    text: '核对章节名后点「写入」，或选择「写入为新章节」。系统会自动保存并更新长期记忆，旧稿能在历史版本中恢复。细纲和设定也有对应的写入按钮，无需复制粘贴。' },
]

export function OnboardingTour({ hasProject }: { hasProject: boolean }) {
  const navigate = useNavigate()
  const dialog = useRef<HTMLDialogElement>(null)
  const [index, setIndex] = useState(0)
  const step = steps[index]
  const needsProject = !hasProject && index > 0
  useEffect(() => {
    if (!localStorage.getItem(storageKey)) {
      dialog.current?.showModal()
      localStorage.setItem(storageKey, '1')
    }
  }, [])
  const close = () => dialog.current?.close()
  return <>
    <button className="tour-open" {...tooltip('新手教程')} onClick={() => { setIndex(0); dialog.current?.showModal() }}>
      <Compass size={16} />新手教程
    </button>
    <dialog ref={dialog} className="tour" aria-labelledby="tour-title">
      <header><strong>新手教程　{index + 1} / 4</strong><Button variant="ghost" onClick={close}>跳过</Button></header>
      <nav aria-label="教程步骤">{steps.map((item, i) =>
        <button key={item.area} aria-current={index === i ? 'step' : undefined} onClick={() => setIndex(i)}>
          <item.icon size={21} />{item.area}
        </button>)}</nav>
      <section aria-live="polite">
        <h2 id="tour-title">{step.title}</h2>
        <p>{step.text}</p>
        <button className="tour-jump" onClick={() => { close(); navigate(needsProject ? '/' : step.path) }}>
          {needsProject ? '先去首页创建项目' : step.jump} <ArrowRight size={15} />
        </button>
      </section>
      <footer>
        <Button variant="ghost" disabled={!index} onClick={() => setIndex(index - 1)}>上一步</Button>
        <Button onClick={() => index === 3 ? close() : setIndex(index + 1)}>{index === 3 ? '完成教程' : '下一步'}</Button>
      </footer>
    </dialog>
  </>
}
