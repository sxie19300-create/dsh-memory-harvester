// Controlled online preparation: pin @restregular/dsh-memory@0.60.2 and record
// provenance (npm integrity + GitHub tag/commit + package-vs-source comparison).
// Network is used ONLY here; all later Stage 1 tests run with the Stage 0 guard.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

const DME_TEST = '<workspace>\\codex记忆插件\\dme-test'
const PREP = path.join(DME_TEST, 'prep')
const VERSION = '0.60.2'
const TARBALL = path.join(PREP, 'restregular-dsh-memory-0.60.2.tgz')
const PKG_DIR = path.join(PREP, 'pkg', 'package')
const OUT = path.join(DME_TEST, 'evidence', 'stage-1-provenance.json')

function sha(file, algorithm) {
  return crypto.createHash(algorithm).update(fs.readFileSync(file)).digest('hex')
}
function walk(dir, base = dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full, base))
    else out.push(path.relative(base, full).replace(/\\/g, '/'))
  }
  return out
}
async function getJson(url) {
  const response = await fetch(url, { headers: { 'user-agent': 'dme-stage1-prep', accept: 'application/vnd.github+json' } })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-json */ }
  return { status: response.status, headers: Object.fromEntries(response.headers), json, text }
}
async function getBinary(url) {
  const response = await fetch(url, { headers: { 'user-agent': 'dme-stage1-prep' } })
  const buffer = Buffer.from(await response.arrayBuffer())
  return { status: response.status, buffer, headers: Object.fromEntries(response.headers) }
}

const report = {
  generatedAt: new Date().toISOString(),
  version: VERSION,
  tarball: {
    path: TARBALL,
    bytes: fs.statSync(TARBALL).size,
    sha1: sha(TARBALL, 'sha1'),
    sha512Base64: 'sha512-' + crypto.createHash('sha512').update(fs.readFileSync(TARBALL)).digest('base64'),
    sha256: sha(TARBALL, 'sha256'),
  },
  npmRegistry: null,
  github: {},
  packageVsSource: {},
  environment: { node: process.version, platform: process.platform },
}

// 1) registry metadata (network)
const versionDoc = await getJson(`https://registry.npmjs.org/@restregular%2Fdsh-memory/${VERSION}`)
const distTags = await getJson('https://registry.npmjs.org/-/package/@restregular%2Fdsh-memory/dist-tags')
if (versionDoc.status !== 200 || !versionDoc.json) throw new Error('registry version lookup failed: ' + versionDoc.status)
const meta = versionDoc.json
report.npmRegistry = {
  name: meta.name,
  version: meta.version,
  distTags: distTags.json || null,
  distTagLatestIsPinnedVersion: Boolean(distTags.json && distTags.json.latest === VERSION),
  gitHead: meta.gitHead,
  integrity: meta.dist?.integrity,
  shasum: meta.dist?.shasum,
  tarball: meta.dist?.tarball,
  repository: meta.repository,
  engines: meta.engines,
  peerDependencies: meta.peerDependencies,
}

// 2) GitHub tags / release / commit (network)
const repo = 'RestRegular/dsh-memory'
const tags = await getJson(`https://api.github.com/repos/${repo}/tags?per_page=100`)
const releases = await getJson(`https://api.github.com/repos/${repo}/releases?per_page=20`)
report.github.api = {
  tagsStatus: tags.status,
  releasesStatus: releases.status,
  rateLimitRemaining: tags.headers['x-ratelimit-remaining'] ?? null,
}
const tagCandidates = (tags.json || []).filter((tag) => tag && tag.name)
const matching = tagCandidates.filter((tag) => tag.name === 'v' + VERSION || tag.name === VERSION || tag.name === 'dsh-memory@' + VERSION || tag.name.endsWith('/' + VERSION) || tag.name.endsWith('@' + VERSION))
report.github.tags = tagCandidates.map((tag) => ({ name: tag.name, commit: tag.commit?.sha })).slice(0, 60)
report.github.matchingTags = matching.map((tag) => ({ name: tag.name, commit: tag.commit?.sha }))

const commitSha = matching[0]?.commit?.sha || null
report.github.tagCommitSha = commitSha
report.github.gitHeadMatchesTagCommit = commitSha ? commitSha === meta.gitHead : null
report.github.releaseForVersion = (releases.json || []).filter((release) => release && (release.tag_name === 'v' + VERSION || release.tag_name === VERSION || release.name?.includes(VERSION))).map((release) => ({ tag: release.tag_name, name: release.name, publishedAt: release.published_at, commit: release.target_commitish }))

// 3) commit metadata for the published sha (network)
if (commitSha || meta.gitHead) {
  const target = commitSha || meta.gitHead
  const commit = await getJson(`https://api.github.com/repos/${repo}/commits/${target}`)
  report.github.commit = commit.status === 200 && commit.json ? {
    sha: commit.json.sha,
    date: commit.json.commit?.committer?.date,
    message: String(commit.json.commit?.message || '').split('\n')[0],
    status: commit.status,
  } : { status: commit.status, body: String(commit.text || '').slice(0, 300) }
}

// 4) source archive at the published commit; compare with the npm package tree (network download)
if (meta.gitHead) {
  const archive = await getBinary(`https://codeload.github.com/${repo}/tar.gz/${meta.gitHead}`)
  const archivePath = path.join(PREP, `source-${meta.gitHead}.tar.gz`)
  fs.writeFileSync(archivePath, archive.buffer)
  report.github.sourceArchive = { path: archivePath, status: archive.status, bytes: archive.buffer.length, sha256: crypto.createHash('sha256').update(archive.buffer).digest('hex') }
  const sourceRoot = path.join(PREP, 'source')
  fs.rmSync(sourceRoot, { recursive: true, force: true })
  fs.mkdirSync(sourceRoot, { recursive: true })
  execFileSync('tar', ['-xzf', archivePath, '-C', sourceRoot], { windowsHide: true })
  const extracted = fs.readdirSync(sourceRoot).filter((name) => fs.statSync(path.join(sourceRoot, name)).isDirectory())
  const repoDir = extracted.length ? path.join(sourceRoot, extracted[0]) : sourceRoot
  const pkgSub = path.join(repoDir, 'packages', 'dsh-memory')
  report.github.sourceRoot = repoDir
  report.github.sourcePackageDir = fs.existsSync(pkgSub) ? pkgSub : null

  if (fs.existsSync(pkgSub)) {
    const pkgSourceRoot = path.join(PREP, 'source-pkg')
    fs.rmSync(pkgSourceRoot, { recursive: true, force: true })
    fs.mkdirSync(pkgSourceRoot, { recursive: true })
    fs.cpSync(pkgSub, pkgSourceRoot, { recursive: true })
    const npmFiles = walk(PKG_DIR)
    const srcFiles = walk(pkgSourceRoot)
    const srcMap = new Map(srcFiles.map((file) => [file, path.join(pkgSourceRoot, file)]))
    const identical = []
    const different = []
    const onlyNpm = []
    for (const file of npmFiles) {
      const srcPath = srcMap.get(file)
      if (!srcPath) { onlyNpm.push(file); continue }
      const a = crypto.createHash('sha256').update(fs.readFileSync(path.join(PKG_DIR, file))).digest('hex')
      const b = crypto.createHash('sha256').update(fs.readFileSync(srcPath)).digest('hex')
      if (a === b) identical.push(file)
      else different.push({ file, npmSha256: a, sourceSha256: b })
    }
    const onlySource = srcFiles.filter((file) => !npmFiles.includes(file))
    report.packageVsSource = {
      comparedAt: 'packages/dsh-memory (GitHub source at npm gitHead) vs npm tarball',
      npmFileCount: npmFiles.length,
      sourceFileCount: srcFiles.length,
      identicalCount: identical.length,
      different,
      onlyInNpm: onlyNpm,
      onlyInSource: onlySource.slice(0, 200),
      sourceHasSrcTs: onlySource.some((file) => file.startsWith('src/')),
    }
    // version fields must agree
    const sourcePkg = JSON.parse(fs.readFileSync(path.join(pkgSourceRoot, 'package.json'), 'utf8'))
    report.packageVsSource.sourcePackageVersion = sourcePkg.version
    report.packageVsSource.versionMatches = sourcePkg.version === VERSION
  }
}

fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, JSON.stringify(report, null, 2))
console.log(JSON.stringify({
  tarball: report.tarball,
  npm: { version: report.npmRegistry.version, gitHead: report.npmRegistry.gitHead, integrity: report.npmRegistry.integrity, shasum: report.npmRegistry.shasum },
  github: { tagsStatus: report.github.api?.tagsStatus, matchingTags: report.github.matchingTags, tagCommitSha: report.github.tagCommitSha, gitHeadMatchesTagCommit: report.github.gitHeadMatchesTagCommit, releaseForVersion: report.github.releaseForVersion, commit: report.github.commit, sourceArchive: report.github.sourceArchive ? { status: report.github.sourceArchive.status, bytes: report.github.sourceArchive.bytes } : null },
  packageVsSource: report.packageVsSource,
  out: OUT,
}, null, 2))
