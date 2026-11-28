const { randomUUID } = require('node:crypto');

const JOB_FIELDS = [
  'id', 'title', 'kind', 'status', 'prompt', 'resultHint', 'verify', 'remind', 'watch',
  'every', 'dailyAt', 'at', 'nextAt', 'runNowAt', 'until', 'runs', 'maxRuns', 'model',
  'runIn', 'panelId', 'lastAt', 'lastCheckAt', 'lastDeliverAt', 'lastOk',
];

function sessionSummary(state) {
  let next = null;
  for (const job of state.jobs) {
    const at = Number(job.runNowAt) || Number(job.nextAt);
    if (job.status === 'active' && at > 0 && (!next || at < next.at)) {
      next = { title: job.title, at };
    }
  }
  return {
    paused: !!state.paused,
    liveTitle: state.live?.title || '',
    unread: state.feed.filter((entry) => !entry.seen).length,
    jobCount: state.jobs.length,
    next,
  };
}

// One instance per mounted plugin. A reload invalidates tokens held by existing windows.
function createRailState(state) {
  const instance = randomUUID();
  let version = 0;
  let cached;
  return {
    changed() {
      version++;
      cached = undefined;
    },
    view(query) {
      if (query === 'summary') {
        return { rows: [{ id: 'summary', title: '', value: JSON.stringify(sessionSummary(state)) }] };
      }
      if (typeof query !== 'string' || !query.startsWith('rail:')) return { rows: [] };
      const note = instance + ':' + version;
      if (query.slice(5) === note) return { note, rows: [] };
      if (cached === undefined) {
        cached = JSON.stringify({
          paused: !!state.paused,
          jobs: state.jobs.map((job) => Object.fromEntries(JOB_FIELDS.map((field) => [field, job[field]]))),
          feed: state.feed, chat: state.chat, live: state.live, inFlight: state.inFlight,
        });
      }
      return { note, rows: [{ id: 'rail', title: '', value: cached }] };
    },
  };
}

module.exports = { createRailState };
