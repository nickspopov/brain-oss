// UI strings of the today area, owned by W7 (Today; spec §6, §7, §8).
const NUM = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
/** A number in words up to ten (spec §6.8), digits above. */
const word = (n: number): string => NUM[n] ?? String(n);
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const wordPlural = (n: number, one: string, many: string): string => `${word(n)} ${n === 1 ? one : many}`;

export const today = {
  title: 'Today',
  word,
  cap,
  greeting: { morning: 'Good morning', afternoon: 'Good afternoon', evening: 'Good evening' } as Record<'morning' | 'afternoon' | 'evening', string>,
  greet: (part: string, name: string) => `${part}, ${name}`,
  lastVisit: (when: string) => `Last visit: ${when}`,

  // Lede (§6.8) and quiet lede (§6.7)
  waitN: (n: number) => (n === 1 ? 'One thing waits for you' : `${cap(word(n))} things wait for you`),
  newOf: (k: number, since: string) => `, ${word(k)} of them new ${since}`,
  deadlines: (n: number) => (n === 1 ? 'One has a deadline: ' : `${cap(word(n))} have a deadline: `),
  dueAt: (title: string, when: string) => `${title} ${when}`,
  and: ' and ',
  agentsChanged: (since: string, a: number, d: number) => `${cap(since)} ${wordPlural(a, 'agent', 'agents')} changed ${wordPlural(d, 'document', 'documents')}.`,
  quietPart: { morning: 'morning', afternoon: 'afternoon', evening: 'evening' } as Record<'morning' | 'afternoon' | 'evening', string>,
  quietLead: (part: string) => `A quiet ${part}: `,
  nothingWaits: 'nothing is waiting for you',
  quietRoutine: (since: string) => `, and ${since} the agents did only routine work.`,
  quietChanged: (since: string, a: number, d: number) => `, and ${since} ${wordPlural(a, 'agent', 'agents')} changed ${wordPlural(d, 'document', 'documents')}.`,
  quietNothing: (since: string) => `, and nothing changed ${since}.`,

  // "Since …" phrases (§6.5); lower case, the heading capitalises
  since: {
    clock: (hm: string) => `since ${hm}`,
    yesterday: (part: string) => `since yesterday ${part}`,
    weekday: (day: string, part: string) => `since ${day} ${part}`,
    date: (d: string) => `since ${d}`,
    week: 'in the last 7 days',
  },
  dayPart: { morning: 'morning', afternoon: 'afternoon', evening: 'evening' } as Record<'morning' | 'afternoon' | 'evening', string>,

  // Waiting list
  waiting: 'Waiting for you',
  waitingProposals: 'Proposals waiting for you',
  showEverything: 'Everything waiting',
  breakdown: (m: number, p: number, r: number, u: number) =>
    [m ? plural(m, 'message', 'messages') : '', p ? plural(p, 'proposal', 'proposals') : '', r ? `${r} to approve` : '', u ? `${u} to sort` : ''].filter(Boolean).join(' · '),
  listLabel: 'Waiting for you',
  noProposals: 'No proposal waits for you.',
  railLabel: 'Changes and agent activity',
  oldHeading: 'Still open and getting old',
  moreOld: (n: number) => `${n} more getting old`,
  showN: (n: number) => `Show ${n} more`,
  showMore: 'Show more',
  asksYou: ' asks you',
  wroteYou: ' wrote to you',
  proposes: ' proposes a change',
  proposesNew: ' proposes a new document',
  changedRules: ' changed the rules for agents',
  rulesProposal: 'These are the rules agents follow in this space.',
  approve: 'Approve',
  rulesNote: (rev: number, inForce: number | null) =>
    inForce === null
      ? 'Agents get no rules from this file until a space admin approves it.'
      : inForce === rev
        ? 'Agents follow this text, but no space admin has approved it.'
        : `Agents follow revision ${inForce} until a space admin approves this one.`,
  approveFailed: 'Could not approve',
  rulesChanged: 'The rules changed since; review them again.',
  sortRow: (n: number) => `${plural(n, 'unsorted note', 'unsorted notes')} older than 14 days`,
  sortWhere: (names: string[], more: number) => {
    const all = more > 0 ? [...names, plural(more, 'other space', 'other spaces')] : names;
    const list = all.length <= 1 ? all.join('') : `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}`;
    return `in ${list}`;
  },
  homeOf: (name: string) => `${name}’s home`,
  sort: 'Sort',
  reply: 'Reply',
  done: 'Done',
  open: 'Open',
  accept: 'Accept',
  reject: 'Reject',
  openDocument: 'Open document',
  rejectNote: 'Note to the author (optional)',
  rejectNoteLabel: (title: string) => `Why reject “${title}”`,
  needsYou: 'Needs you: only a person can accept this change.',
  stale: 'The document changed since; review again.',
  newDoc: 'A new document; open it to read the text.',
  due: {
    today: (hm: string) => `due today ${hm}`,
    tomorrow: (hm: string) => `due tomorrow ${hm}`,
    weekday: (d: string) => `due ${d}`,
    date: (d: string) => `due ${d}`,
    overdue: 'overdue',
  },
  dueTitle: (iso: string) => `Due ${iso}`,
  at: (hm: string) => `at ${hm} today`,
  on: (d: string) => `on ${d}`,
  ago: { now: 'now', min: (n: number) => `${n} min`, h: (n: number) => `${n} h`, yesterday: 'yesterday', d: (n: number) => `${n} d` },
  related: 'Related',
  rowLabel: (kind: string, title: string) => `${kind}: ${title}`,
  kindName: { message: 'Message', proposal: 'Proposal', rules: 'Rules', unsorted: 'Unsorted notes' } as Record<string, string>,

  // After an act in place (§6.4)
  receipt: {
    done: 'Done',
    sentDone: 'Replied and done',
    accepted: 'Accepted',
    rejected: 'Rejected',
    approved: 'Approved',
    rulesInForce: (rev: number) => `agents now follow revision ${rev}`,
    seesDone: (who: string) => `${who} sees it in its outbox`,
    revision: (rev: number | string, title: string) => `written as revision ${rev} of ${title}`,
    authorSees: (who: string) => `${who} sees the decision`,
  },
  sent: 'Reply sent; the message stays open until you mark it done.',
  doneFailed: 'Could not mark done',
  changedMeanwhile: 'The message changed meanwhile: open it to see the new version.',
  decideFailed: 'Could not decide',
  markDone: 'Mark done',
  loadFailed: 'Could not load what waits for you',
  keysHint: 'Keys: j/k move · Enter open · r reply · e done · a accept or approve · x reject · Esc close',

  // Since your last visit (§6.5)
  sinceHeading: (phrase: string) => cap(phrase),
  allActivity: 'All activity',
  nothingChanged: 'Nothing changed',
  sinceFailed: 'Could not load what changed',
  today: 'Today',
  yesterday: 'Yesterday',
  yesterdayDay: (weekday: string) => `Yesterday, ${weekday}`,
  alreadyAbove: (n: number) => `${n} already above`,
  routineEvents: (n: number) => plural(n, 'routine event', 'routine events'),
  verb: {
    'doc.created': 'created',
    'doc.edited': 'edited',
    'doc.moved': 'moved',
    'doc.deleted': 'deleted',
    'doc.reverted': 'restored',
    'proposal.made': 'proposed a change to',
    'proposal.decided': 'decided a proposal on',
    'mail.thread': 'wrote in',
    'note.left': 'left a note',
  } as Record<string, string>,
  times: (n: number) => (n > 1 ? ` ${n} times` : ''),
  inSpace: (space: string) => ` in ${space}`,
  fromPath: (p: string) => ` from ${p}`,
  andMore: (n: number) => ` and ${n} more`,
  flagged: 'Flagged: edited by someone who is not an admin in a space whose files agents run.',

  // Rail
  changedDocs: 'Changed documents',
  library: 'Library',
  edits: (n: number) => plural(n, 'edit', 'edits'),
  isNew: 'new',
  flaggedShort: 'flagged',
  agentActivity: 'Agent activity',
  andMoreAgents: (n: number) => `and ${n} more`,
  noAgentActivity: 'No agent did anything notable in 7 days.',
  noChangedDocs: 'Nobody else changed a document in 14 days.',
  railFailed: 'Could not load this block',

  // Quiet state (§6.7)
  handledWeek: (m: number, p: number) => `This week you answered ${plural(m, 'message', 'messages')} and decided ${plural(p, 'proposal', 'proposals')}.`,
  lastOne: 'The last one: ',
  decision: { done: 'done', declined: 'declined', accepted: 'accepted', rejected: 'rejected' } as Record<string, string>,
  nothingThisWeek: 'Nothing has needed you this week.',
  showHandled: 'Show handled',
  continueReading: 'Continue reading',
  newRevisions: (n: number) => `${plural(n, 'new revision', 'new revisions')} since you read it`,
  notChanged: 'Not changed since you read it',
  readWhen: (when: string) => `read ${when}`,
  revisions: (n: number) => plural(n, 'revision', 'revisions'),
  openBetween: 'Open between agents',
  peopleAgents: 'People & agents',
  waitsFor: (a: string, b: string) => `${a} waits for ${b}`,
  you: 'You',
  notAnswered: (age: string) => `not answered · ${age}`,

  // Secret requests (design §6): someone asks you for named secrets; Send opens the sender page
  secretRequests: 'Secret requests',
  secretTo: (receiver: string) => `For ${receiver}`,
  secretExternal: 'external',
  secretLeft: (ms: number) => (ms < 60_000 ? 'less than a minute left' : `${Math.floor(ms / 60_000)} min left`),
  secretSend: 'Send',
  secretDecline: 'Decline',
  secretDeclineFailed: 'Could not decline the request. Try again.',

  // First run (§7)
  firstRun: 'Brain is ready. Agents’ work and questions for you will show up here.',
  connectAgent: 'Connect an agent',
  openLibrary: 'Open Library',

  // Proposals outside Today (the ported v0.4.1 queue): All activity's proposals until W9
  proposalHistory: 'Proposals',
  status: 'Status',
};
