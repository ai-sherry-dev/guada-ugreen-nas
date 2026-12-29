#!/usr/bin/env node
/**
 * 技能加载策略的成本模型（gpt-6.3-astra，Standard，USD / 1M tokens）。
 *
 * 费率（2026-12 官方定价页）：
 *   Short（单次请求输入 ≤ 272,000 tokens）：input 8 / output 40 / cached input 0.40
 *   Long （单次请求输入 >  272,000 tokens）：input 16 / output 60 / cached input 0.80
 *   超过 272k 时**该请求内的全部 token 都按 Long 计费**，不是只有超出部分。
 *
 * 用法：node scripts/cost-model.mjs
 */

const PRICE = {
  short: { input: 8, output: 40, cached: 0.4 },
  long: { input: 16, output: 60, cached: 0.8 },
}
const CLIFF = 272000
const WINDOW = 1050000

/** 技能各段的 token 估算（汉字按 1 token、其余按 3.5 字符/token）。 */
const TOKENS = {
  all: 1731, // 整份 SKILL.md
  index: 570, // 拆成二级目录后的主 SKILL.md：接口 + 路径 + 标记 + 目录索引
  files: 315,
  docker: 205,
  app: 73,
  system: 212,
  downloadSearch: 153,
  errors: 157,
  examples: 197,
}

const OUT_PER_LOOP = 400 // 每次额外循环的模型输出（工具调用 + 简短推理）
const tier = (inputTokens) => (inputTokens > CLIFF ? PRICE.long : PRICE.short)
const usd = (n) => (n >= 1 ? `${n.toFixed(2)}` : n.toFixed(4))

/** 一次"读完"策略：加载一轮 + 之后 M 轮都在上下文里（缓存价复用）。 */
function costOneShot(C, M) {
  const t = tier(C + TOKENS.all)
  return (TOKENS.all / 1e6) * t.input + M * (TOKENS.all / 1e6) * t.cached
}

/** 按需读策略：索引 + K 份子文档，需要 K 次额外循环。 */
function costOnDemand(C, M, docs) {
  const size = docs.reduce((n, d) => n + d, TOKENS.index)
  const tLoad = tier(C + size)
  const tBase = tier(C)
  const loadCost = docs.reduce((n, d) => n + (d / 1e6) * tLoad.input, (TOKENS.index / 1e6) * tBase.input)
  const reuse = M * (size / 1e6) * tLoad.cached
  const loops = docs.length * ((C / 1e6) * tBase.cached + (OUT_PER_LOOP / 1e6) * tBase.output)
  return loadCost + reuse + loops
}

/** 让按需读与一次读完打平所需的剩余轮数。 */
function breakEven(C, docs) {
  const size = docs.reduce((n, d) => n + d, TOKENS.index)
  const dS = (TOKENS.all - size) / 1e6
  const t = tier(C)
  const loop = (C / 1e6) * t.cached + (OUT_PER_LOOP / 1e6) * t.output
  const loadDelta = dS * tier(C + TOKENS.all).input
  return { loops: docs.length, savedPerTurn: dS * t.cached, turns: (docs.length * loop - loadDelta) / (dS * t.cached) }
}

/**
 * 一次额外循环值不值得：需要省下多少 token 才打平。
 * 分子 = 多付的一次请求（整段上下文按缓存价 + 一次输出）；
 * 分母 = 每省 1 token 的实际收益（首次输入价 + 之后 M 轮的缓存价）。
 */
function savingThreshold(C, M) {
  const t = tier(C)
  const loopCost = (C / 1e6) * t.cached + (OUT_PER_LOOP / 1e6) * t.output
  const perToken = (t.input + M * t.cached) / 1e6
  return loopCost / perToken
}

const occupancy = {
  '20%': Math.round(WINDOW * 0.2),
  '50%': Math.round(WINDOW * 0.5),
  '80%': Math.round(WINDOW * 0.8),
}
const horizons = [5, 10, 20]

console.log('gpt-6.3-astra Standard ｜ 窗口 1,050,000 ｜ 技能 1731 tokens ｜ 每额外循环输出 400 tokens\n')
for (const [label, C] of Object.entries(occupancy)) {
  const t = tier(C)
  console.log(`### 上下文占用 ${label}（${C.toLocaleString()} tokens，${t === PRICE.long ? 'Long' : 'Short'} 档）`)
  for (const M of horizons) {
    const a = costOneShot(C, M)
    const b1 = costOnDemand(C, M, [TOKENS.files])
    const b2 = costOnDemand(C, M, [TOKENS.files, TOKENS.docker])
    const pct = (b) => `${b >= a ? '+' : ''}${(((b / a) - 1) * 100).toFixed(0)}%`
    console.log(`  剩余 ${String(M).padStart(2)} 轮：一次读完 $${usd(a)} ｜ 按需读 1 份 $${usd(b1)}（${pct(b1)}）｜ 按需读 2 份 $${usd(b2)}（${pct(b2)}）`)
  }
  const e1 = breakEven(C, [TOKENS.files])
  const e2 = breakEven(C, [TOKENS.files, TOKENS.docker])
  console.log(`  打平所需剩余轮数：读 1 份需 > ${Math.round(e1.turns)} 轮；读 2 份需 > ${Math.round(e2.turns)} 轮`)
  console.log(`  一次额外循环的盈亏门槛（剩余 10 轮）：需省 > ${Math.round(savingThreshold(C, 10)).toLocaleString()} tokens 才划算`)
  console.log('')
}
