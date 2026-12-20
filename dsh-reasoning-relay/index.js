'use strict'

const { startRelay } = require('./relay.js')
const { connectProvider } = require('./routing.js')

exports.name = 'reasoning-relay'
exports.inject = { configEditor: { required: false }, profileContext: { required: false }, llm: { required: false } }

exports.apply = function apply(ctx, config) {
  const logger = ctx.logger('reasoning-relay')
  ctx.effect(() => {
    let active = true
    let relay
    try {
      relay = startRelay(config)
    } catch (error) {
      // Configuration errors come from our validator and contain no user-supplied values.
      logger.warn('Relay could not start: %s', error.code === 'RELAY_CONFIG' ? error.message : 'initialization failed')
      return () => {}
    }
    let routeTask
    let routeDone = false
    let port
    function connect() {
      if (!active || routeDone || port === undefined || config?.autoRoute !== true) return
      routeTask ??= connectProvider(ctx, { port, upstream: config.upstream, active: () => active }, logger)
        .then(outcome => {
          routeDone = true
          relay.setRouting(outcome)
        }, error => {
          if (error.routingStage === 'awaiting-next-model-call') {
            relay.setRouting(error.routingStage)
            return
          }
          routeDone = true
          logger.warn('Anthropic route was not changed; use DSH provider settings to configure it manually')
          relay.setRouting(error.routingStage ?? 'configuration-error')
        }).finally(() => { routeTask = undefined })
      return routeTask
    }
    // Installation runs inside a Loader HMR transaction. An independent model
    // call gives ConfigEditor its normal transaction context on attachment.
    const off = config?.autoRoute === true ? ctx.on('llm/stream', async function* (_options, next) {
      await connect()
      yield* next()
    }) : undefined
    relay.ready.then(address => {
      if (!active) return
      port = address.port
      logger.info('Listening on 127.0.0.1:%s', port)
      void connect()
    }, error => {
      if (active) logger.warn('Relay could not listen on port %s: %s', relay.port,
        error.code === 'EADDRINUSE' ? 'port is already in use' : error.code === 'EACCES' ? 'permission denied' : 'listen failed')
    })
    return () => {
      active = false
      off?.()
      return relay.close()
    }
  })
}
