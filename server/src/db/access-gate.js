// Operations supplied to this gate must be synchronous.
export function createDatabaseAccessGate() {
  let fenced = false;
  let active = 0;

  return {
    run(operation) {
      if (fenced) throw new Error('Database access is fenced.');
      active++;
      try {
        return operation();
      } finally {
        active--;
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
  };
}
