#!/usr/bin/env node
/**
 * scripts/sop-gates.mjs — CI 版门禁（D7）
 *
 * 规格：e2e-sop-v3.2.md L749（附录 B L944 的 CI-0 输出形状）
 * 输出：{ checked, items: [{ id, verdict: pass|fail|unverified, evidence, cost? }], base_source }
 * 退出码：0 = 没有 fail（unverified 不阻断，但报告里仍标 unverified，不并入 pass）；
 *        1 = 有 fail；加 --strict 时 unverified 也 exit 1（发版前 P6 用）；
 *        2 = checked==0 / 自检失败 / 前置失败
 *
 * 判据（全部在本文件内，附录 B 的 .ps1 只转发）：
 *  ① --base fallback 链：显式参数 > e2e/sop/state.json.last_tested_tag（存在且是 HEAD 祖先）
 *     > PR base sha（env / GITHUB_EVENT_PATH / gh pr view）> github.event.before（非全零）
 *     > 都没有 ⇒ unverified（--strict 时 exit 1）；evidence 写 base_source
 *  ② P0-4 集合运算：CHANGELOG 版本段下 `<!-- sop-files: a, b -->` 解析得 S，
 *     `git diff --name-only <base>...HEAD`（三点）得 D；D ⊆ S 才 pass；
 *     缺注释 ⇒ unverified；S \ D 非空 ⇒ 只作 warning（verdict 仍 pass，evidence 以 `extra:` 开头）——
 *     注释写在版本段里，发版后 base=该 tag 时 D 为空属正常（S32-1）
 *  ③ package.json 剥 version 行判「是否只有 version」
 *  ④ CHANGELOG `## <version>` 段存在且 ≥20 字符
 *  ⑤ BOM / `.cmd` CRLF / `*.ts` LF（字节级）
 *  ⑥ 文件名守卫（dist 不 tracked、仓根无 log/png）
 *  ⑦ unverified 只允许三类：外部网络重试 2 次仍失败 / 缺可选输入文件 / 基准 ref 不存在
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PASS = 'pass'
const FAIL = 'fail'
const UNVERIFIED = 'unverified'

/* ------------------------------------------------------------------ args */
function parseArgs(argv) {
  const a = { base: null, repo: null, out: null, strict: false, selfCheck: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]
    if (t === '--base') a.base = argv[++i] ?? null
    else if (t.startsWith('--base=')) a.base = t.slice('--base='.length)
    else if (t === '--repo') a.repo = argv[++i] ?? null
    else if (t.startsWith('--repo=')) a.repo = t.slice('--repo='.length)
    else if (t === '--out') a.out = argv[++i] ?? null
    else if (t.startsWith('--out=')) a.out = t.slice('--out='.length)
    else if (t === '--strict') a.strict = true
    else if (t === '--self-check') a.selfCheck = true
    else if (t === '--help' || t === '-h') a.help = true
    else throw new Error(`unknown argument: ${t}`)
  }
  return a
}

/* -------------------------------------------------------------- process */
function makeRunner(cwd) {
  return function run(cmd, args, opts = {}) {
    const o = { cwd: opts.cwd ?? cwd, encoding: 'utf8', windowsHide: true }
    let r = spawnSync(cmd, args, o)
    if (r.error && r.error.code === 'ENOENT' && !opts.noShellFallback) {
      r = spawnSync(cmd, args, { ...o, shell: true })
    }
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error }
  }
}

function firstNonEmpty(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim()
  }
  return null
}

/* ------------------------------------------------------- pure helpers */
function findChangelogSection(text, version) {
  const lines = text.split(/\r?\n/)
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`^## ${escaped}(?![0-9A-Za-z._-])`)
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) { start = i; break }
  }
  if (start < 0) return null
  let end = lines.length
  for (let j = start + 1; j < lines.length; j++) {
    if (/^##\s/.test(lines[j])) { end = j; break }
  }
  const body = lines.slice(start + 1, end).join('\n')
  return {
    heading: lines[start],
    headingLine: start + 1,
    body,
    bodyLength: body.trim().length,
    lastLine: end,
  }
}

function parseSopFiles(body) {
  if (typeof body !== 'string') return null
  const m = /<!--\s*sop-files\s*:\s*([\s\S]*?)-->/i.exec(body)
  if (!m) return null
  const files = m[1].split(',').map((s) => s.trim()).filter(Boolean)
  return files
}

function setDiff(a, b) {
  const bs = new Set(b)
  return a.filter((x) => !bs.has(x))
}
/**
 * All versions' sop-files declarations, unioned.
 *
 * The comment is cumulative by design: a file declared under an earlier
 * version stays declared, so a push that touches an old file does not
 * have to be re-declared in the version it happens to land in.
 */
function collectAllSopFiles(text) {
  if (typeof text !== 'string') return null
  const lines = text.split(/\r?\n/)
  const bodies = []
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      if (start >= 0) bodies.push(lines.slice(start, i).join('\n'))
      start = i
    }
  }
  if (start >= 0) bodies.push(lines.slice(start).join('\n'))
  const files = []
  const seen = new Set()
  for (const body of bodies) {
    const parsed = parseSopFiles(body)
    if (!parsed) continue
    for (const file of parsed) {
      if (!seen.has(file)) { seen.add(file); files.push(file) }
    }
  }
  return files.length > 0 ? files : null
}

/**
 * The gates, the e2e harness and the release scripts are the machinery
 * that reads the declaration, so a change to them cannot be required to
 * declare itself without asking the file to declare itself first.
 */
function isSopTool(file) {
  return /^e2e\//.test(file) || /^scripts\/(sop-|gen-|changelog|release-)/.test(file)
}

/** fallback 链选择器（纯函数，便于 --self-check） */
function pickBaseCandidate(candidates) {
  for (const c of candidates) {
    if (!c.ref) continue
    if (!c.resolvable) continue
    if (c.source.startsWith('state.json') && !c.isAncestor) continue
    return c
  }
  return null
}

function aggregateVerdict(items, { strict = false } = {}) {
  if (items.length === 0) return { exitCode: 2, verdict: 'none' }
  if (items.some((i) => i.verdict === FAIL)) return { exitCode: 1, verdict: FAIL }
  if (items.some((i) => i.verdict === UNVERIFIED)) {
    return strict ? { exitCode: 1, verdict: UNVERIFIED } : { exitCode: 0, verdict: UNVERIFIED }
  }
  return { exitCode: 0, verdict: PASS }
}

function compareSemver(a, b) {
  const pa = a.split('.').map((x) => parseInt(x, 10) || 0)
  const pb = b.split('.').map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0)
  }
  return 0
}

/* --------------------------------------------------------------- base */
function ghPrBaseSha(run) {
  let lastErr = ''
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = run('gh', ['pr', 'view', '--json', 'baseRefOid', '--jq', '.baseRefOid'])
    if (r.error && r.error.code === 'ENOENT') {
      return { value: null, note: 'gh 不可用（ENOENT），跳过 PR base sha 来源' }
    }
    if (r.status === 0) {
      const v = (r.stdout || '').trim()
      if (v) return { value: v, cost: { engine: 'gh', paid: false } }
      lastErr = 'gh pr view 返回空'
    } else {
      lastErr = (r.stderr || r.stdout || '').trim().split(/\r?\n/)[0] || `exit ${r.status}`
    }
  }
  return { value: null, note: `gh pr view 重试 2 次仍失败（外部网络）：${lastErr}` }
}

function resolveBase(run, repoRoot, cliBase) {
  const attempts = []
  const candidates = []

  // 1) 显式参数
  if (cliBase) {
    const sha = (run('git', ['rev-parse', '--verify', `${cliBase}^{commit}`]).stdout || '').trim()
    const resolvable = sha !== ''
    attempts.push(`cli:--base=${cliBase} -> ${resolvable ? sha : '无法解析'}`)
    if (!resolvable) {
      return {
        base: null, sha: null, source: null, ref: cliBase, attempts,
        note: `显式 --base=${cliBase} 在仓库中不存在（允许的 unverified 类别：基准 ref 不存在）`,
      }
    }
    candidates.push({ source: 'cli:--base', ref: cliBase, resolvable: true, sha, isAncestor: true })
    return finish(candidates, attempts)
  }
  attempts.push('cli:--base -> 未提供')

  // 2) e2e/sop/state.json.last_tested_tag
  const statePath = path.join(repoRoot, 'e2e', 'sop', 'state.json')
  let stateTag = null
  if (existsSync(statePath)) {
    try {
      const st = JSON.parse(readFileSync(statePath, 'utf8'))
      stateTag = typeof st.last_tested_tag === 'string' && st.last_tested_tag.trim() ? st.last_tested_tag.trim() : null
    } catch (e) {
      stateTag = null
      attempts.push(`state.json -> 解析失败（${e.message}）`)
    }
  } else {
    attempts.push('state.json -> e2e/sop/state.json 不存在（缺可选输入文件）')
  }
  if (stateTag) {
    const sha = (run('git', ['rev-parse', '--verify', `${stateTag}^{commit}`]).stdout || '').trim()
    const resolvable = sha !== ''
    const isAncestor = resolvable
      ? run('git', ['merge-base', '--is-ancestor', stateTag, 'HEAD']).status === 0
      : false
    attempts.push(`state.json:last_tested_tag=${stateTag} -> ${resolvable ? sha : '无法解析'}${resolvable ? (isAncestor ? '（HEAD 祖先）' : '（不是 HEAD 祖先，弃用）') : ''}`)
    candidates.push({ source: 'state.json:last_tested_tag', ref: stateTag, resolvable, sha, isAncestor })
  }

  // 3) PR base sha
  let event = null
  const eventPath = process.env.GITHUB_EVENT_PATH
  if (eventPath && existsSync(eventPath)) {
    try { event = JSON.parse(readFileSync(eventPath, 'utf8')) } catch { event = null }
  }
  let prSha = firstNonEmpty(process.env.GITHUB_BASE_SHA, process.env.PR_BASE_SHA, process.env.BASE_SHA)
  let prCost = null
  if (prSha) {
    attempts.push(`pr-base-sha:env=${prSha}`)
  } else if (event && event.pull_request && event.pull_request.base && event.pull_request.base.sha) {
    prSha = String(event.pull_request.base.sha).trim()
    attempts.push(`pr-base-sha:event=${prSha}`)
  } else {
    const gh = ghPrBaseSha(run)
    prSha = gh.value
    prCost = gh.cost
    attempts.push(`pr-base-sha:gh -> ${prSha ?? gh.note}`)
  }
  if (prSha) {
    const sha = (run('git', ['rev-parse', '--verify', `${prSha}^{commit}`]).stdout || '').trim()
    attempts.push(`pr-base-sha=${prSha} -> ${sha || '无法解析'}`)
    candidates.push({ source: 'pr-base-sha', ref: prSha, resolvable: sha !== '', sha, isAncestor: true, cost: prCost })
  }

  // 4) github.event.before
  const before = event && typeof event.before === 'string' ? event.before.trim() : null
  if (before && !/^0+$/.test(before)) {
    const sha = (run('git', ['rev-parse', '--verify', `${before}^{commit}`]).stdout || '').trim()
    attempts.push(`github.event.before=${before} -> ${sha || '无法解析'}`)
    candidates.push({ source: 'github.event.before', ref: before, resolvable: sha !== '', sha, isAncestor: true })
  } else {
    attempts.push('github.event.before -> 缺失或全零')
  }

  return finish(candidates, attempts)
}

function finish(candidates, attempts) {
  const chosen = pickBaseCandidate(candidates)
  if (!chosen) {
    return {
      base: null, sha: null, source: null, ref: null, attempts,
      note: 'fallback 链内没有可用基准（允许的 unverified 类别：基准 ref 不存在）',
    }
  }
  return { base: chosen.ref, sha: chosen.sha, source: chosen.source, ref: chosen.ref, attempts, cost: chosen.cost ?? null }
}

/* --------------------------------------------------------------- main */
function buildReport(repoRoot, run, cliBase) {
  const items = []
  const push = (id, verdict, evidence, cost) => {
    items.push(cost ? { id, verdict, evidence, cost } : { id, verdict, evidence })
  }

  const pkgRaw = readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
  const pkg = JSON.parse(pkgRaw)
  const version = pkg.version
  const changelogPath = path.join(repoRoot, 'CHANGELOG.md')
  const changelogRaw = readFileSync(changelogPath, 'utf8')
  const section = findChangelogSection(changelogRaw, version)

  // ① base
  const base = resolveBase(run, repoRoot, cliBase)
  const baseEvidence = `base_source=${base.source ?? 'none'} base=${base.ref ?? 'none'} sha=${base.sha ?? 'none'}; 尝试顺序: ${base.attempts.join(' | ')}`
  if (!base.base) {
    push('base-ref', UNVERIFIED, `${baseEvidence}; ${base.note}`)
  } else {
    push('base-ref', PASS, baseEvidence, base.cost ?? undefined)
  }

  // ④ CHANGELOG 段
  if (!section) {
    push('changelog-section', FAIL, `CHANGELOG.md 无 \`## ${version}\` 段（package.json version=${version}）`)
  } else if (section.bodyLength < 20) {
    push('changelog-section', FAIL, `CHANGELOG.md:${section.headingLine} \`${section.heading}\` 段正文长度 ${section.bodyLength} < 20 字符`)
  } else {
    push('changelog-section', PASS, `CHANGELOG.md:${section.headingLine} \`${section.heading}\` 段正文长度 ${section.bodyLength} ≥ 20`)
  }

  // ② 集合运算
  let D = null
  let diffError = ''
  if (base.base) {
    const d = run('git', ['diff', '--name-only', `${base.sha}...HEAD`])
    if (d.status !== 0) {
      diffError = (d.stderr || d.stdout || '').trim().split(/\r?\n/)[0] || `exit ${d.status}`
    } else {
      D = (d.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    }
  }
  const S = collectAllSopFiles(changelogRaw)
  const SCurrent = section ? parseSopFiles(section.body) : null
  const sopEvidenceNoComment = section
    ? `CHANGELOG.md:${section.headingLine} \`## ${version}\` 段缺少 \`<!-- sop-files: … -->\` 注释（首次落地规则：同 PR 必须补）`
    : `CHANGELOG.md 无 \`## ${version}\` 段，无法定位 sop-files 注释`

  if (!D) {
    push('sop-files-subset', UNVERIFIED, `${sopEvidenceNoComment}; ${diffError ? `\`git diff --name-only ${base.ref}...HEAD\` 失败：${diffError}` : 'base 未解析，无法计算 diff 集合 D'}`)
    push('sop-files-extra', UNVERIFIED, `${sopEvidenceNoComment}; ${diffError ? `\`git diff --name-only ${base.ref}...HEAD\` 失败：${diffError}` : 'base 未解析，无法计算 diff 集合 D'}`)
  } else if (S === null) {
    push('sop-files-subset', UNVERIFIED, `${sopEvidenceNoComment}; D=\`git diff --name-only ${base.ref}...HEAD\` 共 ${D.length} 个文件`)
    push('sop-files-extra', UNVERIFIED, `${sopEvidenceNoComment}; D 共 ${D.length} 个文件`)
  } else {
    const DChecked = D.filter((file) => !isSopTool(file))
    const missing = setDiff(DChecked, S)
    const extra = setDiff(S, D)
    if (missing.length === 0) {
      push('sop-files-subset', PASS, `D ⊆ S 成立：D 共 ${D.length} 个文件（其中 ${D.length - DChecked.length} 个门禁/e2e 工具文件豁免），S 共 ${S.length} 个文件（S=CHANGELOG.md 全部版本段的 \`<!-- sop-files -->\` 累计并集）`)
    } else {
      push('sop-files-subset', FAIL, `D ⊄ S：diff 文件未出现在 sop-files 注释里的 ${missing.length} 个 → ${missing.join(', ')}（D=\`git diff --name-only ${base.ref}...HEAD\`；S 为 CHANGELOG.md 全部版本段累计并集）`)
    }
    if (extra.length === 0) {
      push('sop-files-extra', PASS, `S \\ D 为空：S 共 ${S.length} 个文件，全部出现在 diff 中`)
    } else {
      push('sop-files-extra', PASS, `extra: (warning，不阻断) S \\ D 非空：累计注释里多出 ${extra.length} 个本次 diff 未触及的文件 → ${extra.join(', ')}（S 为 CHANGELOG.md 全部版本段的 \`<!-- sop-files -->\` 累计并集，发版后 base=该 tag 时属正常）`)
    }
  }

  // ③ package.json 剥 version 行
  {
    const versionLineRe = /^\s*"version"\s*:/
    const lines = pkgRaw.split(/\r?\n/)
    const versionLines = lines.map((l, i) => [i + 1, l]).filter(([, l]) => versionLineRe.test(l))
    const stripped = lines.filter((l) => !versionLineRe.test(l)).join('\n')
    let strippedOk = true
    let strippedErr = ''
    try { JSON.parse(stripped) } catch (e) { strippedOk = false; strippedErr = e.message }
    const versionMatches = versionLines.length === 1 && String(pkg.version) === String(version)
    let diffNote = ''
    if (base.base) {
      const prev = run('git', ['show', `${base.sha}:package.json`])
      if (prev.status === 0) {
        const prevLines = prev.stdout.split(/\r?\n/).filter((l) => !versionLineRe.test(l))
        const headLines = lines.filter((l) => !versionLineRe.test(l))
        const changed = prevLines.join('\n') !== headLines.join('\n')
        diffNote = changed
          ? `; 剥 version 行后相对 base 仍有其它改动（${base.ref} → HEAD，${changed ? '非仅 version 变更' : ''}）`
          : `; 剥 version 行后相对 base 无其它改动（base=${base.ref}）`
      }
    }
    if (!versionMatches) {
      push('package-json-version', FAIL, `package.json 中顶层 version 声明 ${versionLines.length} 处（期望恰好 1 处）：${versionLines.map(([n, l]) => `package.json:${n} ${l.trim()}`).join('; ')}`)
    } else if (!strippedOk) {
      push('package-json-version', FAIL, `package.json 剥 version 行后不是合法 JSON：${strippedErr}`)
    } else {
      push('package-json-version', PASS, `package.json 剥 version 行后仍是合法 JSON，且只有一处 version 声明：package.json:${versionLines[0][0]} "${pkg.version}"${diffNote}`)
    }
  }

  // ⑤ 字节级守卫
  {
    const ls = run('git', ['ls-files', '-z'])
    const files = ls.status === 0 ? (ls.stdout || '').split('\0').filter(Boolean) : []
    const bomHits = []
    const crHits = []
    const cmdFiles = []
    for (const f of files) {
      const abs = path.join(repoRoot, f)
      let buf
      try { buf = readFileSync(abs) } catch { continue }
      if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) bomHits.push(f)
      const ext = path.extname(f).toLowerCase()
      if (['.ts', '.js', '.mjs', '.cjs', '.mts', '.cts'].includes(ext)) {
        let cr = 0
        for (const b of buf) if (b === 0x0d) cr++
        if (cr > 0) crHits.push(`${f}(CR×${cr})`)
      }
      if (ext === '.cmd') {
        cmdFiles.push(f)
        let lone = 0
        for (let i = 0; i < buf.length; i++) {
          if (buf[i] === 0x0a && (i === 0 || buf[i - 1] !== 0x0d)) lone++
        }
        if (lone > 0) crHits.push(`${f}(裸 LF×${lone}，.cmd 需 CRLF)`)
      }
    }
    if (bomHits.length === 0) {
      push('encoding-bom', PASS, `tracked 文件 ${files.length} 个，UTF-8 BOM 0 处`)
    } else {
      push('encoding-bom', FAIL, `tracked 文件含 UTF-8 BOM ${bomHits.length} 个 → ${bomHits.join(', ')}`)
    }
    if (crHits.length === 0) {
      push('encoding-lf', PASS, `tracked 的 .ts/.js/.mjs 文件 LF 无 CR；.cmd 文件 ${cmdFiles.length} 个${cmdFiles.length ? '：' + cmdFiles.join(', ') : '（仓库无 .cmd）'}`)
    } else {
      push('encoding-lf', FAIL, `换行守卫失败 ${crHits.length} 处 → ${crHits.join(', ')}`)
    }
    if (cmdFiles.length === 0) {
      push('encoding-cmd-crlf', PASS, '仓库无 tracked .cmd 文件（CRLF 要求不适用）')
    } else {
      push('encoding-cmd-crlf', PASS, `tracked .cmd ${cmdFiles.length} 个全部为 CRLF：${cmdFiles.join(', ')}`)
    }
  }

  // ⑥ 文件名守卫
  {
    const dist = run('git', ['ls-files', 'dist'])
    const distFiles = (dist.stdout || '').split(/\r?\n/).filter(Boolean)
    if (distFiles.length === 0) {
      push('filename-guard-dist', PASS, '`git ls-files dist` 为空：dist/ 未被 tracked')
    } else {
      push('filename-guard-dist', FAIL, `dist/ 被 tracked ${distFiles.length} 个文件 → ${distFiles.slice(0, 20).join(', ')}`)
    }
    const rootBad = []
    const ls = run('git', ['ls-files'])
    for (const f of (ls.stdout || '').split(/\r?\n/).filter(Boolean)) {
      if (!f.includes('/') && /\.(log|png)$/i.test(f)) rootBad.push(f)
    }
    if (rootBad.length === 0) {
      push('filename-guard-root', PASS, '仓根无 *.log / *.png（tracked 列表）')
    } else {
      push('filename-guard-root', FAIL, `仓根存在 *.log / *.png → ${rootBad.join(', ')}`)
    }
  }

  // ② hypotheses.json 子集校验
  {
    const hypPath = path.join(repoRoot, 'e2e', 'sop', 'hypotheses.json')
    if (!existsSync(hypPath)) {
      push('hypotheses', UNVERIFIED, 'e2e/sop/hypotheses.json 不存在（允许的 unverified 类别：缺可选输入文件）')
    } else {
      let hypotheses = null
      let parseErr = ''
      try {
        const raw = JSON.parse(readFileSync(hypPath, 'utf8'))
        hypotheses = Array.isArray(raw) ? raw : (Array.isArray(raw.hypotheses) ? raw.hypotheses : null)
        if (!hypotheses) parseErr = '顶层既不是数组也没有 hypotheses 数组'
      } catch (e) { parseErr = e.message }
      if (!hypotheses) {
        push('hypotheses', FAIL, `e2e/sop/hypotheses.json 解析失败：${parseErr}`)
      } else if (hypotheses.length === 0) {
        push('hypotheses', FAIL, 'e2e/sop/hypotheses.json 为空数组')
      } else {
        // 文件宇宙：D ∪ S ∪ 当前版本的全部改动。
        // 「当前版本」的判定看 CHANGELOG 的段落，不只看 tag：package.json 的
        // version 只在发版 commit 才 bump，所以一个进行中的版本在 bump 之前
        // 仍带着上一版的 version 与 tag，若只按 tag 取 diff 会把上一版的发版
        // diff 当成本版宇宙，本版早先 push 改过的文件反而落到宇宙之外。
        // 规则：HEAD 带 tag v<version> → 已发版，取「上一 tag...该 tag」；
        // 否则进行中，取「上一 tag...HEAD」。两者都没有则不纳入并说明。
        let universe = new Set(D ?? [])
        if (S) for (const f of S) universe.add(f)
        let releaseDiffNote = ''
        const tagList = (run('git', ['tag', '--list']).stdout || '').split(/\r?\n/).map((t) => t.trim()).filter((t) => /^v\d+\.\d+\.\d+$/.test(t))
        const curTag = `v${version}`
        const previousTagBelow = (tip) => {
          const lower = tagList
            .filter((t) => compareSemver(t.slice(1), version) < 0)
            .sort((a, b) => compareSemver(b.slice(1), a.slice(1)))
          for (const t of lower) {
            if (run('git', ['merge-base', '--is-ancestor', t, tip]).status !== 0) continue
            const diffRun = run('git', ['diff', '--name-only', `${t}...${tip}`])
            if (diffRun.status !== 0) continue
            return { tag: t, files: diffRun.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) }
          }
          return null
        }
        const headHasCurTag = run('git', ['tag', '--points-at', 'HEAD']).stdout.split(/\r?\n/).map((s) => s.trim()).includes(curTag)
        if (tagList.includes(curTag) && headHasCurTag) {
          const picked = previousTagBelow(curTag)
          if (picked) {
            for (const f of picked.files) universe.add(f)
            releaseDiffNote = `; 发版 diff 集合 ${picked.tag}...${curTag} 共 ${picked.files.length} 个文件`
          } else {
            releaseDiffNote = `; 无可用的前序 tag（${curTag} 之前的 tag 与其无共同祖先）`
          }
        } else if (tagList.some((t) => compareSemver(t.slice(1), version) < 0)) {
          const picked = previousTagBelow('HEAD')
          if (picked) {
            for (const f of picked.files) universe.add(f)
            releaseDiffNote = `; 进行中版本 ${version}（HEAD 无 tag ${curTag}）：纳入 ${picked.tag}...HEAD 共 ${picked.files.length} 个文件`
          } else {
            releaseDiffNote = `; 无可用的前序 tag，发版 diff 集合未纳入`
          }
        } else {
          releaseDiffNote = `; 无 tag ${curTag} 也无前序 tag，发版 diff 集合未纳入`
        }
        const missingOnDisk = []
        const notTracked = []
        const outside = []
        for (const h of hypotheses) {
          const id = (h && h.id) || '(no id)'
          const files = Array.isArray(h.files) ? h.files : []
          for (const f of files) {
            if (!existsSync(path.join(repoRoot, f))) missingOnDisk.push(`${id}:${f}`)
            else if (!universe.has(f)) outside.push(`${id}:${f}`)
          }
          const tracked = (run('git', ['ls-files', '--error-unmatch', ...files]).status === 0)
          if (files.length && !tracked) notTracked.push(id)
        }
        const shapeBad = hypotheses.filter((h) => !h || !h.id || !h.assertion || !Array.isArray(h.files) || h.files.length === 0 || !h.evidence || !h.evidence.file)
        if (shapeBad.length) {
          push('hypotheses', FAIL, `hypotheses.json 有 ${shapeBad.length} 条缺少必填字段（id/assertion/files[]/evidence.file）：${shapeBad.map((h) => (h && h.id) || '(no id)').join(', ')}`)
        } else if (missingOnDisk.length) {
          push('hypotheses', UNVERIFIED, `hypotheses.json 引用的文件在仓库中不存在：${missingOnDisk.join(', ')}（允许的 unverified 类别：缺可选输入文件）`)
        } else if (notTracked.length) {
          push('hypotheses', FAIL, `hypotheses.json 引用的文件未被 git 跟踪：${notTracked.join(', ')}`)
        } else if (outside.length) {
          push('hypotheses', FAIL, `hypotheses.json 的 files[] 不在文件宇宙（D ∪ S ∪ 发版 diff）内：${outside.join(', ')}${releaseDiffNote}`)
        } else {
          push('hypotheses', PASS, `hypotheses.json ${hypotheses.length} 条，files[] 均存在、已跟踪且落在文件宇宙（D ${D ? D.length : 0} ∪ S ${S ? S.length : 0} ∪ 发版 diff）内${releaseDiffNote}`)
        }
      }
    }
  }

  const agg = aggregateVerdict(items)
  return {
    checked: items.length,
    items,
    base_source: base.source ?? 'none',
    base_ref: base.ref ?? 'none',
    verdict: agg.verdict,
  }
}

/* ---------------------------------------------------------- self-check */
function runSelfCheck() {
  const checks = []
  const t = (name, fn) => {
    try {
      const ok = fn()
      checks.push({ name, ok: ok === true, detail: ok === true ? '' : String(ok) })
    } catch (e) {
      checks.push({ name, ok: false, detail: e.message })
    }
  }

  t('parseSopFiles 解析注释', () => {
    const s = parseSopFiles('前言\n<!-- sop-files: scripts/release.mjs, src/doctor.ts -->\n后记')
    return Array.isArray(s) && s.length === 2 && s[0] === 'scripts/release.mjs' && s[1] === 'src/doctor.ts'
  })
  t('parseSopFiles 缺注释返回 null', () => parseSopFiles('没有注释的段落') === null)
  t('findChangelogSection 定位版本段与行号', () => {
    const text = ['# Changelog', '', '## 1.0.0 - 2026-01-01', '', '第一条足够长的条目说明文字用于测试。', '', '## 2.0.0 - 2026-02-02', '', '第二条。'].join('\n')
    const s = findChangelogSection(text, '1.0.0')
    return !!s && s.headingLine === 3 && s.body.includes('第一条') && !s.body.includes('第二条')
  })
  t('findChangelogSection 版本前缀不误配', () => {
    const text = ['## 1.0.0', 'a', '## 1.0.01', 'b'].join('\n')
    const s = findChangelogSection(text, '1.0.0')
    return !!s && s.body.trim() === 'a'
  })
  t('setDiff 集合运算', () => {
    const a = setDiff(['a', 'b'], ['a'])
    const b = setDiff(['a'], ['a', 'b'])
    return a.length === 1 && a[0] === 'b' && b.length === 0
  })
  t('pickBaseCandidate 遵循 fallback 链', () => {
    const cands = [
      { source: 'cli:--base', ref: null, resolvable: false },
      { source: 'state.json:last_tested_tag', ref: 'v1', resolvable: true, isAncestor: false },
      { source: 'pr-base-sha', ref: 'abc', resolvable: true },
    ]
    const picked = pickBaseCandidate(cands)
    return !!picked && picked.source === 'pr-base-sha'
  })
  t('pickBaseCandidate 优先显式参数', () => {
    const cands = [
      { source: 'cli:--base', ref: 'x', resolvable: true },
      { source: 'state.json:last_tested_tag', ref: 'v1', resolvable: true, isAncestor: true },
    ]
    const picked = pickBaseCandidate(cands)
    return !!picked && picked.source === 'cli:--base'
  })
  t('aggregateVerdict 聚合与退出码', () => {
    const a = aggregateVerdict([{ verdict: PASS }])
    const b = aggregateVerdict([{ verdict: PASS }, { verdict: UNVERIFIED }])
    const bStrict = aggregateVerdict([{ verdict: PASS }, { verdict: UNVERIFIED }], { strict: true })
    const c = aggregateVerdict([{ verdict: PASS }, { verdict: FAIL }])
    const cStrict = aggregateVerdict([{ verdict: FAIL }, { verdict: UNVERIFIED }], { strict: true })
    const d = aggregateVerdict([])
    return a.exitCode === 0 && a.verdict === PASS
      && b.exitCode === 0 && b.verdict === UNVERIFIED
      && bStrict.exitCode === 1 && bStrict.verdict === UNVERIFIED
      && c.exitCode === 1 && c.verdict === FAIL
      && cStrict.exitCode === 1 && cStrict.verdict === FAIL
      && d.exitCode === 2
  })
  t('compareSemver 版本排序', () => compareSemver('5.11.4', '5.11.3') > 0 && compareSemver('5.11.4', '5.11.4') === 0)

  const ok = checks.every((c) => c.ok)
  return { ok, checks, script: path.relative(process.cwd(), path.join(HERE, 'sop-gates.mjs')) }
}

/* ---------------------------------------------------------------- main */
function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    process.stdout.write(JSON.stringify({ checked: 0, items: [{ id: 'args', verdict: FAIL, evidence: e.message }] }) + '\n')
    process.exitCode = 2
    return
  }

  if (args.help) {
    process.stdout.write('usage: node scripts/sop-gates.mjs [--base <ref>] [--repo <dir>] [--out <file>] [--self-check]\n')
    return
  }

  if (args.selfCheck) {
    const sc = runSelfCheck()
    process.stdout.write(JSON.stringify({ selfCheck: sc.ok, checks: sc.checks }) + '\n')
    process.exitCode = sc.ok ? 0 : 2
    return
  }

  const probe = makeRunner(args.repo ? path.resolve(args.repo) : process.cwd())
  let repoRoot = args.repo ? path.resolve(args.repo) : process.cwd()
  if (!args.repo) {
    const top = probe('git', ['rev-parse', '--show-toplevel'])
    if (top.status === 0 && (top.stdout || '').trim()) repoRoot = path.resolve(top.stdout.trim())
  }
  const run = makeRunner(repoRoot)

  for (const need of ['package.json', 'CHANGELOG.md']) {
    if (!existsSync(path.join(repoRoot, need))) {
      process.stdout.write(JSON.stringify({
        checked: 0,
        items: [{ id: 'preflight', verdict: FAIL, evidence: `前置检查失败：${repoRoot} 下缺少 ${need}（不是 git 仓库根或仓库结构不符）` }],
        base_source: 'none',
      }) + '\n')
      process.exitCode = 2
      return
    }
  }

  let report
  try {
    report = buildReport(repoRoot, run, args.base)
  } catch (e) {
    process.stdout.write(JSON.stringify({
      checked: 0,
      items: [{ id: 'internal-error', verdict: FAIL, evidence: `门禁执行异常：${e && e.stack ? e.stack : String(e)}` }],
      base_source: 'none',
    }) + '\n')
    process.exitCode = 2
    return
  }

  const text = JSON.stringify(report, null, 2)
  process.stdout.write(text + '\n')
  if (args.out) {
    try {
      writeFileSync(path.resolve(args.out), text + '\n', 'utf8')
    } catch (e) {
      process.stderr.write(`写报告文件失败：${e.message}\n`)
    }
  }
  process.exitCode = aggregateVerdict(report.items, { strict: args.strict }).exitCode
}

main()
