window.__ModuleLoader__.load({
  id: 'dsh-context-compressor',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const ns = 'context-compressor'
    const endpoint = '/api/context-compressor/status'
    const slot = 'conversation.input.model.options'
    const en = {
      title: 'Compress tool output', on: 'On', off: 'Off', loading: 'Reading setting…',
      ready: 'Results over {n} characters keep only the head and tail; the full original is saved to a spill file.',
      disabled: 'Tool outputs are recorded in full.', error: 'Could not read the setting.',
      failed: 'Could not update tool output compression.', retry: 'Retry',
    }
    const zh = {
      title: '压缩工具输出', on: '开启', off: '关闭', loading: '正在读取设置…',
      ready: '超过 {n} 字符的工具输出只保留开头和结尾；完整原文转存为 spill 文件。',
      disabled: '工具输出按原文完整记录。', error: '暂时无法读取设置。',
      failed: '未能更新工具输出压缩设置。', retry: '重试',
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        for (const [language, dict] of [['en', en], ['zh', zh], ['zh-CN', zh]]) {
          ctx.effect(() => ctx.locale.register(ns, language, dict))
        }
        const t = ctx.locale.bind(ns)
        const call = async (sessionId, enabled, signal) => {
          const response = await fetch(endpoint, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin', cache: 'no-store', signal,
            body: JSON.stringify({ sessionId, enabled }),
          })
          if (!response.ok) throw new Error('Could not read or change tool output compression')
          return response.json()
        }

        function Row({ sessionId, locked, reportFailure }) {
          React.useSyncExternalStore(fn => ctx.locale.subscribe(fn), () => ctx.locale.getSnapshot())
          const [view, setView] = React.useState()
          const [error, setError] = React.useState(false)
          const [saving, setSaving] = React.useState(false)
          const [retry, setRetry] = React.useState(0)
          const active = React.useRef(null)
          React.useEffect(() => {
            const abort = new AbortController()
            active.current = abort
            setView(undefined)
            setError(false)
            setSaving(false)
            call(sessionId, undefined, abort.signal).then(result => {
              if (!abort.signal.aborted) setView(result)
            }, () => {
              if (!abort.signal.aborted) setError(true)
            })
            return () => abort.abort()
          }, [sessionId, retry])

          const enabled = view?.enabled
          const status = error ? t('error') : enabled === undefined ? t('loading') : !enabled ? t('disabled') :
            t('ready').replace('{n}', Number(view.thresholdChars).toLocaleString())
          const toggle = async () => {
            if (error) { setRetry(count => count + 1); return }
            const abort = active.current
            if (!abort || enabled === undefined || locked || saving) return
            setSaving(true)
            try {
              const result = await call(sessionId, !enabled, abort.signal)
              if (!abort.signal.aborted) setView(result)
            } catch {
              if (!abort.signal.aborted) reportFailure(t('failed'))
            } finally {
              if (!abort.signal.aborted) setSaving(false)
            }
          }

          return h('button', {
            type: 'button', role: error ? 'menuitem' : 'switch', 'aria-label': error ? `${t('title')}: ${t('retry')}` : t('title'),
            'aria-checked': error ? undefined : enabled ?? false,
            'aria-busy': saving || (!error && enabled === undefined), disabled: locked || saving || (!error && enabled === undefined),
            onClick: toggle,
            style: {
              display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, width: '100%',
              minHeight: 42, padding: '7px 10px', borderRadius: 8, border: 0, background: 'transparent',
              color: 'inherit', font: 'inherit', textAlign: 'start', cursor: locked ? 'default' : 'pointer',
            },
          }, h('span', { style: { display: 'grid', minWidth: 0, gap: 3 } },
            h('span', { style: { fontWeight: 500 } }, t('title')),
            h('span', { style: { fontSize: 12, opacity: .76, overflowWrap: 'anywhere' } }, status)),
          h('span', { 'aria-hidden': true, style: { flexShrink: 0, fontSize: 12, color: enabled ? 'var(--dsw-alias-brand-primary)' : 'inherit' } },
            error ? t('retry') : enabled === undefined ? '…' : t(enabled ? 'on' : 'off')))
        }

        ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: 'context-compressor', order: 51 }, Row))
      },
    }
  },
})
