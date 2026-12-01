#!/usr/bin/env node
/**
 * scripts/upstream-drift.mjs — 上游漂移检测（D8）
 *
 * 规格：e2e-sop-v3.2.md L750（附录 B L950 的输出形状）
 * 输出：{ selfCheck, behind, upstreamNpm, mergedFrom, mergedFromEvidence, newTags[] }
 * 退出码：0 = 脚本职责完成；1 = 有 fail / unverified；2 = 自检失败
 *
 * 流程：① 第一步 `git fetch upstream`（失败重试 2 次）
 *      ② 分类：behind = `git rev-list --count HEAD..upstream/main`
 *                ahead  = `git rev-list --count upstream/main..HEAD`
 *                behind==0 → in-sync；behind>0 && ahead==0 → behind；behind>0 && ahead>0 → diverged
 *      ③ upstreamNpm = npm 查 @liustack/modsearch（registry.npmjs.org/@liustack%2fmodsearch）的 dist-tags.latest
 *      ④ mergedFrom = CHANGELOG 散文正则解析（写命中行号）；解析不到 ⇒ unverified
 *      ⑤ behind>0 ⇒ 开 issue「upstream drift: behind N commits」(--label drift)：
 *          仓库没有 `drift` 标签 ⇒ fail（本脚本不写仓库设置），已有 open drift issue ⇒ 不重复开，
 *          `gh issue create` 失败 ⇒ fail 并写 $GITHUB_STEP_SUMMARY
 *
 * `--self-check` 用 scripts/fixtures/drift/{in-sync,behind,diverged}.json 三例先验分类器。
 * `--dry-run` 不真的开 issue（自测用）。`--out <file>` 把 JSON 报告另存一份（CI 作 artifact）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PASS = 'pass'
const FAIL = 'fail'
const UNVERIFIED = 'unverified'
const UPSTREAM_NPM = '@liustack/modsearch'
const REGISTRY = 'https://registry.npmjs.org/'

/* --------------------------------------------------------------- utils */
function makeRunner(cwd) {
  return function run(cmd, args, opts = {}) {
    const o = { cwd: opts.cwd ?? cwd, encoding: 'utf8', windowsHide: true }
    if (opts.shell) o.shell = true
    let r = spawnSync(cmd, args, o)
    if (r.error && r.error.code === 'ENOENT' && !opts.shell) {
      r = spawnSync(cmd, args, { ...o, shell: true })
    }
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error }
  }
}

/** one()：跑一条命令，返回 stdout（trim）。失败抛错。 */
function one(run, cmd, args, opts = {}) {
  const r = run(cmd, args, opts)
  if (r.error) {
    const e = new Error(`${cmd} ${args.join(' ')} 启动失败：${r.error.message}`)
    e.stdout = r.stdout
    e.stderr = r.stderr
    throw e
  }
  if (r.status !== 0) {
    const e = new Error(`${cmd} ${args.join(' ')} 退出码 ${r.status}：${(r.stderr || r.stdout || '').trim().split(/\r?\n/)[0] || ''}`)
    e.stdout = r.stdout
    e.stderr = r.stderr
    throw e
  }
  return (r.stdout || '').trim()
}

/** npm 调用：Windows 上 npm 是 .cmd，必须经 shell；这里走 cmd.exe，避免 Node 的 DEP0190 shell 告警。 */
export function npmOne(run, args) {
  if (process.platform === 'win32') {
    const line = ['npm', ...args]
      .map((a) => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
      .join(' ')
    return one(run, 'cmd.exe', ['/d', '/s', '/c', line])
  }
  return one(run, 'npm', args)
}

/** gh 调用：Windows 上走 cmd.exe（保持 PATH 顺序可控，避免 Node 的 shell 参数告警）。返回原始结果对象。 */
export function ghRun(run, args) {
  if (process.platform === 'win32') {
    const line = ['gh', ...args]
      .map((a) => (/[\s"&|<>^%]/.test(a) ? `"${a.replace(/"/g, '')}"` : a))
      .join(' ')
    return run('cmd.exe', ['/d', '/s', '/c', line])
  }
  return run('gh', args)
}

/** drift issue 应该开在 fork 仓库（origin），不是上游仓库。 */
export function resolveTargetRepo(run) {
  const env = (process.env.GH_REPO || '').trim()
  if (env) return env
  try {
    const url = one(run, 'git', ['remote', 'get-url', 'origin'])
    const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\s*$/.exec(url.trim())
    if (m) return `${m[1]}/${m[2]}`
  } catch {
    /* 取不到就用 gh 自己的默认仓库 */
  }
  return null
}

/* ------------------------------------------------------- pure helpers */
export function classify(behind, ahead) {
  const b = Number(behind) || 0
  const a = Number(ahead) || 0
  if (b === 0) return 'in-sync'
  if (a === 0) return 'behind'
  return 'diverged'
}

/** 从 CHANGELOG 散文里解析「上游已合入的版本」：`- Upstream 5.10.13 and 5.10.14 are merged in.` */
export function parseMergedFrom(changelogText) {
  const lines = String(changelogText).split(/\r?\n/)
  const re = /Upstream\s+((?:\d+\.\d+\.\d+)(?:\s*(?:,|and|&)\s*\d+\.\d+\.\d+)*)\s+(?:is|are)\s+merged\s+in/i
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i])
    if (!m) continue
    const versions = m[1].split(/\s*(?:,|and|&)\s*/i).map((s) => s.trim()).filter(Boolean)
    if (versions.length === 0) continue
    const quoted = lines[i].trim()
    return {
      versions,
      line: i + 1,
      evidence: `CHANGELOG.md:${i + 1} \`${quoted.length > 160 ? quoted.slice(0, 160) + '…' : quoted}\``,
    }
  }
  return null
}

/** 解析 npm view --json 的 dist-tags.latest 输出：可能是字符串、数组或对象。 */
export function parseNpmLatest(raw) {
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

/* --------------------------------------------------------- self-check */
function loadFixtures(scriptDir) {
  const dir = path.join(scriptDir, 'fixtures', 'drift')
  const out = []
  for (const name of ['in-sync', 'behind', 'diverged']) {
    const p = path.join(dir, `${name}.json`)
    if (!existsSync(p)) return { error: `缺少 fixture：${p}` }
    try {
      out.push(JSON.parse(readFileSync(p, 'utf8')))
    } catch (e) {
      return { error: `fixture 解析失败 ${p}: ${e.message}` }
    }
  }
  return { fixtures: out }
}

export function runSelfCheck(scriptDir) {
  const checks = []
  const t = (name, fn) => {
    try {
      const ok = fn()
      checks.push({ name, ok: ok === true, detail: ok === true ? '' : String(ok) })
    } catch (e) {
      checks.push({ name, ok: false, detail: e.message })
    }
  }
  const loaded = loadFixtures(scriptDir)
  if (loaded.error) {
    checks.push({ name: '加载 fixtures/drift 三例', ok: false, detail: loaded.error })
    return { ok: false, checks }
  }
  const fixtures = loaded.fixtures
  t('fixtures/drift 三例齐备', () => fixtures.length === 3 ? true : `实际 ${fixtures.length} 例`)
  for (const f of fixtures) {
    t(`分类器对 fixture「${f.name}」判为 ${f.expect}`, () => {
      const got = classify(f.behind, f.ahead)
      return got === f.expect ? true : `得到 ${got}`
    })
  }
  t('分类器边界：behind=0,ahead=0 → in-sync', () => classify(0, 0) === 'in-sync' ? true : 'x')
  t('分类器边界：behind>0,ahead=0 → behind', () => classify(3, 0) === 'behind' ? true : 'x')
  t('分类器边界：behind>0,ahead>0 → diverged', () => classify(3, 1) === 'diverged' ? true : 'x')
  t('parseMergedFrom 命中散文并给出行号', () => {
    const text = ['# Changelog', '', '## 5.11.1 - 2026-01-01', '', '- Upstream 5.10.13 and 5.10.14 are merged in. Keenable reads pages again.'].join('\n')
    const r = parseMergedFrom(text)
    return r && r.line === 5 && r.versions.join(',') === '5.10.13,5.10.14' ? true : JSON.stringify(r)
  })
  t('parseMergedFrom 无散文返回 null', () => parseMergedFrom('# Changelog\n\n## 1.0.0\n\n- nothing here') === null ? true : 'x')
  t('parseNpmLatest 解析 npm view --json 数组形态', () => parseNpmLatest('[\n  "5.10.17"\n]') === '5.10.17' ? true : 'x')
  t('parseNpmLatest 解析对象形态', () => parseNpmLatest('{"latest":"5.11.4"}') === '5.11.4' ? true : 'x')
  t('parseNpmLatest 解析字符串形态', () => parseNpmLatest('"5.11.4"') === '5.11.4' ? true : 'x')
  t('parseNpmLatest 空输出返回 null', () => parseNpmLatest('') === null ? true : 'x')
  t('resolveTargetRepo 解析 GitHub URL', () => {
    const fake = (cmd, args) => ({ status: 0, stdout: 'https://github.com/ciskonc/modsearch-plus.git\n', stderr: '', error: undefined })
    return resolveTargetRepo(fake) === 'ciskonc/modsearch-plus' ? true : resolveTargetRepo(fake)
  })
  t('resolveTargetRepo 解析 SSH 形式 URL', () => {
    const fake = (cmd, args) => ({ status: 0, stdout: 'git@github.com:ciskonc/modsearch-plus.git\n', stderr: '', error: undefined })
    return resolveTargetRepo(fake) === 'ciskonc/modsearch-plus' ? true : resolveTargetRepo(fake)
  })
  return { ok: checks.every((c) => c.ok), checks }
}

/* ---------------------------------------------------------------- main */
function main() {
  const argv = process.argv.slice(2)
  const selfCheckOnly = argv.includes('--self-check')
  const dryRun = argv.includes('--dry-run')
  const outFile = readOut(argv)
  if (argv.some((a) => a !== '--self-check' && a !== '--dry-run' && a !== '--out' && !a.startsWith('--out=') && a !== outFile)) {
    process.stderr.write('upstream-drift: unknown argument\nusage: node scripts/upstream-drift.mjs [--self-check] [--dry-run] [--out <file>]\n')
    process.exitCode = 2
    return
  }
  const repoRoot = process.cwd()

  const selfCheck = runSelfCheck(HERE)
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

  const run = makeRunner(repoRoot)
  const report = {
    selfCheck: true,
    behind: null,
    ahead: null,
    upstreamNpm: null,
    mergedFrom: null,
    mergedFromEvidence: null,
    newTags: [],
    classification: null,
    shallow: null,
    verdict: PASS,
    evidence: [],
    issue: null,
  }

  // ① 第一步：git fetch upstream（重试 2 次）
  let fetched = false
  let fetchNote = ''
  for (let attempt = 1; attempt <= 2 && !fetched; attempt++) {
    const r = run('git', ['fetch', 'upstream'])
    if (r.status === 0) fetched = true
    else fetchNote = (r.stderr || r.stdout || '').trim().split(/\r?\n/)[0] || `exit ${r.status}`
  }
  if (!fetched) {
    report.evidence.push(`git fetch upstream 重试 2 次仍失败（外部网络）：${fetchNote}`)
    report.verdict = UNVERIFIED
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    process.exitCode = 1
    return
  }
  report.evidence.push('git fetch upstream 成功')

  // ② behind / ahead
  let upstreamRef = 'upstream/main'
  if (run('git', ['rev-parse', '--verify', 'upstream/main']).status !== 0) {
    if (run('git', ['rev-parse', '--verify', 'upstream/master']).status === 0) upstreamRef = 'upstream/master'
    else {
      report.evidence.push('upstream/main 与 upstream/master 都不存在（允许的 unverified 类别：基准 ref 不存在）')
      report.verdict = UNVERIFIED
      process.stdout.write(JSON.stringify(report, null, 2) + '\n')
      process.exitCode = 1
      return
    }
  }
  report.behind = Number(one(run, 'git', ['rev-list', '--count', `HEAD..${upstreamRef}`]))
  report.ahead = Number(one(run, 'git', ['rev-list', '--count', `${upstreamRef}..HEAD`]))
  report.classification = classify(report.behind, report.ahead)
  report.evidence.push(`behind=${report.behind} ahead=${report.ahead}（${upstreamRef}）分类=${report.classification}`)
  const shallow = run('git', ['rev-parse', '--is-shallow-repository']).stdout.trim() === 'true'
  report.shallow = shallow
  if (shallow) {
    report.evidence.push('本地仓库是 shallow clone（历史被 graft）：behind/ahead 以 graft 边界为界，`git fetch upstream` 不会把本地一侧补全')
  }

  // ③ upstreamNpm
  try {
    const raw = npmOne(run, ['view', UPSTREAM_NPM, 'dist-tags.latest', '--json', `--registry=${REGISTRY}`])
    const latest = parseNpmLatest(raw)
    report.upstreamNpm = latest
    report.evidence.push(`npm view ${UPSTREAM_NPM} dist-tags.latest（${REGISTRY}@liustack%2fmodsearch）→ ${latest ?? '解析不到'}`)
    if (!latest) {
      report.verdict = UNVERIFIED
      report.evidence.push('npm 上游版本解析不到（允许的 unverified 类别：外部网络重试 2 次仍失败）')
    }
  } catch (e) {
    report.evidence.push(`npm 查上游失败：${e.message}`)
    report.verdict = UNVERIFIED
  }

  // ④ mergedFrom（CHANGELOG 散文）
  const changelogPath = path.join(repoRoot, 'CHANGELOG.md')
  if (!existsSync(changelogPath)) {
    report.mergedFromEvidence = 'CHANGELOG.md 不存在（允许的 unverified 类别：缺可选输入文件）'
    report.verdict = UNVERIFIED
  } else {
    const merged = parseMergedFrom(readFileSync(changelogPath, 'utf8'))
    if (merged) {
      report.mergedFrom = merged.versions
      report.mergedFromEvidence = merged.evidence
    } else {
      report.mergedFromEvidence = 'CHANGELOG.md 全文未找到「Upstream <版本> … merged in」散文（解析不到 ⇒ unverified）'
      report.verdict = UNVERIFIED
    }
  }

  // newTags：上游有、本地没有的 tag
  try {
    const localTags = new Set(one(run, 'git', ['tag', '--list']).split(/\r?\n/).map((s) => s.trim()).filter(Boolean))
    const remote = one(run, 'git', ['ls-remote', '--tags', 'upstream'])
    const remoteTags = new Set()
    for (const line of remote.split(/\r?\n/)) {
      const m = /^([0-9a-f]{40})\s+refs\/tags\/(.+?)(\^\{\})?$/.exec(line.trim())
      if (m && !m[3]) remoteTags.add(m[2])
    }
    report.newTags = [...remoteTags].filter((t) => !localTags.has(t)).sort()
    report.evidence.push(`上游 tag 比本地多 ${report.newTags.length} 个${report.newTags.length ? '：' + report.newTags.join(', ') : ''}`)
  } catch (e) {
    report.evidence.push(`读取上游 tag 失败：${e.message}`)
  }

  // ⑤ behind>0 ⇒ 开 issue
  if (report.behind > 0 && report.verdict !== UNVERIFIED) {
    const title = `upstream drift: behind ${report.behind} commits`
    const targetRepo = resolveTargetRepo(run)
    report.issueRepo = targetRepo
    const repoArgs = targetRepo ? ['--repo', targetRepo] : []
    if (dryRun) {
      report.issue = { created: false, dryRun: true, title, label: 'drift', repo: targetRepo }
      report.evidence.push(`dry-run：未创建 issue「${title}」(--label drift${targetRepo ? ` --repo ${targetRepo}` : ''})`)
    } else {
      // ⑤a The label must already exist. Creating a label is this script writing
      //     repository settings, which it never does (S32-2); a failed
      //     `gh issue create --label` would otherwise surface as a confusing
      //     "could not add label: 'drift' not found" after the issue was opened.
      let labels = { status: null, stdout: '[]', stderr: '' }
      try {
        labels = ghRun(run, ['label', 'list', '--json', 'name', '--limit', '200', ...repoArgs])
      } catch (e) {
        labels = { status: null, stdout: '[]', stderr: e.message }
      }
      let labelNames = []
      try {
        labelNames = JSON.parse(labels.stdout || '[]').map((l) => l?.name).filter(Boolean)
      } catch {
        labelNames = []
      }
      if (labels.status !== 0 || !labelNames.includes('drift')) {
        report.issue = { created: false, dryRun: false, title, label: 'drift', repo: targetRepo, error: 'label missing' }
        report.verdict = FAIL
        report.evidence.push(`仓库没有 \`drift\` 标签（gh label list: ${labels.status === 0 ? labelNames.join(', ') || '(none)' : clip(labels.stderr)}）；请在 Issues → Labels 新建 \`drift\` 后重跑。未创建 issue。`)
        writeStepSummary(report, `## upstream drift\n\n- behind: ${report.behind}\n- 缺 \`drift\` 标签，未开 issue（Issues → Labels 新建后重跑）\n`)
      } else {
        // ⑤b One open drift issue at a time: a weekly run against an unmerged
        //     upstream would otherwise open a duplicate every week.
        let open = { status: null, stdout: '[]', stderr: '' }
        try {
          open = ghRun(run, ['issue', 'list', '--label', 'drift', '--state', 'open', '--json', 'number,title,url', '--limit', '5', ...repoArgs])
        } catch (e) {
          open = { status: null, stdout: '[]', stderr: e.message }
        }
        let openIssues = []
        try {
          openIssues = JSON.parse(open.stdout || '[]')
        } catch {
          openIssues = []
        }
        if (open.status === 0 && openIssues.length > 0) {
          report.issue = { created: false, dryRun: false, existing: openIssues, title, label: 'drift', repo: targetRepo }
          report.evidence.push(`已有 ${openIssues.length} 个 open drift issue（${openIssues.map((i) => `#${i.number} ${i.url}`).join('；')}），不重复创建；behind=${report.behind} 已变化时请在该 issue 上评论。`)
        } else {
          const body = [
            `上游 ${upstreamRef} 比本地多 ${report.behind} 个提交（ahead=${report.ahead}）。`,
            `上游 npm 最新版：${report.upstreamNpm ?? '未知'}。`,
            `最近合入的上游版本：${(report.mergedFrom ?? []).join(', ') || '未知'}。`,
            `证据：${report.mergedFromEvidence ?? ''}`,
          ].join('\n')
          const bodyFile = path.join(os.tmpdir(), `sop-upstream-drift-${process.pid}-${Date.now()}.md`)
          writeFileSync(bodyFile, body, 'utf8')
          const ghArgs = ['issue', 'create', '--title', title, '--label', 'drift', '--body-file', bodyFile, ...repoArgs]
          let r
          try {
            r = ghRun(run, ghArgs)
          } catch (e) {
            r = { status: null, stdout: '', stderr: e.message }
          }
          report.evidence.push(`body file left at ${bodyFile} (tmp; caller cleans)`)
          if (r.status === 0) {
            report.issue = { created: true, dryRun: false, title, label: 'drift', repo: targetRepo, url: (r.stdout || '').trim() }
            report.evidence.push(`已创建 issue「${title}」${targetRepo ? `（repo=${targetRepo}）` : ''}`)
          } else {
            const err = (r.stderr || r.stdout || '').trim().split(/\r?\n/)[0] || `exit ${r.status}`
            report.issue = { created: false, dryRun: false, title, label: 'drift', repo: targetRepo, error: err }
            report.evidence.push(`gh issue create 失败：${err}`)
            report.verdict = FAIL
            writeStepSummary(report, `## upstream drift\n\n- behind: ${report.behind}\n- issue 创建失败：${err}\n- 标题：${title}\n`)
          }
        }
      }
    }
  } else if (report.behind > 0) {
    report.evidence.push(`behind=${report.behind} > 0，但存在 unverified 项，未开 issue`)
  } else {
    report.evidence.push('behind=0，无需开 drift issue')
  }

  if (report.verdict === UNVERIFIED) report.exitHint = 'unverified ⇒ exit 1（不放行）'
  const text = JSON.stringify(report, null, 2) + '\n'
  process.stdout.write(text)
  if (outFile) writeFileSync(path.resolve(outFile), text, 'utf8')
  process.exitCode = report.verdict === PASS ? 0 : 1
}

/** Append a short block to $GITHUB_STEP_SUMMARY (falls back to stderr). */
function writeStepSummary(report, summary) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY
  if (summaryPath) {
    try {
      appendFileSync(summaryPath, `${summary}\n`, 'utf8')
      report.evidence.push(`已写 $GITHUB_STEP_SUMMARY（${summaryPath}）`)
    } catch (e) {
      report.evidence.push(`写 $GITHUB_STEP_SUMMARY 失败：${e.message}`)
    }
  } else {
    process.stderr.write(summary)
    report.evidence.push('未设置 $GITHUB_STEP_SUMMARY，摘要改写到 stderr')
  }
}

/** `--out <file>` or `--out=<file>` (CI uploads the JSON as an artifact). */
function readOut(argv) {
  const i = argv.indexOf('--out')
  if (i >= 0 && argv[i + 1] != null) return argv[i + 1]
  const eq = argv.find((a) => a.startsWith('--out='))
  return eq ? eq.slice('--out='.length) : null
}

function clip(s, n = 200) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

main()
