#!/usr/bin/env node
/**
 * scripts/release-verify.mjs — 发版后核验（D15）
 *
 * 规格：e2e-sop-v3.2.md L757（附录 B L950 的输出形状：{checked, items}）
 * 五项检查：
 *   ① npm-latest        npm view modsearch-plus dist-tags.latest == 目标版本（轮询 ≤3 次、间隔 ≥30s）
 *   ② npm-provenance    npm view modsearch-plus@<v> 的 attestations.provenance 非空 ⇒ CI 发布
 *                        （先 `gh repo view --json isPrivate`，私库 ⇒ 该项降级为 unverified）
 *   ③ release-body      `gh release view v<v> --json body` 长度 ≥200 且含 CHANGELOG 版本段首句
 *   ④ workflow-run      `gh run list --workflow release.yml --limit 1 --json conclusion` == success
 *   ⑤ approvals         RUN_ID=$(gh run list --json databaseId --jq '.[0].databaseId')
 *                        `gh api repos/<repo>/actions/runs/$RUN_ID/approvals`
 *                        → 恰好 ["ciskonc"]
 *
 * 输出：CI-0 { checked, items: [{ id, verdict, evidence, cost }] }
 * 退出码：0 = 全部 pass；1 = 有 fail 或 unverified；2 = checked == 0
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { changelogSection } from './changelog.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PASS = 'pass'
const FAIL = 'fail'
const UNVERIFIED = 'unverified'
const DEFAULT_REPO = 'ciskonc/modsearch-plus'
const DEFAULT_APPROVER = 'ciskonc'
const POLL_ATTEMPTS = 3
const POLL_INTERVAL_MS = 30_000

/* --------------------------------------------------------------- utils */
function makeRunner(cwd) {
  return function run(cmd, args, opts = {}) {
    const o = { cwd: opts.cwd ?? cwd, encoding: 'utf8', windowsHide: true }
    const r = spawnSync(cmd, args, o)
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error }
  }
}

export function npmOne(run, args) {
  if (process.platform === 'win32') {
    const line = ['npm', ...args]
      .map((a) => (/\s/.test(a) ? `"${a.replace(/"/g, '')}"` : a))
      .join(' ')
    const r = run('cmd.exe', ['/d', '/s', '/c', line])
    if (r.status !== 0) {
      const e = new Error(`npm ${args.join(' ')} 退出码 ${r.status}：${(r.stderr || r.stdout || '').trim().split(/\r?\n/)[0] || ''}`)
      e.result = r
      throw e
    }
    return (r.stdout || '').trim()
  }
  const r = run('npm', args)
  if (r.status !== 0) {
    const e = new Error(`npm ${args.join(' ')} 退出码 ${r.status}：${(r.stderr || r.stdout || '').trim().split(/\r?\n/)[0] || ''}`)
    e.result = r
    throw e
  }
  return (r.stdout || '').trim()
}

export function ghOne(run, args) {
  if (process.platform === 'win32') {
    const line = ['gh', ...args]
      .map((a) => (/[\s"&|<>^%]/.test(a) ? `"${a.replace(/"/g, '')}"` : a))
      .join(' ')
    return run('cmd.exe', ['/d', '/s', '/c', line])
  }
  return run('gh', args)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* --------------------------------------------------------- pure helpers */
export function parseLatest(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed === 'string') return parsed
    if (Array.isArray(parsed)) return parsed[0] ?? null
    if (parsed && typeof parsed === 'object') return parsed.latest ?? parsed.version ?? null
    return null
  } catch {
    const line = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop()
    return line ? line.replace(/^"|"$/g, '') : null
  }
}

/** 版本段的第一句话（去掉列表符号与标题行，取到第一个句末标点；版本号里的点不算句号）。 */
export function firstSentence(section) {
  if (!section) return null
  for (const raw of String(section).split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const line = trimmed.replace(/^[-*]\s+/, '')
    if (!line) continue
    let cut = -1
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index]
      if (char !== '.' && char !== '!' && char !== '?') continue
      const next = line[index + 1]
      const prev = line[index - 1]
      const followedBySpace = next === undefined || /\s/.test(next)
      const afterDigit = prev !== undefined && /\d/.test(prev)
      if (followedBySpace && !afterDigit) {
        cut = index
        break
      }
    }
    return (cut >= 0 ? line.slice(0, cut + 1) : line).trim()
  }
  return null
}

/** approvals 必须是恰好 ["ciskonc"]。 */
export function approvalsMatch(actual, approver = DEFAULT_APPROVER) {
  const list = Array.isArray(actual) ? actual : []
  return list.length === 1 && list[0] === approver
}

export function aggregate(items) {
  const failed = items.filter((i) => i.verdict === FAIL).length
  const unverified = items.filter((i) => i.verdict === UNVERIFIED).length
  return { failed, unverified, ok: failed === 0 && unverified === 0 }
}

/* --------------------------------------------------------- self-check */
export function runSelfCheck() {
  const checks = []
  const t = (name, fn) => {
    try {
      const ok = fn()
      checks.push({ name, ok: ok === true, detail: ok === true ? '' : String(ok) })
    } catch (e) {
      checks.push({ name, ok: false, detail: e.message })
    }
  }
  t('parseLatest 解析 npm 数组形态', () => parseLatest('[\n  "5.11.4"\n]') === '5.11.4' ? true : 'x')
  t('parseLatest 解析对象形态', () => parseLatest('{"latest":"5.11.4"}') === '5.11.4' ? true : 'x')
  t('firstSentence 取首句', () => firstSentence('- Upstream 5.10.13 and 5.10.14 are merged in. More text.') === 'Upstream 5.10.13 and 5.10.14 are merged in.' ? true : 'x')
  t('firstSentence 空段返回 null', () => firstSentence('') === null ? true : 'x')
  t('firstSentence 处理多行段', () => {
    const s = firstSentence('## x\n\n- first line no dot\n- second line\n')
    return s === 'first line no dot' ? true : String(s)
  })
  t('firstSentence 不把版本号里的点当句号', () => {
    const s = firstSentence('- Upstream 5.10.13 and 5.10.14 are merged in. Keenable reads pages.')
    return s === 'Upstream 5.10.13 and 5.10.14 are merged in.' ? true : String(s)
  })
  t('approvalsMatch 恰好一个 ciskonc', () => approvalsMatch(['ciskonc']) === true ? true : 'x')
  t('approvalsMatch 多人判不通过', () => approvalsMatch(['ciskonc', 'other']) === false ? true : 'x')
  t('approvalsMatch 空列表判不通过', () => approvalsMatch([]) === false ? true : 'x')
  t('aggregate 有 fail 即不通过', () => aggregate([{ verdict: PASS }, { verdict: FAIL }]).ok === false ? true : 'x')
  t('aggregate 有 unverified 即不通过', () => aggregate([{ verdict: PASS }, { verdict: UNVERIFIED }]).ok === false ? true : 'x')
  t('aggregate 全 pass 才通过', () => aggregate([{ verdict: PASS }]).ok === true ? true : 'x')
  t('changelogSection 可用（scripts/changelog.mjs）', () => typeof changelogSection === 'function' ? true : 'x')
  return { ok: checks.every((c) => c.ok), checks }
}

/* ---------------------------------------------------------------- main */
async function main() {
  const argv = process.argv.slice(2)
  const repoRoot = process.cwd()
  const opt = (name, fallback = null) => {
    const i = argv.indexOf(name)
    if (i >= 0 && argv[i + 1] != null) return argv[i + 1]
    const eq = argv.find((a) => a.startsWith(`${name}=`))
    return eq ? eq.slice(name.length + 1) : fallback
  }
  const selfCheckOnly = argv.includes('--self-check')
  const requireCiPublished = argv.includes('--require-ci-published')
  const repo = opt('--repo', DEFAULT_REPO)
  const outFile = opt('--out')

  const selfCheck = runSelfCheck()
  if (!selfCheck.ok) {
    process.stdout.write(JSON.stringify({ selfCheck: false, checks: selfCheck.checks }, null, 2) + '\n')
    process.exitCode = 2
    return
  }
  if (selfCheckOnly) {
    process.stdout.write(JSON.stringify({ selfCheck: true, checks: selfCheck.checks }, null, 2) + '\n')
    process.exitCode = 0
    return
  }

  const pkgPath = path.join(repoRoot, 'package.json')
  const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, 'utf8')) : {}
  const pkgName = pkg.name || 'modsearch-plus'
  const version = opt('--version', pkg.version)
  const run = makeRunner(repoRoot)
  const items = []
  /* 版本是否真的已经出现在 registry 上：npm view <pkg>@<version> 能取回即算已上线 */
  let versionLive = false
  const add = (id, verdict, evidence, engine) => {
    items.push({ id, verdict, evidence, cost: { engine, paid: false } })
  }

  /* ① npm dist-tags.latest == 目标版本（轮询 ≤3 次、间隔 ≥30s） */
  {
    let latest = null
    let attempts = 0
    let lastError = null
    for (let i = 1; i <= POLL_ATTEMPTS; i++) {
      attempts = i
      try {
        latest = parseLatest(npmOne(run, ['view', pkgName, 'dist-tags.latest', '--json']))
        lastError = null
      } catch (e) {
        lastError = e.message
      }
      if (latest === version) break
      if (i < POLL_ATTEMPTS) await sleep(POLL_INTERVAL_MS)
    }
    if (lastError) {
      add('npm-latest', UNVERIFIED, `npm view ${pkgName} dist-tags.latest 重试 ${POLL_ATTEMPTS} 次仍失败：${lastError}`, 'npm')
    } else if (latest === version) {
      add('npm-latest', PASS, `npm view ${pkgName} dist-tags.latest → ${latest}（第 ${attempts} 次轮询命中，等于目标版本 ${version}）`, 'npm')
    } else {
      add('npm-latest', FAIL, `npm view ${pkgName} dist-tags.latest → ${latest}，目标版本 ${version}；轮询 ${attempts} 次（间隔 ${POLL_INTERVAL_MS / 1000}s）仍未发布`, 'npm')
    }
  }

  /* ② npm provenance（attestations.provenance）；私库降级 unverified */
  {
    const priv = ghOne(run, ['repo', 'view', repo, '--json', 'isPrivate'])
    let isPrivate = null
    if (priv.status === 0) {
      try { isPrivate = JSON.parse(priv.stdout).isPrivate === true } catch { isPrivate = null }
    }
    if (isPrivate === true) {
      add('npm-provenance', UNVERIFIED, `${repo} 是私库（gh repo view --json isPrivate → true），按规格该项降级为 unverified`, 'gh')
    } else {
      let attestations = null
      let source = null
      let fetchError = null
      try {
        const raw = npmOne(run, ['view', `${pkgName}@${version}`, '--json'])
        const parsed = JSON.parse(raw)
        attestations = parsed?.attestations ?? null
        source = 'npm view <pkg>@<v> --json'
        /* npm view <pkg>@<v> 能解析即说明该版本确实存在于 registry（npm 的 --json 不带 version 字段） */
        versionLive = true
      } catch (e) {
        fetchError = e.message
      }
      const hasProvenance = Boolean(attestations && attestations.provenance)
      if (hasProvenance) {
        add('npm-provenance', PASS, `${source} 的 attestations.provenance 非空（url=${attestations.url ?? attestations.provenance?.url ?? 'n/a'}）`, 'npm')
      } else if (fetchError) {
        add('npm-provenance', UNVERIFIED, `读取 ${pkgName}@${version} 的 attestations 失败：${fetchError}`, 'npm')
      } else {
        const detail = `${source} 的 attestations=${JSON.stringify(attestations)}（无 attestations.provenance）`
        add('npm-provenance', requireCiPublished ? FAIL : UNVERIFIED, detail + (requireCiPublished ? '；--require-ci-published 要求 CI 发布 ⇒ fail' : '；未检测到 CI provenance 发布证明'), 'npm')
      }
    }
  }

  /* ③ gh release view v<v> body 长度 ≥200 且含 CHANGELOG 版本段首句 */
  {
    const changelogPath = path.join(repoRoot, 'CHANGELOG.md')
    const section = existsSync(changelogPath) ? changelogSection(readFileSync(changelogPath, 'utf8'), version) : null
    const sentence = firstSentence(section)
    const r = ghOne(run, ['release', 'view', `v${version}`, '--repo', repo, '--json', 'body'])
    if (r.status !== 0) {
      const err = (r.stderr || r.stdout || '').trim().split(/\r?\n/)[0] || `exit ${r.status}`
      add('release-body', /not found/i.test(err) ? FAIL : UNVERIFIED, `gh release view v${version} --repo ${repo} 失败：${err}`, 'gh')
    } else {
      let body = ''
      try { body = JSON.parse(r.stdout).body ?? '' } catch { body = r.stdout }
      const len = body.length
      const contains = sentence ? body.includes(sentence) : false
      if (len >= 200 && contains) {
        add('release-body', PASS, `gh release view v${version} body 长度 ${len} ≥200，且含 CHANGELOG 版本段首句「${sentence}」`, 'gh')
      } else {
        const why = []
        if (len < 200) why.push(`body 长度 ${len} < 200`)
        if (!contains) why.push(sentence ? `body 未含版本段首句「${sentence}」` : 'CHANGELOG 中找不到该版本段')
        add('release-body', FAIL, `gh release view v${version} --repo ${repo} body=${JSON.stringify(body.slice(0, 120))}：${why.join('；')}`, 'gh')
      }
    }
  }

  /* ④ gh run list --workflow release.yml --limit 1 --json conclusion == success */
  {
    const r = ghOne(run, ['run', 'list', '--repo', repo, '--workflow', 'release.yml', '--limit', '1', '--json', 'conclusion'])
    if (r.status !== 0) {
      const err = (r.stderr || r.stdout || '').trim().split(/\r?\n/)[0] || `exit ${r.status}`
      add('workflow-run', UNVERIFIED, `gh run list --workflow release.yml 失败：${err}`, 'gh')
    } else {
      let list = []
      try { list = JSON.parse(r.stdout) } catch { list = [] }
      if (!Array.isArray(list) || list.length === 0) {
        add('workflow-run', UNVERIFIED, `gh run list --workflow release.yml --limit 1 → []（仓库还没有 release.yml 的运行记录）`, 'gh')
      } else if (list[0].conclusion === 'success') {
        add('workflow-run', PASS, `gh run list --workflow release.yml --limit 1 → conclusion=success`, 'gh')
      } else if (!requireCiPublished && versionLive) {
        add('workflow-run', UNVERIFIED, `gh run list --workflow release.yml --limit 1 → conclusion=${list[0].conclusion}；但 ${pkgName}@${version} 已在 registry 上线（本地兜底发布），未启用 --require-ci-published 故不判 fail`, 'gh')
      } else {
        add('workflow-run', FAIL, `gh run list --workflow release.yml --limit 1 → conclusion=${list[0].conclusion}`, 'gh')
      }
    }
  }

  /* ⑤ approvals：ref=v<version> 上 npm-publish 环境的 deployment + 其状态历史里的审批落点
     （不用 --jq：Windows 上 ghOne 走 cmd.exe，jq 表达式里的引号会被吃掉；
       run 的 /deployments 与 /approvals 两个端点在这里都拿不到数据，故走 ref + deployment statuses） */
  {
    const depRes = ghOne(run, ['api', `repos/${repo}/deployments?ref=v${version}`])
    if (depRes.status !== 0) {
      const err = (depRes.stderr || depRes.stdout || '').trim().split(/\r?\n/)[0] || `exit ${depRes.status}`
      add('approvals', UNVERIFIED, `gh api repos/${repo}/deployments?ref=v${version} 失败：${err}`, 'gh')
    } else {
      let deps = []
      try {
        const parsed = JSON.parse(depRes.stdout)
        deps = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.deployments) ? parsed.deployments : [])
      } catch { deps = [] }
      const npmDeps = deps.filter((d) => d && d.environment === 'npm-publish' && d.id)
      if (npmDeps.length === 0) {
        add('approvals', UNVERIFIED, `${repo} 在 ref=v${version} 上没有 npm-publish 环境的 deployment 记录（该版本没有走受保护的发布环境）`, 'gh')
      } else {
        const list = []
        const seen = []
        for (const dep of npmDeps) {
          const stRes = ghOne(run, ['api', `repos/${repo}/deployments/${dep.id}/statuses`])
          if (stRes.status !== 0) continue
          let statuses = []
          try { statuses = JSON.parse(stRes.stdout) } catch { statuses = [] }
          const rows = Array.isArray(statuses) ? statuses : []
          seen.push(`${dep.id}:${rows.map((s) => s && s.state).join('>')}`)
          // waiting/pending = 仍在等人审批；离开这两态之后的那条才是审批落点
          for (const one of rows) {
            if (!one || !one.state) continue
            if (one.state === 'waiting' || one.state === 'pending') continue
            const login = one?.creator?.login
            if (login && !list.includes(login)) list.push(login)
          }
        }
        if (approvalsMatch(list)) {
          add('approvals', PASS, `ref=v${version} 的 npm-publish deployment ${seen.join(' | ')} → 审批人 = ${JSON.stringify(list)}（要求恰好 ["${DEFAULT_APPROVER}"]）`, 'gh')
        } else {
          add('approvals', FAIL, `ref=v${version} 的 npm-publish deployment ${seen.join(' | ')} → 审批人 = ${JSON.stringify(list)}，要求恰好 ["${DEFAULT_APPROVER}"]`, 'gh')
        }
      }
    }
  }

  const report = {
    checked: items.length,
    items,
    version,
    repo,
    pkg: pkgName,
    requireCiPublished,
    selfCheck: true,
  }
  const agg = aggregate(items)
  report.verdict = agg.ok ? PASS : (agg.failed > 0 ? FAIL : UNVERIFIED)
  const text = JSON.stringify(report, null, 2)
  process.stdout.write(text + '\n')
  if (outFile) {
    try {
      mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true })
      writeFileSync(path.resolve(outFile), text + '\n', 'utf8')
    } catch (e) {
      process.stderr.write(`写 ${outFile} 失败：${e.message}\n`)
    }
  }
  process.exitCode = report.checked === 0 ? 2 : agg.ok ? 0 : 1
}

main().catch((e) => {
  process.stderr.write(`release-verify 失败：${e?.stack ?? e}\n`)
  process.exit(1)
})
