window.__ModuleLoader__.load({
  id: 'dsh-auto-reasoning-effort',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const ns = 'auto-reasoning-effort'
    const endpoint = '/api/auto-reasoning-effort/status'
    const slot = 'conversation.input.model.options'
    const en = {
      title: 'Automatic reasoning effort', on: 'On', off: 'Off', loading: 'Reading setting…',
      ready: 'Uses your latest message or a delegated task to choose a supported effort.',
      disabled: 'Uses the model’s normal reasoning setting.', error: 'Could not read the setting.',
      failed: 'Could not update automatic reasoning effort.', retry: 'Retry', last: 'Last choice',
      simple: 'Simple request', ordinary: 'General request', complex: 'Complex request',
      attachment: 'Includes an attachment', unavailable: 'Model capabilities unavailable; no change.',
      unsupported: 'This model has no reasoning levels; no change.',
      unranked: 'No comparable reasoning levels or default; no change.',
      localMatch: 'Local check: selection and observed request agree · verify the applied effort in the provider dashboard.',
      localMismatch: 'Local check found an effort mismatch · inspect the selection and verify the request in the provider dashboard.',
      localPartial: 'Local check has incomplete request evidence · verify the applied effort in the provider dashboard.',
    }
    const zh = {
      title: '自动推理力度', on: '开启', off: '关闭', loading: '正在读取设置…',
      ready: '根据你最近发送的消息或委派给子代理的任务选择模型支持的档位。',
      disabled: '使用模型原有的推理设置。', error: '暂时无法读取设置。',
      failed: '未能更新自动推理力度。', retry: '重试', last: '上次选择',
      simple: '简单请求', ordinary: '常规请求', complex: '复杂请求', attachment: '含有附件',
      unavailable: '暂未取得模型能力，未调整档位。', unsupported: '此模型没有可选推理档位，未调整。',
      unranked: '此模型没有可比较的档位或默认值，未调整。',
      localMatch: '本机核对：选择的档位与观察到的请求一致 · 后台实际力度仍需到服务商后台核验。',
      localMismatch: '本机核对发现档位不一致 · 请检查模型选择，并到服务商后台核验该次请求。',
      localPartial: '本机核对未取得完整的请求证据 · 请到服务商后台核验实际力度。',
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
          if (!response.ok) throw new Error('Could not read or change automatic reasoning effort')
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
            view.last ? (view.last.effort ? `${t('last')}: ${view.last.effort} · ${t(view.last.reason)}` : t(view.last.reason)) : t('ready')
          const check = view?.verification ? t(view.verification.verdict?.overall === 'mismatch' ? 'localMismatch'
            : view.verification.verdict?.overall === 'matched-locally' ? 'localMatch' : 'localPartial') : undefined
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
            h('span', { style: { fontSize: 12, opacity: .76, overflowWrap: 'anywhere' } }, status),
            check ? h('span', { style: { fontSize: 11, opacity: .82, overflowWrap: 'anywhere' } }, check) : null),
          h('span', { 'aria-hidden': true, style: { flexShrink: 0, fontSize: 12, color: enabled ? 'var(--dsw-alias-brand-primary)' : 'inherit' } },
            error ? t('retry') : enabled === undefined ? '…' : t(enabled ? 'on' : 'off')))
        }

        ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: 'auto-reasoning-effort', order: 50 }, Row))
      },
    }
  },
})
