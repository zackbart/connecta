---
type: changed
breaking: true
---

`listen()` from `@zackbart/connecta/node` throws `ConfigError` before it binds, configures outbound sending or installs signal handlers when `port` is not a whole number from 0 to 65535, when `maxBodyBytes` is not a whole number of bytes of at least 1, or when `shutdownTimeoutMs` is not a whole number of milliseconds from 1 to one day, with or without `gracefulShutdown`. `port` must be a number: a deployment that passes a string, such as `process.env.PORT`, converts it with `Number()` first, as the Node template does. `maxInFlightBodyBytes` and `keepAliveTimeoutMs` keep their existing ranges, and an omitted option keeps its default.
