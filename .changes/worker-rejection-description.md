---
type: fixed
---

`workerExecutor` describes a program's rejection the way the QuickJS executor does: no guest accessor, serialization hook, Proxy trap or `Error.prepareStackTrace` runs while it is described, and a thrown value that is not a real `Error` gets the fixed description `Program threw a value.` with the name `Error` and no line. A real `Error` keeps its own name, message and line, taken from its own data properties, its built-in prototype and the engine's stack frames, never from accessors or replaced intrinsics; when the program has made `Error.prepareStackTrace` a locked accessor, the line is withheld. The Worker runner's completion object carries its own inert `then` and `Symbol.dispose`, so a guest hook on `Object.prototype` cannot replace or observe a run's outcome.
