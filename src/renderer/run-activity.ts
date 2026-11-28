import type { ChatJob } from '../shared/notebook-api.js';

export function renderRunActivity(
  host: HTMLDetailsElement,
  job?: ChatJob,
): void {
  const summary = host.querySelector('summary')!;
  const details = host.querySelector('.activity-details')!;
  const activity = job?.activity;
  const key = JSON.stringify([job?.id, job?.status, activity, job?.steering]);
  if (host.dataset.activity === key) return;
  if (host.dataset.jobId !== job?.id) host.open = false;
  host.dataset.jobId = job?.id ?? '';
  host.dataset.activity = key;
  host.hidden = !job;
  if (!job) return;
  const last = activity?.items?.at(-1);
  summary.textContent =
    (job.status === 'running'
      ? 'Working'
      : job.status === 'queued'
        ? 'Queued'
        : 'Run activity') +
    (job.status === 'running' && last
      ? ' · ' + (last.kind === 'command' ? 'Command' : 'File changes')
      : job.status === 'running' && activity?.steps?.length
        ? ' · ' + activity.steps.at(-1)
        : '');
  const scroll = details.scrollTop;
  details.replaceChildren();
  const show = (label: string, text?: string) => {
    const heading = document.createElement('strong');
    heading.textContent = label;
    details.append(heading);
    if (text) {
      const pre = document.createElement('pre');
      pre.textContent = text;
      details.append(pre);
    }
  };
  if (activity?.plan?.length)
    show(
      'Plan',
      activity.plan
        .map(
          ({ step, status }) =>
            (status === 'completed'
              ? '✓ '
              : status === 'inProgress'
                ? '→ '
                : '○ ') + step,
        )
        .join('\n'),
    );
  for (const item of activity?.items ?? [])
    show(
      item.title +
        ' · ' +
        item.status.replace('inProgress', 'running') +
        (item.exitCode === undefined ? '' : ' · exit ' + item.exitCode),
      item.output,
    );
  if (activity?.diff) show('Turn diff', activity.diff);
  if (!activity?.items?.length && activity?.steps?.length)
    show('Steps', activity.steps.join('\n'));
  if (activity?.summary) show('Progress summary', activity.summary);
  if (activity?.usage) {
    const { input, output, reasoning } = activity.usage;
    show(
      'Tokens',
      `${input.toLocaleString()} input · ${output.toLocaleString()} output · ${reasoning.toLocaleString()} reasoning`,
    );
  }
  for (const steer of job.steering ?? []) show('Steering accepted', steer.text);
  if (!details.hasChildNodes())
    show(
      job.status === 'queued'
        ? 'Waiting for the project queue'
        : 'Waiting for activity',
    );
  details.scrollTop = scroll;
}
