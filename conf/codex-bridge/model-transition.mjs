// One instance per authenticated subject. A prepared candidate is not permission to
// commit: require a fresh, correlated read of the same DB revision after probing.
export class ModelTransition {
  constructor({ prepare, idle, current, refresh, reread, report }) {
    Object.assign(this, { prepare, idle, current, refresh, reread, report })
  }
  reset() {
    const previous = this.target
    this.target = null
    this.pending = null
    this.dispose(previous?.candidate)
  }
  dispose(candidate) {
    if (!candidate) return
    this.cleanup = Promise.all([this.cleanup, Promise.resolve().then(() => candidate.dispose())]).then(() => undefined)
    this.cleanup.catch(() => this.report('DISPOSE_FAILED'))
  }
  async close() {
    this.reset()
    await this.running
    await this.cleanup
  }
  sent(id) { this.pending = { id, prepared: this.target?.candidate } }
  receive(id, raw) {
    if (!this.current() || !this.pending || this.pending.id !== id) return
    const { prepared } = this.pending
    this.pending = null
    const model = raw?.model, revision = raw?.revision
    if (!raw || Object.keys(raw).length !== 2 || typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,99}$/.test(model)
        || typeof revision !== 'string' || !/^[1-9][0-9]{0,18}$/.test(revision) || BigInt(revision) > 9223372036854775807n) {
      this.reset(); return
    }
    const previous = this.target
    if (previous && BigInt(revision) < BigInt(previous.revision)) return
    if (previous?.revision === revision) {
      if (previous.model !== model) return
      if (previous.status === 'VALIDATING' && !this.running) this.start()
      if (!prepared || previous.candidate !== prepared || !this.idle()) return
      // Synchronous idle check and swap: no await, no new dispatch can enter between them.
      previous.candidate = null
      try { prepared.activate() } catch {
        this.dispose(prepared); previous.status = 'FAILED'; this.report('FAILED'); return
      }
      previous.status = 'REGISTERING'
      this.refresh()
      return
    }
    this.dispose(previous?.candidate)
    this.target = { model, revision, status: 'VALIDATING' }
    this.start()
  }
  start() {
    if (this.running || !this.target || !this.current()) return
    const target = this.target
    this.running = Promise.resolve().then(async () => {
      if (target === this.target && this.current()) return this.prepare(target.model, target.revision)
    }).then(candidate => {
      if (!candidate) return
      if (target !== this.target || !this.current()) { this.dispose(candidate); return }
      target.candidate = candidate
      target.status = 'PREPARED'
      this.reread()
    }).catch(() => {
      if (target === this.target) { this.dispose(target.candidate); target.candidate = null; target.status = 'FAILED'; this.report('FAILED') }
    }).finally(() => {
      this.running = null
      if (target !== this.target) this.start()
    })
  }
  registered(model) {
    if (this.target?.status === 'REGISTERING' && model === this.target.model) this.target.status = 'APPLIED'
  }
  snapshot() {
    if (!this.target) return null
    const { model, revision, status } = this.target
    return { model, revision, status }
  }
}
