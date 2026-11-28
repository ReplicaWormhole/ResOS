import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { ProjectSkill } from '../../shared/notebook-api.js';
import { object, type StdioRpc } from './stdio-rpc.js';

export async function skillCatalog(client: StdioRpc, cwd: string) {
  const result = await client.call('skills/list', {
    cwds: [cwd],
    forceReload: true,
  });
  const entry = Array.isArray(result.data)
    ? result.data.map(object).find((entry) => entry.cwd === cwd)
    : undefined;
  if (!Array.isArray(entry?.skills))
    throw new Error('Codex did not return a catalog for this project.');
  const skills = new Map<string, ProjectSkill & { path: string }>();
  for (const raw of entry.skills) {
    const { name, description, path, enabled, pluginId } = object(raw);
    if (
      typeof name !== 'string' ||
      typeof path !== 'string' ||
      !isAbsolute(path)
    )
      continue;
    const id = createHash('sha256').update(path).digest('hex');
    skills.set(id, {
      id,
      name,
      description: typeof description === 'string' ? description : '',
      enabled: enabled === true && !pluginId,
      path,
    });
  }
  return skills;
}

export function skillInputs(
  catalog: Awaited<ReturnType<typeof skillCatalog>>,
  ids: readonly string[],
) {
  return ids.map((id) => {
    const skill = catalog.get(id);
    if (!skill?.enabled)
      throw new Error('A selected skill is unavailable in this project.');
    return { type: 'skill', name: skill.name, path: skill.path };
  });
}
