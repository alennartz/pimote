function firstDirective(policy: string, name: string): Array<string> | undefined {
  return policy
    .split(';')
    .map((part) => part.trim().split(/\s+/))
    .find(([key]) => key.toLowerCase() === name)
    ?.slice(1);
}

function scriptSources(policy: string, directive: 'script-src-elem' | 'script-src-attr'): Array<string> | undefined {
  return firstDirective(policy, directive) ?? firstDirective(policy, 'script-src') ?? firstDirective(policy, 'default-src');
}

function sandboxBlocks(policy: string, flag: 'allow-scripts' | 'allow-same-origin'): boolean {
  const sandbox = firstDirective(policy, 'sandbox');
  return sandbox !== undefined && !sandbox.some((value) => value.toLowerCase() === flag);
}

export function blocksScripts(csp: string | null): boolean {
  const policies = (csp ?? '').split(',');
  return (
    policies.some((policy) => sandboxBlocks(policy, 'allow-scripts')) ||
    (['script-src-elem', 'script-src-attr'] as const).every((directive) =>
      policies.some((policy) => {
        const sources = scriptSources(policy, directive);
        return sources !== undefined && (sources.length === 0 || (sources.length === 1 && sources[0].toLowerCase() === "'none'"));
      }),
    )
  );
}

export function allowsInlineScripts(csp: string | null): boolean {
  const policies = (csp ?? '').split(',');
  return (['script-src-elem', 'script-src-attr'] as const).every((directive) =>
    policies.every((policy) => {
      const sources = scriptSources(policy, directive)?.map((source) => source.toLowerCase());
      return (
        !sandboxBlocks(policy, 'allow-scripts') &&
        (sources === undefined ||
          (sources.includes("'unsafe-inline'") && !sources.some((source) => /^'(?:nonce-|sha256-|sha384-|sha512-)/.test(source) || source === "'strict-dynamic'")))
      );
    }),
  );
}

export function allowsSameOriginScripts(csp: string | null): boolean {
  return (csp ?? '').split(',').every((policy) => {
    const sources = scriptSources(policy, 'script-src-elem')?.map((source) => source.toLowerCase());
    return (
      !sandboxBlocks(policy, 'allow-scripts') &&
      !sandboxBlocks(policy, 'allow-same-origin') &&
      (sources === undefined || (!sources.includes("'strict-dynamic'") && (sources.includes("'self'") || sources.includes('*'))))
    );
  });
}
