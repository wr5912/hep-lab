export function observedAssistantPrinciples(events: readonly any[]) {
  const request = events.find(row => row.type === 'request/header')
  if (!request) return undefined
  for (const row of events.toReversed()) {
    if (row.seq >= request.seq || row.type !== 'user/message') continue
    const source = row.data?.message?.source ?? row.data?.source
    if (source?.kind !== 'agent-instructions' || source.form !== 'instructions' || !source.baseline) continue
    const digest = source.changes?.find((item: any) => item.action === 'set'
      && item.scope === 'user-global\u0000AGENTS.md' && item.path === '$DSH_HOME/AGENTS.md')?.digest
    if (/^[a-f0-9]{40}$/.test(digest ?? '')) return digest as string
  }
}
