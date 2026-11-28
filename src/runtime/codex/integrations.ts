import type { IntegrationInventory } from '../../shared/notebook-api.js';
import { redactActivity } from './activity.js';
import { object, type StdioRpc } from './stdio-rpc.js';

type Group = IntegrationInventory['groups'][number];

export async function readIntegrations(
  client: StdioRpc,
  cwd: string,
  config: Record<string, unknown>,
): Promise<IntegrationInventory> {
  // These reads use the scoped process. Keep MCP disabled so this view
  // cannot launch a configured server to look up its credentials.
  const [account, apps, plugins, mcp] = await Promise.all([
    client.call('account/read', { refreshToken: false }).catch(() => undefined),
    client
      .call('app/installed', { forceRefresh: false })
      .catch(() => undefined),
    client.call('plugin/installed', { cwds: [cwd] }).catch(() => undefined),
    client
      .call('mcpServerStatus/list', { detail: 'toolsAndAuthOnly', limit: 100 })
      .catch(() => undefined),
  ]);
  const groups: Group[] = [
    { kind: 'Apps', verified: Array.isArray(apps?.apps), entries: [] },
    { kind: 'MCP servers', verified: Array.isArray(mcp?.data), entries: [] },
    {
      kind: 'Plugins',
      verified:
        Array.isArray(plugins?.marketplaces) &&
        !rows(plugins.marketplaceLoadErrors).length,
      entries: [],
    },
  ];
  const names = groups.map(() => new Set<string>());
  const add = (
    index: number,
    key: unknown,
    name: unknown = key,
    signInRequired?: boolean,
  ) => {
    if (
      typeof key !== 'string' ||
      typeof name !== 'string' ||
      names[index]!.has(key) ||
      groups[index]!.entries.length >= 100
    )
      return;
    names[index]!.add(key);
    groups[index]!.entries.push({
      name: redactActivity(name, 180),
      configured: true,
      usable: false,
      ...(signInRequired ? { signInRequired: true } : {}),
    });
  };
  for (const app of rows(apps?.apps)) add(0, app.id, app.runtimeName ?? app.id);
  for (const name of Object.keys(object(config.apps))) add(0, name);
  const status = new Map(
    rows(mcp?.data).map(({ name, authStatus }) => [name, authStatus]),
  );
  for (const name of Object.keys(object(config.mcp_servers)))
    add(1, name, name, status.get(name) === 'notLoggedIn');
  for (const marketplace of rows(plugins?.marketplaces))
    for (const plugin of rows(marketplace.plugins))
      if (plugin.installed === true) add(2, plugin.id, plugin.name);
  for (const name of Object.keys(object(config.plugins))) add(2, name);
  return {
    signIn: account?.account
      ? 'signedIn'
      : account?.requiresOpenaiAuth === true
        ? 'required'
        : 'unknown',
    groups,
  };
}

function rows(value: unknown) {
  return Array.isArray(value) ? value.map(object) : [];
}
