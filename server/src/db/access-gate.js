// Operations supplied to this gate must be synchronous.
export function createDatabaseAccessGate() {
  let fenced = false;
  let active = 0;
  let drained;

  return {
    run(operation) {
      if (fenced) throw new Error('Database access is fenced.');
      active++;
      try {
        return operation();
      } finally {
        active--;
        if (active === 0 && drained) {
          drained.resolve();
          drained = undefined;
        }
      }
    },
    fence() {
      fenced = true;
    },
    get isFenced() {
      return fenced;
    },
    get isQuiescent() {
      return active === 0;
    },
    whenQuiescent() {
      if (active === 0) return Promise.resolve();
      drained ??= Promise.withResolvers();
      return drained.promise;
    },
  };
}
