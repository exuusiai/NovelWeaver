// Only choose from authored directions. Never interpolate an entity or a noun
// extracted from the truth into the directions (including during repair).
const directions = [
  '答话前停半拍，目光在对方脸上略一停留，再改用称呼。',
  '让指尖在衣缝上顿一下，随即松开，继续手头的动作。',
  '听到追问时，接住对方的最后半句话，把话题带回眼前的事。',
  '用一声轻响打断交谈，让视线随声移开，再接回对话。',
  '先吸一口气，把将出口的长句换成一声简短的应答。',
]

export function projectSecretsToBehavioralCues(secrets: readonly string[]) {
  const cues = secrets.map((secret, index) => {
    const preferred = /身份|亲生|冒充|身世|真名/.test(secret) ? 0
      : /钥匙|信封|物件|藏|柜/.test(secret) ? 1
      : /谎|背叛|伪造|凶手/.test(secret) ? 2
      : /声音|听|脚步/.test(secret) ? 3 : index % directions.length
    return directions[preferred]
  })
  return { count: cues.length, cues }
}

// A truth can be repeated by a retrieved fact, an outline, the voice sample,
// or model feedback. Scrub these channels as well as the explicit fields.
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const common = /^(其实|就是|原来|真的|真正|身份|属于|知道|秘密|真相|读者|作者|禁止|不能|可以|透露|已经|没有|这个|那个|自己|只是|以及|通过|什么|出现|他们|我们|the|and|that|this|with|from)$/i

export function writerFilter(secrets: string[], publicPhrases: string[] = []) {
  const terms = new Set<string>()
  for (const secret of secrets) {
    terms.add(secret.trim())
    // A canon triple or graph label can contain just the name of the
    // hidden object. Join adjacent single Han characters split by ICU.
    let singles = ''
    const protect = (word: string) => {
      if (word.length >= 2 && !common.test(word) && !publicPhrases.some(p => p.includes(word))) terms.add(word)
    }
    for (const { segment, isWordLike } of segmenter.segment(secret)) {
      if (isWordLike && /^\p{Script=Han}$/u.test(segment)) singles += segment
      else {
        protect(singles.replace(/^[的了是有]/, ''))
        singles = ''
        if (isWordLike) protect(segment)
      }
    }
    protect(singles.replace(/^[的了是有]/, ''))
    for (const part of secret.split(/[，。；、：,.;:!?！？\n「」“”"'‘’]+/)) {
      if (part.trim()) terms.add(part.trim())
    }
  }
  const words = [...terms].filter(Boolean).sort((a, b) => b.length - a.length)
  return (text: string) => {
    for (const word of words) text = text.replaceAll(word, '…')
    return text
  }
}
