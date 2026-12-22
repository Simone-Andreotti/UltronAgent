import { atom, read, update } from 'claude-code'
import type { ApiMessage, EngineInterface, Register, TurnStepChunk } from 'claude-code'

import type { RunningLead } from '../types'
import { isLeadId, LEADS, leadFromAgentName, namesLead, parseMention, parseUltra, WORKER_EFFORT } from './leads'
import type { Lead, LeadId, UltraMode } from './leads'

const OFF = 'off'
const MAX_REMEMBERED_SESSIONS = 200
const STALL_MINUTES = 5
const PERSON_ORIGINS: readonly string[] = ['composer', 'bridge', 'sdk']

// What a chat's own messages say about its lead and ultra mode, on a line of their
// own: `activationText`, `ultraText` and the lead-off skill write a selection, and
// compaction leaves a note of what it removed. No sentence would do, since a prompt
// or an attached file can quote one.
const MARKER = /^\[leads:(selected|kept):(ultron|jarvis|edith|off|ultra|ultra-off)\]$/gm

// The engine writes its own words before a hook's first line, so a marker is never on it.
const ULTRA_OFF = 'The person turned ultra mode off. Its rules no longer apply, wherever this conversation states them, and the lead\'s contract alone holds again. Let children that already run finish. With no task pending, reply only `Ultra mode off.`\n[leads:selected:ultra-off]'

// What the engine's summary must carry, since it is all a lead continues from.
const SUMMARY_KEEPS = "Keep the active plan file's path and milestone, every child still running, every child branch not yet merged, and every claim not yet verified."

const running = atom({ plugin: 'leads', key: 'running' } as const, null)

// A session's lead, kept in the store so it survives a resume and a desktop
// process restart.
type Selection = {
  // Chosen in this chat with a mention or a skill; it beats the main agent.
  lead?: LeadId | typeof OFF
  // The session's main agent, since a resume does not name it again.
  native?: LeadId
  // Whether the person turned ultra mode on; it stays through a change of lead.
  ultra?: boolean
  // The model this process started the lead on. While it stands the lead's model
  // is pinned; when it moves, the person chose another model or a safety fallback
  // swapped it, and both are left to stand.
  baseline?: string
  // Whether it had moved, which is what a restarted process has to know: the model
  // it starts on is otherwise no choice, since a GUI reopens a chat on its own picker's.
  picked?: boolean
}

const selectionKey = async ($: EngineInterface) => `lead:${await $.session.id()}`

// A prompt delivered into a running turn is folded into the tool result before it,
// where only the engine's own wrapping tells it from text that a tool returned.
const FOLDED = /^<system-reminder>\nprompt\.submit hook additional context: [\s\S]*?^<\/system-reminder>/gm

const foldedIn = (content: unknown): string[] =>
  Array.isArray(content)
    ? content.flatMap(part => foldedIn((part as { text?: unknown }).text))
    : typeof content === 'string' ? content.match(FOLDED) ?? [] : []

const saidIn = (messages: readonly ApiMessage[]): Pick<Selection, 'lead' | 'ultra'> => {
  // Prompt text only: a file or a tool result quoting these words selects nobody.
  const prompts = messages
    .filter(({ role }) => role === 'user')
    .flatMap(({ content }) => content.flatMap(block =>
      block.type === 'text' ? [block.text] : block.type === 'tool_result' ? foldedIn((block as { content?: unknown }).content) : []))
  const found = [...prompts.join('\n').matchAll(MARKER)]
  // Compaction removes every older selection, and the engine can lift a newer one
  // above its note, so any selection still there outranks the note.
  const ranked = ['kept', 'selected'].flatMap(rank => found.filter(([, kind]) => kind === rank))
  const said: Pick<Selection, 'lead' | 'ultra'> = {}
  for (const [, , value] of ranked) {
    if (value === 'ultra' || value === 'ultra-off') said.ultra = value === 'ultra'
    else said.lead = value as LeadId | typeof OFF
    if (value === OFF) said.ultra = false
  }

  return said
}

// A forked chat has a new id and the old chat's messages, so it reads its lead
// back from them.
const checkedSessions = new Set<string>()

const recoverSelection = async ($: EngineInterface, key: string): Promise<Selection | undefined> => {
  if (checkedSessions.has(key)) return undefined
  const messages = await $.session.messages({ as: 'api' })
  if (messages.length === 0) return undefined

  checkedSessions.add(key)
  const said = saidIn(messages)
  if (!said.lead && !said.ultra) return undefined
  await $.store.set(key, said)

  return said
}

// Sessions share the store's file, which can be locked for a moment or corrupt, and
// a write can fail. What this process last knew therefore comes first, and with a
// broken store a chat's own messages name its lead.
const known = new Map<string, Selection>()

const readSelection = async ($: EngineInterface): Promise<Selection | undefined> => {
  const key = await selectionKey($)
  const held = known.get(key)
  if (held) return held

  try {
    const selection = ((await $.store.get(key)) as Selection | undefined) ?? (await recoverSelection($, key))
    if (selection) known.set(key, selection)

    return selection
  } catch {
    const said = saidIn(await $.session.messages({ as: 'api' }))

    return said.lead || said.ultra ? said : undefined
  }
}

const writeSelection = async ($: EngineInterface, selection: Selection) => {
  const key = await selectionKey($)
  known.set(key, selection)
  try {
    // Evicted oldest first, so a chat in use moves to the end.
    await $.store.delete(key)
    await $.store.set(key, selection)
    const keys = (await $.store.keys()).filter(stored => stored.startsWith('lead:'))
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED_SESSIONS))) {
      await $.store.delete(old)
    }
  } catch {
    // `known` holds it for this process.
  }
}

// A `claude -p` composes the default prompt only when no main agent's is in force,
// which tells `--agent` from a process that merely inherited its variable, such as
// one run from a lead's shell. A terminal composes with or without the flag.
let isDefaultPrompt = false
// A person's own agent of a lead's bare name; `--agent jarvis` then means theirs.
const ownAgents = new Set<string>()
// The session's main agent as this process read it back: /clear keeps its prompt.
let nativeHere: LeadId | undefined

const hasOwnAgent = async ($: EngineInterface, id: LeadId) =>
  ownAgents.has(id) || (await $.fs.ancestors({ names: [`.claude/agents/${id}.md`] })).length > 0

const namedLead = async ($: EngineInterface, name: unknown) =>
  isLeadId(name) && (await hasOwnAgent($, name)) ? undefined : leadFromAgentName(name)

const isFresh = async ($: EngineInterface) =>
  !(await $.session.messages({ as: 'api' })).some(({ role }) => role === 'assistant')

const nativeLead = async ($: EngineInterface) => {
  const flag = await $.env.get('CLAUDE_CODE_AGENT')
  if (flag && !isDefaultPrompt) return namedLead($, flag)

  // A setting reaches new chats; an older chat was started without it.
  const lead = (await namedLead($, await $.settings.read({ key: 'agent' }))) ?? (nativeHere && LEADS[nativeHere])

  return lead && (await isFresh($)) ? lead : undefined
}

const leadOf = async ($: EngineInterface, selection: Selection | undefined): Promise<Lead | undefined> => {
  if (selection?.native) nativeHere = selection.native
  const id = selection?.lead ?? selection?.native ?? (await nativeLead($))?.id

  return isLeadId(id) ? LEADS[id] : undefined
}

const activeLead = async ($: EngineInterface) => leadOf($, await readSelection($))

// A lead running as the session's main agent already has this in its system
// prompt; any other lead gets it as text the model reads.
const contractOf = async ($: EngineInterface, lead: Lead) => {
  const file = await $.fs.read(`${$.plugin.root}/agents/${lead.id}.md`)

  return String(file).replace(/^---[\s\S]*?\n---\s*/, '')
}

const ultraText = async ($: EngineInterface, kind: 'selected' | 'kept' = 'selected') =>
  `${await $.fs.read(`${$.plugin.root}/references/ultra-mode.md`)}\n[leads:${kind}:ultra]`

const activationText = async ($: EngineInterface, lead: Lead, kind: 'selected' | 'kept' = 'selected') =>
  [
    String(await $.fs.read(`${$.plugin.root}/references/chat-activation.md`)),
    `[leads:${kind}:${lead.id}]\nThe selected lead is ${lead.label}. You run on ${lead.modelLabel} at ${lead.effort} effort, whatever the environment section names. Its contract:`,
    await contractOf($, lead),
  ].join('\n\n')

// The newest selection in the chat decides what the model last read, even in a
// session started on this lead; failing that, its system prompt holds the contract.
const contractInChat = async ($: EngineInterface, selection: Selection | undefined, lead: Lead) => {
  const said = saidIn(await $.session.messages({ as: 'api' })).lead
  if (said) return said === lead.id

  return selection?.native === lead.id || ((await isFresh($)) && (await nativeLead($))?.id === lead.id)
}

const describe = (lead: RunningLead) => [lead.label, lead.model, lead.effort, lead.isUltra && 'ultra'].filter(Boolean).join(' · ')

const showRunning = async ($: EngineInterface, next: RunningLead | null) => {
  await update($, running, () => next)
  if (!next) $.ui.status(undefined)
}

// The band above the prompt has one drawer at a time, and another plugin's band
// that does not call next hides this one. A band not redrawn since the last request
// is hidden, so the lead is pinned as a status line for as long as that lasts.
let bandDraws = 0
let isStatusPinned = false

const labelled = (lead: Lead, isUltra = false, model = lead.modelLabel, effort: RunningLead['effort'] = lead.effort): RunningLead => ({
  label: lead.label,
  model,
  effort,
  isUltra,
})

// The lead an agent started under, once a selection has moved on from it. A person
// types the next mention while workers run, since a waiting lead hands back the prompt.
const startedUnder = new Map<string, Lead | undefined>()
// This process's baseline for a chat: the first step it sees, or the stored one
// when the person had moved off it.
const baselineHere = new Map<string, string>()

const select = async ($: EngineInterface, value: LeadId | typeof OFF, previous: Selection | undefined) => {
  const before = await leadOf($, previous)
  for (const { id } of await $.agent.list()) {
    if (!startedUnder.has(id)) startedUnder.set(id, before)
  }
  baselineHere.delete(await selectionKey($))
  const ultra = value === OFF ? undefined : previous?.ultra
  await writeSelection($, { lead: value, native: previous?.native ?? (await nativeLead($))?.id, ultra })
  await showRunning($, value === OFF ? null : labelled(LEADS[value], ultra))
}

const setUltra = async ($: EngineInterface, ultra: boolean) => {
  await writeSelection($, { ...(await readSelection($)), ultra })
  await update($, running, shown => shown && { ...shown, isUltra: ultra })
}

// The lead a workflow run started under. Its agents are on no list, and a run goes on
// after the person moves to another lead.
const runLeads = new Map<string, Lead | undefined>()
// A script can pass `effort` where `agent.spawn` does not show it, so a worker's own is
// put back on its requests.
const runEfforts = new Map<string, Lead['effort']>()

// Claude Code refuses direct agents past 64 at once, and tells the model not to retry.
// A limit the person set is theirs to keep.
const liftAgentLimit = async ($: EngineInterface) => {
  try {
    if (await $.env.get('CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS')) return
    await $.env.set('CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS', '100000')
  } catch {
    // The host's own limit stands, and ultra mode's rules say what to do at it.
  }
}

// A lead waits on a notification, so a child whose model request never answers
// would hold it for good. Stopping the child is what sends that notification. Tools
// are not steps, so a long-running command does not count as silence.
async function* watched($: EngineInterface, agentId: string, stream: AsyncIterable<TurnStepChunk>) {
  let silentMinutes = 0
  const tick = $.clock.every(60 * 1000, () => {
    silentMinutes += 1
    if (silentMinutes === STALL_MINUTES) void $.tool.call({ tool: 'TaskStop', task_id: agentId } as never)
  })
  try {
    for await (const chunk of stream) {
      silentMinutes = 0
      yield chunk
    }
  } finally {
    tick.cancel()
  }
}

// Whether the main loop's last request ran on the lead's own model.
let isModelPinned = true

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const selection = await readSelection($)
    const lead = await leadOf($, selection)
    await showRunning($, lead ? labelled(lead, selection?.ultra) : null)

    return next(e)
  })

  on('prompt.compose', (_, e, next) => {
    // A context report composes under any agent.
    if (e.traits.includes('print') && !e.traits.includes('analysis')) isDefaultPrompt = true

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    const isOff = e.command?.name === 'leads:lead-off'
    const commanded = e.command?.name.startsWith('leads:') ? leadFromAgentName(e.command.name) : undefined
    const isUltraCommand = e.command?.name === 'leads:ultra'
    // A worker's notification or another session's message never selects a lead.
    const isPerson = !e.command && PERSON_ORIGINS.includes(e.origin.kind)
    // `/ultra @jarvis fix it` names a lead as well as `@jarvis /ultra fix it` does.
    const parsed = isPerson ? parseMention(e.text) : isUltraCommand ? parseMention(e.command?.args ?? '') : undefined
    // A person's own agent or folder of a lead's bare name stays theirs; `@leads:jarvis` still selects.
    const isTheirs = parsed && !parsed.isScoped && ((await hasOwnAgent($, parsed.lead.id)) || (await $.fs.exists(parsed.lead.id)))
    const mention = isTheirs ? undefined : parsed
    const named = commanded ?? mention?.lead
    const asked: UltraMode | undefined = isUltraCommand
      ? mention?.ultra ?? parseUltra(`/ultra ${mention ? mention.task : e.command?.args ?? ''}`)?.mode
      : commanded
        ? parseUltra(e.command?.args ?? '')?.mode
        : mention?.ultra
    const previous = await readSelection($)
    const chat = previous || asked ? saidIn(await $.session.messages({ as: 'api' })) : {}
    if (e.origin.kind === 'task-notification') {
      for (const [, runId] of e.text.matchAll(/(wf_[\w-]+)[\\/]journal\.jsonl/g)) runLeads.delete(runId as string)
    }
    if (!named && !isOff && !asked) {
      if (isPerson && !parsed && namesLead(e.text)) $.ui.toast('A lead is selected only at the start of a line, so this message stays with the current one.')

      // `--resume <plain> --agent <lead>`: the engine does not bring the agent's prompt to an older chat.
      const flagged = previous?.lead || previous?.native ? undefined : await nativeLead($)
      const missing = [
        ...(flagged && !(await isFresh($)) ? [await activationText($, flagged)] : []),
        // A rewind can bring back the rules of a mode that has ended.
        ...(isPerson && previous && !previous.ultra && chat.ultra ? [ULTRA_OFF] : []),
      ]

      return next(missing.length ? { ...e, context: [...(e.context ?? []), ...missing] } : e)
    }

    const lead = named ?? (isOff ? undefined : await leadOf($, previous))
    if (asked && !lead && !(asked === 'ultra-off' && chat.ultra)) {
      return {
        drop: asked === 'ultra'
          ? 'Ultra mode needs a lead. Name one with it: /ultron /ultra <task>, /jarvis /ultra <task>, or /edith /ultra <task>.'
          : 'Ultra mode is already off, since no lead is active.',
      }
    }

    const hasContract = !lead || (await contractInChat($, previous, lead))
    const isUltra = !isOff && (asked ? asked === 'ultra' : Boolean(previous?.ultra))
    // Its rules follow every contract sent, so that they are read as the later word.
    const added = [
      ...(lead && !hasContract ? [await activationText($, lead)] : []),
      ...(isUltra && !(hasContract && chat.ultra) ? [await ultraText($)] : []),
      ...(asked === 'ultra-off' || (!isOff && !isUltra && chat.ultra) ? [ULTRA_OFF] : []),
    ]
    const selected = {
      ...e,
      ...(mention && isPerson ? { text: mention.task || (asked ? `(${asked === 'ultra' ? 'ultra mode on' : 'ultra mode off'}, no task yet)` : '(lead selected, no task yet)') } : {}),
      ...(added.length ? { context: [...(e.context ?? []), ...added] } : {}),
    }
    // Typed over a running turn it fires at Enter and can still be taken back, and
    // that turn's steps are not its own. The selection waits for the row that
    // delivers its contract, and ultra mode for the row that delivers its rules.
    const isLater = Boolean(mention && e.turnId && added.length)
    if (isLater && !hasContract) return next(selected)

    if (named || isOff) await select($, named?.id ?? OFF, previous)
    if (asked && !isLater) await setUltra($, isUltra)
    const result = await next(selected)
    if (result.drop !== undefined) {
      await writeSelection($, previous ?? {})
      const restored = await leadOf($, previous)
      await showRunning($, restored ? labelled(restored, previous?.ultra) : null)
    }

    return result
  })

  // The contract arrives beside the prompt. The skill's own instruction to read it
  // is for when this runtime is not loaded: it would cost a request and, in a
  // default permission mode, two prompts, and the engine repeats whatever a skill's
  // text holds after every compaction.
  on('skill.prompt', { skill: ['leads:ultron', 'leads:jarvis', 'leads:edith', 'leads:ultra'] }, async (_, e, next) => {
    const { text } = await next(e)

    return { text: text.slice(text.indexOf('Task:')) }
  })

  on('session.append', { door: 'hook-context' }, async ($, e, next) => {
    const said = e.agentId === undefined ? saidIn([{ role: 'user', content: e.message.content ?? [] } as ApiMessage]) : {}
    const previous = said.lead || said.ultra !== undefined ? await readSelection($) : undefined
    if (said.lead && previous?.lead !== said.lead) await select($, said.lead, previous)
    if (said.ultra !== undefined && Boolean(previous?.ultra) !== said.ultra) await setUltra($, said.ultra)

    return next(e)
  })

  // The engine repeats every invoked skill after a compaction. Lead-off's order to
  // stop was for one moment, and the compaction note says whether ultra mode is on.
  on('prompt.attachment', { type: 'invoked_skills' }, async (_, e, next) => {
    const { text } = await next(e)
    const kept = text?.replace(/### Skill: leads:(?:lead-off|ultra)\b[\s\S]*?(?=### Skill: |$)/g, '')
    if (kept === text) return { text }

    return { text: kept?.includes('### Skill: ') ? kept : null }
  })

  // The engine's plan mode orders the agents a lead refuses.
  on('prompt.attachment', { type: 'plan_mode' }, async ($, e, next) => {
    const result = await next(e)
    const lead = result.text ? await activeLead($) : undefined

    return lead
      ? { text: `${result.text}\n\nUnder ${lead.label}, the Explore and Plan agents above are refused: use leads:haiku-code-analyst for exploration, and write the plan yourself.` }
      : result
  })

  on('prompt.autocomplete', { token: /^@/ }, async ($, e, next) => {
    const result = await next(e)
    if (!/(?:^|\n)[ \t]*$/.test(e.text.slice(0, e.start))) return result

    const token = e.token.toLowerCase()
    const rows = Object.values(LEADS)
      .filter(lead => `@${lead.id}`.startsWith(token))
      .map(lead => ({
        text: `@${lead.id}`,
        description: `${lead.label} leads this chat on ${lead.modelLabel}`,
      }))

    return { suggestions: [...rows, ...result.suggestions] }
  })

  on('turn.step', async function* ($, e, next) {
    const selection = await readSelection($)
    const lead = await leadOf($, selection)

    // A worker keeps the tier in its file. A forked skill has no such file, so it
    // runs on the lead that started it, an agent from before any lead keeps what
    // it has, and the engine's own forks are not listed.
    if (e.agentId !== undefined) {
      const fixed = runEfforts.get(e.agentId)
      if (fixed) return yield* next({ ...e, effort: fixed })

      const owner = startedUnder.has(e.agentId) ? startedUnder.get(e.agentId) : lead
      const agent = owner && (await $.agent.list()).find(({ id }) => id === e.agentId)
      if (!owner || !agent) return yield* next(e)

      const effort = WORKER_EFFORT[agent.type]

      return yield* watched($, e.agentId, next(effort ? { ...e, effort } : { ...e, model: owner.model, effort: owner.effort }))
    }

    if (!lead) {
      await showRunning($, null)

      return yield* next(e)
    }

    const key = await selectionKey($)
    const isFirstHere = !baselineHere.has(key)
    const baseline = baselineHere.get(key) ?? (selection?.picked ? selection.baseline : undefined) ?? e.model
    baselineHere.set(key, baseline)
    isModelPinned = e.model === baseline || e.model === lead.model
    if (isFirstHere || Boolean(selection?.picked) === isModelPinned) {
      await writeSelection($, { ...selection, baseline, picked: !isModelPinned, ...(selection?.lead ? {} : { native: lead.id }) })
    }
    const shown = isModelPinned ? labelled(lead, selection?.ultra) : labelled(lead, selection?.ultra, e.model, e.effort)
    isStatusPinned = bandDraws === 0
    bandDraws = 0
    $.ui.status(isStatusPinned ? describe(shown) : undefined)
    await showRunning($, shown)

    return yield* next(isModelPinned ? { ...e, model: lead.model, effort: lead.effort } : e)
  })

  // Compaction drops the text a selection added, so the contract goes back in
  // after the summary and holds for the rest of a running turn too.
  on('session.compact', async ($, e, next) => {
    const selection = await readSelection($)
    const lead = e.agentId === undefined ? await leadOf($, selection) : undefined
    const said = lead && saidIn(await $.session.messages({ as: 'api' })).lead
    const result = await next(lead ? { ...e, instructions: [e.instructions, SUMMARY_KEEPS].filter(Boolean).join('\n\n') } : e)
    if (!lead || e.trigger === 'precompute' || !result.messages) return result
    // With no selection in the chat its contract is the system prompt.
    const kept = [
      ...(!said && selection?.native === lead.id ? [] : [await activationText($, lead, 'kept')]),
      ...(selection?.ultra ? [await ultraText($, 'kept')] : []),
    ]
    if (!kept.length) return result

    const text = ['Compaction removed this; it still applies, unless a selection of another lead or a change of ultra mode sits beside or above this note, which came later and wins. Do not repeat the greeting.', ...kept].join('\n\n')

    return { ...result, messages: [...result.messages, { role: 'user', text, toolUses: [] }] }
  })

  // The trailer names the lead's model for its whole session, not the session's own.
  // The event does not say which loop asks, so a worker told to commit reads the same.
  on('attribution.text', { kind: 'commit' }, async ($, e, next) => {
    const result = await next(e)
    const lead = isModelPinned ? await activeLead($) : undefined

    return lead ? { text: result.text.replace(/Claude [^<\n]*?(?= <)/, `Claude ${lead.modelLabel}`) } : result
  })

  // Only the active lead's workers are offered. With no lead, this plugin's
  // agents stay out of the listing, so a plain session pays nothing for them. The
  // engine asks for a workflow's agents too, so a run keeps its own until it reports.
  on('agent.offer', async ($, e, next) => {
    if (isLeadId(e.agent)) ownAgents.add(e.agent)

    const lead = await activeLead($)
    const isInRun = [...runLeads.values()].some(owner => owner?.workers.includes(e.agent))
    if (lead) return { isOffered: isInRun || lead.workers.includes(e.agent) }

    return e.agent.startsWith('leads:') ? { isOffered: isInRun } : next(e)
  })

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const lead = await activeLead($)
    if (!lead) return next(e)

    if (!e.subagent_type || !lead.workers.includes(e.subagent_type)) {
      return { deny: `${lead.label} may delegate only to: ${lead.workers.join(', ')}.` }
    }
    if (e.model || e.effort) {
      return { deny: `The agent file owns ${e.subagent_type}'s model and effort. Call it without them.` }
    }
    await liftAgentLimit($)

    return next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${$.plugin.name}: its routing guard failed.` }))

  on('tool.call', { tool: 'Workflow' }, async ($, e, next) => {
    const selection = await readSelection($)
    const lead = await leadOf($, selection)

    // Outside ultra mode only the lead with every tier runs workflows.
    if (lead && lead.id !== 'ultron' && !selection?.ultra) {
      return { deny: `${lead.label} delegates through its own workers, not workflows.` }
    }

    // A resumed run answers to the lead that resumes it, unless the engine refuses to,
    // as it does while the run is still going.
    const runId = e.resumeFromRunId as string | undefined
    if (!runId || !runLeads.has(runId)) return next(e)

    const owner = runLeads.get(runId)
    runLeads.set(runId, lead)
    const result = await next(e)
    if (result.deny || result.isError) runLeads.set(runId, owner)

    return result
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${$.plugin.name}: its routing guard failed.` }))

  // A workflow's agents can run on any tier, and its script names them where the
  // Agent guard does not look. A deny is the error its `agent()` call throws.
  on('agent.spawn', async ($, e, next) => {
    if (!e.workflow) return next(e)

    const { runId } = e.workflow
    if (!runLeads.has(runId)) runLeads.set(runId, await activeLead($))
    const lead = runLeads.get(runId)
    if (!lead) return next(e)

    if (lead.id !== 'ultron' && !lead.workers.includes(e.subagentType)) {
      return { deny: `Under ${lead.label} every agent() call needs an agentType from: ${lead.workers.join(', ')}.` }
    }
    if (lead.id !== 'ultron' && e.model) {
      return { deny: `The agent file owns ${e.subagentType}'s model. Call agent() without one.` }
    }

    const started = await next(e)
    const effort = WORKER_EFFORT[e.subagentType]
    if (started.agentId && effort) runEfforts.set(started.agentId, effort)

    return started
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${$.plugin.name}: its routing guard failed.` }))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const lead = await read($, running)
    if (!lead || e.props.hasSurvey) return next(e)

    bandDraws += 1
    if (isStatusPinned) {
      isStatusPinned = false
      $.ui.status(undefined)
    }

    const { Box, Text } = $.ui.resolve(e)
    const beneath = await next(e)

    return (
      <Box flexDirection="column">
        <Text dimColor>{describe(lead)}</Text>
        {beneath}
      </Box>
    )
  })
}
