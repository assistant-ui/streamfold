# Validate managed-read arguments before reading

JavaScript callers can pass `readStructured` a `null` signal, an object that
isn't an AbortSignal, a source that can't be iterated, or no options. These
failed with uncoded `TypeError`s, and `signal: null` also crashed the process
with an unhandled rejection from inside the reader.

Check every argument before creating a session and report every problem in
one `INVALID_OPTIONS` error, reusing the shared limit validator so `limits`
problems join the same list. Treat explicit `null` like other wrong types for
`signal` and `onDiagnostic`, as for numeric limits. Check signals by the
members the reader uses rather than `instanceof`, so signals from another realm
still work.

Reject `null`, `undefined`, and non-string primitives as sources up front. Check
an object source when it is acquired instead, after the pre-abort check, so its
`getReader` and iterator methods are still looked up once and a throwing
accessor still disposes the session.

Verify each invalid argument through adapters and integrations, the combined
error, a pre-aborted signal with invalid limits, and that no session or source
is touched. Run an invalid signal in a child process with strict unhandled
rejections. Then run the package suite and check the packed exports.
