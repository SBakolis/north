import { activeProject } from './config.mjs'
import { runtime } from './runtime.mjs'

function plain(parts) {
  if (typeof parts === 'string') return parts
  return (parts ?? []).filter(p => p.type === 'text' && !p.synthetic && !p.ignored)
    .map(p => p.text).join('\n')
}

function append(result, text) {
  if (Array.isArray(result.content)) {
    return { ...result, content: [...result.content, { type: 'text', text }] }
  }
  const field = typeof result.output === 'string' && !result.content ? 'output' : 'content'
  return { ...result, [field]: [result[field], text].filter(Boolean).join('\n') }
}

// Both hosts discover the same ES module. Keep version-specific payloads at
// the edge. Never change stored prompts, replace a compaction, or run a model.
export default {
  id: 'north.hooks',

  async setup(ctx) {
    // Late V1 builds may also invoke setup with a partial V2 context.
    if (!ctx.location?.directory || !ctx.session?.hook) return
    const project = await activeProject(ctx.location.directory, ctx.location.project?.directory)
    if (!project) return
    const hooks = runtime(project)
    await ctx.session.hook('prompt', e => hooks.prompt(e.sessionID, e.prompt.text))
    for (const kind of ['context', 'compaction']) {
      await ctx.session.hook(kind, async e => {
        const last = e.messages?.findLast(m => m.role === 'user')
        const text = await hooks.context(e.sessionID, kind === 'compaction', plain(last?.content))
        if (text && !e.system.some(p => p.text === text)) e.system.push({ type: 'text', text })
      })
    }
    await ctx.tool.hook('execute.before', e => hooks.before(e))
    await ctx.tool.hook('execute.after', async e => {
      const feedback = await hooks.after(e)
      if (feedback && e.status === 'completed') e.result = append(e.result, feedback)
    })
  },

  async server(ctx) {
    const project = await activeProject(ctx.directory, ctx.worktree)
    if (!project) return {}
    const hooks = runtime(project)
    return {
      'chat.message': async (e, out) => hooks.prompt(e.sessionID, plain(out.parts), e.agent ?? out.message?.agent),
      'chat.params': async e => hooks.agent(e.sessionID, e.agent),
      'experimental.chat.system.transform': async (e, out) => {
        const text = await hooks.context(e.sessionID)
        if (text && !out.system.includes(text)) out.system.push(text)
      },
      'experimental.session.compacting': async (e, out) => {
        const text = await hooks.context(e.sessionID, true)
        if (text) out.context.push(text)
      },
      'tool.execute.before': async (e, out) => hooks.before({ ...e, id: e.callID, input: out.args }),
      'tool.execute.after': async (e, out) => {
        const feedback = await hooks.after({ ...e, id: e.callID, input: e.args, result: out })
        if (feedback) out.output += '\n' + feedback
      },
      event: async ({ event }) => {
        if (event.type !== 'message.part.updated') return
        const part = event.properties.part
        if (part.type === 'tool' && part.state.status === 'error') {
          await hooks.failedV1({ sessionID: part.sessionID, id: part.callID, tool: part.tool })
        }
      },
    }
  },
}
