/** Keep the last known label for offline origins, without reserving aliases for unseen servers. */
export class OriginNames {
  private readonly names = new Map<string, string>();
  private labels?: ReadonlyMap<string, string>;

  constructor(private readonly aliases: ReadonlyMap<string, string>) {}

  remember(id: string, declaredName?: string) {
    const name = this.aliases.get(id) ?? declaredName ?? id;
    if (this.names.get(id) !== name) {
      this.names.set(id, name);
      this.labels = undefined;
    }
  }

  displayName(id: string) {
    this.labels ??= displayNames(this.names);
    return this.labels.get(id) ?? id;
  }
}

function duplicates(names: ReadonlyMap<string, string>) {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const name of names.values()) {
    const key = name.toLowerCase();
    if (seen.has(key)) {
      repeated.add(key);
    }
    seen.add(key);
  }
  return repeated;
}

/** Resolve collisions together, including a literal alias that looks like a generated label. */
function displayNames(names: ReadonlyMap<string, string>) {
  const labels = new Map(names);
  for (let length = 6; ; length++) {
    const conflicts = duplicates(labels);
    if (!conflicts.size) {
      return labels;
    }
    for (const [id, label] of labels) {
      if (conflicts.has(label.toLowerCase())) {
        labels.set(id, `${names.get(id)} · ${id.replaceAll('-', '').slice(0, length)}`);
      }
    }
  }
}
