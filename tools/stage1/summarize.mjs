// Consolidate Stage 1 evidence into one machine-readable summary (Stage 1 acceptance).
// Read-only over dme-test/evidence artifacts.
import fs from 'node:fs'
import path from 'node:path'

const EV = '<workspace>\\codex记忆插件\\dme-test\\evidence'
const read = (name) => { try { return JSON.parse(fs.readFileSync(path.join(EV, name), 'utf8')) } catch { return null } }
const markers = {
  candidateNote: 'DMECAND-7f3a9c21',
  candidateRule: 'DMERULE-1b2c',
  candidateState: 'DMESTATE-4d5e',
  controlFact: 'DMECTRL-9a8b',
  controlRule: 'DMEGRULE-ctrl77',
  controlRecall: 'DMERECALL-ctrl42',
  controlProject: 'DMEPROJ-2c3d',
}
const markerCheck = (report) => (report?.mockRequests || []).map((request, index) => {
  const text = JSON.stringify(request.body || {})
  return {
    index,
    isTitle: text.includes('Generate the session title'),
    bytes: text.length,
    markers: Object.fromEntries(Object.entries(markers).map(([name, marker]) => [name, text.includes(marker)])),
  }
})
const toolResults = (report) => {
  const out = []
  for (const request of report?.mockRequests || []) {
    for (const message of request.body?.messages || []) {
      if (message.role === 'tool') {
        const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
        out.push({ id: message.tool_call_id, length: content.length, content })
      }
    }
  }
  return out
}
const provenance = read('stage-1-provenance.json')
const loadedIds = [...fs.readFileSync(path.join(EV, 'stage-1-dump-dme-test.yml'), 'utf8').matchAll(/^- id:\s*(\S+)/gm)].map((m) => m[1])
const baseIds = [...fs.readFileSync(path.join(EV, 'stage-1-dump-dme-test-base.yml'), 'utf8').matchAll(/^- id:\s*(\S+)/gm)].map((m) => m[1])
const web = (label) => read(`stage-1-web-boot-${label}.json`)
const injection = read('stage-1-injection4.json')
const candtools = read('stage-1-candtools-abs.json')
const candsearch = read('stage-1-candsearch-normal.json')
const candget = read('stage-1-candget-normal.json')
const scopereq = read('stage-1-scopereq-abs.json')
const seed2 = read('stage-1-seed2.json')
const semantics = read('stage-1-semantics.json')
const ckeyA = read('stage-1-candidatekey-a.json')
const ckeyB = read('stage-1-candidatekey-b.json')
const panelapi = read('stage-1-panelapi2.json')
const pv1 = read('stage-1-pv1.json')
const perms = read('stage-1-s5.json') || read('stage-1-s4.json')

const summary = {
  generatedAt: new Date().toISOString(),
  provenance: provenance ? {
    version: provenance.version,
    tarballSha1: provenance.tarball?.sha1,
    tarballSha512: provenance.tarball?.sha512Base64,
    npmIntegrityMatchesTarball: provenance.tarball?.sha512Base64 === provenance.npmRegistry?.integrity,
    gitHead: provenance.npmRegistry?.gitHead,
    matchingTags: provenance.github?.matchingTags,
    gitHeadMatchesTagCommit: provenance.github?.gitHeadMatchesTagCommit,
    release: provenance.github?.releaseForVersion,
    packageVsSource: provenance.packageVsSource,
  } : null,
  loader: {
    loadedEntryCount: loadedIds.length,
    baseEntryCount: baseIds.length,
    dshMemoryEntryCountLoaded: loadedIds.filter((id) => id === 'dsh-memory').length,
    dshMemoryEntryCountBase: baseIds.filter((id) => id === 'dsh-memory').length,
    loadedDuplicateIds: loadedIds.filter((id, index) => loadedIds.indexOf(id) !== index),
  },
  lifecycle: Object.fromEntries(['loaded', 'disabled', 'base'].map((label) => [label, {
    url: Boolean(web(label)?.url),
    panelRoute: (web(label)?.stdoutTail || []).some((line) => line.includes('路由已注册')),
    nonLoopback: web(label)?.nonLoopbackTcp?.length ?? null,
    denyProxy: web(label)?.denyProxyRecords?.length ?? null,
  }])),
  memoryApi: (() => {
    const probe = read('stage-1-introspect.json')?.probe
    return probe ? {
      constructorName: probe.constructorName,
      serviceType: probe.serviceType,
      methodCount: (probe.methods || []).length,
      methods: (probe.methods || []).map((entry) => ({ name: entry.name, arity: entry.arity })),
      knownMethodTypes: probe.knownMethodTypes,
    } : null
  })(),
  resource: read('stage-1-resource.json') ? (({ verdict, deltas, budgets, baseline, loaded }) => ({
    verdict, deltas, budgets,
    baseline: { steadyRssMiB: baseline?.steadyRssMiB, cpu: baseline?.cpuPercentPerCoreNormalized, nonLoopback: baseline?.nonLoopbackTcp?.length },
    loaded: { steadyRssMiB: loaded?.steadyRssMiB, cpu: loaded?.cpuPercentPerCoreNormalized, nonLoopback: loaded?.nonLoopbackTcp?.length },
  }))(read('stage-1-resource.json')) : null,
  injection: injection ? {
    markerCheck: markerCheck(injection),
    titleRequestPresent: (injection.mockRequests || []).some((request) => JSON.stringify(request.body || {}).includes('Generate the session title')),
    guardBlocked: injection.guardBlocked?.length ?? null,
    denyProxyRecords: injection.denyProxyRecords?.length ?? null,
    nonLoopback: injection.nonLoopbackTcp?.length ?? null,
    mockRequestCount: injection.mockRequestCount,
  } : null,
  candidateTools: {
    absolute: candtools ? { toolResults: toolResults(candtools), exit: candtools.host?.exit, nonLoopback: candtools.nonLoopbackTcp?.length ?? null, denyProxy: candtools.denyProxyRecords?.length ?? null } : null,
    normalSearch: candsearch ? { toolResults: toolResults(candsearch) } : null,
    normalGet: candget ? { mockRequestCount: candget.mockRequestCount, toolResults: toolResults(candget), hostStdout: candget.host?.stdout } : null,
    scopeRequestAbsolute: scopereq ? { toolResults: toolResults(scopereq) } : null,
  },
  fixtures: {
    seed2: seed2?.created,
    candidateId: seed2?.created?.find((entry) => entry.kind === 'note')?.id ?? null,
    candidateKeyRecordA: ckeyA?.created,
    candidateKeyLookupB: ckeyB?.getByIds,
    semantics: semantics ? { getByIds: semantics.getByIds, lists: semantics.lists, deleted: semantics.deleted, archived: semantics.archived, getByIdsAfter: semantics.getByIdsAfter } : null,
  },
  panel: {
    api: panelapi ? {
      status: panelapi.status?.before?.status,
      scopes: panelapi.status?.before?.json?.value?.scopes,
      recordsBefore: (panelapi.records?.before?.json?.value?.records || []).length,
      update: panelapi.edits?.update?.json?.value,
      recordsAfterEdit: (panelapi.records?.afterEdit?.json?.value?.records || []).length,
      embedServerMode: panelapi.status?.before?.json?.value?.embedServer?.mode,
    } : null,
    ui: pv1 ? {
      sidebarEntryFound: pv1.sidebarEntryFound,
      panelOpened: pv1.panelOpened,
      tabs: (pv1.panelTabs || []).map((tab) => tab.text),
      candidateVisibleInPanel: pv1.candidateVisibleInPanel,
      harvestInboxVisible: pv1.harvestInboxVisible,
      screenshots: (pv1.screenshots || []).map((shot) => shot.path),
      nonLoopback: pv1.nonLoopbackTcp?.length ?? null,
      denyProxy: pv1.denyProxyRecords?.length ?? null,
    } : null,
    memoryPermissions: perms ? {
      permButtons: perms.permButtons,
      permissionsPopup: (perms.permissionsPopup || '').slice(0, 2600),
      composerRightSlot: (perms.composerRightSlot || '').slice(0, 900),
      nonLoopback: perms.nonLoopbackTcp?.length ?? null,
      denyProxy: perms.denyProxyRecords?.length ?? null,
    } : null,
  },
  evidenceFiles: fs.readdirSync(EV).filter((name) => name.endsWith('.json') || name.endsWith('.yml')).sort(),
  notes: fs.existsSync(path.join(EV, 'notes')) ? fs.readdirSync(path.join(EV, 'notes')) : [],
}
fs.writeFileSync(path.join(EV, 'stage-1-summary.json'), JSON.stringify(summary, null, 2))
console.log(JSON.stringify({
  provenance: summary.provenance && { version: summary.provenance.version, gitHead: summary.provenance.gitHead, integrityMatch: summary.provenance.npmIntegrityMatchesTarball, tagMatch: summary.provenance.gitHeadMatchesTagCommit, identical: summary.provenance.packageVsSource?.identicalCount, different: summary.provenance.packageVsSource?.different?.length },
  loader: summary.loader,
  lifecycle: summary.lifecycle,
  memoryMethods: summary.memoryApi?.methodCount,
  resource: summary.resource && { verdict: summary.resource.verdict, deltas: summary.resource.deltas },
  injection: summary.injection,
  candidateTools: { absoluteResults: summary.candidateTools.absolute?.toolResults?.map((entry) => entry.content.slice(0, 140)), normalSearch: summary.candidateTools.normalSearch?.toolResults?.map((entry) => entry.content.slice(0, 120)), normalGet: summary.candidateTools.normalGet, scopeRequest: summary.candidateTools.scopeRequestAbsolute?.toolResults?.map((entry) => entry.content.slice(0, 140)) },
  fixtures: { candidateId: summary.fixtures.candidateId, deleted: summary.fixtures.semantics?.deleted, archiveAfter: summary.fixtures.semantics?.getByIdsAfter, ckey: summary.fixtures.candidateKeyLookupB?.map((entry) => ({ ids: entry.ids, hits: entry.hits?.length })) },
  panel: { tabs: summary.panel.ui?.tabs, candidateVisible: summary.panel.ui?.candidateVisibleInPanel, permissionsCount: summary.panel.memoryPermissions?.permButtons?.length },
  out: path.join(EV, 'stage-1-summary.json'),
}, null, 2))
