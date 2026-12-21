// Inverted lists give the exact intersection counts. Zero-overlap pairs
// cannot clear either audit threshold. Emit in the original (i, j) order.
export function* overlappingPairs(sets) {
  const postings = new Map();
  for (let i = 0; i < sets.length; i++) {
    for (const key of sets[i]) {
      const list = postings.get(key);
      // Most shingles are unique. Store a lone row number until another
      // document actually shares the shingle. Row zero is a valid owner.
      if (list === undefined) postings.set(key, i);
      else if (typeof list === "number") postings.set(key, [list, i]);
      else list.push(i);
    }
  }
  for (let i = 0; i < sets.length; i++) {
    const counts = new Map();
    for (const key of sets[i]) {
      const list = postings.get(key);
      if (typeof list === "number") continue;
      for (const j of list) {
        if (j > i) counts.set(j, (counts.get(j) || 0) + 1);
      }
    }
    for (const j of [...counts.keys()].sort((a, b) => a - b)) {
      const common = counts.get(j);
      yield [i, j, common / (sets[i].size + sets[j].size - common)];
    }
  }
}
