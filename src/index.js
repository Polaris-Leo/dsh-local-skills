import { join } from 'node:path'
import { Manager, endpoint } from './manager.js'

export const inject = ['profileContext', 'skills', 'agents', 'workingDirectory']
export function apply(ctx) {
  const manager = new Manager(join(ctx.profileContext.dir, 'local-skills'), async (signal) => {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    try {
      // Preset and project providers can be scoped to a live agent.
      const names = new Set()
      const lookups = [{}]
      for (const scope of ctx.agents.list()) {
        if (ctx.workingDirectory.host?.(scope.session)) continue
        lookups.push({ scope, cwd: ctx.workingDirectory.get(scope.session) })
      }
      for (const lookup of lookups) {
        const snapshot = await ctx.skills.snapshot({ ...lookup, signal: stop })
        if (!snapshot.complete) return null
        for (const skill of snapshot.skills)
          if (skill.provider !== manager.provider.name) names.add(skill.name)
      }
      return names
    } catch {
      signal.throwIfAborted()
    }
    return null
  })
  ctx.on('skills/change', () => {
    manager.version++
    if (!manager.notifying) manager.monitor?.request()
  })
  ctx.skills.registerProvider((control) => {
    manager.invalidate = () => {
      if (control.signal.aborted) return
      manager.notifying = true
      try {
        control.invalidate()
      } finally {
        manager.notifying = false
      }
      ctx.emit('plugin-manager/changed', { reason: 'plugin', localSkillsChanged: true })
    }
    manager.watch(control.signal)
    ctx.inject(['connection', 'webServer', 'settings'], (child) => {
      const web = child.extend({ webServer: child.get('webServer') })
      web.get('connection').rpc.handle(
        '/local-skills',
        endpoint(manager, () => web.settings.writable === true, control.signal),
      )
    })
    return manager.provider
  })
}
