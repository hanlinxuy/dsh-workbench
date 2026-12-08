// A read-only native main panel; the existing DSH workspace and conversation remain
// the only editing/navigation surface. All dynamic content is rendered as text.
export function createBoard({ onCleanupWorkspaces } = {}) {
  const root = document.createElement('div')
  root.className = 'chief-board'
  root.innerHTML = `<style>
.chief-board{font:13px/1.5 system-ui;color:CanvasText}
.chief-board button{font:inherit;color:inherit;cursor:pointer;background:Canvas;border:1px solid color-mix(in srgb,CanvasText 20%,transparent);border-radius:14px;padding:7px 12px}
.chief-board{height:100%;overflow:auto;padding:32px;box-sizing:border-box;background:inherit}
.chief-board section{max-width:760px;margin:0 auto}
.chief-board header{display:flex;align-items:center;justify-content:space-between;gap:12px}
.chief-board h2{font-size:17px;margin:0}.chief-board h3{font-size:14px;margin:0 0 6px}
.chief-board .chief-summary{opacity:.65;margin:8px 0 16px}.chief-board article{border-top:1px solid color-mix(in srgb,CanvasText 12%,transparent);padding:15px 0}
.chief-board p{margin:6px 0;white-space:pre-wrap;overflow-wrap:anywhere}.chief-board .chief-meta{opacity:.7;font-size:12px}.chief-board .chief-attention{border-left:3px solid #d29839;padding-left:10px}
.chief-board details{margin-top:10px;font-size:12px}.chief-board summary{cursor:pointer;opacity:.7}
.chief-board .chief-error{color:#c74a35}
.chief-board .chief-workspaces{margin:12px 0;padding:12px;border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:10px}
.chief-board .chief-workspaces[hidden],.chief-board .chief-cleanup-error[hidden]{display:none}
.chief-board .chief-cleanup-error{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:8px 0;padding:10px 12px;border:1px solid #c74a35;border-radius:8px;color:#c74a35}
.chief-board .chief-workspace-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
</style><section id="chief-project-board" aria-label="Chief 项目看板"><header><h2>项目进度</h2></header><p class="chief-summary">正在读取项目记录…</p><p class="chief-recovery" role="status"></p><div class="chief-workspaces" hidden></div><div class="chief-cleanup-error" role="alert" hidden></div><p class="chief-error" role="status"></p><div class="chief-cards"></div></section>`
  let previous
  let previousWorkspaceSignature
  let cleanupBusy = false
  const setCleanupError = message => {
    const banner = root.querySelector('.chief-cleanup-error')
    banner.replaceChildren()
    if (!message) {
      banner.hidden = true
      return
    }
    const text = document.createElement('span')
    text.textContent = message
    const close = document.createElement('button')
    close.type = 'button'
    close.textContent = '关闭'
    close.onclick = () => setCleanupError('')
    banner.append(text, close)
    banner.hidden = false
  }
  return {
    root,
    error(message) { root.querySelector('.chief-error').textContent = message },
    cleanupError(message) { setCleanupError(message) },
    render(state) {
      root.querySelector('.chief-error').textContent = state.memoryError ?? ''
      root.querySelector('.chief-recovery').textContent = state.sessionRecovery
        ? '上次的 Chief 会话已不存在，已新建。项目记录和记忆已保留。' : ''
      const wsStatus = state.workspaceStatus
      const wsSignature = JSON.stringify({ wsStatus, cleanupBusy })
      if (wsSignature !== previousWorkspaceSignature) {
        previousWorkspaceSignature = wsSignature
        const box = root.querySelector('.chief-workspaces')
        box.replaceChildren()
        const stale = wsStatus?.stale ?? []
        const removed = wsStatus?.removed ?? []
        const hasInfo = stale.length > 0 || removed.length > 0 || Boolean(wsStatus?.error)
        box.hidden = !hasInfo
        if (hasInfo) {
          if (removed.length > 0) {
            const note = document.createElement('p')
            note.textContent = `已清理 ${removed.length} 个旧/失效 Chief 工作区登记${wsStatus.backupPath ? `（清理前已备份：${wsStatus.backupPath}）` : ''}。`
            box.append(note)
          }
          if (wsStatus?.error) {
            const err = document.createElement('p')
            err.className = 'chief-error'
            err.textContent = `工作区整理未完成：${wsStatus.error}`
            box.append(err)
          }
          if (stale.length > 0) {
            const heading = document.createElement('p')
            heading.className = 'chief-attention'
            heading.textContent = `检测到 ${stale.length} 个历史 Chief 工作区（已标记为旧，不会写入新会话）：`
            box.append(heading)
            for (const entry of stale) {
              const item = document.createElement('p')
              item.className = 'chief-meta'
              const tags = []
              if (entry.missingDir) tags.push('目录不存在')
              if (entry.confirmed === false) tags.push('未确认归属')
              tags.push(entry.empty ? '空工作区' : `${entry.sessionCount} 个历史会话`)
              item.textContent = `${entry.title} — ${entry.path}（${tags.join(' · ')}）`
              box.append(item)
            }
            if (typeof onCleanupWorkspaces === 'function') {
              const actions = document.createElement('div')
              actions.className = 'chief-workspace-actions'
              const runCleanup = async (scope, targetIds) => {
                if (cleanupBusy) return
                cleanupBusy = true
                setCleanupError('')
                try { await onCleanupWorkspaces({ scope, targetIds }) }
                finally { cleanupBusy = false }
              }
              const emptyTargets = stale.filter(entry => entry.empty).map(entry => entry.id)
              if (emptyTargets.length > 0) {
                const btn = document.createElement('button')
                btn.type = 'button'
                btn.disabled = cleanupBusy
                btn.textContent = '清理空 Chief 工作区'
                btn.onclick = () => { void runCleanup('empty', emptyTargets) }
                actions.append(btn)
              }
              if (stale.some(entry => !entry.empty)) {
                const allTargetIds = stale.map(entry => entry.id)
                const btn = document.createElement('button')
                btn.type = 'button'
                btn.disabled = cleanupBusy
                btn.textContent = '移除旧 Chief 工作区登记（保留目录与日志）'
                btn.onclick = () => { void runCleanup('stale', allTargetIds) }
                actions.append(btn)
              }
              box.append(actions)
            }
          }
        }
      }
      const signature = JSON.stringify(state.projects)
      if (signature === previous) return
      previous = signature
      const cards = root.querySelector('.chief-cards')
      cards.replaceChildren()
      root.querySelector('.chief-summary').textContent = state.projects.length ? `${state.projects.length} 个项目 · 记录来自本地 Markdown 与任务状态` : '还没有项目。在 Chief 中用自然语言登记目录即可。'
      const execution = { completed: '执行完成', failed: '执行失败', running: '执行中', submitting: '正在派发', unknown: '执行待核对', abandoned: '已人工核对放弃', cancelled: '已取消' }
      const acceptance = { pending: '待验收', accepted: 'Chief 验收通过', needs_changes: '需修正', blocked: '验收受阻' }
      for (const project of [...state.projects].sort((a, b) => Number(Boolean(b.memory.blockers) || ['needs_changes','blocked'].includes(b.acceptance?.verdict)) - Number(Boolean(a.memory.blockers) || ['needs_changes','blocked'].includes(a.acceptance?.verdict)))) {
        const card = document.createElement('article')
        card.setAttribute('aria-label', project.name)
        const title = document.createElement('h3'); title.textContent = `${project.name}${project.memory.priority ? ` · ${project.memory.priority}` : ''}`; card.append(title)
        const meta = document.createElement('p'); meta.className = 'chief-meta'
        meta.textContent = `${project.owner === 'user' ? '你已接手' : 'Chief 管理'} · ${execution[project.job?.status] ?? '未派发'}${project.acceptance ? ` · ${acceptance[project.acceptance.verdict] ?? '待核对'}` : ''}`; card.append(meta)
        for (const [label, value] of [['目标',project.memory.goal],['阻碍',project.memory.blockers],['下一步',project.memory.nextSteps]]) {
          const line = document.createElement('p'); line.textContent = `${label}：${value || '未记录'}`
          if (label === '阻碍' && value) line.className = 'chief-attention'
          card.append(line)
        }
        const details = document.createElement('details'), summary = document.createElement('summary'); summary.textContent = '约束与依据'; details.append(summary)
        for (const [label, value] of [['约束',project.memory.constraints],['验收标准',project.job?.criteria || project.memory.criteria],['来源',project.memory.source],['记忆更新',project.memory.updatedAt],['验收记录',project.acceptance?.file]]) {
          const line = document.createElement('p'); line.textContent = `${label}：${value || '未记录'}`; details.append(line)
        }
        card.append(details); cards.append(card)
      }
    },
  }
}
