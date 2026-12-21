/**
 * Test-only stand-ins for the two templates the hosted build registers (a client-facing board and
 * a timeline), as the server's fixture of the same name has them. The core ships neither; the
 * suites that exercise what the core keeps for a client-facing radar register them under the ids
 * existing data carries, as a build's extension does before the router is imported.
 */
import { registerRadarTemplates, type RadarTemplateDef } from '@onmyradar/contract';

export const FIXTURE_TEMPLATES: Readonly<Record<string, RadarTemplateDef>> = {
  helpdesk: {
    id: 'helpdesk',
    label: 'Helpdesk',
    blurb:
      'Client requests for one site. Never public; each lane says one fixed thing to the client.',
    layout: 'board',
    inbox: false,
    assignable: true,
    statuses: [
      { id: 'new', label: 'New', state: 'inbox', clientStatus: 'received' },
      { id: 'scheduled', label: 'Scheduled', state: 'later', clientStatus: 'scheduled' },
      { id: 'in-progress', label: 'In progress', state: 'active', clientStatus: 'in_progress' },
      {
        id: 'waiting-on-client',
        label: 'Waiting on client',
        state: 'active',
        clientStatus: 'waiting_on_you',
      },
      {
        id: 'resolved',
        label: 'Resolved',
        state: 'done',
        terminal: true,
        clientStatus: 'resolved',
      },
      {
        id: 'declined',
        label: 'Declined',
        state: 'dropped',
        terminal: true,
        clientStatus: 'declined',
      },
    ],
    defaultStatus: 'new',
    capturePlaceholder: 'Add a request…  it lands in New',
    showTriage: false,
    order: 'captured',
    laneFilter: false,
    facets: ['assignee', 'moved'],
    photos: 'thumb',
    themeable: false,
    archives: true,
    capture: {},
    clientFacing: true,
  },
  microblog: {
    id: 'microblog',
    label: 'Microblog',
    blurb: 'Post-shaped. No triage chrome — good public, good as a diary.',
    layout: 'timeline',
    inbox: false,
    assignable: false,
    statuses: [],
    defaultStatus: null,
    capturePlaceholder: "What's happening?",
    showTriage: false,
    order: 'captured',
    laneFilter: false,
    facets: [],
    photos: 'feature',
    grouping: true,
    capture: {},
  },
};

/** Register both. Call once at the top of a suite. */
export function registerFixtureTemplates(): void {
  registerRadarTemplates({ ...FIXTURE_TEMPLATES });
}
