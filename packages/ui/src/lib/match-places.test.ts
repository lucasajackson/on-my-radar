import { expect, it } from 'vitest';
import type { RadarDto, TopicDto } from '@onmyradar/contract';
import { matchPlaces } from './match-places';

const radar = (name: string, more: object = {}) =>
  ({ name, tagline: null, topic: null, ...more }) as unknown as RadarDto;
const topic = (name: string, archived = false) => ({ name, archived }) as unknown as TopicDto;

it('finds radars by name, then by tagline or array, and arrays by name', () => {
  const found = matchPlaces(
    ' team ',
    [
      radar('Notes', { tagline: 'For the team' }),
      radar('Our Team radar'),
      radar('Team radar'),
      radar('Plans', { topic: { name: 'Team work' } }),
      radar('Other'),
    ],
    [topic('The team'), topic('Old team', true), topic('Solo')],
  );
  expect(found.radars.map((r) => r.name)).toEqual([
    'Team radar',
    'Our Team radar',
    'Notes',
    'Plans',
  ]);
  expect(found.topics.map((t) => t.name)).toEqual(['The team']);
});

it('finds nothing when nothing was typed', () => {
  expect(matchPlaces('  ', [radar('Any')], [topic('Any')])).toEqual({ radars: [], topics: [] });
});
